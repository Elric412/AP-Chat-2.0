/**
 * Next-Gen Query Intelligence, Reciprocal Rank Fusion (RRF), and Search Caching.
 *
 * Transforms raw user/model queries into crisp search plans, fuses results from
 * multiple heterogeneous search engines with RRF + intent-aware re-ranking,
 * collapses near-duplicate syndicated pages, and deduplicates in-flight calls.
 */

import type { SearchContext, SearchHit } from './types';
import { cleanSearchQuery, type Freshness, type RankOptions } from './backends';
import { checkUrlSafety, domainOf, normalizeUrl, trustTierFor } from './url-policy';
import { terms } from './store';

export type SearchIntent =
  | 'news'
  | 'academic'
  | 'code'
  | 'package'
  | 'reference'
  | 'comparison'
  | 'general';

export interface QueryPlan {
  rawQuery: string;
  cleanedQuery: string;
  intent: SearchIntent;
  suggestedFreshness?: Freshness;
  expansions: string[];
  keyTerms: string[];
}

const CONVERSATIONAL_PREFIX =
  /^(?:(?:please|could\s+you|can\s+you|would\s+you|hey|hi)\s+)*(?:search\s+(?:for|the\s+web\s+for|online\s+for)?|look\s+up|find\s+(?:out|me|info\s+on|information\s+about)?|google|check\s+(?:online\s+for)?|tell\s+me\s+about|what\s+is\s+the\s+latest\s+on)\s+/i;

const NEWS_SIGNAL =
  /\b(latest|breaking|today|yesterday|tonight|this\s+week|this\s+month|recent|announced?|announcement|launch(?:ed)?|release[ds]?|update[ds]?|news|election|tariff|verdict|earnings|stock|price|weather|forecast|score|winner|won|202[5-9]|203\d)\b/i;

const ACADEMIC_SIGNAL =
  /\b(paper|papers|study|studies|journal|peer[- ]reviewed|arxiv|doi|theorem|benchmark|ablation|empirical|clinical|meta-analysis|citation|research\s+on|preprint|neurips|icml|iclr|acl|cvpr|nature|science|scientific|scholarly|academic)\b|\b[a-z]{3,}(?:logy|logies|science|sciences|physics|chemistry|biology|genetics|genomics|medicine|informatics|statistics|mechanics|dynamics|optics|acoustics|metry|graphy)\b/i;

const CODE_SIGNAL =
  /\b(github|npm|pypi|crate|sdk|api|library|framework|docs|documentation|typescript|javascript|python|rust|golang|react|nextjs|vite|docker|kubernetes|sql|regex|error|bug|stacktrace|repo|repository|cli|package|changelog)\b/i;

/**
 * Version and package questions belong to the registries, not to the news
 * providers that "latest" would otherwise select.
 */
const PACKAGE_SIGNAL =
  /\bversion\b|\b(?:npm|pypi|pip|yarn|cargo)\s+(?:install|add|package|registry)\b|\b(?:node|node\.js|python|deno|bun)\s+v?\d+\b/i;

const COMPARISON_SIGNAL =
  /\b(vs\.?|versus|compare|comparison|difference\s+between|better\s+than|tradeoffs?|pros\s+and\s+cons|alternative[s]?\s+to)\b/i;

const REFERENCE_SIGNAL =
  /\b(what\s+is|who\s+is|who\s+was|define|definition\s+of|history\s+of|biography|meaning\s+of|overview\s+of|capital\s+of)\b/i;

/**
 * Strip conversational filler, detect query intent & temporal signals,
 * and synthesize compact fallback/expansion queries.
 */
