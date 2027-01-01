/**
 * Provider layer.
 *
 * No trustworthy cross-provider ranking exists, so this keeps backends
 * swappable and normalizes their hits into one shape. Two providers are
 * enough: the app's existing search function (Firecrawl → DuckDuckGo →
 * Wikipedia, or public APIs when Supabase is not configured) and a direct
 * Wikipedia backend that always works from the browser.
 *
 * Ranking here is deterministic and explainable: term overlap, domain trust,
 * freshness, and the provider's own order. A learned router is deferred until
 * logged probes show the simple one is the bottleneck.
 */

import type { SearchContext, SearchHit } from './types';
import { checkUrlSafety, domainOf, normalizeUrl, trustTierFor } from './url-policy';
import { terms } from './store';
import type { SearchKeyResolver } from './search-port';
import { readLegacyWikiFallback } from '../lib/search-settings';
import { importWithRecovery, isStaleChunkError, StaleChunkError } from '../lib/dynamic-import';

export type Freshness = 'day' | 'week' | 'month' | 'year';

export interface SearchQueryInput {
  query: string;
  limit?: number;
  /** 1-based result page; providers that support pagination honour it. */
  page?: number;
  freshness?: Freshness;
  domains?: { allow?: string[]; deny?: string[] };
  /** Parent research context; never reclassified away by the query string. */
  context?: SearchContext;
}

export interface SearchBackend {
  name: string;
  search(query: SearchQueryInput, signal?: AbortSignal): Promise<SearchHit[]>;
}

function hitFrom(url: string, title: string, snippet: string, provider: string, published?: string): SearchHit | null {
  const normalized = normalizeUrl(url);
  if (!normalized) return null;
  if (!checkUrlSafety(normalized).ok) return null;
  return {
    url: normalized,
    title: title.trim() || normalized,
    snippet: snippet.replace(/\s+/g, ' ').trim().slice(0, 500),
    source: domainOf(normalized),
    provider,
    trust: trustTierFor(normalized),
    score: 0,
    ...(published ? { published } : {}),
  };
}

/**
 * The configured web-search provider, wrapped as one backend.
 *
 * There is no implicit fallback: with no provider key the backend throws an
 * actionable error, which the router reports as a warning. The alternative —
 * quietly answering with an encyclopedia — is what made a failed search look
 * like a successful one.
 */
export function appSearchBackend(name = 'web-search', resolveKey?: SearchKeyResolver): SearchBackend {
  return {
    name,
    async search(query) {
      // A tab open across a redeploy loses the old chunk hash; recover once
      // instead of failing every search in the run.
      const { performWebSearch } = await importWithRecovery('web-search-client', () => import('../engine/web-search-client'));
      const response = await performWebSearch(query.query, {
        limit: query.limit ?? 6,
        ...(query.freshness ? { recency: query.freshness } : {}),
        ...(query.context ? { context: query.context } : {}),
        ...(resolveKey ? { resolveKey } : {}),
      });
      if (response.results.length === 0) {
        // An empty answer with a reason is configuration, not a dead web.
        throw new Error(response.warnings.join(' ') || `${name} returned no results.`);
      }
      const hits: SearchHit[] = [];
      response.results.forEach((result, index) => {
        const hit = hitFrom(result.url, result.title, result.snippet, response.provider || name);
        if (hit) hits.push({ ...hit, score: 1 / (1 + index * 0.2) });
      });
      return hits;
    },
  };
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&');
}

