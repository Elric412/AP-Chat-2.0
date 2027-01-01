import { describe, expect, it } from 'vitest';
import { AgentPool } from '../swarm/agent-pool';
import { TaskGraph } from '../swarm/task-graph';
import { recoverStalledGraph } from '../swarm/scheduler-recovery';
import { newGraphId, newRunId, newTaskId, type TaskId } from '../types/swarm/ids';
import type { TaskNode } from '../types/swarm/task-graph';

function taskNode(title: string): TaskNode {
  return {
    id: newTaskId(),
    runId: newRunId(),
    title,
    instruction: `Do ${title}`,
    status: 'pending',
    depth: 0,
    dependsOn: [],
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: null,
    agentSystemPrompt: null,
    result: null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
  };
}

describe('swarm scheduler stall recovery', () => {
  it('repairs a dangling dependency and resets a stale running node', () => {
    const graph = new TaskGraph(newGraphId(), newRunId());
    const scout = taskNode('Scout');
    const reviewer = taskNode('Reviewer');
    graph.addNode(scout);
    graph.addNode(reviewer);
    // Simulate a restored graph with a stale active node and a hallucinated dep.
    graph.updateNode(scout.id, { status: 'running', dependsOn: ['missing-task' as TaskId] });
    graph.addEdge({ from: scout.id, to: reviewer.id, kind: 'depends_on' });

    const result = recoverStalledGraph(graph, new Set());
    expect(result.recovered).toBe(true);
    expect(result.actions.map((action) => action.kind)).toContain('invalid_dependency_removed');
    expect(result.actions.map((action) => action.kind)).toContain('stale_running_reset');
    expect(graph.getNode(scout.id)?.status).toBe('ready');
    expect(graph.getNode(scout.id)?.dependsOn).toEqual([]);
    expect(graph.getReadyNodes({ requireVerifiedDependencies: false }).map((node) => node.id)).toContain(scout.id);
  });

  it('reports a dependency cycle instead of silently stalling', () => {
    const graph = new TaskGraph(newGraphId(), newRunId());
    const a = taskNode('A');
    const b = taskNode('B');
    graph.addNode(a);
    graph.addNode(b);
    graph.updateNode(a.id, { dependsOn: [b.id] });
    graph.updateNode(b.id, { dependsOn: [a.id] });

    const validation = graph.validate();
    expect(validation.valid).toBe(false);
    expect(validation.issues.join(' ')).toContain('cycle');

    const recovery = recoverStalledGraph(graph, new Set());
    expect(recovery.diagnostics.join(' ')).toContain('cycle');
  });

  it('blocks pending work whose prerequisite has permanently failed', () => {
    const graph = new TaskGraph(newGraphId(), newRunId());
    const parent = taskNode('Parent');
    const child = taskNode('Child');
    graph.addNode(parent);
    graph.addNode(child);
    graph.addEdge({ from: parent.id, to: child.id, kind: 'depends_on' });
    graph.updateNode(parent.id, { status: 'failed' });

    const result = recoverStalledGraph(graph, new Set());
    expect(result.actions.some((action) => action.kind === 'unreachable_marked_blocked')).toBe(true);
    expect(graph.getNode(child.id)?.status).toBe('blocked');
    expect(graph.isComplete()).toBe(true);
  });
});

describe('AgentPool failure and cancellation accounting', () => {
  it('releases the slot when a worker throws', async () => {
    const pool = new AgentPool(1);
    await expect(pool.submit(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    await expect(pool.submit(async () => 'next')).resolves.toBe('next');
    await pool.drain();
    expect(pool.inFlight).toBe(0);
  });

  it('never starts a queued task after cancellation', async () => {
    const pool = new AgentPool(1);
    let releaseFirst: (() => void) | undefined;
    const first = pool.submit(() => new Promise<void>((resolve) => {
      releaseFirst = () => resolve();
    }));
    let queuedRan = false;
    const queued = pool.submit(async () => {
      queuedRan = true;
      return 'ran';
    });
    await Promise.resolve();
    pool.abortAll();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    releaseFirst?.();
    await first;
    await pool.drain();
    expect(queuedRan).toBe(false);
    expect(pool.inFlight).toBe(0);
  });
});
