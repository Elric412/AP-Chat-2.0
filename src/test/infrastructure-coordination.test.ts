import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutionStore } from '../execution/store';
import { TurnCoordinator } from '../server/infrastructure/turn-coordinator';
import { AutomationStore } from '../server/infrastructure/automations';

const stores: ExecutionStore[] = [];
const tempDirs: string[] = [];

function memoryExecution(): ExecutionStore {
  const store = ExecutionStore.openMemory();
  stores.push(store);
  return store;
}

function fileExecution(dir: string): ExecutionStore {
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  stores.push(store);
  return store;
}

afterEach(() => {
  while (stores.length > 0) {
    try {
      stores.pop()!.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function turnCoordinator(execution: ExecutionStore, maxRecoveries?: number) {
  let current = 10_000;
  const coordinator = new TurnCoordinator({
    ...execution.durableHandle(),
    now: () => current,
    ...(maxRecoveries !== undefined ? { maxRecoveries } : {}),
  });
  return {
    coordinator,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe('durable turn coordinator', () => {
  it('keeps FIFO per conversation, runs separate conversations in parallel and deduplicates submissions', () => {
    const { coordinator } = turnCoordinator(memoryExecution());
    const t1 = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      principal: 'user-1',
      idempotencyKey: 'k1',
      input: { text: 'first' },
    });
    const t2 = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      principal: 'user-1',
      idempotencyKey: 'k2',
      input: { text: 'second' },
    });
    const t3 = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-2',
      principal: 'user-1',
      idempotencyKey: 'k3',
      input: { text: 'other conversation' },
    });

    const duplicate = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      principal: 'user-1',
      idempotencyKey: 'k1',
      input: { text: 'first' },
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.turn.id).toBe(t1.turn.id);

    const claim1 = coordinator.claimNext({ workerId: 'worker-1', leaseMs: 30_000 });
    expect(claim1?.turn.id).toBe(t1.turn.id);
    const claim2 = coordinator.claimNext({ workerId: 'worker-1', leaseMs: 30_000 });
    expect(claim2?.turn.id).toBe(t3.turn.id);
    expect(coordinator.claimNext({ workerId: 'worker-1', leaseMs: 30_000 })).toBeNull();

    const acked = coordinator.acknowledge({
      tenantId: 'tenant-a',
      turnId: t1.turn.id,
      fence: claim1!.turn.fence,
      status: 'completed',
      result: { ok: true },
    });
    expect(acked.acknowledged).toBe(true);
    expect(acked.turn?.status).toBe('completed');

    const claim3 = coordinator.claimNext({ workerId: 'worker-1', leaseMs: 30_000 });
    expect(claim3?.turn.id).toBe(t2.turn.id);

    expect(coordinator.get('tenant-b', t1.turn.id)).toBeNull();
    expect(coordinator.claimNext({ workerId: 'worker-2', leaseMs: 30_000, tenantId: 'tenant-b' })).toBeNull();
  });

  it('pauses, resumes and cancels queued turns, and requires the submitting principal', () => {
    const { coordinator } = turnCoordinator(memoryExecution());
    const queued = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      principal: 'user-1',
      idempotencyKey: 'k1',
      input: {},
    }).turn;

    expect(coordinator.pause('tenant-a', queued.id, 'other-user').outcome).toBe('not_allowed');
    expect(coordinator.pause('tenant-a', queued.id, 'user-1').outcome).toBe('queued');
    expect(coordinator.get('tenant-a', queued.id)?.status).toBe('paused');
    expect(coordinator.claimNext({ workerId: 'worker-1', leaseMs: 30_000 })).toBeNull();

    expect(coordinator.resume('tenant-a', queued.id, 'user-1').outcome).toBe('queued');
    expect(coordinator.get('tenant-a', queued.id)?.status).toBe('queued');

    const cancelled = coordinator.cancel('tenant-a', queued.id, 'user-1', 'user cancelled');
    expect(cancelled.outcome).toBe('queued');
    expect(coordinator.get('tenant-a', queued.id)?.status).toBe('cancelled');
    expect(coordinator.resume('tenant-a', queued.id, 'user-1').outcome).toBe('terminal');
    expect(coordinator.pause('tenant-a', queued.id, 'user-1').outcome).toBe('terminal');
  });

  it('lets user cancellation win over a later worker completion', () => {
    const { coordinator } = turnCoordinator(memoryExecution());
    const turn = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      principal: 'user-1',
      idempotencyKey: 'k1',
      input: {},
    }).turn;
    const claimed = coordinator.claimNext({ workerId: 'worker-1', leaseMs: 30_000 })!;

    const signalled = coordinator.interrupt('tenant-a', turn.id, 'user-1', 'stop now');
    expect(signalled.outcome).toBe('signalled');
    expect(coordinator.liveControl('tenant-a', turn.id)?.control).toBe('cancel');

    const acked = coordinator.acknowledge({
      tenantId: 'tenant-a',
      turnId: turn.id,
      fence: claimed.turn.fence,
      status: 'completed',
      result: { ignored: true },
    });
    expect(acked.acknowledged).toBe(true);
    expect(acked.turn?.status).toBe('cancelled');
  });

  it('recovers expired leases with fencing and exhausts bounded retries', () => {
    const { coordinator, advance } = turnCoordinator(memoryExecution(), 1);
    const turn = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      principal: 'user-1',
      idempotencyKey: 'k1',
      input: {},
    }).turn;

    const first = coordinator.claimNext({ workerId: 'worker-1', leaseMs: 1_000 })!;
    expect(first.turn.fence).toBe(1);
    expect(coordinator.heartbeat('tenant-a', turn.id, 1, 5_000)).toBe(true);

    advance(10_000);
    const reconciled = coordinator.reconcileExpired();
    expect(reconciled).toEqual([{ turnId: turn.id, tenantId: 'tenant-a', action: 'requeued' }]);
    expect(coordinator.get('tenant-a', turn.id)?.status).toBe('queued');
    expect(coordinator.heartbeat('tenant-a', turn.id, 1, 5_000)).toBe(false);

    // The old worker's fence is stale after recovery.
    const staleAck = coordinator.acknowledge({
      tenantId: 'tenant-a',
      turnId: turn.id,
      fence: 1,
      status: 'completed',
    });
    expect(staleAck.acknowledged).toBe(false);

    const second = coordinator.claimNext({ workerId: 'worker-2', leaseMs: 1_000 })!;
    expect(second.turn.fence).toBe(3);
    expect(second.turn.attempt).toBe(2);

    advance(10_000);
    const exhausted = coordinator.reconcileExpired();
    expect(exhausted).toEqual([{ turnId: turn.id, tenantId: 'tenant-a', action: 'failed' }]);
    expect(coordinator.get('tenant-a', turn.id)?.status).toBe('failed');

    const lateAck = coordinator.acknowledge({
      tenantId: 'tenant-a',
      turnId: turn.id,
      fence: second.turn.fence,
      status: 'completed',
    });
    expect(lateAck.acknowledged).toBe(false);
  });

  it('cancels a running turn during reconciliation when a cancel signal is pending', () => {
    const { coordinator, advance } = turnCoordinator(memoryExecution());
    const turn = coordinator.enqueue({
      tenantId: 'tenant-a',
      conversationId: 'conv-1',
      principal: 'user-1',
      idempotencyKey: 'k1',
      input: {},
    }).turn;
    coordinator.claimNext({ workerId: 'worker-1', leaseMs: 1_000 });
    coordinator.interrupt('tenant-a', turn.id, 'user-1', 'cancelled');

    advance(10_000);
    const outcomes = coordinator.reconcileExpired();
    expect(outcomes).toEqual([{ turnId: turn.id, tenantId: 'tenant-a', action: 'cancelled' }]);
    expect(coordinator.get('tenant-a', turn.id)?.status).toBe('cancelled');
  });
});