export function cleanSearchQuery(rawQuery: string): string {
  const cleaned = rawQuery
    .replace(/^(?:find\s+(?:a\s+)?(?:primary|official|academic|technical|news)?\s*source\s*(?:that\s+)?(?:directly\s+)?(?:answers|supports|verifies)?[:\s]*)/i, '')
    .replace(/^(?:what\s+(?:does\s+the\s+available\s+)?(?:primary\s+)?(?:evidence\s+)?(?:establish\s+about)?[:\s]*)/i, '')
    .replace(/^(?:what\s+(?:evidence\s+)?(?:refutes|qualifies|contradicts|undermines)?[:\s]*)/i, '')
    .replace(/^(?:what\s+(?:quantitative\s+evidence|measurements|benchmarks)\s*(?:exist\s+for)?[:\s]*)/i, '')
    .replace(/^(?:what\s+(?:limitations|risks|criticisms)\s*(?:apply\s+to)?[:\s]*)/i, '')
    .replace(/^(?:how\s+current\s+is\s+the\s+evidence\s+about[:\s]*)/i, '')
    .replace(/^(?:why\s+do\s+the\s+sources\s+disagree\s+about[:\s]*)/i, '')
    .replace(/^(?:under\s+what\s+conditions\s+does\s+each\s+option\s+in[:\s]*)/i, '')
    .replace(/^(?:which\s+alternatives\s+or\s+competing\s+approaches\s+to[:\s]*)/i, '')
    .replace(/^(?:what\s+methods,\s*samples\s+or\s+archives\s+underlie\s+the\s+evidence\s+about[:\s]*)/i, '')
    .replace(/\b(?:peer\s+reviewed\s+study|documentation\s+repository|announcement\s+report|official\s+site|independent\s+analysis|independent\s+evaluation)\b/gi, '')
    .replace(/\b(?:limitations\s+risks|quantitative\s+evidence|measurements\s+benchmarks|benchmarks\s+performance|latest\s+updates)\b/gi, '')
    .replace(/\b(?:limitations,\s*risks\s+or\s+documented\s+criticisms\s+apply\s+to)\b/gi, '')
    .replace(/\b(?:exist,\s*and\s+on\s+what\s+dimensions\s+do\s+they\s+differ)\b/gi, '')
    .replace(/[?.!:]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || rawQuery.trim();
}

const SEND_USER_AGENT =
  typeof window === 'undefined'
  || (typeof process !== 'undefined' && Boolean(process.versions?.node));

async function searchWikipediaRaw(searchQuery: string, limit: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(searchQuery)}&srlimit=${limit}&format=json&utf8=1&origin=*`;
  const response = await fetch(url, {
    headers: {
      ...(SEND_USER_AGENT ? { 'User-Agent': 'BYOK-Chat/1.0 (web_search tool)' } : {}),
      Accept: 'application/json',
    },
    credentials: 'omit',
    signal,
  });
  if (!response.ok) return [];
  const data = (await response.json()) as { query?: { search?: Array<{ title?: string; snippet?: string }> } };
  return (data.query?.search ?? [])
    .map((item, index) => {
      if (!item.title) return null;
      const pageUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`;
      const hit = hitFrom(pageUrl, item.title, stripHtml(item.snippet ?? ''), 'wikipedia');
      return hit ? { ...hit, score: 1 / (1 + index * 0.2) } : null;
    })
    .filter((hit): hit is SearchHit => hit !== null);
}

/** CORS-enabled Wikipedia search: a dependable last link in the chain. */
export function wikipediaBackend(): SearchBackend {
  return {
    name: 'wikipedia',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(10, query.limit ?? 6));
      const cleaned = cleanSearchQuery(query.query);
      let hits = await searchWikipediaRaw(cleaned, limit, signal);
      if (hits.length === 0 && cleaned !== query.query) {
        hits = await searchWikipediaRaw(query.query, limit, signal);
      }
      if (hits.length === 0) {
        const kws = terms(cleaned).slice(0, 4).join(' ');
        if (kws && kws !== cleaned) {
          hits = await searchWikipediaRaw(kws, limit, signal);
        }
      }
      return hits;
    },
  };
}

export function defaultBackends(options: { includeEncyclopedia?: boolean } = {}): SearchBackend[] {
  // The encyclopedia is not a silent last resort. It is enabled explicitly —
  // by the user's setting, or by a caller that would otherwise return nothing
  // at all (a research run with no search provider configured) — and every use
  // of it is disclosed in the router warnings.
  const includeEncyclopedia = options.includeEncyclopedia ?? readLegacyWikiFallback();
  return [appSearchBackend(), ...(includeEncyclopedia ? [wikipediaBackend()] : [])];
}

function domainMatches(host: string, pattern: string): boolean {
  const clean = pattern.trim().toLowerCase().replace(/^www\./, '').replace(/^\./, '');
  if (!clean) return false;
  return host === clean || host.endsWith(`.${clean}`);
}

export interface RankOptions {
  domains?: { allow?: string[]; deny?: string[] };
  freshness?: Freshness;
  context?: SearchContext;
}

const FRESHNESS_MS: Record<Freshness, number> = {
  day: 24 * 60 * 60_000,
  week: 7 * 24 * 60 * 60_000,
  month: 30 * 24 * 60 * 60_000,
  year: 365 * 24 * 60 * 60_000,
};

const TRUST_SCORE: Record<SearchHit['trust'], number> = {
  official: 2.4,
  primary: 1.8,
  reputable: 1.1,
  unknown: 0.45,
  low: 0,
};

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 12).join(' ');
}

/**
 * Filter, dedupe (URL first, then syndicated copies by domain+title), and
 * score. Scores are relative within this run, never a claim of provider
 * quality.
 */
