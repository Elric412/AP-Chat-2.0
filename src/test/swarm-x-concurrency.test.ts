import { describe, expect, it } from 'vitest';
import { AgentPool } from '../swarm/agent-pool';
import { TaskGraph } from '../swarm/task-graph';
import { ArtifactStore } from '../swarm/artifacts/artifact-store';
import { PartitionOptimizer } from '../swarm/oqr/partition-optimizer';
import { PathLeaseRegistry, pathsOverlap } from '../swarm/tools/path-lease';
import { SubAgent } from '../swarm/sub-agent';
import { newAgentId, newGraphId, newRunId, newTaskId, Ok } from '../types/swarm/ids';
import type { TaskNode } from '../types/swarm/task-graph';
import type { SpawnHandle } from '../types/swarm/agent';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

function createLatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, release: resolve };
}

function makeNode(runId: ReturnType<typeof newRunId>, overrides: Partial<TaskNode> & { title: string }): TaskNode {
  return {
    id: newTaskId(),
    runId,
    instruction: overrides.title,
    status: 'pending',
    depth: 0,
    dependsOn: [],
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: 'Specialist',
    agentSystemPrompt: '',
    result: null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

describe('Swarm X deterministic concurrency', () => {
  it('starts 4 independent workers before the first finishes', async () => {
    const pool = new AgentPool(4);
    const gate = createLatch();
    const started: number[] = [];

    const work = Array.from({ length: 4 }, (_, i) =>
      pool.submit(async () => {
        started.push(i);
        await gate.promise;
        return i;
      }),
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(started).toHaveLength(4);
    expect(pool.metrics.peakActive).toBe(4);
    gate.release();
    expect(await Promise.all(work)).toEqual([0, 1, 2, 3]);
  });

  it('bounds 8 concurrent workers to pool capacity and wakes immediately on completion', async () => {
    const pool = new AgentPool(4);
    const gates = Array.from({ length: 8 }, () => createLatch());
    const started: number[] = [];

    const promises = gates.map((g, idx) =>
      pool.submit(async () => {
        started.push(idx);
        await g.promise;
      }),
    );

    await Promise.resolve();
    expect(started).toHaveLength(4);
    expect(pool.queueDepth).toBe(4);

    gates[0]!.release();
    await promises[0];
    await Promise.resolve();
    expect(started).toHaveLength(5);
    expect(pool.metrics.peakActive).toBe(4);

    gates.slice(1).forEach((g) => g.release());
    await Promise.all(promises);
    expect(pool.inFlight).toBe(0);
  });

  it('drains event-driven without polling delay', async () => {
    const pool = new AgentPool(2);
    const start = performance.now();
    void pool.submit(async () => {
      await new Promise((r) => setTimeout(r, 1));
    });
    await pool.drain();
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(20);
  });

  it('dynamically wakes queued waiters when setLimit increases capacity', async () => {
    const pool = new AgentPool(1);
    const gate = createLatch();
    const started: number[] = [];
    const p1 = pool.submit(async () => { started.push(1); await gate.promise; });
    const p2 = pool.submit(async () => { started.push(2); await gate.promise; });
    await Promise.resolve();
    expect(started).toEqual([1]);
    pool.setLimit(2);
    await Promise.resolve();
    expect(started).toEqual([1, 2]);
    gate.release();
    await Promise.all([p1, p2]);
  });

  it('avoids deadlock for nested parent-child spawn/join with pool size 1 and 2', async () => {
    for (const poolSize of [1, 2]) {
      const pool = new AgentPool(poolSize);
      const out = await pool.submitWithSlot(async (parentSlot) => {
        const childVal = await parentSlot.yieldWhile(() =>
          pool.submitWithSlot(async (childSlot) => {
            const grandVal = await childSlot.yieldWhile(() =>
              pool.submit(async () => 'grandchild-ok'),
            );
            return `child(${grandVal})`;
          }),
        );
        return `parent(${childVal})`;
      });
      expect(out).toBe('parent(child(grandchild-ok))');
    }
  });

  it('separates ownership (spawned) edges from execution dependencies (depends_on)', () => {
    const runId = newRunId();
    const graph = new TaskGraph(newGraphId(), runId);
    const parent = makeNode(runId, { title: 'parent' });
    const child = makeNode(runId, { title: 'child', dependsOn: [] });
    const dependent = makeNode(runId, { title: 'dependent', dependsOn: [parent.id] });

    graph.addNode(parent);
    graph.addNode(child);
    graph.addNode(dependent);
    expect(graph.addEdge({ from: parent.id, to: child.id, kind: 'spawned' }).ok).toBe(true);
    expect(graph.addEdge({ from: parent.id, to: dependent.id, kind: 'depends_on' }).ok).toBe(true);

    expect(graph.getNode(child.id)?.dependsOn).toEqual([]);
    expect(graph.getOwnedChildren(parent.id)).toEqual([child.id]);

    const blocked = graph.propagateBlockedNodes(parent.id);
    expect(blocked).toContain(dependent.id);
    expect(blocked).not.toContain(child.id);
  });

  it('prioritizes critical-path fan-out, explicit priority, and longer estimated tasks in getReadyNodes', () => {
    const runId = newRunId();
    const graph = new TaskGraph(newGraphId(), runId);
    const fastLow = makeNode(runId, { title: 'fast-low', priority: 0, estimatedDurationMs: 10 });
    const slowSame = makeNode(runId, { title: 'slow-same', priority: 0, estimatedDurationMs: 100 });
    const highPrio = makeNode(runId, { title: 'high-prio', priority: 5, estimatedDurationMs: 5 });
    const fanOutRoot = makeNode(runId, { title: 'fanout-root', priority: 0, estimatedDurationMs: 10 });
    const depA = makeNode(runId, { title: 'dep-a', dependsOn: [fanOutRoot.id] });
    const depB = makeNode(runId, { title: 'dep-b', dependsOn: [fanOutRoot.id] });

    [fastLow, slowSame, highPrio, fanOutRoot, depA, depB].forEach((n) => graph.addNode(n));
    graph.addEdge({ from: fanOutRoot.id, to: depA.id, kind: 'depends_on' });
    graph.addEdge({ from: fanOutRoot.id, to: depB.id, kind: 'depends_on' });

    const ready = graph.getReadyNodes().map((n) => n.title);
    expect(ready[0]).toBe('high-prio');
    expect(ready[1]).toBe('fanout-root');
    expect(ready[2]).toBe('slow-same');
    expect(ready[3]).toBe('fast-low');
  });

  it('forks independent OQR regions even when boundaries array is empty', () => {
    const optimizer = new PartitionOptimizer();
    const decision = optimizer.decide({
      summary: 'Independent modules',
      regions: [
        { id: 'r1', title: 'A', objective: 'Build A', workScore: 6 },
        { id: 'r2', title: 'B', objective: 'Build B', workScore: 6 },
        { id: 'r3', title: 'C', objective: 'Build C', workScore: 6 },
        { id: 'r4', title: 'D', objective: 'Build D', workScore: 6 },
      ],
      boundaries: [],
      unresolvedQuestions: [],
    });
    expect(decision.kind).toBe('fork');
    if (decision.kind === 'fork') {
      expect(decision.regions).toHaveLength(4);
      expect(decision.contracts).toHaveLength(0);
    }
  });

  it('indexes ArtifactStore lookups and delivers incremental subscriber events', async () => {
    const store = new ArtifactStore();
    const runId = newRunId();
    const t1 = newTaskId();
    const t2 = newTaskId();
    const agentId = newAgentId();
    const seen: string[] = [];
    const unsub = store.subscribe((a) => seen.push(a.id));

    await store.store({ id: 'b', runId, taskId: t1, agentId, type: 'code.patch', schemaVersion: 1, payload: 'b', sourceArtifactIds: [], timestamp: 20, validationState: 'valid' });
    await store.store({ id: 'a', runId, taskId: t1, agentId, type: 'research.findings', schemaVersion: 1, payload: 'a', sourceArtifactIds: [], timestamp: 10, validationState: 'valid' });
    await store.store({ id: 'c', runId, taskId: t2, agentId, type: 'code.patch', schemaVersion: 1, payload: 'c', sourceArtifactIds: [], timestamp: 30, validationState: 'valid' });
    unsub();

    expect(seen).toEqual(['b', 'a', 'c']);
    expect(store.listByTask(t1).map((x) => x.id)).toEqual(['a', 'b']);
    expect(store.listByType(runId, 'code.patch').map((x) => x.id)).toEqual(['b', 'c']);
    expect(store.getArtifactsForTasks([t1, t2]).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  it('enforces shared reads, exclusive overlapping path writes, and deadlock-free acquireMany', async () => {
    const reg = new PathLeaseRegistry();
    const a1 = newAgentId();
    const a2 = newAgentId();

    expect(pathsOverlap('src/dir', 'src/dir/file.ts')).toBe(true);
    expect(reg.tryAcquire('src/dir/a.ts', a1, 'read').ok).toBe(true);
    expect(reg.tryAcquire('src/dir/a.ts', a2, 'read').ok).toBe(true);
    expect(reg.tryAcquire('src/dir', a2, 'write').ok).toBe(false);
    reg.release('src/dir/a.ts', a1, 'read');
    reg.release('src/dir/a.ts', a2, 'read');

    const [r1, r2] = await Promise.all([
      reg.acquireMany([{ path: 'b.ts', mode: 'write' }, { path: 'a.ts', mode: 'write' }], a1).then((res) => {
        reg.releaseAll(a1);
        return res;
      }),
      reg.acquireMany([{ path: 'a.ts', mode: 'write' }, { path: 'b.ts', mode: 'write' }], a2).then((res) => {
        reg.releaseAll(a2);
        return res;
      }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(reg.activeLeaseCount).toBe(0);
  });

  it('allows parent SubAgent to spawnAsync multiple children, continue independent work, then joinHandles', async () => {
    const childGates = [createLatch(), createLatch()];
    const events: string[] = [];
    const runId = newRunId();
    const parentTask = newTaskId();
    const parentAgentId = newAgentId();

    const sub = new SubAgent({
      spec: {
        id: parentAgentId,
        name: 'Parent',
        role: 'Lead',
        systemPrompt: '',
        skillId: null,
        toolNames: [],
        model: 'test-model',
        provider: 'google',
        parameters: DEFAULT_PARAMETERS,
      },
      taskId: parentTask,
      parentAgentId: null,
      depth: 0,
      instruction: 'Coordinate',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      spawnAsyncHook: async (_pa, _pt, instruction, role) => {
        const idx = instruction === 'child-0' ? 0 : 1;
        events.push(`spawn:${instruction}`);
        const childTaskId = newTaskId();
        const childAgentId = newAgentId();
        const handle: SpawnHandle = {
          childExecutionId: `exec-${idx}`,
          childAgentId,
          taskId: childTaskId,
          parentAgentId,
          parentTaskId: parentTask,
          runId,
          role: role ?? 'Specialist',
          deduped: false,
          inspect: () => ({ status: 'running', childAgentId, startedAt: null, finishedAt: null }),
          join: async () => {
            events.push(`join-start:${instruction}`);
            await childGates[idx]!.promise;
            events.push(`join-done:${instruction}`);
            return Ok({ agentId: childAgentId, taskId: childTaskId, output: `done-${instruction}` });
          },
          cancel: () => {},
        };
        return Ok(handle);
      },
    });

    const handles = await sub.spawnMany([
      { spawnInstruction: 'child-0', role: 'A' },
      { spawnInstruction: 'child-1', role: 'B' },
    ]);
    events.push('parent-independent-work');
    expect(events).toEqual(['spawn:child-0', 'spawn:child-1', 'parent-independent-work']);

    const joinPromise = sub.joinHandles(handles);
    childGates[0]!.release();
    childGates[1]!.release();
    const results = await joinPromise;
    expect(results.every((r) => r.ok)).toBe(true);
    expect(events).toContain('join-done:child-0');
    expect(events).toContain('join-done:child-1');
  });
});
