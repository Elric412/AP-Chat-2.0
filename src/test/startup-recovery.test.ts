/**
 * Startup recovery against a stale host lease.
 *
 * A process that died without releasing the execution-host lease used to leave
 * startup recovery permanently failed: one attempt at boot, then nothing. These
 * tests pin the retry contract — keep trying while the lease is the blocker,
 * stop for any other failure, and never keep a closing process alive.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StartupRecovery,
  isLeaseConflict,
  startupRecoveryRetryMs,
} from '../server/execution/startup-recovery';

afterEach(() => {
  vi.useRealTimers();
});

describe('startup recovery retry', () => {
  it('retries a held lease and pumps once the host is claimed', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    let pumps = 0;
    const recovery = new StartupRecovery(
      async () => {
        attempts += 1;
        return attempts < 3
          ? { recovered: false, problem: 'execution host is owned by execution-host-999' }
          : { recovered: true };
      },
      30_000,
      async () => {
        pumps += 1;
      },
    );

    const first = await recovery.run();
    expect(first.recovered).toBe(false);
    expect(attempts).toBe(1);
    expect(pumps).toBe(0);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(attempts).toBe(2);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(attempts).toBe(3);
    expect(pumps).toBe(1);

    // A recovered host schedules nothing further.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts).toBe(3);
    recovery.stop();
  });

  it('does not retry a non-lease failure', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const problems: Array<string | undefined> = [];
    const recovery = new StartupRecovery(
      async () => {
        attempts += 1;
        return { recovered: false, problem: 'database integrity check failed' };
      },
      30_000,
      async () => undefined,
      (problem) => problems.push(problem),
    );

    await recovery.run();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(attempts).toBe(1);
    expect(problems).toEqual(['database integrity check failed']);
    recovery.stop();
  });

  it('cancels a pending retry when the process closes', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const recovery = new StartupRecovery(
      async () => {
        attempts += 1;
        return { recovered: false, problem: 'execution host is owned by another-host' };
      },
      5_000,
    );

    await recovery.run();
    recovery.stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(attempts).toBe(1);
  });

  it('recognises only the lease conflict as retryable', () => {
    expect(isLeaseConflict('execution host is owned by execution-host-1')).toBe(true);
    expect(isLeaseConflict('database integrity check failed')).toBe(false);
    expect(isLeaseConflict(undefined)).toBe(false);
  });

  it('parses the retry interval defensively', () => {
    expect(startupRecoveryRetryMs({} as NodeJS.ProcessEnv)).toBe(30_000);
    expect(startupRecoveryRetryMs({ AP_RECOVERY_RETRY_MS: '0' } as NodeJS.ProcessEnv)).toBe(0);
    expect(startupRecoveryRetryMs({ AP_RECOVERY_RETRY_MS: '250' } as NodeJS.ProcessEnv)).toBe(30_000);
    expect(startupRecoveryRetryMs({ AP_RECOVERY_RETRY_MS: '60000' } as NodeJS.ProcessEnv)).toBe(60_000);
  });
});
