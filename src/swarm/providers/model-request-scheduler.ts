/**
 * Shared provider request scheduler.
 *
 * Every swarm LLM call (planner, worker, verifier, finalizer) passes through
 * one scheduler per credential/provider scope. Workers cannot starve critical
 * stages: ordinary calls leave one concurrency slot free for planning,
 * verification, recovery, and finalization. Rate limits are shared state, so
 * a Retry-After pauses the whole domain instead of letting each agent retry
 * independently into the same wall.
 */
import type { ProviderId } from '../../types/models';
import type { RequestPriority } from '../../types/swarm/reliability';
import type { ProviderCallTrace } from '../../types/swarm/reliability';

export const PRIORITY_RANK: Record<RequestPriority, number> = {
  finalization: 50,
  verification: 40,
  planning: 30,
  recovery: 20,
  worker: 10,
};

export interface SchedulerOptions {
  maxConcurrent: number;
  reservedCriticalSlots: number;
  maxQueue: number;
  defaultCooldownMs: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface AcquireOptions {
  priority: RequestPriority;
  signal?: AbortSignal;
  provider: ProviderId;
  model: string;
  scope: string;
}

export interface Lease {
  release: () => void;
  queueWaitMs: number;
  startedAt: number;
}

interface Waiter {
  priority: RequestPriority;
  rank: number;
  seq: number;
  provider: ProviderId;
  model: string;
  scope: string;
  signal?: AbortSignal;
  resolve: (lease: Lease) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export class SchedulerBackpressureError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'SchedulerBackpressureError';
  }
}

export class ModelRequestScheduler {
  private active = 0;
  private activeWorkers = 0;
  private readonly waiters: Waiter[] = [];
  private seq = 0;
  private readonly blockedUntil = new Map<string, number>();
  private readonly modelBlockedUntil = new Map<string, number>();
  private readonly failureCounts = new Map<string, number>();
  private readonly recentSuccess = new Map<string, number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private maxConcurrent: number;
  private readonly options: SchedulerOptions;

  constructor(options: Partial<SchedulerOptions> = {}) {
    this.options = {
      maxConcurrent: Math.max(1, options.maxConcurrent ?? 4),
      reservedCriticalSlots: Math.max(0, options.reservedCriticalSlots ?? 1),
      maxQueue: Math.max(1, options.maxQueue ?? 128),
      defaultCooldownMs: Math.max(0, options.defaultCooldownMs ?? 5_000),
      now: options.now,
      sleep: options.sleep,
    };
    this.maxConcurrent = this.options.maxConcurrent;
  }

  get activeCount(): number { return this.active; }
  get queueDepth(): number { return this.waiters.length; }
  get limit(): number { return this.maxConcurrent; }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private domainKey(scope: string, provider: ProviderId): string {
    return `${scope}|${provider}`;
  }

  private modelKey(scope: string, provider: ProviderId, model: string): string {
    return `${scope}|${provider}|${model}`;
  }

  isModelBlocked(scope: string, provider: ProviderId, model: string): boolean {
    return this.blockedForMs(scope, provider, model) > 0;
  }

  blockedForMs(scope: string, provider: ProviderId, model: string): number {
    const now = this.now();
    return Math.max(
      0,
      (this.blockedUntil.get(this.domainKey(scope, provider)) ?? 0) - now,
      (this.modelBlockedUntil.get(this.modelKey(scope, provider, model)) ?? 0) - now,
    );
  }

  health(scope: string, provider: ProviderId, model: string): { failures: number; blockedMs: number } {
    return {
      failures: this.failureCounts.get(this.modelKey(scope, provider, model)) ?? 0,
      blockedMs: this.blockedForMs(scope, provider, model),
    };
  }

  /**
   * Ordinary calls cannot consume the last reserved slot. Critical stages can
   * use the full shared capacity. A single-slot scheduler reserves nothing:
   * pretending a reserved slot is possible with no capacity would deadlock.
   */
  private workerLimit(): number {
    if (this.maxConcurrent <= 1) return this.maxConcurrent;
    return Math.max(1, this.maxConcurrent - Math.min(this.options.reservedCriticalSlots, this.maxConcurrent - 1));
  }

