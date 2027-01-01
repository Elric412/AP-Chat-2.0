/**
 * Cache metrics are arithmetic over provider-reported usage, so they must be
 * exactly right and must never claim a hit that did not happen.
 */
import { describe, expect, it } from 'vitest';
import { cacheMetrics, sumCacheMetrics } from '../lib/cache-metrics';

describe('cacheMetrics', () => {
  it('splits cached and full-price input', () => {
    expect(cacheMetrics({ inputTokens: 1000, cachedTokens: 750, outputTokens: 50 })).toEqual({
      inputTokens: 1000,
      cachedTokens: 750,
      uncachedInputTokens: 250,
      hitRatio: 0.75,
      savedInputTokens: 750,
      savedFraction: 0.75,
    });
  });

  it('reports no hit when nothing was cached', () => {
    const metrics = cacheMetrics({ inputTokens: 400, cachedTokens: 0 });
    expect(metrics.hitRatio).toBe(0);
    expect(metrics.uncachedInputTokens).toBe(400);
  });

  it('never lets cached tokens exceed the input', () => {
    const metrics = cacheMetrics({ inputTokens: 100, cachedTokens: 500 });
    expect(metrics.cachedTokens).toBe(100);
    expect(metrics.hitRatio).toBe(1);
    expect(metrics.uncachedInputTokens).toBe(0);
  });

  it('is zero-safe for an empty request', () => {
    expect(cacheMetrics({ inputTokens: 0, cachedTokens: 0 })).toMatchObject({ hitRatio: 0, savedFraction: 0 });
  });

  it('ignores negative counters instead of producing a negative hit ratio', () => {
    const metrics = cacheMetrics({ inputTokens: -5, cachedTokens: -5 });
    expect(metrics.inputTokens).toBe(0);
    expect(metrics.hitRatio).toBe(0);
  });
});

describe('sumCacheMetrics', () => {
  it('aggregates a run and reports the request count', () => {
    const totals = sumCacheMetrics([
      { inputTokens: 1000, cachedTokens: 800 },
      { inputTokens: 1000, cachedTokens: 0 },
    ]);

    expect(totals.requests).toBe(2);
    expect(totals.inputTokens).toBe(2000);
    expect(totals.cachedTokens).toBe(800);
    expect(totals.hitRatio).toBe(0.4);
  });

  it('reports an empty run without dividing by zero', () => {
    expect(sumCacheMetrics([])).toMatchObject({ requests: 0, hitRatio: 0 });
  });
});
