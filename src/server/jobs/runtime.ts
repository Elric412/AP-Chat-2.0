/**
 * Background job runtime for the persistent server host.
 *
 * Everything here hangs off the execution runtime that already owns the SQLite
 * database and the host lease:
 *
 *   ExecutionStore (kernel.db, WAL) ── host lease, one writer
 *     ├─ bg_jobs / bg_attempts / bg_steps / bg_events / bg_waits   (jobs)
 *     └─ model_observations / route_decisions / …                  (passport)
 *
 * That is the architecture decision recorded in docs/adr/0003: one database, one
 * writer, adjacent tables, no second queue and no external workflow engine.
 *
 * The worker is inert until the host lease is held — including for the first few
 * seconds of boot while execution recovery runs. Claiming work this process could
 * not durably commit would be worse than idling.
 */

import { getExecutionRuntime } from '../execution/runtime';
import { BackgroundJobStore } from '../../jobs/store';
import { BackgroundJobRunner } from '../../jobs/runner';
import { JobWorker } from '../../jobs/worker';
import { ModelObservationStore } from '../../models/observation-store';
import { installObservationSink } from '../../models/instrumentation';
import { createServerJobTurnDriver } from './turn-driver';
import { runServerIntelligenceMaintenance } from './intelligence-maintenance';

function positiveEnvInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, parsed);
}

/** How often retention is swept. Long enough to be free, short enough to matter. */
const MAINTENANCE_INTERVAL_MS = 10 * 60 * 1000;

export class BackgroundJobRuntime {
  public readonly jobs: BackgroundJobStore;
  public readonly observations: ModelObservationStore;
  public readonly runner: BackgroundJobRunner;
  public readonly worker: JobWorker;
  private maintenance: ReturnType<typeof setInterval> | null = null;
  private maintenanceBusy = false;
  private started = false;

  constructor() {
    const execution = getExecutionRuntime();
    const handle = execution.store.durableHandle();

    this.jobs = new BackgroundJobStore({ db: handle.db, tx: handle.tx });
    this.observations = new ModelObservationStore({ db: handle.db, tx: handle.tx });
    // One sink, installed once: every instrumented provider path records here.
    installObservationSink(this.observations);

    const leaseMs = positiveEnvInt('AP_JOB_LEASE_MS', 60_000, 5_000);
    this.runner = new BackgroundJobRunner({ jobs: this.jobs, leaseMs });
    this.worker = new JobWorker({
      jobs: this.jobs,
      runner: this.runner,
      driver: createServerJobTurnDriver({ jobs: this.jobs, observations: this.observations }),
      concurrency: positiveEnvInt('AP_JOB_CONCURRENCY', 2, 1),
      maxActivePerUser: positiveEnvInt('AP_JOB_MAX_PER_USER', 2, 1),
      leaseMs,
      tickMs: positiveEnvInt('AP_JOB_TICK_MS', 2_000, 250),
      ownsHostLease: () => {
        const host = execution.store.getHost();
        return Boolean(host && host.owner === execution.hostId && host.expiresAt > Date.now());
      },
      hostFence: () => execution.store.getHost()?.fence ?? 0,
      onNotice: (message, detail) => {
        if (detail === undefined) console.warn(`[Jobs] ${message}`);
        else console.warn(`[Jobs] ${message}`, detail);
      },
    });
  }

  /** Start claiming work. No-op when disabled or when jobs are switched off. */
  public start(): void {
    if (this.started) return;
    this.started = true;
    if (process.env.AP_BACKGROUND_JOBS === 'off') {
      console.log('[Jobs] Background jobs are disabled (AP_BACKGROUND_JOBS=off).');
      return;
    }
    this.worker.start();
    this.maintenance = setInterval(() => {
      try {
        this.jobs.pruneExpired(Date.now());
      } catch (error) {
        console.warn('[Jobs] retention sweep failed:', error);
      }
      void this.runIntelligenceMaintenance();
    }, MAINTENANCE_INTERVAL_MS);
    this.maintenance.unref?.();
    void this.runIntelligenceMaintenance();
  }

  /**
   * One bounded RSI maintenance pass on the existing interval. A busy flag
   * prevents overlapping passes if a slow tick exceeds the interval.
   */
  private async runIntelligenceMaintenance(): Promise<void> {
    if (this.maintenanceBusy) return;
    this.maintenanceBusy = true;
    try {
      await runServerIntelligenceMaintenance({ workerId: `jobs:${process.pid}` });
    } catch (error) {
      console.warn('[Jobs] intelligence maintenance failed:', error);
    } finally {
      this.maintenanceBusy = false;
    }
  }

  /** Stop claiming, abort in-flight attempts, and leave every state recoverable. */
  public async close(): Promise<void> {
    if (this.maintenance) {
      clearInterval(this.maintenance);
      this.maintenance = null;
    }
    await this.worker.stop();
    this.started = false;
  }
}

let runtime: BackgroundJobRuntime | null = null;

/**
 * The process-wide job runtime.
 *
 * Resolved lazily so importing a route module does not open SQLite.
 */
export function getBackgroundJobRuntime(): BackgroundJobRuntime {
  if (!runtime) runtime = new BackgroundJobRuntime();
  return runtime;
}

/** Test hook: drop the singleton so a fresh one is built against a new database. */
export function resetBackgroundJobRuntime(): void {
  runtime = null;
}
