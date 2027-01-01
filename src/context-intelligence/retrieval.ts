/**
 * Progressive retrieval.
 *
 * Cheap sources are queried first (exact identifiers, paths), then lexical
 * search, then deeper retrieval only when the cheap stages did not produce
 * enough evidence. Ranking keeps independent signals instead of collapsing
 * them into one opaque score, and diversity stops one source from filling the
 * package with near-duplicates.
 *
 * Nothing here authorizes access: a source's own access check runs before its
 * `search` function returns anything.
 */

import type { ContextCandidate } from './types';

export type RetrievalStrategy = 'exact' | 'path' | 'bm25' | 'keyword' | 'vector' | 'graph' | 'temporal' | 'memory' | 'skill' | 'design';

export interface RetrievalNeed {
  readonly text: string;
  readonly identifiers?: readonly string[];
  readonly paths?: readonly string[];
  readonly limit?: number;
  /** Relevance below which a deeper stage is worth running. */
  readonly sufficiencyThreshold?: number;
  readonly signal?: AbortSignal;
}

export interface RetrievedItem {
  readonly id: string;
  readonly sourceType: ContextCandidate['sourceType'];
  readonly content: string;
  readonly provenance: string;
  readonly trust: ContextCandidate['trust'];
  readonly revision: string;
  readonly tokens: number;
  readonly relevance: number;
  readonly evidenceQuality: number;
  readonly freshness: number;
  readonly strategy: RetrievalStrategy;
  readonly query: string;
  readonly dependencies?: readonly string[];
}

export interface RetrievalSource {
  readonly id: string;
  readonly strategy: RetrievalStrategy;
  /** Depth: 1 = cheap, 2 = lexical, 3 = deep. */
  readonly depth: 1 | 2 | 3;
  search(need: RetrievalNeed): Promise<readonly RetrievedItem[]>;
}

export interface RankedEvidence {
  readonly item: RetrievedItem;
  readonly fusedScore: number;
  readonly signals: Readonly<Record<string, number>>;
  readonly reasons: readonly string[];
}

export interface RetrievalResult {
  readonly ranked: readonly RankedEvidence[];
  readonly strategiesRun: readonly string[];
  readonly strategiesSkipped: readonly { readonly id: string; readonly reason: string }[];
  readonly stages: number;
}

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9_./-]+/).filter((token) => token.length > 2);
}

/** Lexical overlap used to sanity-check a source's self-reported relevance. */
export function lexicalOverlap(query: string, content: string): number {
  const queryTokens = new Set(tokenize(query));
  if (queryTokens.size === 0) return 0;
  const contentTokens = new Set(tokenize(content));
  let hits = 0;
  for (const token of queryTokens) if (contentTokens.has(token)) hits += 1;
  return hits / queryTokens.size;
}

/** Reciprocal-rank fusion across strategies; independent of score scale. */
export function reciprocalRankFusion(
  rankings: readonly (readonly RetrievedItem[])[],
  k = 60,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((item, index) => {
      const current = scores.get(item.id) ?? 0;
      scores.set(item.id, current + 1 / (k + index + 1));
    });
  }
  return scores;
}

function fusionTop(result: Map<string, number>): number {
  let top = 0;
  for (const value of result.values()) top = Math.max(top, value);
  return top;
}

/**
 * Maximal marginal relevance: high relevance, low similarity to what is
 * already selected. Similarity is content-token overlap and source identity.
 */
export function selectDiverse(
  ranked: readonly RankedEvidence[],
  limit: number,
  lambda = 0.7,
): readonly RankedEvidence[] {
  const selected: RankedEvidence[] = [];
  const remaining = [...ranked];
  while (selected.length < limit && remaining.length > 0) {
    let bestIndex = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const entry = remaining[i];
      let maxSimilarity = 0;
      for (const chosen of selected) {
        const similarity = Math.max(
          chosen.item.id === entry.item.id ? 1 : 0,
          chosen.item.provenance === entry.item.provenance ? 0.6 : 0,
          lexicalOverlap(chosen.item.content.slice(0, 400), entry.item.content.slice(0, 400)),
        );
        maxSimilarity = Math.max(maxSimilarity, similarity);
      }
      const score = lambda * entry.fusedScore - (1 - lambda) * maxSimilarity;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    selected.push(remaining.splice(bestIndex, 1)[0]);
  }
  return selected;
}

