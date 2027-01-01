// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  browserCheckpointStore,
  buildExecutionFingerprint,
  emptyCheckpoint,
  entryIsAccepted,
  findCheckpointEntry,
  hashString,
  MemoryCheckpointStore,
  parseSwarmCheckpoint,
  validateCheckpointForContext,
  withEntry,
  SWARM_CHECKPOINT_VERSION,
  type SwarmCheckpointEntry,
} from '../swarm/checkpoint';
import { EMPTY_TOKEN_USAGE } from '../types/swarm/agent';
import type { VerificationResult } from '../types/swarm/verification';

function verified(status: VerificationResult['status'], decision: VerificationResult['decision']): VerificationResult {
  return {
    id: 'v-1', status, decision, overallScore: status === 'accepted' ? 1 : 0.1,
    criteriaScores: [], deterministicChecks: [], feedback: 'test', strengths: [],
    weaknesses: [], gaps: [], evaluations: 1, latencyMs: 0,
    scoreMethod: 'heuristic_deterministic', calibrated: true, verifiedAt: 1,
  };
}

function entry(overrides: Partial<SwarmCheckpointEntry> = {}): SwarmCheckpointEntry {
  const output = overrides.output ?? 'Limits: 10 requests per minute.';
  return {
    taskId: 'task-1' as never,
    title: 'Read the docs',
    role: 'researcher',
    instruction: 'Read the docs and summarise the limits.',
    output,
    outputHash: hashString(output),
    tokenUsage: { ...EMPTY_TOKEN_USAGE },
    finishedAt: 1,
    artifact: null,
    verdict: verified('accepted', 'accept'),
    attempts: [],
    ...overrides,
  };
}

function fakeStorage(): { storage: Storage; data: Map<string, string> } {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
    clear: () => data.clear(),
    key: () => null,
    get length() { return data.size; },
  } as unknown as Storage;
  return { storage, data };
}

