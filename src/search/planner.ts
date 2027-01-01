/**
 * Deterministic query planner and candidate fusion.
 *
 * Routing uses explicit signals first — quotes, regex syntax, path shape,
 * identifier shape and explicit intent words — before any statistical route.
 * An exact-search intent is never silently downgraded to ranked retrieval.
 */

import type { QueryClass, RetrievalCandidate, RetrievalRoute } from './types';
import { identifierTerms, isExactIdentifierShape, QUERY_STOPWORDS, tokenizeCode } from './language';

export interface QueryPlan {
  original: string;
  normalized: string;
  queryClass: QueryClass;
  terms: string[];
  expandedQueries: string[];
  exactLiteral: string | null;
  regexPattern: string | null;
  regexFlags: string;
  routes: RetrievalRoute[];
  pathQuery: string | null;
  isExact: boolean;
}

const EXACT_INTENT = /\b(all|every|each|exhaustive|occurrence|occurrences|count|list every|find all)\b/i;
const IMPACT_INTENT = /\b(impact|break|breaks|affected|dependents?|downstream|safe to change|regression)\b/i;
const DEPENDENCY_INTENT = /\b(depends on|dependencies|dependency|imports?|used by|who calls|callers?|callees?|references?)\b/i;
const ARCHITECTURE_INTENT = /\b(architecture|overview|how does .* work|design|structure|flow|pipeline)\b/i;
const SYMBOL_INTENT = /\b(definition|define[sd]?|where is .* defined|symbol|declaration|implemented|implementations?|class|function|method|interface|type)\b/i;
const HISTORY_INTENT = /\b(history|commit|changed|recent changes|changelog|git blame)\b/i;
const TRACE_INTENT = /\b(trace|stack trace|stacktrace|exception|error path|diagnos)\b/i;
const FILE_HINT = /(\*|\.(?:[cm]?[jt]sx?|py|rs|go|java|json|ya?ml|toml|md|css|html|sql)\b|\/[\w.-]+\/)/i;

export function classifyQuery(query: string, override?: QueryClass | 'auto'): QueryClass {
  if (override && override !== 'auto') return override;
  const raw = query.trim();
  if (!raw) return 'conceptual';

  const quoted = /^"([^"]+)"$/.exec(raw) ?? /^'([^']+)'$/.exec(raw);
  if (quoted) return 'exact_literal';

  if (raw.startsWith('regex:')) return 'regex';
  if (/^\/.+\/[imsug]*$/.test(raw)) return 'regex';
  if (EXACT_INTENT.test(raw) && !IMPACT_INTENT.test(raw) && !DEPENDENCY_INTENT.test(raw)) return 'exhaustive_occurrence';
  if (IMPACT_INTENT.test(raw)) return 'change_impact';
  if (DEPENDENCY_INTENT.test(raw)) return 'dependency_analysis';
  if (TRACE_INTENT.test(raw)) return 'trace_to_code';
  if (HISTORY_INTENT.test(raw)) return 'historical';
  if (SYMBOL_INTENT.test(raw)) return 'symbol_lookup';
  if (FILE_HINT.test(raw) && raw.split(/\s+/).length <= 3) return 'file_discovery';
  if (ARCHITECTURE_INTENT.test(raw)) return 'architectural';
  if (/^[A-Za-z_$][\w$]*$/.test(raw) && isExactIdentifierShape(raw)) return 'identifier_lookup';
  return 'conceptual';
}

