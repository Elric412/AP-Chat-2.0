import { globalCacheMetrics } from '../../lib/cache-metrics';

export interface QueryCacheEntry<T = unknown> {
  value: T;
  dependencies: string[];
  createdAt: number;
}

export interface QueryCacheResult<T> {
  value: T;
  cacheHit: boolean;
}

export interface QueryCacheStats {
  hits: number;
  misses: number;
  singleFlightJoins: number;
  evictions: number;
  invalidations: number;
}

export class MemoryQueryCache {
  private readonly entries = new Map<string, QueryCacheEntry>();
  private readonly reverse = new Map<string, Set<string>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private hits = 0;
  private misses = 0;
  private singleFlightJoins = 0;
  private evictions = 0;
  private invalidations = 0;

  constructor(maxEntries = 256, ttlMs = 0) {
    this.maxEntries = Math.max(1, maxEntries);
    this.ttlMs = Math.max(0, ttlMs);
  }

  get<T = unknown>(key: string): QueryCacheEntry<T> | null {
    const entry = this.entries.get(key) as QueryCacheEntry<T> | undefined;
    if (!entry) return null;
    if (this.ttlMs > 0 && Date.now() - entry.createdAt > this.ttlMs) {
      this.delete(key);
      this.evictions++;
      globalCacheMetrics.recordEviction('oqr_query');
      return null;
    }
    // Promote on read so LRU keeps hot keys alive.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  async getOrCompute<T>(
    key: string,
    dependencies: string[],
    compute: () => Promise<T>,
  ): Promise<QueryCacheResult<T>> {
    const cached = this.get<T>(key);
    if (cached) {
      this.hits++;
      globalCacheMetrics.recordHit('oqr_query');
      return { value: cached.value, cacheHit: true };
    }

    const active = this.inFlight.get(key) as Promise<T> | undefined;
    if (active) {
      this.singleFlightJoins++;
      globalCacheMetrics.recordCoalesced('oqr_query');
      const value = await active;
      this.hits++;
      globalCacheMetrics.recordHit('oqr_query');
      return { value, cacheHit: true };
    }

    this.misses++;
    globalCacheMetrics.recordMiss('oqr_query');
    const promise = compute();
    this.inFlight.set(key, promise);
    try {
      const value = await promise;
      this.set(key, { value, dependencies: unique(dependencies), createdAt: Date.now() });
      return { value, cacheHit: false };
    } finally {
      this.inFlight.delete(key);
    }
  }

  set<T>(key: string, entry: QueryCacheEntry<T>): void {
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest) {
        this.delete(oldest);
        this.evictions++;
        globalCacheMetrics.recordEviction('oqr_query');
      }
    }

    this.delete(key);
    this.entries.set(key, entry as QueryCacheEntry);
    for (const dependency of entry.dependencies) {
      let keys = this.reverse.get(dependency);
      if (!keys) {
        keys = new Set<string>();
        this.reverse.set(dependency, keys);
      }
      keys.add(key);
    }
  }

  invalidateDependency(dependency: string): number {
    const keys = Array.from(this.reverse.get(dependency) ?? []);
    for (const key of keys) this.delete(key);
    if (keys.length > 0) {
      this.invalidations += keys.length;
      globalCacheMetrics.recordInvalidation('oqr_query', keys.length);
    }
    return keys.length;
  }

  clear(): void {
    this.entries.clear();
    this.reverse.clear();
    this.inFlight.clear();
  }

  stats(): QueryCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      singleFlightJoins: this.singleFlightJoins,
      evictions: this.evictions,
      invalidations: this.invalidations,
    };
  }

  private delete(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.delete(key);
    for (const dependency of existing.dependencies) {
      const keys = this.reverse.get(dependency);
      keys?.delete(key);
      if (keys && keys.size === 0) this.reverse.delete(dependency);
    }
  }
}

export function createContentAddressedQueryKey(
  kind: string,
  subject: string,
  dependencyHashes: Record<string, string>,
): string {
  const payload = [
    kind.trim().toLowerCase(),
    subject.trim().toLowerCase().replace(/\s+/g, ' '),
    ...Object.entries(dependencyHashes)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, hash]) => `${path}:${hash}`),
  ].join('\0');
  return hash128Hex(payload);
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

function hash128Hex(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  let h3 = 0x811c9dc5 ^ 0x85ebca6b;
  let h4 = 0x811c9dc5 ^ 0xc2b2ae35;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ ((code + i) & 0xffff), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (code ^ (i * 31)), 0xc2b2ae35);
    h4 = Math.imul(h4 ^ ((code << 5) ^ code), 0x27d4eb2f);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0') +
    (h3 >>> 0).toString(16).padStart(8, '0') +
    (h4 >>> 0).toString(16).padStart(8, '0')
  );
}
