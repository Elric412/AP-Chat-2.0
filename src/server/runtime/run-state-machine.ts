import type { DurableRun, RunStatus } from '../types';

/** How long a worker's claim stays valid without a heartbeat. */
export const RUN_LEASE_MS = 30_000;
/** Extra slack before a reaper takes a lease away from a stalled worker. */
export const RUN_LEASE_GRACE_MS = 10_000;
/** Requeues allowed before an unrecoverable run is failed instead of retried. */
export const MAX_RUN_RECOVERY_ATTEMPTS = 3;

export const TERMINAL_DURABLE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export const VALID_DURABLE_RUN_TRANSITIONS: Record<
  RunStatus,
  readonly RunStatus[]
> = {
  queued: ['running', 'cancelled', 'failed'],
  running: ['paused', 'completed', 'failed', 'cancelled'],
  paused: ['queued', 'running', 'cancelled', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
};

export function canTransitionDurableRun(
  from: RunStatus,
  to: RunStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_DURABLE_RUN_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function canTransitionDurableRunRecord(
  record: Pick<DurableRun, 'status' | 'paused' | 'cancellationRequested'> | null | undefined,
  to: RunStatus,
): boolean {
  if (!record) return false;
  if (!canTransitionDurableRun(record.status, to)) {
    return false;
  }
  if (record.cancellationRequested && to !== 'cancelled') {
    return false;
  }
  if (record.paused && to === 'completed') {
    return false;
  }
  return true;
}