  /** Total capacity always bounds the scheduler; ordinary workers cannot consume reserved capacity. */
  private canStart(priority: RequestPriority): boolean {
    if (this.active >= this.maxConcurrent) return false;
    if (priority === 'worker') return this.activeWorkers < this.workerLimit();
    return true;
  }

  async acquire(options: AcquireOptions): Promise<Lease> {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const requestedAt = nowMs();
    // A blocked domain waits outside the concurrency queue so it never blocks
    // other models; waitForUnblock wakes when the cooldown expires.
    const initialWait = this.blockedForMs(options.scope, options.provider, options.model);
    if (initialWait > 0) {
      await this.sleep(Math.min(initialWait, 1_000), options.signal);
      return this.acquire(options);
    }
    const criticalWaiting = this.waiters.some((w) => w.priority !== 'worker');
    if (this.canStart(options.priority) && !(options.priority === 'worker' && criticalWaiting)) {
      this.active += 1;
      if (options.priority === 'worker') this.activeWorkers += 1;
      return this.makeLease(requestedAt, options.priority);
    }
    if (this.waiters.length >= this.options.maxQueue) {
      throw new SchedulerBackpressureError(
        `Provider request queue is full (${this.waiters.length}/${this.options.maxQueue}) for ${options.provider}.`,
      );
    }
    return new Promise<Lease>((resolve, reject) => {
      const waiter: Waiter = {
        priority: options.priority,
        rank: PRIORITY_RANK[options.priority],
        seq: this.seq++,
        provider: options.provider,
        model: options.model,
        scope: options.scope,
        signal: options.signal,
        resolve,
        reject,
        cleanup: () => {},
      };
      if (options.signal) {
        const signal = options.signal;
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.waiters.push(waiter);
      this.sortWaiters();
    });
  }

  private sortWaiters(): void {
    this.waiters.sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      return a.seq - b.seq;
    });
  }

  private makeLease(requestedAt: number, priority: RequestPriority): Lease {
    const startedAt = nowMs();
    let released = false;
    return {
      queueWaitMs: Math.max(0, startedAt - requestedAt),
      startedAt,
      release: () => {
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);
        if (priority === 'worker') this.activeWorkers = Math.max(0, this.activeWorkers - 1);
        this.dispatch();
      },
    };
  }

  private dispatch(): void {
    if (this.waiters.length === 0) return;
    for (let i = 0; i < this.waiters.length; i++) {
      const waiter = this.waiters[i]!;
      if (this.blockedForMs(waiter.scope, waiter.provider, waiter.model) > 0) continue;
      if (!this.canStart(waiter.priority)) break;
      this.active += 1;
      if (waiter.priority === 'worker') this.activeWorkers += 1;
      const lease = this.makeLease(nowMs(), waiter.priority);
      this.waiters.splice(i, 1);
      waiter.cleanup();
      waiter.resolve(lease);
      i -= 1;
    }
  }

  /** Record a retryable failure and pause the shared domain/model. */
  recordFailure(args: {
    scope: string;
    provider: ProviderId;
    model: string;
    retryAfterMs?: number;
    failureKind?: string;
    retryable?: boolean;
  }): number {
    const key = this.modelKey(args.scope, args.provider, args.model);
    const failures = (this.failureCounts.get(key) ?? 0) + 1;
    this.failureCounts.set(key, failures);
    this.recentSuccess.delete(key);
    if (args.retryable === false) return 0;

    const delay = Math.max(0, args.retryAfterMs ?? Math.min(30_000, this.options.defaultCooldownMs * 2 ** Math.min(3, failures - 1)));
    if (delay <= 0) return 0;
    const until = this.now() + delay;
    const domain = this.domainKey(args.scope, args.provider);
    const domainWide = args.failureKind === 'account_rate_limit' || args.failureKind === 'transient_server';
    const modelScoped = args.failureKind === 'free_tier_rate_limit'
      || args.failureKind === 'upstream_capacity'
      || args.failureKind === 'model_unavailable';
    if (domainWide) {
      this.blockedUntil.set(domain, Math.max(this.blockedUntil.get(domain) ?? 0, until));
    } else if (modelScoped) {
      this.modelBlockedUntil.set(key, Math.max(this.modelBlockedUntil.get(key) ?? 0, until));
    }
    if (args.failureKind?.includes('rate_limit') || args.failureKind === 'upstream_capacity') {
      this.maxConcurrent = Math.max(1, Math.floor(this.maxConcurrent / 2));
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.dispatch();
    }, Math.min(delay + 10, 60_000));
    timer.unref?.();
    this.timers.add(timer);
    return until;
  }

  recordSuccess(args: { scope: string; provider: ProviderId; model: string }): void {
    const key = this.modelKey(args.scope, args.provider, args.model);
    const streak = (this.recentSuccess.get(key) ?? 0) + 1;
    this.recentSuccess.set(key, streak);
    this.failureCounts.set(key, 0);
    if (streak >= Math.max(4, this.maxConcurrent * 4) && this.maxConcurrent < this.options.maxConcurrent) {
      this.maxConcurrent += 1;
      this.recentSuccess.set(key, 0);
    }
    this.modelBlockedUntil.delete(key);
  }

  private async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    if (this.options.sleep) return this.options.sleep(ms, signal);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Test hook. */
  reset(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.active = 0;
    this.activeWorkers = 0;
    this.waiters.length = 0;
    this.blockedUntil.clear();
    this.modelBlockedUntil.clear();
    this.failureCounts.clear();
    this.recentSuccess.clear();
    this.maxConcurrent = this.options.maxConcurrent;
  }
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return Date.now();
}

