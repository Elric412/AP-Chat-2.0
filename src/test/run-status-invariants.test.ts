/**
 * Regression tests for the durable run state machine's single write path.
 *
 * Executors used to write terminal statuses with a bare `durableStore.updateRun`
 * with no check, so a run the user had cancelled — or one a reaper had handed to
 * another worker — could be flipped back to `completed` by the late writer.
 * `runManager.transitionRun` is now the only status write, and it validates the
 * current record and the version it validated against.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableRun } from '../server/types';

const harness = vi.hoisted(() => {
  const runs = new Map<string, DurableRun>();

  const updateRun = (
    runId: string,
    updates: Partial<DurableRun>,
    expectedVersion?: number,
  ): DurableRun | null => {
    const current = runs.get(runId);
    if (!current) return null;
    if (expectedVersion !== undefined && current.version !== expectedVersion) return null;
    const next = {
      ...current,
      ...updates,
      version: current.version + 1,
      updatedAt: Date.now(),
    } as DurableRun;
    runs.set(runId, next);
    return next;
  };

  const store = {
    putRun: (run: DurableRun) => {
      runs.set(run.id, { ...run });
    },
    getRun: (runId: string) => runs.get(runId) ?? null,
    listRuns: () => Array.from(runs.values()),
    updateRun,
    appendEvent: () => 1,
  };

  return { runs, store, updateRun };
});

vi.mock('../server/storage/durable-store', () => ({
  durableStore: harness.store,
  DurableStore: class {},
}));

import { runManager } from '../server/runtime/run-manager';

function baseRun(patch: Partial<DurableRun> = {}): DurableRun {
  return {
    id: 'run-1',
    userId: 'u',
    conversationId: 'c',
    type: 'chat',
    status: 'running',
    createdAt: 0,
    startedAt: 0,
    updatedAt: 0,
    finishedAt: null,
    leaseExpiresAt: null,
    workerId: 'worker-1',
    version: 1,
    error: null,
    cancellationRequested: false,
    paused: false,
    config: {},
    input: { text: 'hi' },
    output: {},
    tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
    cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    ...patch,
  } as unknown as DurableRun;
}

describe('durable run status transitions', () => {
  beforeEach(() => {
    harness.runs.clear();
    harness.store.updateRun = harness.updateRun;
  });

  it('records a legal terminal transition and its progress in one write', () => {
    harness.runs.set('run-1', baseRun());

    const updated = runManager.transitionRun('run-1', 'completed', { output: { text: 'done' } });

    expect(updated?.status).toBe('completed');
    expect(typeof updated?.finishedAt).toBe('number');
    expect(updated?.output).toMatchObject({ text: 'done' });
    expect(harness.runs.get('run-1')?.status).toBe('completed');
  });

  it('refuses to resurrect a run that was cancelled while the executor was writing', () => {
    harness.runs.set('run-1', baseRun({ status: 'cancelled', finishedAt: 5 }));

    expect(runManager.transitionRun('run-1', 'completed', { output: { text: 'late' } })).toBeNull();
    expect(harness.runs.get('run-1')?.status).toBe('cancelled');
  });

  it('refuses a failure written over an already-failed run', () => {
    harness.runs.set('run-1', baseRun({ status: 'failed', error: 'first' }));

    expect(runManager.transitionRun('run-1', 'failed', { error: 'second' })).toBeNull();
    expect(harness.runs.get('run-1')?.error).toBe('first');
  });

  it('leaves a paused run alone, so Resume still works', () => {
    for (const to of ['completed', 'cancelled', 'failed'] as const) {
      harness.runs.clear();
      harness.runs.set('run-1', baseRun({ status: 'paused', paused: true }));

      // The user paused it; only cancelRun()/resumeRun() may move it now.
      expect(runManager.transitionRun('run-1', to)).toBeNull();
      expect(harness.runs.get('run-1')?.status).toBe('paused');
    }
  });

  it('re-reads and re-validates when the version moved between read and write', () => {
    harness.runs.set('run-1', baseRun({ status: 'queued', workerId: null }));

    let races = 1;
    harness.store.updateRun = (runId, updates, expectedVersion) => {
      if (races-- > 0) {
        // A heartbeat or the reaper bumped the record first.
        harness.updateRun(runId, { leaseExpiresAt: 1 });
        return null;
      }
      return harness.updateRun(runId, updates, expectedVersion);
    };

    const updated = runManager.transitionRun('run-1', 'running');

    expect(updated?.status).toBe('running');
    expect(updated?.version).toBe(3);
  });
});
