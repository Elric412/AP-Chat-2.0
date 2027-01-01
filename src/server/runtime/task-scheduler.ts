import { durableStore } from '../storage/durable-store';
import { ServerExecutionWorker } from './worker';
import { runManager } from './run-manager';
import {
  MAX_RUN_RECOVERY_ATTEMPTS,
  RUN_LEASE_GRACE_MS,
  RUN_LEASE_MS,
} from './run-state-machine';

const POLL_INTERVAL_MS = 500;
/** Leases last 30s, so a scan every 5s is prompt without scanning on each poll. */
const REAP_INTERVAL_MS = 5_000;

export class TaskScheduler {
  private workers: ServerExecutionWorker[] = [];
  private pollInterval: NodeJS.Timeout | null = null;
  private wakeScheduled = false;
  private isProcessing = false;
  private activeCount = 0;
  private maxConcurrency = 4;
  /** runId → the execution currently running for it, so shutdown can wait. */
  private inFlight = new Map<string, Promise<void>>();
  private stopping = false;
  private lastReapAt = 0;

  constructor(maxConcurrency = 4) {
    this.maxConcurrency = maxConcurrency;
    for (let i = 0; i < maxConcurrency; i++) {
      this.workers.push(new ServerExecutionWorker());
    }
  }

  public start(): void {
    this.stopping = false;

    // 1. Startup reconciliation: check for stale leases immediately.
    this.reapExpiredLeases();
    this.lastReapAt = Date.now();

    // 2. Wake immediately whenever a run is created or resumed
    runManager.setWakeHandler(() => this.wake());

    // 3. Fallback poll loop: also reaps leases that expire after startup.
    if (!this.pollInterval) {
      this.pollInterval = setInterval(() => {
        void this.tick();
      }, POLL_INTERVAL_MS);
    }

    this.wake();
  }

  public stop(): void {
    this.stopping = true;
    runManager.setWakeHandler(null);
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  /**
   * Stop dispatching, abort every run this process owns, and wait (bounded) for
   * the workers to record their terminal state.
   */
  public async shutdown(timeoutMs = 5_000): Promise<void> {
    this.stop();
    runManager.abortActiveRuns('Server shutting down before the run completed');
    if (this.inFlight.size === 0) return;

    const settled = Promise.allSettled([...this.inFlight.values()]);
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Schedule an immediate tick on the next turn of the event loop, coalescing
   * burst wakes into a single pass.
   */
  public wake(): void {
    if (this.stopping || this.wakeScheduled) return;
    this.wakeScheduled = true;
    setImmediate(() => {
      this.wakeScheduled = false;
      void this.tick();
    });
  }

  /**
   * A worker that stops heartbeating cannot hold a run forever. Requeue it for
   * another worker; after a bounded number of recoveries, fail it so the run
   * reaches a terminal state and every SSE subscriber is released.
   *
   * Startup used to be the only reconciliation, so a crash within the lease
   * window left a run `running` with nothing ever looking at it again.
   */
  private reapExpiredLeases(now = Date.now()): void {
    const running = durableStore.listRuns({ status: 'running' });
    for (const run of running) {
      const leaseDeadline = run.leaseExpiresAt ?? run.updatedAt + RUN_LEASE_MS;
      if (leaseDeadline + RUN_LEASE_GRACE_MS > now) continue;

      const attempts = (run.recoveryAttempts ?? 0) + 1;
      if (attempts > MAX_RUN_RECOVERY_ATTEMPTS) {
        const error = 'Run worker stopped responding; recovery attempts exhausted.';
        console.warn(`[TaskScheduler] Failing unrecoverable run ${run.id} after ${attempts - 1} recovery attempts`);
        durableStore.updateRun(run.id, {
          status: 'failed',
          error,
          finishedAt: now,
          workerId: null,
          leaseExpiresAt: null,
        });
        runManager.appendEvent(run.id, 'run_failed', { runId: run.id, error, finishedAt: now });
        continue;
      }

      console.warn(`[TaskScheduler] Reclaiming stale run ${run.id} (lease expired, attempt ${attempts})`);
      durableStore.updateRun(run.id, {
        status: 'queued',
        workerId: null,
        leaseExpiresAt: null,
        recoveryAttempts: attempts,
      });
      runManager.appendEvent(run.id, 'run_progress', {
        runId: run.id,
        status: 'recovering',
        progress: 0,
        message: `Worker lease expired; requeueing (attempt ${attempts}/${MAX_RUN_RECOVERY_ATTEMPTS}).`,
      } as unknown as Record<string, unknown>);
    }
  }

  public async tick(): Promise<void> {
    if (this.stopping || this.isProcessing) return;
    this.isProcessing = true;

    try {
      const now = Date.now();
      if (now - this.lastReapAt >= REAP_INTERVAL_MS) {
        this.lastReapAt = now;
        this.reapExpiredLeases(now);
      }

      const freeSlots = this.maxConcurrency - this.activeCount;
      if (freeSlots <= 0) return;

      const queuedRuns = durableStore.listRuns({ status: 'queued' }).slice(0, freeSlots);
      if (queuedRuns.length === 0) return;

      for (const run of queuedRuns) {
        if (this.stopping) break;
        const latest = durableStore.getRun(run.id);
        if (!latest || latest.status !== 'queued') continue;
        const worker = this.workers.find((w) => !w.isBusy());
        if (!worker) break;
        durableStore.updateRun(run.id, {
          status: 'running',
          workerId: worker.workerId,
          startedAt: Date.now(),
          leaseExpiresAt: Date.now() + RUN_LEASE_MS,
        });
        this.activeCount += 1;
        // Fire asynchronously in background, releasing the slot when finished.
        const execution = worker
          .executeRun(latest)
          .catch((err) => {
            console.error('[TaskScheduler] Background run execution error:', err);
          })
          .finally(() => {
            this.activeCount = Math.max(0, this.activeCount - 1);
            this.inFlight.delete(run.id);
            this.wake();
          });
        this.inFlight.set(run.id, execution);
      }
    } finally {
      this.isProcessing = false;
    }
  }
}

export const taskScheduler = new TaskScheduler();