function stripQuotes(value: string): string {
  return value.replace(/^["'`]|["'`]$/g, '');
}

function morphologyVariants(term: string): string[] {
  const variants: string[] = [];
  const add = (value: string): void => {
    if (value.length >= 3 && value !== term && !variants.includes(value)) variants.push(value);
  };
  if (term.endsWith('ization') && term.length > 8) add(`${term.slice(0, -7)}ize`);
  if (term.endsWith('isation') && term.length > 8) add(`${term.slice(0, -7)}ise`);
  if (term.endsWith('ation') && term.length > 6) add(`${term.slice(0, -5)}ate`);
  if (term.endsWith('tion') && term.length > 5) add(term.slice(0, -4));
  if (term.endsWith('ing') && term.length > 5) {
    const stem = term.slice(0, -3);
    add(stem);
    add(`${stem}e`);
  }
  if (term.endsWith('ed') && term.length > 4) add(term.slice(0, -2));
  if (term.endsWith('ies') && term.length > 4) add(`${term.slice(0, -3)}y`);
  if (term.endsWith('es') && term.length > 4) add(term.slice(0, -2));
  if (term.endsWith('s') && term.length > 3) add(term.slice(0, -1));
  if (!term.endsWith('s')) add(`${term}s`);
  return variants.slice(0, 4);
}

export function decomposeQuery(query: string, queryClass: QueryClass): QueryPlan {
  const original = query.trim();
  const normalized = stripQuotes(original);
  let exactLiteral: string | null = null;
  let regexPattern: string | null = null;
  let regexFlags = '';

  if (normalized.startsWith('regex:')) {
    regexPattern = normalized.slice('regex:'.length).trim();
  } else if (/^\/.+\/[imsug]*$/.test(normalized)) {
    const lastSlash = normalized.lastIndexOf('/');
    regexPattern = normalized.slice(1, lastSlash);
    regexFlags = normalized.slice(lastSlash + 1);
  }
  if (queryClass === 'exact_literal' || queryClass === 'exhaustive_occurrence') {
    exactLiteral = stripQuotes(normalized);
  }
  if (queryClass === 'regex' && regexPattern === null) {
    regexPattern = stripQuotes(original);
  }

  const seed = exactLiteral ?? normalized.replace(/^(find|show|locate|list|search for|where is|what is|who calls)\s+/i, '');
  const rawTokens = seed.split(/[\s,;()[\]{}"'`]+/).filter(Boolean);
  const terms: string[] = [];
  const seenTerms = new Set<string>();
  for (const token of rawTokens) {
    const camelTerms = tokenizeCode(token).terms.length > 0 ? tokenizeCode(token).terms : [token.toLowerCase()];
    for (const term of camelTerms) {
      if (term.length < 2 || QUERY_STOPWORDS.has(term) || seenTerms.has(term)) continue;
      seenTerms.add(term);
      terms.push(term);
      if (terms.length >= 24) break;
    }
    if (terms.length >= 24) break;
  }
  if (terms.length === 0 && seed) terms.push(seed.toLowerCase());

  const variants = new Set<string>();
  for (const term of terms) {
    for (const variant of morphologyVariants(term)) {
      if (!seenTerms.has(variant) && variant.length >= 3) variants.add(variant);
      if (variants.size >= 6) break;
    }
    if (variants.size >= 6) break;
  }
  const expandedQueries = [...variants].slice(0, 4);

  const routes = routesFor(queryClass, original);
  const pathQuery = extractPathQuery(original, queryClass);

  return {
    original,
    normalized,
    queryClass,
    terms: terms.length > 0 ? terms : normalized ? [normalized.toLowerCase()] : [],
    expandedQueries,
    exactLiteral,
    regexPattern,
    regexFlags,
    routes,
    pathQuery,
    isExact: queryClass === 'exact_literal' || queryClass === 'exhaustive_occurrence' || queryClass === 'regex',
  };
}

function routesFor(queryClass: QueryClass, query: string): RetrievalRoute[] {
  switch (queryClass) {
    case 'exact_literal':
    case 'exhaustive_occurrence':
    case 'regex':
      return ['grep'];
    case 'file_discovery':
      return ['path', 'filename'];
    case 'identifier_lookup':
      return ['symbol', 'filename', 'lexical'];
    case 'symbol_lookup':
      return ['symbol', 'lexical', 'graph'];
    case 'dependency_analysis':
    case 'change_impact':
      return ['symbol', 'graph', 'lexical'];
    case 'historical':
    case 'trace_to_code':
      return ['lexical', 'symbol', 'graph'];
    case 'architectural':
      return ['filename', 'path', 'symbol', 'lexical', 'semantic', 'graph'];
    case 'conceptual':
    default:
      return /\*/.test(query) ? ['path', 'filename', 'lexical'] : ['symbol', 'filename', 'path', 'lexical', 'semantic', 'graph'];
  }
}

function extractPathQuery(query: string, queryClass: QueryClass): string | null {
  const raw = query.trim();
  if (queryClass === 'file_discovery') {
    const token = raw.split(/\s+/).find((entry) => /[*./\\]|\.(ts|tsx|js|jsx|py|rs|go|java|json|md|ya?ml)$/i.test(entry));
    if (token) return stripQuotes(token);
    return stripQuotes(raw);
  }
  const tokens = raw.split(/\s+/).map(stripQuotes);
  const candidate = tokens.find((token) => /\.[a-z0-9]{1,6}$/i.test(token) || token.includes('/'));
  return candidate ?? null;
}

// ─── Candidate fusion (Reciprocal Rank Fusion) ───────────────────────────

export const RRF_K = 60;

/**
 * Route weights. These are explicit configuration, not hidden constants: a
 * benchmark record can adjust them and every search trace records the values
 * used, so a change is measurable rather than folklore.
 */
export const DEFAULT_ROUTE_WEIGHTS: Record<RetrievalRoute, number> = {
  path: 1.0,
  filename: 1.15,
  lexical: 1.0,
  symbol: 1.45,
  semantic: 0.85,
  graph: 0.65,
  grep: 1.0,
};

export interface FusedCandidate extends RetrievalCandidate {
  rrfScore: number;
  routeRanks: Partial<Record<RetrievalRoute, number>>;
  routes: RetrievalRoute[];
  matchedTerms: string[];
  profiles: string[];
}

export function candidateKey(candidate: Pick<RetrievalCandidate, 'path' | 'symbolId' | 'lineStart' | 'route'>): string {
  if (candidate.symbolId) return `sym:${candidate.symbolId}`;
  if (candidate.route === 'path' || candidate.route === 'filename') return `file:${candidate.path}`;
  return `file:${candidate.path}`;
}

export interface FuseInput {
  candidates: readonly RetrievalCandidate[];
  weights?: Partial<Record<RetrievalRoute, number>>;
  k?: number;
}

export function fuseCandidates(input: FuseInput): FusedCandidate[] {
  const weights = { ...DEFAULT_ROUTE_WEIGHTS, ...(input.weights ?? {}) };
  const k = input.k ?? RRF_K;
  const fused = new Map<string, FusedCandidate>();

  for (const candidate of input.candidates) {
    const key = candidateKey(candidate);
    const weight = weights[candidate.route] ?? 1;
    const contribution = weight / (k + Math.max(1, candidate.routeRank));
    const existing = fused.get(key);
    if (!existing) {
      fused.set(key, {
        ...candidate,
        rrfScore: contribution,
        routeRanks: { [candidate.route]: candidate.routeRank },
        routes: [candidate.route],
        matchedTerms: [...(candidate.matchedTerms ?? [])],
        profiles: candidate.profile ? [candidate.profile] : [],
      });
      continue;
    }
    existing.rrfScore += contribution;
    for (const term of candidate.matchedTerms ?? []) {
      if (!existing.matchedTerms.includes(term)) existing.matchedTerms.push(term);
    }
    if (candidate.profile && !existing.profiles.includes(candidate.profile)) existing.profiles.push(candidate.profile);
    existing.routeRanks[candidate.route] = candidate.routeRank;
    if (!existing.routes.includes(candidate.route)) existing.routes.push(candidate.route);
    if (existing.excerpt === null && candidate.excerpt !== null) existing.excerpt = candidate.excerpt;
    if (existing.symbolId === null && candidate.symbolId !== null) {
      existing.symbolId = candidate.symbolId;
      existing.symbolName = candidate.symbolName;
      existing.symbolKind = candidate.symbolKind;
      existing.lineStart = candidate.lineStart;
      existing.lineEnd = candidate.lineEnd;
      existing.byteStart = candidate.byteStart;
      existing.byteEnd = candidate.byteEnd;
      existing.contentHash = candidate.contentHash;
    }
    if (candidate.routeScore > existing.routeScore) {
      existing.routeScore = candidate.routeScore;
      existing.reason = candidate.reason;
    }
  }

  // Preserve deterministic ordering before reranking.
  return [...fused.values()].sort((a, b) => b.rrfScore - a.rrfScore || a.path.localeCompare(b.path) || a.lineStart - b.lineStart);
}

/** Reciprocal rank fusion score for diagnostics and tests. */
export function rrfScore(rank: number, weight = 1, k = RRF_K): number {
  return weight / (k + Math.max(1, rank));
}

export function isExactIdentifierTerm(term: string): boolean {
  return isExactIdentifierShape(term);
}

export function identifierPartsFor(term: string): string[] {
  return identifierTerms(term);
}
