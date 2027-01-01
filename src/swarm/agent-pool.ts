/**
 * Bounded async concurrency pool (bulkhead) with priority scheduling,
 * adaptive capacity limits, event-driven drain(), and slot yield semantics.
 */
import type { IAgentPool } from '../types/swarm/run';

export interface PoolSlot {
  readonly signal: AbortSignal;
  /** Temporarily release this bulkhead slot while awaiting nested pool work. */
  yieldWhile<T>(fn: () => Promise<T>): Promise<T>;
}

export interface PoolSubmitOptions {
  /** Higher values execute sooner; FIFO breaks ties. */
  priority?: number;
  /** Optional external abort signal bound only to this waiter/task. */
  signal?: AbortSignal;
}

export interface PoolMetrics {
  size: number;
  active: number;
  live: number;
  queueDepth: number;
  peakActive: number;
  totalSubmitted: number;
  totalWaitMs: number;
  maxWaitMs: number;
}

interface PoolWaiter {
  priority: number;
  seq: number;
  enqueuedAt: number;
  resolve: (granted: boolean) => void;
  cleanup?: () => void;
}

export class AgentPool implements IAgentPool {
  private _size: number;
  private active = 0;
  private live = 0;
  private seq = 0;
  private peakActive = 0;
  private totalSubmitted = 0;
  private totalWaitMs = 0;
  private maxWaitMs = 0;
  private readonly queue: PoolWaiter[] = [];
  private readonly drainWaiters: Array<() => void> = [];
  private controller = new AbortController();

  constructor(maxConcurrent: number) {
    // Guard against NaN because active >= NaN evaluates false and disables the bulkhead.
    this._size = Number.isFinite(maxConcurrent) && maxConcurrent >= 1
      ? Math.floor(maxConcurrent)
      : 1;
  }

  get size(): number { return this._size; }
  get inFlight(): number { return this.active; }
  get queueDepth(): number { return this.queue.length; }
  get metrics(): PoolMetrics {
    return {
      size: this._size,
      active: this.active,
      live: this.live,
      queueDepth: this.queue.length,
      peakActive: this.peakActive,
      totalSubmitted: this.totalSubmitted,
      totalWaitMs: this.totalWaitMs,
      maxWaitMs: this.maxWaitMs,
    };
  }

  /** Adjust capacity ceiling dynamically; wakes queued work when increased. */
  setLimit(nextSize: number): void {
    const normalized = Number.isFinite(nextSize) && nextSize >= 1
      ? Math.floor(nextSize)
      : 1;
    this._size = normalized;
    this.dispatchWaiters();
  }

  private notifyDrainIfIdle(): void {
    if (this.live === 0 && this.active === 0 && this.queue.length === 0) {
      while (this.drainWaiters.length > 0) {
        const resolve = this.drainWaiters.shift();
        resolve?.();
      }
    }
  }

  private recordWait(enqueuedAt: number): void {
    const waited = Math.max(0, performance.now() - enqueuedAt);
    this.totalWaitMs += waited;
    if (waited > this.maxWaitMs) this.maxWaitMs = waited;
  }

  private insertWaiter(waiter: PoolWaiter): void {
    let idx = this.queue.length;
    while (idx > 0) {
      const prev = this.queue[idx - 1]!;
      if (prev.priority > waiter.priority || (prev.priority === waiter.priority && prev.seq < waiter.seq)) {
        break;
      }
      idx -= 1;
    }
    this.queue.splice(idx, 0, waiter);
  }

  private dispatchWaiters(): void {
    while (!this.controller.signal.aborted && this.active < this._size && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.cleanup?.();
      this.active += 1;
      if (this.active > this.peakActive) this.peakActive = this.active;
      this.recordWait(next.enqueuedAt);
      next.resolve(true);
    }
  }

  private acquire(options?: PoolSubmitOptions): Promise<boolean> {
    if (this.controller.signal.aborted || options?.signal?.aborted) {
      return Promise.resolve(false);
    }
    if (this.active < this._size && this.queue.length === 0) {
      this.active += 1;
      if (this.active > this.peakActive) this.peakActive = this.active;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: PoolWaiter = {
        priority: options?.priority ?? 0,
        seq: this.seq++,
        enqueuedAt: performance.now(),
        resolve,
      };
      if (options?.signal) {
        const onAbort = () => {
          const i = this.queue.indexOf(waiter);
          if (i >= 0) {
            this.queue.splice(i, 1);
            this.notifyDrainIfIdle();
            resolve(false);
          }
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => options.signal?.removeEventListener('abort', onAbort);
      }
      this.insertWaiter(waiter);
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    if (!this.controller.signal.aborted) {
      this.dispatchWaiters();
    }
    this.notifyDrainIfIdle();
  }

  async submitWithSlot<T>(
    fn: (slot: PoolSlot) => Promise<T>,
    options?: PoolSubmitOptions,
  ): Promise<T> {
    this.totalSubmitted += 1;
    const acquired = await this.acquire(options);
    if (!acquired || this.controller.signal.aborted || options?.signal?.aborted) {
      if (acquired) this.release();
      throw new DOMException('Pool aborted', 'AbortError');
    }

    let held = true;
    let closed = false;
    let yieldDepth = 0;
    this.live += 1;

    const slot: PoolSlot = {
      signal: this.controller.signal,
      yieldWhile: async <R>(work: () => Promise<R>): Promise<R> => {
        if (closed) return work();
        yieldDepth += 1;
        if (yieldDepth === 1 && held) {
          held = false;
          this.release();
        }
        try {
          return await work();
        } finally {
          yieldDepth -= 1;
          if (yieldDepth === 0 && !closed && !this.controller.signal.aborted) {
            const reacquired = await this.acquire({ priority: (options?.priority ?? 0) + 1 });
            if (reacquired && !this.controller.signal.aborted && !closed) {
              held = true;
            } else if (reacquired) {
              this.release();
            }
          }
        }
      },
    };

    try {
      return await fn(slot);
    } finally {
      closed = true;
      this.live -= 1;
      if (held) {
        held = false;
        this.release();
      } else {
        this.notifyDrainIfIdle();
      }
    }
  }

  async submit<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options?: PoolSubmitOptions,
  ): Promise<T> {
    return this.submitWithSlot((slot) => fn(slot.signal), options);
  }

  async drain(): Promise<void> {
    if (this.live === 0 && this.active === 0 && this.queue.length === 0) return;
    return new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  abortAll(): void {
    // Keep the aborted controller in place so queued tasks cannot start after cancellation.
    this.controller.abort();
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.cleanup?.();
      next.resolve(false);
    }
    this.notifyDrainIfIdle();
  }
}