describe('durable recurring automations', () => {
  const base = Date.UTC(2026, 0, 5, 0, 0, 0);
  const hour = 3_600_000;

  function automationHarness(execution: ExecutionStore, start = base) {
    let current = start;
    const store = new AutomationStore({
      ...execution.durableHandle(),
      now: () => current,
    });
    return {
      store,
      advance: (ms: number) => {
        current += ms;
      },
      setNow: (value: number) => {
        current = value;
      },
    };
  }

  it('fires on the schedule grid with bounded catch-up and records missed slots', () => {
    const { store, setNow } = automationHarness(memoryExecution());
    const automation = store.createAutomation({
      tenantId: 'tenant-a',
      name: 'hourly-check',
      schedule: '@every 1h',
      objective: 'Check the system',
      missedPolicy: 'all',
      maxCatchup: 2,
    });
    expect(automation.nextScheduledAt).toBe(base + hour);

    setNow(base + 3 * hour + 30 * 60_000);
    const first = store.claimDueRuns({ workerId: 'worker-1', leaseMs: 60_000, now: base + 3 * hour + 30 * 60_000 });
    expect(first.map((run) => run.scheduledFor)).toEqual([base + hour, base + 2 * hour]);
    let updated = store.getAutomation('tenant-a', automation.id)!;
    expect(updated.nextScheduledAt).toBe(base + 3 * hour + 30 * 60_000);

    const second = store.claimDueRuns({ workerId: 'worker-1', leaseMs: 60_000, now: base + 3 * hour + 30 * 60_000 });
    expect(second.map((run) => run.scheduledFor)).toEqual([base + 3 * hour]);
    updated = store.getAutomation('tenant-a', automation.id)!;
    expect(updated.nextScheduledAt).toBe(base + 4 * hour);

    // No due slot at the same instant.
    expect(store.claimDueRuns({ workerId: 'worker-1', leaseMs: 60_000, now: base + 3 * hour + 30 * 60_000 })).toEqual([]);
  });

  it('applies skip and once missed-run policies without duplicate slots', () => {
    const execution = memoryExecution();
    const skipHarness = automationHarness(execution);
    const skipped = skipHarness.store.createAutomation({
      tenantId: 'tenant-a',
      name: 'skip-policy',
      schedule: '@every 1h',
      objective: 'Skip missed',
      missedPolicy: 'skip',
    });
    skipHarness.setNow(base + 3 * hour + 30 * 60_000);
    expect(
      skipHarness.store.claimDueRuns({ workerId: 'worker-1', leaseMs: 60_000, now: base + 3 * hour + 30 * 60_000 }),
    ).toEqual([]);
    const skippedRecord = skipHarness.store.getAutomation('tenant-a', skipped.id)!;
    expect(skippedRecord.lastSkipped).toBe(3);
    expect(skippedRecord.nextScheduledAt).toBe(base + 4 * hour);

    const onceHarness = automationHarness(execution);
    const once = onceHarness.store.createAutomation({
      tenantId: 'tenant-a',
      name: 'once-policy',
      schedule: '@every 1h',
      objective: 'Run latest missed once',
      missedPolicy: 'once',
    });
    onceHarness.setNow(base + 3 * hour + 30 * 60_000);
    const runs = onceHarness.store.claimDueRuns({ workerId: 'worker-1', leaseMs: 60_000, now: base + 3 * hour + 30 * 60_000 });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.automationId).toBe(once.id);
    expect(runs[0]!.scheduledFor).toBe(base + 3 * hour);
  });

  it('completes a one-shot automation and only claims a slot once across store instances', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-infra-automations-'));
    tempDirs.push(dir);
    const executionA = fileExecution(dir);
    const executionB = fileExecution(dir);
    const at = base + hour;
    const harnessA = automationHarness(executionA);
    const harnessB = automationHarness(executionB);

    const automation = harnessA.store.createAutomation({
      tenantId: 'tenant-a',
      name: 'one-shot',
      schedule: `@at ${new Date(at).toISOString()}`,
      objective: 'Run once in the future',
    });
    expect(harnessA.store.claimDueRuns({ workerId: 'worker-a', leaseMs: 60_000, now: base })).toEqual([]);

    const due = at + 1_000;
    harnessA.setNow(due);
    harnessB.setNow(due);
    const first = harnessA.store.claimDueRuns({ workerId: 'worker-a', leaseMs: 60_000, now: due });
    expect(first).toHaveLength(1);
    const second = harnessB.store.claimDueRuns({ workerId: 'worker-b', leaseMs: 60_000, now: due });
    expect(second).toEqual([]);

    const record = harnessB.store.getAutomation('tenant-a', automation.id)!;
    expect(record.status).toBe('completed');
    expect(record.nextScheduledAt).toBeNull();
    expect(harnessB.store.listRuns('tenant-a', { automationId: automation.id })).toHaveLength(1);

    // Another tenant sees nothing.
    expect(harnessB.store.getAutomation('tenant-b', automation.id)).toBeNull();
    expect(harnessB.store.listRuns('tenant-b')).toHaveLength(0);
  });

  it('retries expired run leases with fencing and enforces the attempt limit', () => {
    const { store, setNow } = automationHarness(memoryExecution());
    const at = base + hour;
    const automation = store.createAutomation({
      tenantId: 'tenant-a',
      name: 'retry-check',
      schedule: `@at ${new Date(at).toISOString()}`,
      objective: 'Check lease recovery',
      maxAttempts: 2,
    });
    setNow(at + 100);
    const run = store.claimDueRuns({ workerId: 'worker-1', leaseMs: 1_000, now: at + 100 })[0]!;
    expect(store.startRun('tenant-a', run.id, run.fence)).not.toBeNull();
    expect(store.completeRun({ tenantId: 'tenant-a', runId: run.id, fence: run.fence + 99, status: 'completed' })).toBeNull();

    setNow(at + 5_000);
    const reclaimed = store.reclaimExpiredRuns(at + 5_000);
    expect(reclaimed).toEqual([{ runId: run.id, action: 'retrying' }]);

    const retried = store.claimDueRuns({ workerId: 'worker-2', leaseMs: 1_000, now: at + 5_000 });
    expect(retried).toHaveLength(1);
    expect(retried[0]!.id).toBe(run.id);
    expect(retried[0]!.attempt).toBe(2);
    expect(retried[0]!.fence).toBe(run.fence + 2);

    // The expired worker cannot commit after the lease moved.
    expect(
      store.completeRun({ tenantId: 'tenant-a', runId: run.id, fence: run.fence, status: 'completed' }),
    ).toBeNull();

    setNow(at + 10_000);
    expect(store.reclaimExpiredRuns(at + 10_000)).toEqual([{ runId: run.id, action: 'failed' }]);
    const failed = store.getRun('tenant-a', run.id)!;
    expect(failed.status).toBe('failed');
    expect(store.getAutomation('tenant-a', automation.id)).not.toBeNull();
  });

  it('validates schedules, time zones, duplicate names and pause/resume/cancel lifecycle', () => {
    const { store, setNow } = automationHarness(memoryExecution());
    expect(() =>
      store.createAutomation({ tenantId: 'tenant-a', name: 'bad', schedule: 'nope', objective: 'x' }),
    ).toThrow();
    expect(() =>
      store.createAutomation({ tenantId: 'tenant-a', name: 'bad-tz', schedule: '@every 1h', objective: 'x', timeZone: 'Not/AZone' }),
    ).toThrow();
    expect(() =>
      store.createAutomation({
        tenantId: 'tenant-a',
        name: 'past',
        schedule: `@at ${new Date(base - hour).toISOString()}`,
        objective: 'x',
      }),
    ).toThrow();

    const automation = store.createAutomation({
      tenantId: 'tenant-a',
      name: 'lifecycle',
      schedule: '@every 4h',
      objective: 'Lifecycle check',
    });
    expect(() =>
      store.createAutomation({ tenantId: 'tenant-a', name: 'lifecycle', schedule: '@every 1h', objective: 'dup' }),
    ).toThrow();

    expect(store.pause('tenant-a', automation.id)?.status).toBe('paused');
    setNow(base + 10 * hour);
    expect(store.claimDueRuns({ workerId: 'worker-1', leaseMs: 60_000, now: base + 10 * hour })).toEqual([]);
    const resumed = store.resume('tenant-a', automation.id)!;
    expect(resumed.status).toBe('active');
    expect(resumed.nextScheduledAt).toBe(base + 12 * hour);
    expect(store.cancel('tenant-a', automation.id)?.status).toBe('cancelled');
    expect(store.resume('tenant-a', automation.id)).toBeNull();
  });
});
