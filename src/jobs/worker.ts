/**
 * Background job worker.
 *
 * Extends the existing execution-host design rather than replacing it: this
 * process must already own the kernel's host lease (one SQLite writer, one
 * authority), and it refuses to claim work without it. That is the invariant
 * that makes the atomic claim in `BackgroundJobStore.claimNextJob` sufficient —
 * a second process cannot be a second writer.
 *
 * Responsibilities:
 * - claim claimable jobs atomically, within a process concurrency cap and a
 *   per-user fairness cap;
 * - renew each running attempt's lease while work is in flight;
 * - abort a running attempt when the user cancels it from another tab;
 * - reclaim attempts whose worker died, without duplicating committed steps;
 * - shut down gracefully, leaving every attempt in a recoverable state.
 */

import type { BackgroundJob, JobAttempt } from './types';
import { JobCancelled } from './types';
import type { BackgroundJobStore } from './store';
import type { BackgroundJobRunner, JobTurnDriver } from './runner';

export interface JobWorkerDeps {
  jobs: BackgroundJobStore;
  runner: BackgroundJobRunner;
  driver: JobTurnDriver;
  workerId?: string;
  concurrency?: number;
  maxActivePerUser?: number;
  leaseMs?: number;
  tickMs?: number;
  now?: () => number;
  /**
   * Single-writer guard. When the host lease is not held, this worker does
   * nothing: claiming work it cannot durably commit would be worse than idle.
   */
  ownsHostLease: () => boolean;
  /** Fence token the host lease handed this process. */
  hostFence: () => number;
  onNotice?: (message: string, detail?: unknown) => void;
}

interface ActiveRun {
  jobId: string;
  attemptId: string;
  fence: number;
  controller: AbortController;
  promise: Promise<void>;
}

/** Renew at a third of the lease so two missed ticks still leave room. */
function heartbeatIntervalMs(leaseMs: number): number {
  return Math.max(1_000, Math.floor(leaseMs / 3));
}

export class JobWorker {
  private readonly jobs: BackgroundJobStore;
  private readonly runner: BackgroundJobRunner;
  private readonly driver: JobTurnDriver;
  private readonly workerId: string;
  private readonly concurrency: number;
  private readonly maxActivePerUser: number;
  private readonly leaseMs: number;
  private readonly tickMs: number;
  private readonly now: () => number;
  private readonly ownsHostLease: () => boolean;
  private readonly hostFence: () => number;
  private readonly onNotice: (message: string, detail?: unknown) => void;

  private readonly active = new Map<string, ActiveRun>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private ticking = false;

  constructor(deps: JobWorkerDeps) {
    this.jobs = deps.jobs;
    this.runner = deps.runner;
    this.driver = deps.driver;
    this.workerId = deps.workerId ?? `job-worker-${process.pid}`;
    this.concurrency = Math.max(1, deps.concurrency ?? 2);
    this.maxActivePerUser = Math.max(1, deps.maxActivePerUser ?? 2);
    this.leaseMs = Math.max(5_000, deps.leaseMs ?? 60_000);
    this.tickMs = Math.max(250, deps.tickMs ?? 2_000);
    this.now = deps.now ?? (() => Date.now());
    this.ownsHostLease = deps.ownsHostLease;
    this.hostFence = deps.hostFence;
    this.onNotice = deps.onNotice ?? ((message) => console.warn(`[Jobs] ${message}`));
  }

  public get activeCount(): number {
    return this.active.size;
  }

  public start(): void {
    if (this.tickTimer) return;
    this.stopping = false;
    this.tickTimer = setInterval(() => {
      void this.tick().catch((error: unknown) => this.onNotice('tick failed', error));
    }, this.tickMs);
    this.tickTimer.unref?.();
    this.heartbeatTimer = setInterval(() => this.heartbeat(), heartbeatIntervalMs(this.leaseMs));
    this.heartbeatTimer.unref?.();
  }

