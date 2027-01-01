/**
 * Access-aware, sliding-window ToolScheduler and scoped single-flight read cache.
 *
 * Replaces contiguous parallelSafe barriers and chunked Promise.all batches with:
 * - Fine-grained read-shared / write-exclusive resource locks
 * - Deadlock-free sorted multi-resource lock acquisition
 * - Immediate sliding-window replenishment (zero head-of-line stalling)
 * - Bounded global, per-tool, and per-domain concurrency limits
 * - Scoped single-flight deduplication and TTL read cache invalidated on writes
 * - Structured per-call and aggregate scheduling telemetry
 */
import {
  locksConflict,
  resolveToolLocks,
  type ResourceLockSpec,
  type ToolSideEffectLike,
} from './concurrency';

export interface ScheduledToolTask<T> {
  readonly id: string;
  readonly toolName: string;
  readonly args?: Record<string, unknown>;
  readonly sideEffect?: ToolSideEffectLike;
  readonly parallelSafe?: boolean;
  readonly requiresApproval?: boolean;
  /** Canonical cache/dedup key scoped by tenant/conversation/workspace/tool/args. */
  readonly cacheKey?: string;
  /** Allow explicit lock overrides when callers have richer static analysis. */
  readonly locks?: ResourceLockSpec[];
  readonly domain?: string;
  readonly priority?: number;
  readonly signal?: AbortSignal;
  execute(): Promise<T>;
  /** Optional clone/rebind helper when returning a deduplicated or cached result. */
  rebind?(value: T, taskId: string, source: 'dedup' | 'cache'): T;
}

export interface ToolSchedulerConfig {
  maxConcurrent?: number;
  perToolLimits?: Record<string, number>;
  perDomainLimits?: Record<string, number>;
  /** Default TTL in ms for scoped read-only cache entries (0 disables cross-call cache). */
  readCacheTtlMs?: number;
  maxCacheEntries?: number;
}

export interface ToolSchedulerMetrics {
  submitted: number;
  executed: number;
  deduped: number;
  cacheHits: number;
  peakConcurrent: number;
  totalQueueWaitMs: number;
  maxQueueWaitMs: number;
  cancelled: number;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  locks: ResourceLockSpec[];
}

interface ActiveTask {
  id: string;
  toolName: string;
  domain?: string;
  locks: ResourceLockSpec[];
}

export class ToolReadCoordinator {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, CacheEntry>();

  constructor(ttlMs = 0, maxEntries = 256) {
    this.ttlMs = Math.max(0, ttlMs);
    this.maxEntries = Math.max(1, maxEntries);
  }

  getInFlight(key: string): Promise<unknown> | undefined {
    return this.inFlight.get(key);
  }

  setInFlight(key: string, promise: Promise<unknown>): void {
    this.inFlight.set(key, promise);
  }

  deleteInFlight(key: string): void {
    this.inFlight.delete(key);
  }

  getCached(key: string, now = Date.now()): { hit: true; value: unknown } | { hit: false } {
    if (this.ttlMs <= 0) return { hit: false };
    const entry = this.cache.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= now) {
      this.cache.delete(key);
      return { hit: false };
    }
    return { hit: true, value: entry.value };
  }

  setCached(key: string, value: unknown, locks: ResourceLockSpec[], now = Date.now()): void {
    if (this.ttlMs <= 0) return;
    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: now + this.ttlMs, locks });
  }

  /** Invalidate cached reads whose locks overlap a mutating call. */
  invalidateFor(mutatingLocks: ResourceLockSpec[]): void {
    if (this.cache.size === 0 || mutatingLocks.length === 0) return;
    const isWildcard = mutatingLocks.some((l) => l.key === '*');
    if (isWildcard) {
      this.cache.clear();
      return;
    }
    for (const [key, entry] of [...this.cache.entries()]) {
      const affected = entry.locks.length === 0
        ? false
        : entry.locks.some((readLock) => mutatingLocks.some((wLock) => locksConflict(readLock, wLock)));
      if (affected) this.cache.delete(key);
    }
  }

  clear(): void {
    this.inFlight.clear();
    this.cache.clear();
  }
}

export class ToolScheduler {
  private readonly maxConcurrent: number;
  private readonly perToolLimits: Map<string, number>;
  private readonly perDomainLimits: Map<string, number>;
  private readonly coordinator: ToolReadCoordinator;
  private readonly activeTasks: ActiveTask[] = [];
  private readonly activeByTool = new Map<string, number>();
  private readonly activeByDomain = new Map<string, number>();
  private readonly metricsState: ToolSchedulerMetrics = {
    submitted: 0,
    executed: 0,
    deduped: 0,
    cacheHits: 0,
    peakConcurrent: 0,
    totalQueueWaitMs: 0,
    maxQueueWaitMs: 0,
    cancelled: 0,
  };

