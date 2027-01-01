import { globalCacheMetrics, type CacheClassStats } from '../../lib/cache-metrics';
import type { VerificationInput, VerificationResult } from '../../types/swarm/verification';

/** Four independent 32-bit FNV-1a lanes yield a 128-bit digest without async or Node crypto coupling. */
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

export class VerificationCache {
  private readonly cache = new Map<string, { result: VerificationResult; cachedAt: number }>();
  private readonly inFlight = new Map<string, Promise<VerificationResult>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private hits = 0;
  private misses = 0;
  private coalesced = 0;
  private evictions = 0;

  constructor(options?: { maxEntries?: number; ttlMs?: number }) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? 500);
    this.ttlMs = options?.ttlMs ?? 1000 * 60 * 60 * 24;
  }

  public computeKey(input: VerificationInput, scopeKey = ''): string {
    const problemPart = input.problem.trim();
    const candidatePart = (input.candidate.content || '').trim();
    const citationsPart = (input.candidate.citations || []).map((c) => c.url || c.title || '').sort().join('|');
    const metadataPart = input.candidate.metadata !== undefined
      ? JSON.stringify(input.candidate.metadata)
      : '';
    const candidateType = input.candidate.type ?? '';
    const contextPart = input.context ? JSON.stringify(input.context) : '';

    const criteriaPart = (input.criteria || [])
      .map((c) => `${c.id}:${c.name}:${c.weight ?? 1.0}:${c.minimumScore ?? 0}:${c.category ?? ''}`)
      .sort()
      .join(';');

    const modelPart = input.options?.verifierModel
      ? `${input.options.verifierModel.provider}:${input.options.verifierModel.model}`
      : 'default';

    const paramPart = `g=${input.options?.scoreGranularity ?? 10}:e=${input.options?.evaluationCount ?? 1}:s=${input.options?.strictness ?? 'balanced'}`;

    const raw = `${scopeKey}\0${problemPart}\0${candidateType}\0${candidatePart}\0${citationsPart}\0${metadataPart}\0${contextPart}\0${criteriaPart}\0${modelPart}\0${paramPart}`;
    return hash128Hex(raw);
  }

  public get(key: string): VerificationResult | null {
    const entry = this.cache.get(key);
    if (!entry) {
      this.misses++;
      globalCacheMetrics.recordMiss('verification');
      return null;
    }

    if (Date.now() - entry.cachedAt > this.ttlMs) {
      this.cache.delete(key);
      this.evictions++;
      this.misses++;
      globalCacheMetrics.recordEviction('verification');
      globalCacheMetrics.recordMiss('verification');
      return null;
    }

    // Refresh insertion order for true LRU eviction.
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.hits++;
    globalCacheMetrics.recordHit('verification');

    return {
      ...entry.result,
      cached: true,
    };
  }

  public set(key: string, result: VerificationResult): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
        this.evictions++;
        globalCacheMetrics.recordEviction('verification');
      }
    }

    this.cache.set(key, {
      result,
      cachedAt: Date.now(),
    });
  }

  public async getOrCompute(
    key: string,
    compute: () => Promise<VerificationResult>,
  ): Promise<{ result: VerificationResult; cacheHit: boolean }> {
    const cached = this.get(key);
    if (cached) {
      return { result: cached, cacheHit: true };
    }

    const active = this.inFlight.get(key);
    if (active) {
      this.coalesced++;
      globalCacheMetrics.recordCoalesced('verification');
      const result = await active;
      this.hits++;
      globalCacheMetrics.recordHit('verification');
      return { result: { ...result, cached: true }, cacheHit: true };
    }

    const promise = compute();
    this.inFlight.set(key, promise);
    try {
      const result = await promise;
      this.set(key, result);
      return { result, cacheHit: false };
    } finally {
      this.inFlight.delete(key);
    }
  }

  public clear(): void {
    const count = this.cache.size;
    this.cache.clear();
    this.inFlight.clear();
    if (count > 0) globalCacheMetrics.recordInvalidation('verification', count);
  }

  public size(): number {
    return this.cache.size;
  }

  public stats(): CacheClassStats {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      coalesced: this.coalesced,
      evictions: this.evictions,
      invalidations: 0,
      hitRatio: total === 0 ? 0 : this.hits / total,
    };
  }
}

export const globalVerificationCache = new VerificationCache();
