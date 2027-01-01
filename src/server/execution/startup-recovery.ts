/**
 * Startup recovery against a stale host lease.
 *
 * The execution kernel's host lease is deliberate: one process owns the SQLite
 * database, and a second writer is refused. The cost showed up on restart after
 * an unclean shutdown — the dead process's `host_leases` row survived, so boot
 * logged `startup recovery incomplete: execution host is owned by …` once and
 * never tried again. The process then served traffic while no run was ever
 * recovered, until the next restart.
 *
 * `claimHost` already treats an expired lease as claimable, so the only missing
 * piece is a retry. This controller makes the first attempt immediately (boot
 * must not block on a lease that can be minutes away) and retries on a bounded
 * interval until the lease expires, the process stops, or the failure is not a
 * lease conflict.
 */

export interface RecoveryAttemptResult {
  recovered: boolean;
  problem?: string;
}

/** Is this failure the one a later attempt can fix? */
export function isLeaseConflict(problem: string | undefined): boolean {
  return Boolean(problem && /execution host is owned by/.test(problem));
}

/** AP_RECOVERY_RETRY_MS: 0 disables retries; anything below 1s is clamped. */
export function startupRecoveryRetryMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.AP_RECOVERY_RETRY_MS;
  // Unset is not the same as "0": `Number('')` is 0, which would silently
  // disable the retry this module exists to provide.
  if (configured === undefined || configured.trim() === '') return 30_000;
  const raw = Number(configured);
  if (Number.isFinite(raw) && raw === 0) return 0;
  if (!Number.isFinite(raw) || raw < 1_000) return 30_000;
  return Math.round(raw);
}

export class StartupRecovery {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly attempt: () => Promise<RecoveryAttemptResult>,
    private readonly retryMs: number,
    /** Runs once the host lease is held (pump recovered work). */
    private readonly onRecovered: () => Promise<void> = async () => undefined,
    /** Reports a terminal failure — a lease conflict is not terminal. */
    private readonly onGiveUp: (problem: string | undefined) => void = () => undefined,
  ) {}

  private runPromise: Promise<RecoveryAttemptResult> | null = null;

  async run(): Promise<RecoveryAttemptResult> {
    if (this.runPromise) return this.runPromise;
    this.runPromise = this.runOnce().finally(() => {
      this.runPromise = null;
    });
    return this.runPromise;
  }

  private async runOnce(): Promise<RecoveryAttemptResult> {
    const result = await this.attempt();
    if (result.recovered) {
      await this.onRecovered();
      return result;
    }
    if (this.stopped || this.retryMs <= 0 || !isLeaseConflict(result.problem)) {
      this.onGiveUp(result.problem);
      return result;
    }
    this.schedule();
    return result;
  }

  private schedule(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run().catch((error: unknown) => this.onGiveUp(error instanceof Error ? error.message : String(error)));
    }, this.retryMs);
    // A pending retry must never keep a shutting-down process alive.
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