const schedulers = new Map<string, ModelRequestScheduler>();

export function schedulerFor(scope: string): ModelRequestScheduler {
  let scheduler = schedulers.get(scope);
  if (!scheduler) {
    const max = Number.parseInt(process.env.SWARM_PROVIDER_MAX_CONCURRENT ?? '', 10);
    const reserved = Number.parseInt(process.env.SWARM_PROVIDER_RESERVED_SLOTS ?? '', 10);
    scheduler = new ModelRequestScheduler({
      maxConcurrent: Number.isFinite(max) && max > 0 ? max : 4,
      reservedCriticalSlots: Number.isFinite(reserved) && reserved >= 0 ? reserved : 1,
    });
    schedulers.set(scope, scheduler);
  }
  return scheduler;
}

export function resetSchedulers(): void {
  for (const scheduler of schedulers.values()) scheduler.reset();
  schedulers.clear();
}

const providerCallLog = new Map<string, ProviderCallTrace[]>();
const globalRecentCalls: ProviderCallTrace[] = [];

export function recordProviderCall(trace: ProviderCallTrace): void {
  const key = trace.runId ?? '__global__';
  const list = providerCallLog.get(key) ?? [];
  list.push(trace);
  if (list.length > 500) list.shift();
  providerCallLog.set(key, list);
  globalRecentCalls.push(trace);
  if (globalRecentCalls.length > 500) globalRecentCalls.shift();
}

export function getProviderCallsForRun(runId: string): ProviderCallTrace[] {
  return [...(providerCallLog.get(runId) ?? [])];
}

/** Attach the fallback routing decision to the failed call's trace. */
export function attachFallbackDecision(runId: string | undefined, provider: ProviderId, model: string, decision: string): void {
  const list = providerCallLog.get(runId ?? '__global__') ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const trace = list[i]!;
    if (trace.provider === provider && trace.model === model && !trace.fallbackDecision) {
      trace.fallbackDecision = decision;
      return;
    }
  }
}

export function getRecentProviderCalls(): ProviderCallTrace[] {
  return [...globalRecentCalls];
}

export function clearProviderCallLog(runId?: string): void {
  if (runId) providerCallLog.delete(runId);
  else {
    providerCallLog.clear();
    globalRecentCalls.length = 0;
  }
}
