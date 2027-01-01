/**
 * Resilience Tests — Per ECC tdd-guide: test infrastructure primitives.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CircuitBreaker,
  CircuitOpenError,
  withRetry,
  Bulkhead,
  TimeoutError,
  withTimeout,
  getProviderCircuit,
  resetProviderCircuits,
} from '../engine/resilience';

describe('CircuitBreaker', () => {
  it('starts in closed state', () => {
    const cb = new CircuitBreaker();
    expect(cb.currentState).toBe('closed');
  });

  it('opens after threshold failures', async () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, recoveryTimeout: 10_000 });
    const fail = async () => { throw new Error('fail'); };
    await expect(cb.execute(fail)).rejects.toThrow();
    await expect(cb.execute(fail)).rejects.toThrow();
    expect(cb.currentState).toBe('open');
    await expect(cb.execute(fail)).rejects.toThrow(CircuitOpenError);
  });

  it('resets on manual reset', async () => {
    const cb = new CircuitBreaker({ failureThreshold: 1 });
    await expect(cb.execute(async () => { throw new Error(); })).rejects.toThrow();
    expect(cb.currentState).toBe('open');
    cb.reset();
    expect(cb.currentState).toBe('closed');
  });

  it('passes through on success', async () => {
    const cb = new CircuitBreaker();
    const result = await cb.execute(async () => 42);
    expect(result).toBe(42);
  });

  it('does not increment failure count or open on user aborts / cancellations', async () => {
    const cb = new CircuitBreaker({ failureThreshold: 2 });
    const abortErr = new DOMException('The user aborted a request.', 'AbortError');
    const agentAbort = Object.assign(new Error('Agent run aborted'), { name: 'AgentAbort' });

    await expect(cb.execute(async () => { throw abortErr; })).rejects.toThrow();
    await expect(cb.execute(async () => { throw agentAbort; })).rejects.toThrow();

    expect(cb.stats.failureCount).toBe(0);
    expect(cb.currentState).toBe('closed');
  });
});

describe('withRetry', () => {
  it('succeeds on first try', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const result = await withRetry(fn, { maxRetries: 3 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries on failure then succeeds', async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error('fail1'))
      .mockResolvedValue('ok');
    const result = await withRetry(fn, { maxRetries: 3, baseDelay: 10 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('throws after max retries', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('persistent'));
    await expect(withRetry(fn, { maxRetries: 2, baseDelay: 10 })).rejects.toThrow('persistent');
    expect(fn).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('respects retryIf predicate', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('no-retry'));
    await expect(withRetry(fn, { maxRetries: 3, retryIf: () => false })).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('Bulkhead', () => {
  it('limits concurrency', async () => {
    const bh = new Bulkhead(2, 10);
    let concurrent = 0;
    let maxConcurrent = 0;
    const task = () => new Promise<void>((resolve) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      setTimeout(() => { concurrent--; resolve(); }, 50);
    });
    await Promise.all([bh.execute(task), bh.execute(task), bh.execute(task)]);
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });

  it('throws when queue is full', async () => {
    const bh = new Bulkhead(1, 1);
    const blocking = new Promise<void>(() => {}); // never resolves
    bh.execute(() => blocking).catch(() => {});
    bh.execute(() => blocking).catch(() => {});
    await expect(bh.execute(async () => {})).rejects.toThrow('queue full');
  });
});

describe('withTimeout', () => {
  it('resolves within timeout', async () => {
    const result = await withTimeout(async () => 'done', 1000);
    expect(result).toBe('done');
  });

  it('throws TimeoutError on expiry', async () => {
    await expect(
      withTimeout(async (signal) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 500);
          signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
        });
      }, 50, 'Test')
    ).rejects.toThrow(TimeoutError);
  });
});

describe('getProviderCircuit', () => {
  beforeEach(() => {
    resetProviderCircuits();
  });

  it('ignores 429 rate limits, 400/401/402 client errors, and aborts mentioning timeout/network', async () => {
    const cb = getProviderCircuit('openrouter:test-scope');
    const nonCircuitErrors = [
      Object.assign(new Error('Provider returned error'), { status: 429, errorType: 'rate_limit' }),
      Object.assign(new Error('Insufficient credits'), { status: 402, errorType: 'quota' }),
      Object.assign(new Error('Invalid network timeout value'), { status: 400 }),
      Object.assign(new Error('Unauthorized'), { status: 401, errorType: 'auth' }),
      new DOMException('Request aborted after network timeout', 'AbortError'),
    ];
    for (const err of nonCircuitErrors) {
      await expect(cb.execute(async () => { throw err; })).rejects.toThrow();
    }
    expect(cb.stats.failureCount).toBe(0);
    expect(cb.currentState).toBe('closed');
  });

  it('counts 5xx provider outages using HTTP status even when message is generic', async () => {
    const cb = getProviderCircuit('openrouter:outage-scope');
    for (let i = 0; i < 5; i++) {
      await expect(
        cb.execute(async () => {
          throw Object.assign(new Error('Provider returned error'), { status: 502, errorType: 'server' });
        }),
      ).rejects.toThrow('Provider returned error');
    }
    expect(cb.stats.failureCount).toBe(5);
    expect(cb.currentState).toBe('open');
  });
});
