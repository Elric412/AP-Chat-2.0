/**
 * Cache observability.
 *
 * Providers report cached input tokens separately (`cachedTokens`), and the app
 * already stores them on every message. Nothing computed what they mean, so the
 * UI could not say whether a prefix cache was working and a regression in
 * prompt layout would have been invisible.
 *
 * These are facts from provider usage, never estimates: `cachedTokens` is what
 * the provider said it served from its cache.
 */

export interface CacheUsageSample {
  inputTokens: number;
  cachedTokens: number;
  outputTokens?: number;
}

export interface CacheMetrics {
  /** Total input tokens billed for this request. */
  inputTokens: number;
  /** Input tokens the provider served from its prompt cache. */
  cachedTokens: number;
  /** Input tokens billed at full price. */
  uncachedInputTokens: number;
  /** cachedTokens / inputTokens, 0 when nothing was sent. */
  hitRatio: number;
  /** Tokens that avoided full-price input billing. */
  savedInputTokens: number;
  /** Share of the input that avoided full-price billing. */
  savedFraction: number;
}

export function cacheMetrics(sample: CacheUsageSample): CacheMetrics {
  const inputTokens = Math.max(0, Math.floor(sample.inputTokens));
  const cachedTokens = Math.min(inputTokens, Math.max(0, Math.floor(sample.cachedTokens)));
  const uncachedInputTokens = inputTokens - cachedTokens;

  return {
    inputTokens,
    cachedTokens,
    uncachedInputTokens,
    hitRatio: inputTokens === 0 ? 0 : cachedTokens / inputTokens,
    savedInputTokens: cachedTokens,
    savedFraction: inputTokens === 0 ? 0 : cachedTokens / inputTokens,
  };
}

export interface CacheTotals extends CacheMetrics {
  /** Requests observed in the totals. */
  requests: number;
}

/** Sum several requests, e.g. a whole run or a whole session. */
export function sumCacheMetrics(samples: CacheUsageSample[]): CacheTotals {
  const totals = samples.reduce(
    (accumulator, sample) => {
      const metrics = cacheMetrics(sample);
      return {
        inputTokens: accumulator.inputTokens + metrics.inputTokens,
        cachedTokens: accumulator.cachedTokens + metrics.cachedTokens,
      };
    },
    { inputTokens: 0, cachedTokens: 0 },
  );
  return { ...cacheMetrics({ ...totals }), requests: samples.length };
}

export interface CacheClassStats {
  hits: number;
  misses: number;
  coalesced: number;
  evictions: number;
  invalidations: number;
  hitRatio: number;
}

interface MutableCacheCounters {
  hits: number;
  misses: number;
  coalesced: number;
  evictions: number;
  invalidations: number;
}

export class CacheMetricsRegistry {
  private readonly classes = new Map<string, MutableCacheCounters>();

  private bucket(name: string): MutableCacheCounters {
    let entry = this.classes.get(name);
    if (!entry) {
      entry = { hits: 0, misses: 0, coalesced: 0, evictions: 0, invalidations: 0 };
      this.classes.set(name, entry);
    }
    return entry;
  }

  recordHit(cacheClass: string): void {
    this.bucket(cacheClass).hits++;
  }

  recordMiss(cacheClass: string): void {
    this.bucket(cacheClass).misses++;
  }

  recordCoalesced(cacheClass: string): void {
    this.bucket(cacheClass).coalesced++;
  }

  recordEviction(cacheClass: string, count = 1): void {
    if (count > 0) this.bucket(cacheClass).evictions += count;
  }

  recordInvalidation(cacheClass: string, count = 1): void {
    if (count > 0) this.bucket(cacheClass).invalidations += count;
  }

  stats(cacheClass: string): CacheClassStats {
    const c = this.classes.get(cacheClass);
    if (!c) {
      return { hits: 0, misses: 0, coalesced: 0, evictions: 0, invalidations: 0, hitRatio: 0 };
    }
    const total = c.hits + c.misses;
    return {
      ...c,
      hitRatio: total === 0 ? 0 : c.hits / total,
    };
  }

  snapshot(): Record<string, CacheClassStats> {
    const out: Record<string, CacheClassStats> = {};
    for (const key of this.classes.keys()) {
      out[key] = this.stats(key);
    }
    return out;
  }

  reset(cacheClass?: string): void {
    if (cacheClass !== undefined) {
      this.classes.delete(cacheClass);
    } else {
      this.classes.clear();
    }
  }
}

export const globalCacheMetrics = new CacheMetricsRegistry();