export function classifySearchIntent(rawQuery: string): QueryPlan {
  const normalized = rawQuery.replace(/\s+/g, ' ').trim();
  const afterResearchClean = cleanSearchQuery(normalized);
  const cleaned = afterResearchClean
    .replace(CONVERSATIONAL_PREFIX, '')
    .replace(/[?!]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim() || normalized;

  let intent: SearchIntent = 'general';
  if (ACADEMIC_SIGNAL.test(normalized)) {
    intent = 'academic';
  } else if (PACKAGE_SIGNAL.test(normalized)) {
    intent = 'package';
  } else if (CODE_SIGNAL.test(normalized)) {
    intent = 'code';
  } else if (COMPARISON_SIGNAL.test(normalized)) {
    intent = 'comparison';
  } else if (NEWS_SIGNAL.test(normalized)) {
    intent = 'news';
  } else if (REFERENCE_SIGNAL.test(normalized)) {
    intent = 'reference';
  }

  let suggestedFreshness: Freshness | undefined;
  if (/\b(today|tonight|yesterday|breaking|live|right\s+now)\b/i.test(normalized)) {
    suggestedFreshness = 'week';
  } else if (/\b(this\s+week|latest|recent|newly)\b/i.test(normalized)) {
    suggestedFreshness = 'month';
  } else if (/\b(this\s+year|202[5-9]|203\d|current)\b/i.test(normalized)) {
    suggestedFreshness = 'year';
  }

  const keyTerms = terms(cleaned);
  const expansions: string[] = [];
  const pushExpansion = (candidate: string): void => {
    const clean = candidate.replace(/\s+/g, ' ').trim();
    if (
      clean.length >= 3 &&
      clean.toLowerCase() !== cleaned.toLowerCase() &&
      !expansions.some((e) => e.toLowerCase() === clean.toLowerCase())
    ) {
      expansions.push(clean);
    }
  };

  if (keyTerms.length > 5) {
    pushExpansion(keyTerms.slice(0, 5).join(' '));
  }
  if (intent === 'comparison') {
    const vsMatch = /^(.+?)\s+(?:vs\.?|versus)\s+(.+)$/i.exec(cleaned);
    if (vsMatch) {
      pushExpansion(`${vsMatch[1].trim()} ${vsMatch[2].trim()} differences`);
    }
  }

  return {
    rawQuery: normalized,
    cleanedQuery: cleaned,
    intent,
    ...(suggestedFreshness ? { suggestedFreshness } : {}),
    expansions: expansions.slice(0, 2),
    keyTerms,
  };
}

/**
 * Apply the parent research context to a generated query. The original
 * objective's academic/scientific requirement wins over a short subquery that
 * happens to contain no scholarly keyword; only an explicit package question
 * keeps its registry routing.
 */
export function applySearchContext(rawQuery: string, context?: SearchContext | null): QueryPlan {
  const plan = classifySearchIntent(rawQuery);
  if (!context) return plan;
  const sourceTypes = new Set(context.sourceTypes ?? []);
  const academic = Boolean(context.academic) || sourceTypes.has('academic');
  let intent = plan.intent;
  if (academic && plan.intent !== 'package') {
    intent = 'academic';
  } else if (intent === 'general' || intent === 'reference') {
    if (sourceTypes.has('technical')) intent = 'code';
    else if (sourceTypes.has('news') && !academic) intent = 'news';
  }
  const freshness = plan.suggestedFreshness ?? context.freshness;
  return {
    ...plan,
    intent,
    ...(freshness ? { suggestedFreshness: freshness } : {}),
  };
}

export interface HitGroup {
  backend: string;
  weight?: number;
  hits: readonly SearchHit[];
}

export interface FuseRankOptions extends RankOptions {
  intent?: SearchIntent;
  /** Keep only the top-ranked results. Applied after dedupe, so a caller that
   *  asks for five never gets four because two mirrors collapsed. */
  maxResults?: number;
}

const FRESHNESS_MS: Record<Freshness, number> = {
  day: 24 * 60 * 60_000,
  week: 7 * 24 * 60 * 60_000,
  month: 30 * 24 * 60 * 60_000,
  year: 365 * 24 * 60 * 60_000,
};

const TRUST_WEIGHT: Record<SearchHit['trust'], number> = {
  official: 2.1,
  primary: 1.65,
  reputable: 1.15,
  unknown: 0.45,
  low: 0,
};

function domainMatches(host: string, pattern: string): boolean {
  const clean = pattern.trim().toLowerCase().replace(/^www\./, '').replace(/^\./, '');
  if (!clean) return false;
  return host === clean || host.endsWith(`.${clean}`);
}

function titleTokens(title: string): string[] {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function titleSimilarity(aTokens: readonly string[], bTokens: readonly string[]): number {
  if (aTokens.length === 0 || bTokens.length === 0) return 0;
  const setA = new Set(aTokens);
  const setB = new Set(bTokens);
  let overlap = 0;
  for (const token of setA) {
    if (setB.has(token)) overlap++;
  }
  const union = setA.size + setB.size - overlap;
  return union > 0 ? overlap / union : 0;
}

function intentAffinityBonus(host: string, intent: SearchIntent): number {
  if (intent === 'academic') {
    if (/(arxiv\.org|scholar\.google|pubmed|ncbi\.nlm\.nih\.gov|europepmc\.org|doi\.org|nature\.com|science\.org|ieee\.org|acm\.org|biorxiv|medrxiv|semanticscholar|springer|sciencedirect|plos\.org|frontiersin|cell\.com|wiley\.com|mdpi\.com|lww\.com|jamanetwork|bmj\.com|nejm\.org|thelancet\.com)/.test(host)) {
      return 1.3;
    }
  } else if (intent === 'code') {
    if (/(github\.com|npmjs\.com|pypi\.org|crates\.io|developer\.mozilla\.org|nodejs\.org|react\.dev|typescriptlang\.org|docs\.|readthedocs)/.test(host)) {
      return 1.2;
    }
  } else if (intent === 'news') {
    if (/(reuters\.com|apnews\.com|bbc\.com|bloomberg\.com|techcrunch\.com|arstechnica\.com|theverge\.com|wired\.com|ft\.com|wsj\.com|nytimes\.com)/.test(host)) {
      return 0.9;
    }
  } else if (intent === 'reference') {
    if (/(wikipedia\.org|britannica\.com|stanford\.edu)/.test(host)) {
      return 0.7;
    }
  }
  return 0;
}

/**
 * Reciprocal Rank Fusion (RRF) + multi-signal intent/freshness/trust re-ranker
 * with canonical URL dedupe and near-duplicate title collapsing.
 */
export function fuseAndRankHits(
  groups: readonly HitGroup[],
  query: string,
  options: FuseRankOptions = {},
): SearchHit[] {
  const wanted = terms(query);
  const lowerPhrase = query.toLowerCase().trim();
  const intent = options.intent ?? classifySearchIntent(query).intent;
  const cutoff = options.freshness ? Date.now() - FRESHNESS_MS[options.freshness] : null;
  const RRF_K = 60;

  interface Candidate {
    hit: SearchHit;
    rrfScore: number;
    backends: Set<string>;
    titleTokens: string[];
  }

  const byUrl = new Map<string, Candidate>();

  for (const group of groups) {
    const weight = group.weight ?? 1.0;
    const seenInGroup = new Set<string>();

    group.hits.forEach((raw, index) => {
      const url = normalizeUrl(raw.url);
      if (!url || !checkUrlSafety(url).ok) return;
      if (seenInGroup.has(url)) return;
      seenInGroup.add(url);

      const host = domainOf(url);
      if (options.domains?.deny?.some((pattern) => domainMatches(host, pattern))) return;
      if (options.domains?.allow?.length && !options.domains.allow.some((pattern) => domainMatches(host, pattern))) return;

      if (cutoff !== null && raw.published) {
        const published = Date.parse(raw.published);
        if (Number.isFinite(published) && published < cutoff) return;
      }

      const rrfDelta = weight * (RRF_K / (RRF_K + index));
      const existing = byUrl.get(url);

      if (existing) {
        existing.rrfScore += rrfDelta;
        existing.backends.add(group.backend);
        // Keep richer title/snippet/published and bibliographic metadata
        if (raw.snippet.length > existing.hit.snippet.length) {
          existing.hit = { ...existing.hit, snippet: raw.snippet };
        }
        if (!existing.hit.published && raw.published) {
          existing.hit = { ...existing.hit, published: raw.published };
        }
        for (const key of ['doi', 'pmid', 'pmcid', 'journal', 'fullTextUrl'] as const) {
          if (!existing.hit[key] && raw[key]) existing.hit = { ...existing.hit, [key]: raw[key] };
        }
        if (!existing.hit.authors?.length && raw.authors?.length) existing.hit = { ...existing.hit, authors: raw.authors };
        if (!existing.hit.publicationTypes?.length && raw.publicationTypes?.length) {
          existing.hit = { ...existing.hit, publicationTypes: raw.publicationTypes };
        }
        if ((existing.hit.accessType === undefined || existing.hit.accessType === 'metadata') && raw.accessType) {
          existing.hit = { ...existing.hit, accessType: raw.accessType };
        }
      } else {
        byUrl.set(url, {
          hit: {
            ...raw,
            url,
            source: host,
            trust: raw.trust || trustTierFor(url),
          },
          rrfScore: rrfDelta,
          backends: new Set([group.backend]),
          titleTokens: titleTokens(raw.title),
        });
      }
    });
  }

  const scored: Array<{ candidate: Candidate; totalScore: number }> = [];

  for (const candidate of byUrl.values()) {
    const { hit } = candidate;
    const titleLower = hit.title.toLowerCase();
    const snippetLower = hit.snippet.toLowerCase();

    let termScore = 0;
    let matchedTerms = 0;
    for (const term of wanted) {
      if (titleLower.includes(term)) {
        termScore += 2.2;
        matchedTerms++;
      } else if (snippetLower.includes(term)) {
        termScore += 0.9;
        matchedTerms++;
      }
    }

    const coverageBonus = wanted.length > 0 ? (matchedTerms / wanted.length) * 1.8 : 0;
    const exactPhraseBonus =
      lowerPhrase.length >= 6 && titleLower.includes(lowerPhrase)
        ? 1.5
        : lowerPhrase.length >= 6 && snippetLower.includes(lowerPhrase)
          ? 0.75
          : 0;

    let freshnessBonus = 0;
    if (hit.published) {
      const age = Date.now() - Date.parse(hit.published);
      if (Number.isFinite(age) && age >= 0) {
        if (age < 3 * 24 * 60 * 60_000) freshnessBonus = 1.4;
        else if (age < 14 * 24 * 60 * 60_000) freshnessBonus = 0.85;
        else if (age < 90 * 24 * 60 * 60_000) freshnessBonus = 0.4;
      }
    }

    const consensusBonus = candidate.backends.size > 1 ? (candidate.backends.size - 1) * 0.65 : 0;
    const totalScore =
      candidate.rrfScore * 2.5 +
      termScore +
      coverageBonus +
      exactPhraseBonus +
      (TRUST_WEIGHT[hit.trust] ?? 0.45) +
      intentAffinityBonus(hit.source, intent) +
      freshnessBonus +
      consensusBonus;

    candidate.hit = {
      ...hit,
      score: Number(totalScore.toFixed(4)),
    };
    scored.push({ candidate, totalScore });
  }

  scored.sort((a, b) => b.totalScore - a.totalScore);

  // Dedupe same-domain identical normalized titles AND cross-domain near-identical headlines
  const kept: Candidate[] = [];
  const seenDomainTitle = new Set<string>();

  for (const { candidate } of scored) {
    const dtKey = `${candidate.hit.source}|${candidate.titleTokens.slice(0, 10).join(' ')}`;
    if (seenDomainTitle.has(dtKey)) continue;

    // Cross-domain syndication collapse (e.g. identical wire headline across 3 mirrors)
    const isNearDuplicate =
      candidate.titleTokens.length >= 5 &&
      kept.some((prev) => titleSimilarity(prev.titleTokens, candidate.titleTokens) >= 0.84);
    if (isNearDuplicate) continue;

    seenDomainTitle.add(dtKey);
    kept.push(candidate);
  }

  const limit = options.maxResults !== undefined && options.maxResults > 0
    ? Math.min(options.maxResults, kept.length)
    : kept.length;
  return kept.slice(0, limit).map((c) => c.hit);
}

/** Short-TTL LRU search cache + in-flight request coalescing. */
export class SearchCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<T>>();

  constructor(
    private readonly ttlMs = 3 * 60_000,
    private readonly maxEntries = 100,
    private readonly shouldCache: (value: T) => boolean = () => true,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Touch LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  async getOrRun(key: string, runner: () => Promise<T>): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const work = runner()
      .then((result) => {
        if (this.shouldCache(result)) this.set(key, result);
        return result;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, work);
    return work;
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }
}
