/**
 * Per-credential provider governor (AIMD).
 *
 * Eight swarm agents and a research worker pool all spend the same provider
 * quota. When they all retry at once, a per-minute limit turns into a cascade:
 * every call 429s, the shared circuit opens, and the whole run fails although
 * no single call was wrong. Congestion control adapts instead: halve the
 * in-flight allowance on a rate limit, grow it again after a streak of
 * successes. The breaker is keyed per credential, not per provider.
 */

export type Release = () => void;

export class ProviderGovernor {
  private limit: number;
  private inFlight = 0;
  private successStreak = 0;
  private waiters: Array<() => void> = [];
  private blockedUntil = 0;

  constructor(private readonly opts: {
    initial: number;
    max: number;
    min?: number;
    now?: () => number;
    /** Injectable so a test of the Retry-After pause needs neither a real wait nor fake timers. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  }) {
    this.limit = Math.max(opts.min ?? 1, Math.min(opts.max, opts.initial));
  }

  public get concurrency(): number {
    return this.limit;
  }

  public get active(): number {
    return this.inFlight;
  }

  public async acquire(signal: AbortSignal): Promise<Release> {
    for (;;) {
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const now = this.opts.now?.() ?? Date.now();
      const wait = this.blockedUntil - now;
      if (wait > 0) {
        await (this.opts.sleep ?? sleep)(Math.min(wait, 5_000), signal);
        continue;
      }
      if (this.inFlight < this.limit) {
        this.inFlight += 1;
        return () => this.release();
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.waiters = this.waiters.filter((waiter) => waiter !== wake);
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const wake = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(wake);
      });
    }
  }

  /**
   * How long this credential is paused by a provider Retry-After, in ms.
   *
   * Exposed so routing eligibility can see the same circuit state the request
   * path obeys, instead of the router keeping a second breaker.
   */
  public blockedForMs(now?: number): number {
    return Math.max(0, this.blockedUntil - (now ?? this.opts.now?.() ?? Date.now()));
  }

  /** Multiplicative decrease, honouring Retry-After as a pause. */
  public onRateLimited(retryAfterMs?: number): void {
    this.limit = Math.max(this.opts.min ?? 1, Math.floor(this.limit / 2));
    this.successStreak = 0;
    if (retryAfterMs && retryAfterMs > 0) {
      this.blockedUntil = (this.opts.now?.() ?? Date.now()) + retryAfterMs;
    }
  }

  /** Additive increase once a limit's worth of consecutive calls succeeded. */
  public onSuccess(): void {
    this.successStreak += 1;
    if (this.successStreak >= Math.max(4, this.limit * 4) && this.limit < this.opts.max) {
      this.limit += 1;
      this.successStreak = 0;
    }
  }

  private release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.waiters.shift()?.();
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const governors = new Map<string, ProviderGovernor>();

/**
 * Scope is provider + credential fingerprint on the server, and simply
 * `provider:local` in the browser. Hash the key so it never sits in a Map key
 * (or a log line) in plaintext.
 */
export function credentialScope(providerId: string, apiKey: string): string {
  if (!apiKey) return `${providerId}:anon`;
  // FNV-1a: synchronous, dependency-free, and only used for bucketing.
  let hash = 0x811c9dc5;
  for (let i = 0; i < apiKey.length; i++) {
    hash ^= apiKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${providerId}:${hash.toString(16).padStart(8, '0')}`;
}

export function governorFor(scope: string): ProviderGovernor {
  let governor = governors.get(scope);
  if (!governor) {
    const initial = Number.parseInt(process.env.PROVIDER_GOVERNOR_INITIAL ?? '', 10);
    const max = Number.parseInt(process.env.PROVIDER_GOVERNOR_MAX ?? '', 10);
    governor = new ProviderGovernor({
      initial: Number.isFinite(initial) && initial > 0 ? initial : 6,
      max: Number.isFinite(max) && max > 0 ? max : 12,
    });
    governors.set(scope, governor);
  }
  return governor;
}

/** Test hook: forget every governor. */
export function resetGovernors(): void {
  governors.clear();
}
