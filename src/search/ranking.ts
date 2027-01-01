/**
 * Deterministic code-aware reranking.
 *
 * Relevance is a heuristic ordering score, never a probability of correctness
 * and never source verification. Diversity rules drop near-duplicate evidence
 * for ranked discovery only; exhaustive grep never passes through this module.
 */

import type { IndexFreshness, QueryClass, RankedResult, SearchMatch } from './types';
import type { FusedCandidate } from './planner';
import type { LoadedGeneration } from './index-lifecycle';
import { fuzzyScore } from './lexical';

export interface RerankContext {
  terms: string[];
  exactTerms: string[];
  queryClass: QueryClass;
  freshness: IndexFreshness;
  loaded: LoadedGeneration;
}

export interface ScoredCandidate extends FusedCandidate {
  relevanceScore: number;
  confidence: 'strong' | 'partial' | 'weak';
  matchedTerms: string[];
}

const STRONG_THRESHOLD = 4.2;
const PARTIAL_THRESHOLD = 2.0;
const MIN_RELEVANCE = 0.85;

function addTermHits(terms: readonly string[], text: string, target: Set<string>): void {
  const lower = text.toLowerCase();
  for (const term of terms) {
    if (lower.includes(term)) target.add(term);
  }
}

export function rankCandidates(fused: readonly FusedCandidate[], context: RerankContext, limit: number): { results: RankedResult[]; allScored: ScoredCandidate[] } {
  const scored: ScoredCandidate[] = [];
  for (const candidate of fused) {
    const doc = context.loaded.fileByPath.get(candidate.path);
    const symbol = candidate.symbolId ? context.loaded.graph.symbolsById.get(candidate.symbolId) : undefined;
    const haystack = [
      candidate.symbolName ?? '',
      symbol?.qualifiedName ?? '',
      candidate.path,
      symbol?.signature ?? '',
      symbol?.doc ?? '',
      candidate.excerpt ?? '',
    ].join('\n');
    const matched = new Set<string>(candidate.matchedTerms ?? []);
    addTermHits(context.terms, haystack, matched);
    const text = haystack.toLowerCase();

    let score = candidate.rrfScore * 100;
    const features: string[] = [];

    let exactIdentifier = false;
    for (const exact of context.exactTerms) {
      if (!exact || exact.length < 3) continue;
      if (symbol && (symbol.name === exact || symbol.qualifiedName === exact)) exactIdentifier = true;
      if (candidate.path.includes(exact)) exactIdentifier = true;
    }
    if (exactIdentifier) {
      score += 3.0;
      features.push('exact identifier');
    }

    const symbolNameLower = (candidate.symbolName ?? '').toLowerCase();
    const qualifiedLower = (symbol?.qualifiedName ?? '').toLowerCase();
    if (symbolNameLower && context.terms.some((term) => term === symbolNameLower || term === qualifiedLower)) {
      score += 2.6;
      features.push('symbol definition');
    } else if (symbolNameLower && context.terms.some((term) => symbolNameLower.startsWith(term) || symbolNameLower.includes(term))) {
      score += 1.2;
      features.push('symbol name');
    }
    if (qualifiedLower && context.terms.some((term) => qualifiedLower.includes(term))) {
      score += 0.9;
    }

    const coverage = context.terms.length > 0 ? matched.size / context.terms.length : 0;
    score += coverage * 2.2;
    if (coverage >= 0.99 && context.terms.length > 0) features.push('query term coverage');

    const pathLower = candidate.path.toLowerCase();
    const pathTermHits = context.terms.filter((term) => pathLower.includes(term)).length;
    const pathCoverage = context.terms.length > 0 ? pathTermHits / context.terms.length : 0;
    if (pathTermHits > 0) {
      score += 0.6 + pathCoverage * 1.8;
      features.push(pathCoverage >= 0.5 ? 'path term coverage' : 'path match');
    }
    const filename = pathLower.slice(pathLower.lastIndexOf('/') + 1);
    for (const term of context.terms) {
      if (term.length >= 4 && fuzzyScore(filename, term) !== null) {
        score += 0.35;
        break;
      }
    }
    if (symbol?.doc) {
      const docLower = symbol.doc.toLowerCase();
      if (context.terms.some((term) => docLower.includes(term))) score += 0.5;
    }
    if (symbol) score += 0.4;
    if (candidate.routes.includes('graph')) score += 0.45;
    if (candidate.routes.length > 1) {
      score += (candidate.routes.length - 1) * 0.75;
      features.push('route agreement');
    }
    if (doc?.fileKind === 'test' && (context.queryClass === 'symbol_lookup' || context.queryClass === 'identifier_lookup')) {
      score -= 0.4;
    }
    // Related test presence: a tested source unit is useful evidence.
    if (doc && context.loaded.graph.incoming.get(doc.fileId)?.some((edge) => edge.relationshipType === 'tested_by')) {
      score += 0.3;
    }
    if (context.freshness === 'stale') score -= 0.45;
    if (context.freshness === 'possibly_stale' || context.freshness === 'indexing') score -= 0.15;
    if (context.terms.length === 0) score = Math.min(score, 0.5);

    const confidence: ScoredCandidate['confidence'] =
      score >= STRONG_THRESHOLD && (exactIdentifier || features.includes('symbol definition') || coverage >= 0.75)
        ? 'strong'
        : score >= PARTIAL_THRESHOLD
          ? 'partial'
          : 'weak';

    const reasons = [candidate.reason, ...features].filter(Boolean);
    scored.push({
      ...candidate,
      relevanceScore: Number(score.toFixed(4)),
      confidence,
      matchedTerms: [...matched],
      reason: [...new Set(reasons)].join('; '),
    });
  }

  scored.sort((a, b) => b.relevanceScore - a.relevanceScore || a.path.localeCompare(b.path) || a.lineStart - b.lineStart);

  const selected: ScoredCandidate[] = [];
  const perFile = new Map<string, number>();
  for (const candidate of scored) {
    if (candidate.relevanceScore < MIN_RELEVANCE) continue;
    if (selected.length >= limit) break;
    const fileCount = perFile.get(candidate.path) ?? 0;
    if (fileCount >= 2) continue;
    const overlaps = selected.some((existing) => {
      if (existing.path !== candidate.path) return false;
      if (existing.symbolId && existing.symbolId === candidate.symbolId) return true;
      const overlapStart = Math.max(existing.lineStart, candidate.lineStart);
      const overlapEnd = Math.min(existing.lineEnd, candidate.lineEnd);
      if (overlapEnd < overlapStart) return false;
      const overlap = overlapEnd - overlapStart + 1;
      const smaller = Math.min(existing.lineEnd - existing.lineStart + 1, candidate.lineEnd - candidate.lineStart + 1);
      if (smaller <= 0) return false;
      // A nested higher-scoring symbol keeps its child only when the child is
      // the stronger result; otherwise the redundant nested chunk is dropped.
      return overlap / smaller > 0.6 && existing.relevanceScore >= candidate.relevanceScore * 0.95;
    });
    if (overlaps) continue;
    perFile.set(candidate.path, fileCount + 1);
    selected.push(candidate);
  }

  const results: RankedResult[] = selected.map((candidate) => {
    const doc = context.loaded.fileByPath.get(candidate.path);
    return {
      path: candidate.path,
      lineStart: candidate.lineStart,
      lineEnd: candidate.lineEnd,
      byteStart: candidate.byteStart,
      byteEnd: candidate.byteEnd,
      symbolId: candidate.symbolId,
      symbolName: candidate.symbolName,
      symbolKind: candidate.symbolKind,
      kind: candidate.symbolId ? 'symbol' : doc?.fileKind === 'documentation' ? 'doc_section' : doc?.fileKind === 'config' || doc?.fileKind === 'manifest' ? 'config' : 'file',
      relevanceScore: candidate.relevanceScore,
      confidence: candidate.confidence,
      matchedTerms: candidate.matchedTerms,
      routes: candidate.routes,
      routeRanks: candidate.routeRanks,
      reason: candidate.reason,
      excerpt: candidate.excerpt,
      contentHash: doc?.contentHash ?? candidate.contentHash,
      freshness: context.freshness,
      provenance: [
        ...candidate.routes.map((route) => `route:${route}`),
        ...(candidate.symbolId ? ['index:structural'] : ['index:lexical']),
      ],
    };
  });

  return { results, allScored: scored };
}

export function rankExactMatches(matches: readonly SearchMatch[], freshness: IndexFreshness, provenance: readonly string[]): RankedResult[] {
  return matches.map((match, index) => ({
    path: match.path,
    lineStart: match.lineStart,
    lineEnd: match.lineEnd,
    byteStart: match.byteStart,
    byteEnd: match.byteEnd,
    symbolId: null,
    symbolName: null,
    symbolKind: null,
    kind: 'file' as const,
    relevanceScore: Number((100 - index * 0.001).toFixed(3)),
    confidence: 'strong' as const,
    matchedTerms: [],
    routes: ['grep' as const],
    routeRanks: { grep: index + 1 },
    reason: `${match.matchKind} match in the declared scope`,
    excerpt: match.excerpt,
    contentHash: null,
    freshness,
    provenance: [...provenance],
  }));
}
