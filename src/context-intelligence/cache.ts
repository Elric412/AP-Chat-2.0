/**
 * Version-aware application cache.
 *
 * Separate from provider prompt caching. This cache holds derived work:
 * token counts, parsed metadata, serialized schemas, retrieval results. Every
 * entry names its owner, source, content hash, dependencies and expiry, so
 * invalidation is precise and sharing across scopes is impossible without a
 * proven isolation key.
 *
 * Token counts are reused only while the content hash and estimator version
 * match. A changed tokenizer/model is a different key.
 */

import { stableHash } from './hash';

export interface CacheEntryMeta {
  readonly key: string;
  readonly owner: string;
  readonly sourceId: string;
  readonly contentHash: string;
  readonly dependencies: readonly string[];
  readonly version: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface StoredEntry<T> {
  readonly meta: CacheEntryMeta;
  readonly value: T;
}

export interface CacheSetOptions {
  readonly owner: string;
  readonly sourceId?: string;
  readonly dependencies?: readonly string[];
  readonly version?: string;
  readonly ttlMs?: number;
}

export interface CacheStats {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
  readonly evictions: number;
}

export class VersionedContextCache {
  private readonly entries = new Map<string, StoredEntry<unknown>>();
  private readonly singleFlight = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;
  private invalidations = 0;
  private evictions = 0;

  constructor(
    private readonly maxEntries = 512,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private entryKey(owner: string, key: string): string {
    // Owner is part of the key: one user's cached work can never resolve for
    // another owner even if the content hash collides.
    return `${owner}\u0000${key}`;
  }

  get<T>(key: string, owner: string): T | null {
    const composite = this.entryKey(owner, key);
    const entry = this.entries.get(composite) as StoredEntry<T> | undefined;
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (entry.meta.expiresAt <= this.now()) {
      this.entries.delete(composite);
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    // Refresh recency for LRU eviction.
    this.entries.delete(composite);
    this.entries.set(composite, entry);
    return entry.value;
  }

  set<T>(key: string, value: T, options: CacheSetOptions): CacheEntryMeta {
    const composite = this.entryKey(options.owner, key);
    const createdAt = this.now();
    const meta: CacheEntryMeta = {
      key,
      owner: options.owner,
      sourceId: options.sourceId ?? key,
      contentHash: stableHash(String(key)),
      dependencies: options.dependencies ?? [],
      version: options.version ?? '1',
      createdAt,
      expiresAt: createdAt + (options.ttlMs ?? 5 * 60_000),
    };
    if (this.entries.size >= this.maxEntries && !this.entries.has(composite)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
        this.evictions += 1;
      }
    }
    this.entries.set(composite, { meta, value });
    return meta;
  }

  /** Remove every entry that declares one of the changed dependencies. */
  invalidateDependencies(changed: readonly string[]): number {
    const changedSet = new Set(changed);
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.meta.dependencies.some((dependency) => changedSet.has(dependency))) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    this.invalidations += removed;
    return removed;
  }

  invalidateOwner(owner: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.meta.owner === owner) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    this.invalidations += removed;
    return removed;
  }

  /**
   * Share one in-flight computation between concurrent callers of the same key.
   * A rejected computation is not cached.
   */
  async runOnce<T>(key: string, owner: string, compute: () => Promise<T>): Promise<T> {
    const cached = this.get<T>(key, owner);
    if (cached !== null) return cached;
    const composite = this.entryKey(owner, key);
    const existing = this.singleFlight.get(composite) as Promise<T> | undefined;
    if (existing) return existing;
    const promise = compute().then((value) => {
      this.set(key, value, { owner, ttlMs: 60_000 });
      return value;
    }).finally(() => {
      this.singleFlight.delete(composite);
    });
    this.singleFlight.set(composite, promise);
    return promise;
  }

  stats(): CacheStats {
    return {
      entries: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      evictions: this.evictions,
    };
  }

  clear(): void {
    this.entries.clear();
    this.singleFlight.clear();
  }
}

export interface TokenCounter {
  readonly id: string;
  count(text: string, kind: 'prose' | 'code' | 'json'): number;
}

/**
 * Incremental token accounting. A token count is reused when the estimator,
 * content and content kind are unchanged; otherwise it is recomputed once and
 * memoized.
 */
export class IncrementalTokenCounter {
  private readonly cache: VersionedContextCache;
  constructor(
    private readonly counter: TokenCounter,
    maxEntries = 2_048,
  ) {
    this.cache = new VersionedContextCache(maxEntries);
  }

  count(text: string, kind: 'prose' | 'code' | 'json' = 'prose', owner = 'token-counter'): number {
    if (text.length === 0) return 0;
    const key = `${this.counter.id}:${kind}:${stableHash(text)}`;
    const cached = this.cache.get<number>(key, owner);
    if (cached !== null) return cached;
    const tokens = this.counter.count(text, kind);
    this.cache.set(key, tokens, {
      owner,
      sourceId: 'token-count',
      version: this.counter.id,
      ttlMs: 60 * 60_000,
    });
    return tokens;
  }

  stats(): CacheStats {
    return this.cache.stats();
  }

  clear(): void {
    this.cache.clear();
  }
}

/** Default cache instances for the runtime. Tests construct their own. */
export const contextCache = new VersionedContextCache();