  public async stop(timeoutMs = 8_000): Promise<void> {
    this.stopping = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    // Abort in-flight provider and tool calls so shutdown does not wait on a
    // stalled stream. Each attempt hands back its committed progress.
    for (const run of this.active.values()) {
      run.controller.abort(new JobCancelled('Worker is shutting down; the job will resume on restart.'));
    }
    const pending = [...this.active.values()].map((run) => run.promise);
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  /**
   * One scheduling pass. Exposed so tests can drive the worker deterministically
   * instead of waiting on timers.
   */
  public async tick(): Promise<void> {
    if (this.stopping || this.ticking) return;
    if (!this.ownsHostLease()) return;
    this.ticking = true;
    try {
      // Recovery comes before new work: an attempt whose worker vanished must be
      // released before its job can be claimed again.
      const reclaimed = this.jobs.reclaimExpiredAttempts(this.now());
      for (const entry of reclaimed) {
        this.jobs.appendEvent(entry.jobId, 'attempt_reclaimed', {
          attemptId: entry.attemptId,
          recoveryCount: entry.recoveryCount,
        });
      }
      const expired = this.jobs.expireWaits(this.now());
      for (const jobId of expired) {
        this.jobs.appendEvent(jobId, 'approval_resolved', { resolution: 'expired' });
      }

      while (this.active.size < this.concurrency && !this.stopping) {
        const job = this.jobs.claimNextJob({ now: this.now(), maxActivePerUser: this.maxActivePerUser });
        if (!job) break;
        this.launch(job, this.hostFence());
      }
    } finally {
      this.ticking = false;
    }
  }

  private launch(job: BackgroundJob, fence: number): void {
    const controller = new AbortController();
    const run: ActiveRun = {
      jobId: job.id,
      attemptId: '',
      fence,
      controller,
      promise: Promise.resolve(),
    };
    run.promise = (async () => {
      try {
        const result = await this.runner.runAttempt(job, {
          driver: this.driver,
          workerId: this.workerId,
          fence,
          signal: controller.signal,
          emit: (type, payload) => {
            this.jobs.appendEvent(job.id, type, payload);
          },
        });
        run.attemptId = result.attemptId;
        if (result.status === 'failed') {
          this.onNotice(`job ${job.id} failed`, result.detail);
        }
      } catch (error) {
        this.onNotice(`job ${job.id} attempt threw`, error);
        // The runner converts its own failures; reaching here means the store or
        // the driver threw outside the attempt lifecycle. Leave the job
        // recoverable rather than wedged in `running` with no lease.
        const fresh = this.jobs.getJobById(job.id);
        if (fresh && (fresh.status === 'running' || fresh.status === 'planning')) {
          const attempt = fresh.currentAttemptId ? this.jobs.getAttempt(fresh.currentAttemptId) : null;
          if (attempt) {
            this.jobs.updateAttempt(
              attempt.id,
              { status: 'unknown_outcome', finishedAt: this.now(), leaseExpiresAt: null },
              { fence: attempt.fence },
            );
          }
          this.jobs.updateJob(job.id, { status: 'retrying', errorCode: 'WORKER_ERROR' });
        }
      } finally {
        this.active.delete(run.attemptId || job.id);
      }
    })();
    this.active.set(run.attemptId || job.id, run);
  }

  /**
   * Renew leases, and propagate a cancel that was issued somewhere else.
   *
   * A failed renewal means this process no longer owns the attempt: the only
   * correct response is to stop calling the provider, not to keep writing.
   */
  private heartbeat(): void {
    for (const run of [...this.active.values()]) {
      if (run.controller.signal.aborted) continue;
      const fresh = this.jobs.getJobById(run.jobId);
      if (!fresh || fresh.status === 'cancelled') {
        run.controller.abort(new JobCancelled('The job was cancelled.'));
        continue;
      }
      if (fresh.status === 'paused') {
        run.controller.abort(new JobCancelled('The job was paused.'));
        continue;
      }
      if (!run.attemptId) continue;
      const extended = this.jobs.heartbeatAttempt(run.attemptId, run.fence, this.now() + this.leaseMs);
      if (!extended) {
        run.controller.abort(new JobCancelled('This worker lost its lease; the attempt was reclaimed.'));
      }
    }
  }

  /** Wait for every in-flight attempt to reach a durable stopping point. */
  public async drain(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map((run) => run.promise));
  }

  /** Test/introspection helper: the attempts this process is currently running. */
  public activeAttempts(): Array<{ jobId: string; attemptId: string }> {
    return [...this.active.values()].map((run) => ({ jobId: run.jobId, attemptId: run.attemptId }));
  }
}

/** Convenience: the attempt a job's current run belongs to. */
export function currentAttemptOf(jobs: BackgroundJobStore, job: BackgroundJob): JobAttempt | null {
  return job.currentAttemptId ? jobs.getAttempt(job.currentAttemptId) : null;
}