export function rankHits(hits: readonly SearchHit[], query: string, options: RankOptions = {}): SearchHit[] {
  const wanted = terms(query);
  const cutoff = options.freshness ? Date.now() - FRESHNESS_MS[options.freshness] : null;
  const byUrl = new Map<string, SearchHit>();
  const byCopy = new Map<string, SearchHit>();

  hits.forEach((raw, index) => {
    const url = normalizeUrl(raw.url);
    if (!url) return;
    if (!checkUrlSafety(url).ok) return;
    const host = domainOf(url);
    if (options.domains?.deny?.some((pattern) => domainMatches(host, pattern))) return;
    if (options.domains?.allow?.length && !options.domains.allow.some((pattern) => domainMatches(host, pattern))) return;
    if (cutoff !== null && raw.published) {
      const published = Date.parse(raw.published);
      if (Number.isFinite(published) && published < cutoff) return;
    }

    const title = raw.title.toLowerCase();
    const snippet = raw.snippet.toLowerCase();
    let overlap = 0;
    for (const term of wanted) {
      if (title.includes(term)) overlap += 3;
      else if (snippet.includes(term)) overlap += 1;
    }
    let freshness = 0;
    if (raw.published) {
      const age = Date.now() - Date.parse(raw.published);
      if (Number.isFinite(age)) {
        if (age < 7 * 24 * 60 * 60_000) freshness = 1.1;
        else if (age < 30 * 24 * 60 * 60_000) freshness = 0.5;
      }
    }
    const academicBoost = options.context?.academic
      && /(?:arxiv\.org|doi\.org|pubmed|ncbi\.nlm\.nih\.gov|europepmc\.org|nature\.com|science\.org|ieee\.org|acm\.org|biorxiv|medrxiv|semanticscholar|springer|sciencedirect|plos\.org)/.test(host)
      ? 1.3
      : 0;
    const score =
      overlap * 1.4 +
      (TRUST_SCORE[raw.trust] ?? 0.45) +
      freshness +
      academicBoost +
      (raw.score > 0 ? raw.score : 1 / (1 + index * 0.15));

    const hit: SearchHit = {
      ...raw,
      url,
      source: host,
      trust: raw.trust || trustTierFor(url),
      score,
    };
    const existing = byUrl.get(url);
    if (!existing || existing.score < hit.score) byUrl.set(url, hit);

    const copyKey = `${host}|${normalizeTitle(hit.title)}`;
    const copy = byCopy.get(copyKey);
    if (!copy || copy.score < hit.score) byCopy.set(copyKey, hit);
  });

  const merged = new Map<string, SearchHit>();
  for (const hit of byCopy.values()) merged.set(hit.url, hit);
  return [...merged.values()].sort((a, b) => b.score - a.score);
}

function timeoutPromise<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, outer?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
      callback();
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(() => reject(new Error(`timed out after ${ms}ms`)));
    }, ms);
    const onAbort = () => {
      controller.abort();
      finish(() => reject(new Error('aborted')));
    };
    if (outer?.aborted) {
      onAbort();
      return;
    }
    outer?.addEventListener('abort', onAbort, { once: true });

    run(controller.signal).then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

export interface RouterResult {
  hits: SearchHit[];
  providers: string[];
  warnings: string[];
  /**
   * Backends that actually answered — including an honest empty answer.
   * Empty `answered` with warnings means every backend failed, which is an
   * outage or a configuration error, not "the web has nothing".
   */
  answered: string[];
}

/**
 * Fallback chain with per-backend cooldown. A backend that just timed out is
 * skipped for a minute instead of being retried on every query in a run.
 */
export class SearchRouter {
  private readonly backends: SearchBackend[];
  private readonly failures = new Map<string, number>();
  /** Backends whose code could not be loaded at all; retrying cannot help. */
  private readonly fatal = new Map<string, string>();
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;

  constructor(backends: SearchBackend[] = defaultBackends(), options: { cooldownMs?: number; timeoutMs?: number } = {}) {
    this.backends = backends;
    this.cooldownMs = options.cooldownMs ?? 8_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async search(query: SearchQueryInput, signal?: AbortSignal): Promise<RouterResult> {
    const warnings: string[] = [];
    const providers: string[] = [];
    const answered: string[] = [];
    const now = Date.now();

    for (const backend of this.backends) {
      const fatal = this.fatal.get(backend.name);
      if (fatal) {
        warnings.push(`${backend.name} is unavailable: ${fatal}`);
        continue;
      }
      const blockedUntil = this.failures.get(backend.name);
      if (blockedUntil && blockedUntil > now) {
        const allBlocked = this.backends.every((b) => (this.failures.get(b.name) ?? 0) > now);
        if (!allBlocked) {
          warnings.push(`${backend.name} is cooling down after a failure; skipped.`);
          continue;
        }
      }
      try {
        const hits = await timeoutPromise((inner) => backend.search(query, inner), this.timeoutMs, signal);
        this.failures.delete(backend.name);
        answered.push(backend.name);
        if (hits.length === 0) {
          warnings.push(`${backend.name} returned no results.`);
          continue;
        }
        providers.push(backend.name);
        return { hits, providers, warnings, answered };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A missing module is not a transient network fault: cooling down and
        // retrying burns the run's search budget for nothing.
        if (isStaleChunkError(error) || error instanceof StaleChunkError) {
          this.fatal.set(backend.name, message);
          warnings.push(`${backend.name} failed: ${message}`);
          continue;
        }
        this.failures.set(backend.name, Date.now() + this.cooldownMs);
        warnings.push(`${backend.name} failed: ${message}`);
        if (signal?.aborted) return { hits: [], providers, warnings, answered };
      }
    }

    return { hits: [], providers, warnings, answered };
  }
}

/** Round-robin interleave so every fan-out query is represented fairly. */
export function interleave<T>(groups: readonly T[][]): T[] {
  const output: T[] = [];
  const longest = groups.reduce((max, group) => Math.max(max, group.length), 0);
  for (let index = 0; index < longest; index++) {
    for (const group of groups) {
      if (index < group.length) output.push(group[index]);
    }
  }
  return output;
}