/**
 * Rank retrieved evidence. Each signal is reported, so an inspect view can say
 * why an item was selected rather than showing one unexplained number.
 */
export function rankEvidence(
  items: readonly RetrievedItem[],
  need: RetrievalNeed,
  fusion: Map<string, number> = reciprocalRankFusion([items]),
): readonly RankedEvidence[] {
  const topFusion = Math.max(1e-9, fusionTop(fusion));
  return items.map((item) => {
    const overlap = lexicalOverlap(need.text, item.content);
    const signals: Record<string, number> = {
      relevance: item.relevance,
      lexical: overlap,
      fusion: (fusion.get(item.id) ?? 0) / topFusion,
      evidence: item.evidenceQuality,
      freshness: item.freshness,
      cost: 1 / Math.max(1, Math.log2(2 + item.tokens / 100)),
    };
    const fusedScore =
      signals.relevance * 0.3 +
      signals.lexical * 0.15 +
      signals.fusion * 0.2 +
      signals.evidence * 0.2 +
      signals.freshness * 0.1 +
      signals.cost * 0.05;
    const reasons: string[] = [];
    if (signals.relevance >= 0.6) reasons.push('high relevance');
    if (signals.lexical >= 0.4) reasons.push('query terms present');
    if (item.evidenceQuality >= 0.7) reasons.push('strong source provenance');
    if (item.freshness < 0.5) reasons.push('stale source, ranked down');
    if (item.tokens > 4_000) reasons.push('large source, cost penalty applied');
    return { item, fusedScore, signals, reasons };
  }).sort((a, b) => b.fusedScore - a.fusedScore || a.item.id.localeCompare(b.item.id));
}

export interface ProgressiveRetrievalOptions {
  readonly sources: readonly RetrievalSource[];
  readonly need: RetrievalNeed;
  /** Stop adding stages once this many items are above threshold. */
  readonly sufficientCount?: number;
  readonly maxStages?: 1 | 2 | 3;
}

/**
 * Run retrieval stages from cheapest to deepest. A later stage runs only if the
 * earlier ones did not produce enough material.
 */
export async function progressiveRetrieve(options: ProgressiveRetrievalOptions): Promise<RetrievalResult> {
  const { need } = options;
  const threshold = need.sufficiencyThreshold ?? 0.35;
  const sufficientCount = options.sufficientCount ?? Math.min(5, need.limit ?? 8);
  const maxStages = options.maxStages ?? 3;
  const strategiesRun: string[] = [];
  const strategiesSkipped: { id: string; reason: string }[] = [];
  const rankings: RetrievedItem[][] = [];
  const seen = new Set<string>();
  let stage = 0;

  for (let depth = 1; depth <= maxStages; depth++) {
    if (need.signal?.aborted) break;
    const sources = options.sources.filter((source) => source.depth === depth);
    if (sources.length === 0) continue;
    const sufficient = rankings.flat().filter((item) => item.relevance >= threshold).length;
    if (stage > 0 && sufficient >= sufficientCount) {
      for (const source of sources) {
        strategiesSkipped.push({ id: source.id, reason: `stage ${depth} skipped: ${sufficient} sufficient results already found` });
      }
      continue;
    }
    stage += 1;
    const results = await Promise.all(sources.map(async (source) => {
      try {
        return { source, items: await source.search(need) };
      } catch {
        return { source, items: [] as readonly RetrievedItem[] };
      }
    }));
    for (const { source, items } of results) {
      strategiesRun.push(source.id);
      const fresh = items.filter((item) => !seen.has(item.id));
      for (const item of fresh) seen.add(item.id);
      rankings.push(fresh);
    }
  }

  const all = rankings.flat();
  const fusion = reciprocalRankFusion(rankings);
  const ranked = rankEvidence(all, need, fusion);
  return { ranked, strategiesRun, strategiesSkipped, stages: stage };
}
