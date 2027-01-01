/**
 * Chaos tests for run lifecycle ownership.
 *
 * The durable store and every executor are replaced with an in-memory harness,
 * so these tests control exactly when a worker "crashes" (stops heartbeating),
 * when another worker takes the run, and what shutdown does to an in-flight
 * execution. They assert on the run record and the event log, not on internals.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { DurableRun, RunEvent } from '../server/types';

const harness = vi.hoisted(() => {
  const runs = new Map<string, DurableRun>();
  const events: RunEvent[] = [];

  const store = {
    putRun(run: DurableRun) {
      runs.set(run.id, { ...run });
    },
    getRun(runId: string) {
      return runs.get(runId) ?? null;
    },
    listRuns(filters?: { status?: string | string[]; conversationId?: string; limit?: number }) {
      let list = Array.from(runs.values());
      if (filters?.status) {
        const wanted = Array.isArray(filters.status) ? filters.status : [filters.status];
        list = list.filter((run) => wanted.includes(String(run.status)));
      }
      if (filters?.conversationId) {
        list = list.filter((run) => run.conversationId === filters.conversationId);
      }
      list.sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
      if (filters?.limit) list = list.slice(0, filters.limit);
      return list;
    },
    updateRun(runId: string, updates: Partial<DurableRun>) {
      const current = runs.get(runId);
      if (!current) return null;
      const next: DurableRun = {
        ...current,
        ...updates,
        version: current.version + 1,
        updatedAt: Date.now(),
      };
      runs.set(runId, next);
      return next;
    },
    appendEvent(event: RunEvent) {
      const sequence = events.filter((candidate) => candidate.runId === event.runId).length + 1;
      events.push({ ...event, sequence });
      return sequence;
    },
    getEvents(runId: string, since = 0) {
      return events.filter((event) => event.runId === runId && event.sequence > since);
    },
  };

  const state = {
    execute: null as null | ((run: DurableRun, signal: AbortSignal) => Promise<void>),
    calls: 0,
    run(run: DurableRun, signal: AbortSignal) {
      state.calls += 1;
      return state.execute!(run, signal);
    },
  };

  return { runs, events, store, state };
});

vi.mock('../server/storage/durable-store', () => ({
  durableStore: harness.store,
  DurableStore: class {},
}));

vi.mock('../server/executors/chat-executor', () => ({ executeChatRun: harness.state.run }));
vi.mock('../server/executors/swarm-executor', () => ({ executeSwarmRun: harness.state.run }));
vi.mock('../server/executors/comparison-executor', () => ({ executeComparisonRun: harness.state.run }));
vi.mock('../server/executors/research-executor', () => ({ executeResearchRun: harness.state.run }));

import { TaskScheduler } from '../server/runtime/task-scheduler';
import { ServerExecutionWorker } from '../server/runtime/worker';
import { runManager } from '../server/runtime/run-manager';
import { RUN_LEASE_GRACE_MS, RUN_LEASE_MS } from '../server/runtime/run-state-machine';

function makeRun(overrides: Partial<DurableRun> = {}): DurableRun {
  return {
    id: 'run-1',
    userId: 'user-1',
    conversationId: 'conv-1',
    type: 'chat',
    status: 'queued',
    createdAt: Date.now(),
    startedAt: null,
    updatedAt: Date.now(),
    finishedAt: null,
    leaseExpiresAt: null,
    workerId: null,
    version: 1,
    error: null,
    cancellationRequested: false,
    paused: false,
    config: { modelId: 'gemini-3.8-flash', providerId: 'google', parameters: {} },
    input: { text: 'hello', parentId: null, rootNodeId: 'root-1' },
    output: {},
    tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
    cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    ...overrides,
  };
}

/** An executor that runs until the run is aborted, then rejects with the reason. */
function untilAborted(): (run: DurableRun, signal: AbortSignal) => Promise<void> {
  return (_run, signal) =>
    new Promise<void>((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
}

function eventTypes(runId: string): string[] {
  return harness.events.filter((event) => event.runId === runId).map((event) => event.type);
}

describe('run lease recovery', () => {
  beforeEach(() => {
    harness.runs.clear();
    harness.events.length = 0;
    harness.state.execute = null;
    harness.state.calls = 0;
  });

  afterEach(async () => {
    runManager.abortActiveRuns('test cleanup');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('requeues a run whose worker stopped heartbeating, even after startup', async () => {
    const scheduler = new TaskScheduler(1);
    harness.runs.set(
      'run-1',
      makeRun({
        status: 'running',
        workerId: 'dead-worker',
        leaseExpiresAt: Date.now() - RUN_LEASE_GRACE_MS - 1_000,
      }),
    );
    harness.state.execute = untilAborted();

    await scheduler.tick();

    const run = harness.runs.get('run-1')!;
    expect(run.recoveryAttempts).toBe(1);
    expect(
      harness.events.some(
        (event) =>
          event.runId === 'run-1' &&
          event.type === 'run_progress' &&
          String((event.payload as { message?: string }).message).includes('requeueing'),
      ),
    ).toBe(true);
    // Requeued and immediately picked up by the live worker.
    expect(run.status).toBe('running');
    expect(run.workerId).not.toBe('dead-worker');

    await scheduler.shutdown(500);
  });

  it('leaves a run alone while its lease is still valid', async () => {
    const run = makeRun({
      status: 'running',
      workerId: 'healthy-worker',
      leaseExpiresAt: Date.now() + RUN_LEASE_MS,
    });
    harness.runs.set(run.id, run);
    const scheduler = new TaskScheduler(1);

    await scheduler.tick();

    expect(harness.runs.get(run.id)!.status).toBe('running');
    expect(harness.runs.get(run.id)!.recoveryAttempts).toBeUndefined();
    expect(harness.events).toHaveLength(0);
  });

  it('fails a run that keeps losing its worker instead of retrying forever', async () => {
    harness.runs.set(
      'run-1',
      makeRun({
        status: 'running',
        workerId: 'dead-worker',
        recoveryAttempts: 3,
        leaseExpiresAt: Date.now() - RUN_LEASE_GRACE_MS - 1_000,
      }),
    );
    const scheduler = new TaskScheduler(1);

    await scheduler.tick();

    const run = harness.runs.get('run-1')!;
    expect(run.status).toBe('failed');
    expect(String(run.error)).toMatch(/recovery attempts exhausted/i);
    expect(eventTypes('run-1')).toContain('run_failed');
  });

  it('lets a stale worker finish without marking the run complete', async () => {
    harness.runs.set(
      'run-1',
      makeRun({
        status: 'running',
        workerId: 'current-worker',
        leaseExpiresAt: Date.now() + RUN_LEASE_MS,
      }),
    );
    // The run is taken over while the old worker is still executing.
    harness.state.execute = async (run) => {
      harness.store.updateRun(run.id, { workerId: 'current-worker' });
    };

    const staleWorker = new ServerExecutionWorker('stale-worker');
    await staleWorker.executeRun(harness.runs.get('run-1') as unknown as DurableRun);

    const run = harness.runs.get('run-1')!;
    expect(run.status).toBe('running');
    expect(run.workerId).toBe('current-worker');
    expect(eventTypes('run-1')).not.toContain('run_completed');
  });
});

describe('graceful shutdown', () => {
  beforeEach(() => {
    harness.runs.clear();
    harness.events.length = 0;
    harness.state.execute = null;
    harness.state.calls = 0;
  });

  afterEach(async () => {
    runManager.abortActiveRuns('test cleanup');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('aborts in-flight work and leaves a terminal run instead of a stuck one', async () => {
    const scheduler = new TaskScheduler(1);
    harness.runs.set('run-1', makeRun({ status: 'queued' }));
    harness.state.execute = untilAborted();

    await scheduler.tick();
    expect(harness.runs.get('run-1')!.status).toBe('running');

    await scheduler.shutdown(2_000);

    const run = harness.runs.get('run-1')!;
    expect(run.status).toBe('failed');
    expect(String(run.error)).toMatch(/shutting down/i);
    expect(eventTypes('run-1')).toContain('run_failed');
  });

  it('does not dispatch queued work once shutdown starts', async () => {
    const scheduler = new TaskScheduler(1);
    harness.runs.set('run-1', makeRun({ status: 'queued' }));
    harness.state.execute = async () => undefined;

    await scheduler.shutdown(500);
    await scheduler.tick();

    expect(harness.runs.get('run-1')!.status).toBe('queued');
    expect(harness.state.calls).toBe(0);
    expect(eventTypes('run-1')).toEqual([]);
  });
});