describe('swarm checkpoints v2', () => {
  it('binds a checkpoint to one run and one owner', () => {
    const graph = { id: 'g-1' as never, runId: 'run-1' as never, nodes: [], edges: [] };
    const cp = withEntry(emptyCheckpoint({
      runId: 'run-1', ownerUserId: 'user-1',
      rootTaskFingerprint: buildExecutionFingerprint({ parts: ['task'] }),
      graphFingerprint: 'gfp-1',
      executionFingerprint: buildExecutionFingerprint({ parts: ['ctx'] }),
      graph,
    }), entry());

    expect(cp.version).toBe(SWARM_CHECKPOINT_VERSION);
    expect(validateCheckpointForContext(cp, {
      runId: 'run-1', ownerUserId: 'user-1',
      rootTaskFingerprint: cp.rootTaskFingerprint,
      executionFingerprint: cp.executionFingerprint,
      graphFingerprint: 'gfp-1',
    })).toBe(true);
    expect(validateCheckpointForContext(cp, {
      runId: 'run-2', ownerUserId: 'user-1',
      rootTaskFingerprint: cp.rootTaskFingerprint,
      executionFingerprint: cp.executionFingerprint,
      graphFingerprint: 'gfp-1',
    })).toBe(false);
    expect(validateCheckpointForContext(cp, {
      runId: 'run-1', ownerUserId: 'user-2',
      rootTaskFingerprint: cp.rootTaskFingerprint,
      executionFingerprint: cp.executionFingerprint,
      graphFingerprint: 'gfp-1',
    })).toBe(false);
  });

  it('finds an entry by task id only, never by role and instruction alone', () => {
    const cp = withEntry(emptyCheckpoint({
      runId: 'r', ownerUserId: 'u', rootTaskFingerprint: 'x',
      graphFingerprint: 'g', executionFingerprint: 'e',
    }), entry());

    expect(findCheckpointEntry(cp, 'task-1')?.output).toContain('10 requests');
    expect(findCheckpointEntry(cp, 'researcher')).toBeNull();
    expect(findCheckpointEntry(cp, 'task-999')).toBeNull();
  });

  it('keeps the newest entry per task id', () => {
    const base = emptyCheckpoint({
      runId: 'r', ownerUserId: 'u', rootTaskFingerprint: 'x',
      graphFingerprint: 'g', executionFingerprint: 'e',
    });
    const cp = withEntry(withEntry(base, entry({ output: 'old' })), entry({ output: 'new', finishedAt: 2 }));

    expect(cp.entries).toHaveLength(1);
    expect(findCheckpointEntry(cp, 'task-1')?.output).toBe('new');
  });

  it('treats only a strict accept as trusted', () => {
    expect(entryIsAccepted(entry())).toBe(true);
    expect(entryIsAccepted(entry({ verdict: verified('accepted', 'reject') }))).toBe(false);
    expect(entryIsAccepted(entry({ verdict: verified('rejected', 'reject') }))).toBe(false);
    expect(entryIsAccepted(entry({ verdict: null, unverified: true }))).toBe(false);
    expect(entryIsAccepted(entry({ verdict: { ...verified('accepted', 'accept'), unverified: true } }))).toBe(false);
  });

  it('rejects tampered output at the parse boundary', () => {
    const cp = withEntry(emptyCheckpoint({
      runId: 'run-1', ownerUserId: 'user-1', rootTaskFingerprint: 'x',
      graphFingerprint: 'g', executionFingerprint: 'e',
    }), entry());
    const tampered = { ...cp, entries: [{ ...cp.entries[0], output: 'forged' }] };

    expect(parseSwarmCheckpoint(JSON.stringify(tampered))).toBeNull();
    expect(parseSwarmCheckpoint(JSON.stringify(cp))?.entries).toHaveLength(1);
    expect(parseSwarmCheckpoint('{"version":1,"entries":[]}')).toBeNull();
    expect(parseSwarmCheckpoint('{not json')).toBeNull();
  });

  it('round-trips through browser storage keyed by run id', async () => {
    const { storage } = fakeStorage();
    const store = browserCheckpointStore(storage);
    const cp = withEntry(emptyCheckpoint({
      runId: 'run-9', ownerUserId: 'local', rootTaskFingerprint: 'x',
      graphFingerprint: 'g', executionFingerprint: 'e',
    }), entry());

    await store.save(cp);
    const loaded = await store.load('run-9');
    expect(loaded?.entries).toHaveLength(1);
    expect(loaded?.entries[0].output).toContain('10 requests');

    await store.clear('run-9');
    expect(await store.load('run-9')).toBeNull();
  });

  it('surfaces degraded browser storage instead of claiming durable resume', async () => {
    const degraded: string[] = [];
    const store = browserCheckpointStore(null, (m) => degraded.push(m));
    const cp = withEntry(emptyCheckpoint({
      runId: 'run-10', ownerUserId: 'local', rootTaskFingerprint: 'x',
      graphFingerprint: 'g', executionFingerprint: 'e',
    }), entry());

    await store.save(cp);
    expect(degraded.length).toBeGreaterThan(0);
    // Memory still serves this session, but storage was never claimed durable.
    expect((await store.load('run-10'))?.entries).toHaveLength(1);
  });

  it('keeps separate checkpoints per run id in memory', async () => {
    const store = new MemoryCheckpointStore();
    await store.save(emptyCheckpoint({
      runId: 'a', ownerUserId: 'u', rootTaskFingerprint: buildExecutionFingerprint({ parts: ['task a'] }),
      graphFingerprint: 'g', executionFingerprint: 'e',
    }));
    await store.save(emptyCheckpoint({
      runId: 'b', ownerUserId: 'u', rootTaskFingerprint: buildExecutionFingerprint({ parts: ['task b'] }),
      graphFingerprint: 'g', executionFingerprint: 'e',
    }));

    expect((await store.load('a'))?.rootTaskFingerprint)
      .toBe(buildExecutionFingerprint({ parts: ['task a'] }));
    expect((await store.load('b'))?.rootTaskFingerprint)
      .toBe(buildExecutionFingerprint({ parts: ['task b'] }));
  });
});