  constructor(config: ToolSchedulerConfig = {}, coordinator?: ToolReadCoordinator) {
    this.maxConcurrent = Number.isFinite(config.maxConcurrent) && (config.maxConcurrent ?? 0) >= 1
      ? Math.floor(config.maxConcurrent!)
      : 16;
    this.perToolLimits = new Map(Object.entries(config.perToolLimits ?? {}));
    this.perDomainLimits = new Map(Object.entries(config.perDomainLimits ?? {}));
    this.coordinator = coordinator ?? new ToolReadCoordinator(config.readCacheTtlMs ?? 0, config.maxCacheEntries ?? 256);
  }

  get metrics(): ToolSchedulerMetrics {
    return { ...this.metricsState };
  }

  get readCoordinator(): ToolReadCoordinator {
    return this.coordinator;
  }

  private sortLocks(locks: ResourceLockSpec[]): ResourceLockSpec[] {
    if (locks.length <= 1) return locks;
    return [...locks].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  private canStart(
    toolName: string,
    domain: string | undefined,
    locks: ResourceLockSpec[],
    requiresApproval: boolean,
  ): boolean {
    if (this.activeTasks.length >= this.maxConcurrent) return false;
    // Approval-gated calls run one at a time so prompts never overlap confusingly.
    if (requiresApproval && this.activeTasks.length > 0) return false;
    const toolLimit = this.perToolLimits.get(toolName);
    if (toolLimit !== undefined && (this.activeByTool.get(toolName) ?? 0) >= toolLimit) return false;
    if (domain) {
      const domLimit = this.perDomainLimits.get(domain);
      if (domLimit !== undefined && (this.activeByDomain.get(domain) ?? 0) >= domLimit) return false;
    }
    for (const active of this.activeTasks) {
      if (active.locks.length === 0 && locks.length === 0) continue;
      for (const lock of locks) {
        for (const held of active.locks) {
          if (locksConflict(lock, held)) return false;
        }
      }
    }
    return true;
  }

  private hasEarlierConflict(
    earlierPending: Array<{ locks: ResourceLockSpec[]; requiresApproval: boolean }>,
    locks: ResourceLockSpec[],
    requiresApproval: boolean,
  ): boolean {
    if (requiresApproval && earlierPending.length > 0) return true;
    for (const earlier of earlierPending) {
      if (earlier.requiresApproval) return true;
      for (const lock of locks) {
        for (const eLock of earlier.locks) {
          if (locksConflict(lock, eLock)) return true;
        }
      }
    }
    return false;
  }

  /**
   * Execute a batch of tool calls using access-aware DAG ordering and sliding-window
   * concurrency replenishment. Results map preserves every original call ID.
   */
  async runBatch<T>(
    tasks: ScheduledToolTask<T>[],
    options: {
      signal?: AbortSignal;
      onStart?: (task: ScheduledToolTask<T>) => void;
      onComplete?: (task: ScheduledToolTask<T>, value: T, meta: { source: 'executed' | 'dedup' | 'cache'; durationMs: number; queueWaitMs: number }) => void;
      shouldAbort?: () => boolean;
      shouldSkip?: (task: ScheduledToolTask<T>) => T | undefined;
    } = {},
  ): Promise<Map<string, T>> {
    const results = new Map<string, T>();
    if (tasks.length === 0) return results;

    interface PendingItem {
      task: ScheduledToolTask<T>;
      locks: ResourceLockSpec[];
      domain?: string;
      mutating: boolean;
      requiresApproval: boolean;
      enqueuedAt: number;
      seq: number;
    }

    const pending: PendingItem[] = tasks.map((task, seq) => {
      const resolved = resolveToolLocks(task.toolName, task.args, {
        parallelSafe: task.parallelSafe,
        sideEffect: task.sideEffect,
      });
      const locks = this.sortLocks(task.locks ?? resolved.locks);
      const mutating = resolved.mutating || locks.some((l) => l.mode === 'write');
      return {
        task,
        locks,
        domain: task.domain ?? resolved.domain,
        mutating,
        requiresApproval: task.requiresApproval === true,
        enqueuedAt: performance.now(),
        seq,
      };
    });

    this.metricsState.submitted += pending.length;

    const inFlight = new Set<Promise<void>>();
    let wakeResolve: (() => void) | null = null;
    const wake = () => {
      const r = wakeResolve;
      wakeResolve = null;
      r?.();
    };

    const launch = (item: PendingItem): void => {
      const startTime = performance.now();
      const queueWaitMs = Math.max(0, startTime - item.enqueuedAt);
      this.metricsState.totalQueueWaitMs += queueWaitMs;
      if (queueWaitMs > this.metricsState.maxQueueWaitMs) this.metricsState.maxQueueWaitMs = queueWaitMs;

      const skipResult = options.shouldSkip?.(item.task);
      if (skipResult !== undefined) {
        results.set(item.task.id, skipResult);
        options.onStart?.(item.task);
        options.onComplete?.(item.task, skipResult, { source: 'executed', durationMs: 0, queueWaitMs });
        return;
      }

      const isReadOnly = !item.mutating && (item.task.sideEffect === 'none' || item.task.parallelSafe === true);
      const cacheKey = isReadOnly ? item.task.cacheKey : undefined;

      if (cacheKey) {
        const cached = this.coordinator.getCached(cacheKey);
        if (cached.hit) {
          this.metricsState.cacheHits += 1;
          const rebound = item.task.rebind
            ? item.task.rebind(cached.value as T, item.task.id, 'cache')
            : (cached.value as T);
          results.set(item.task.id, rebound);
          options.onStart?.(item.task);
          options.onComplete?.(item.task, rebound, { source: 'cache', durationMs: 0, queueWaitMs });
          return;
        }
        const existing = this.coordinator.getInFlight(cacheKey);
        if (existing) {
          this.metricsState.deduped += 1;
          options.onStart?.(item.task);
          const dedupPromise = existing.then((shared) => {
            const rebound = item.task.rebind
              ? item.task.rebind(shared as T, item.task.id, 'dedup')
              : (shared as T);
            results.set(item.task.id, rebound);
            options.onComplete?.(item.task, rebound, {
              source: 'dedup',
              durationMs: Math.max(0, performance.now() - startTime),
              queueWaitMs,
            });
          }).finally(() => {
            inFlight.delete(dedupPromise);
            wake();
          });
          inFlight.add(dedupPromise);
          return;
        }
      }

      const active: ActiveTask = {
        id: item.task.id,
        toolName: item.task.toolName,
        domain: item.domain,
        locks: item.locks,
      };
      this.activeTasks.push(active);
      if (this.activeTasks.length > this.metricsState.peakConcurrent) {
        this.metricsState.peakConcurrent = this.activeTasks.length;
      }
      this.activeByTool.set(item.task.toolName, (this.activeByTool.get(item.task.toolName) ?? 0) + 1);
      if (item.domain) {
        this.activeByDomain.set(item.domain, (this.activeByDomain.get(item.domain) ?? 0) + 1);
      }
      this.metricsState.executed += 1;
      options.onStart?.(item.task);

      const execPromise = Promise.resolve().then(() => item.task.execute());
      if (cacheKey) {
        this.coordinator.setInFlight(cacheKey, execPromise);
      }

      const wrapped = execPromise
        .then((value) => {
          results.set(item.task.id, value);
          if (item.mutating) {
            this.coordinator.invalidateFor(item.locks);
          } else if (cacheKey) {
            this.coordinator.setCached(cacheKey, value, item.locks);
          }
          options.onComplete?.(item.task, value, {
            source: 'executed',
            durationMs: Math.max(0, performance.now() - startTime),
            queueWaitMs,
          });
        })
        .finally(() => {
          if (cacheKey) {
            this.coordinator.deleteInFlight(cacheKey);
          }
          const idx = this.activeTasks.indexOf(active);
          if (idx >= 0) this.activeTasks.splice(idx, 1);
          const tCount = (this.activeByTool.get(item.task.toolName) ?? 1) - 1;
          if (tCount <= 0) this.activeByTool.delete(item.task.toolName);
          else this.activeByTool.set(item.task.toolName, tCount);
          if (item.domain) {
            const dCount = (this.activeByDomain.get(item.domain) ?? 1) - 1;
            if (dCount <= 0) this.activeByDomain.delete(item.domain);
            else this.activeByDomain.set(item.domain, dCount);
          }
          inFlight.delete(wrapped);
          wake();
        });

      inFlight.add(wrapped);
    };

    while (pending.length > 0 || inFlight.size > 0) {
      if (options.signal?.aborted || options.shouldAbort?.()) {
        this.metricsState.cancelled += pending.length;
        pending.length = 0;
        break;
      }

      let startedAny = false;
      const skippedEarlier: Array<{ locks: ResourceLockSpec[]; requiresApproval: boolean }> = [];
      let i = 0;
      while (i < pending.length) {
        const item = pending[i]!;
        if (item.task.signal?.aborted) {
          this.metricsState.cancelled += 1;
          pending.splice(i, 1);
          continue;
        }
        const blockedByEarlier = this.hasEarlierConflict(skippedEarlier, item.locks, item.requiresApproval);
        if (!blockedByEarlier && this.canStart(item.task.toolName, item.domain, item.locks, item.requiresApproval)) {
          pending.splice(i, 1);
          launch(item);
          startedAny = true;
          continue;
        }
        skippedEarlier.push({ locks: item.locks, requiresApproval: item.requiresApproval });
        i += 1;
      }

      if (pending.length === 0 && inFlight.size === 0) break;
      if (inFlight.size > 0) {
        await new Promise<void>((resolve) => {
          wakeResolve = resolve;
          if (startedAny && pending.length > 0 && this.activeTasks.length < this.maxConcurrent) {
            // Re-scan only when nothing else was immediately launchable.
          }
        });
      } else if (pending.length > 0) {
        // Safety escape: should never happen because conflict graph is finite and active is empty.
        const next = pending.shift()!;
        launch(next);
      }
    }

    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }

    return results;
  }
}

/** Canonical request-scoped cache key for read-only tool deduplication. */
export function buildScopedToolCacheKey(
  scope: string,
  toolName: string,
  args: Record<string, unknown> = {},
): string {
  const keys = Object.keys(args).sort();
  const normalized = keys.map((k) => `${k}:${JSON.stringify(args[k])}`).join(',');
  return `${scope}|${toolName}|${normalized}`;
}
