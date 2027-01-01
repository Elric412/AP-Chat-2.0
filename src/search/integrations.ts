/**
 * Search engine adapters for AP-Chat modes.
 *
 * Each helper is a thin, typed boundary over WorkspaceIntelligenceEngine. It
 * preserves the engine's coverage, freshness, verification and provenance
 * fields instead of turning ranked relevance into a truth claim.
 */

import type { WorkspaceIntelligenceEngine } from './engine';
import type {
  CodeNavigationResponse,
  ContextPackage,
  NavigationLocation,
  SearchRequest,
  SearchResponse,
  SearchTrace,
} from './types';

export interface WorkspaceEvidenceItem {
  path: string;
  lineStart: number;
  lineEnd: number;
  text: string;
  verified: boolean;
  stale: boolean;
  revision: string | null;
  reason: string;
  routes: string[];
  provenance: string[];
}

export interface WorkspaceEvidenceResult {
  query: string;
  evidence: WorkspaceEvidenceItem[];
  freshness: SearchResponse['freshness'];
  indexGeneration: number | null;
  coverage: SearchResponse['coverage'];
  truncated: boolean;
  abstained: boolean;
  notes: string[];
  searchIds: string[];
}

function evidenceFromResponse(response: SearchResponse): WorkspaceEvidenceResult {
  const routesByPath = new Map<string, string[]>();
  for (const result of response.results) routesByPath.set(result.path, result.routes);
  const evidence: WorkspaceEvidenceItem[] = (response.context?.excerpts ?? []).map((excerpt) => ({
    path: excerpt.path,
    lineStart: excerpt.startLine,
    lineEnd: excerpt.endLine,
    text: excerpt.text,
    verified: excerpt.verified,
    stale: excerpt.stale,
    revision: excerpt.revision,
    reason: excerpt.reason,
    routes: routesByPath.get(excerpt.path) ?? [],
    provenance: ['search-engine', ...(excerpt.verified ? ['content-hash-verified'] : ['stale-excerpt'])],
  }));
  if (evidence.length === 0 && response.context === null) {
    for (const result of response.results) {
      if (!result.excerpt) continue;
      evidence.push({
        path: result.path,
        lineStart: result.lineStart,
        lineEnd: result.lineEnd,
        text: result.excerpt,
        verified: false,
        stale: result.freshness !== 'fresh',
        revision: null,
        reason: result.reason,
        routes: result.routes,
        provenance: [...result.provenance, 'unassembled-excerpt'],
      });
    }
  }
  return {
    query: response.originalQuery,
    evidence,
    freshness: response.freshness,
    indexGeneration: response.indexGeneration,
    coverage: response.coverage,
    truncated: response.truncated,
    abstained: response.abstained,
    notes: response.notes,
    searchIds: [response.searchId],
  };
}

/** Research mode: local source evidence with citations, separate from external verification. */
export async function retrieveResearchEvidence(
  engine: WorkspaceIntelligenceEngine,
  query: string,
  options: Pick<SearchRequest, 'limit' | 'maxContextChars' | 'maxContextFiles' | 'freshness' | 'signal' | 'includePaths' | 'excludePaths' | 'extensions'> = {},
): Promise<WorkspaceEvidenceResult> {
  const response = await engine.search({
    query,
    limit: options.limit ?? 8,
    maxContextChars: options.maxContextChars ?? 8_000,
    maxContextFiles: options.maxContextFiles ?? 6,
    freshness: options.freshness ?? 'background',
    assembleContext: true,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.includePaths ? { includePaths: options.includePaths } : {}),
    ...(options.excludePaths ? { excludePaths: options.excludePaths } : {}),
    ...(options.extensions ? { extensions: options.extensions } : {}),
  });
  return evidenceFromResponse(response);
}

/**
 * Swarm helper: all subagents query the same shared engine and active generation
 * while each call keeps its own searchId, budget bounds and abort signal.
 */
export interface SwarmSearchSession {
  readonly workspaceId: string;
  /** Each subagent has its own identity, search budget, trace ids and signal. */
  search(subagentId: string, request: SearchRequest): Promise<WorkspaceEvidenceResult>;
  navigate(request: Parameters<WorkspaceIntelligenceEngine['codeNavigation']>[0]): Promise<CodeNavigationResponse>;
  trace(searchId: string): SearchTrace | null;
}

export function createSwarmSearchSession(engine: WorkspaceIntelligenceEngine): SwarmSearchSession {
  const usedPerSubagent = new Map<string, number>();
  return {
    workspaceId: engine.workspaceId,
    async search(subagentId, request) {
      const limit = Math.max(1, Math.min(30, request.limit ?? 10));
      const used = usedPerSubagent.get(subagentId) ?? 0;
      if (used >= 50) {
        return {
          query: request.query,
          evidence: [],
          freshness: 'unavailable',
          indexGeneration: null,
          coverage: 'ranked',
          truncated: true,
          abstained: true,
          notes: ['subagent search budget reached'],
          searchIds: [],
        };
      }
      usedPerSubagent.set(subagentId, used + 1);
      const response = await engine.search({ ...request, limit, assembleContext: request.assembleContext !== false });
      return evidenceFromResponse(response);
    },
    navigate(request) {
      return engine.codeNavigation(request);
    },
    trace(searchId) {
      return engine.trace(searchId);
    },
  };
}

/** RLM helper: return the smallest bounded source regions that the engine found. */
export interface RlmRegion {
  path: string;
  startLine: number;
  endLine: number;
  symbolName: string | null;
  excerpt: string | null;
  verified: boolean;
  routes: string[];
}

export async function retrieveRlmRegions(
  engine: WorkspaceIntelligenceEngine,
  query: string,
  options: { maxRegions?: number; maxChars?: number; signal?: AbortSignal } = {},
): Promise<{ regions: RlmRegion[]; freshness: SearchResponse['freshness']; abstained: boolean; notes: string[] }> {
  const maxRegions = Math.max(1, Math.min(12, options.maxRegions ?? 4));
  const maxChars = Math.max(400, Math.min(12_000, options.maxChars ?? 4_000));
  const response = await engine.search({
    query,
    limit: maxRegions,
    freshness: 'background',
    assembleContext: true,
    maxContextFiles: maxRegions,
    maxContextChars: maxChars,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const excerpts = response.context?.excerpts ?? [];
  const regions: RlmRegion[] = [];
  for (const result of response.results.slice(0, maxRegions)) {
    const excerpt = excerpts.find((entry) => entry.path === result.path && entry.startLine <= result.lineEnd && entry.endLine >= result.lineStart);
    regions.push({
      path: result.path,
      startLine: excerpt?.startLine ?? result.lineStart,
      endLine: excerpt?.endLine ?? result.lineEnd,
      symbolName: result.symbolName,
      excerpt: excerpt?.text ?? null,
      verified: excerpt?.verified ?? false,
      routes: result.routes,
    });
  }
  return { regions, freshness: response.freshness, abstained: response.abstained, notes: response.notes };
}

/** Toolsmith helper: find existing tools, adapters, scripts, dependencies and tests before creating a new tool. */
export interface ExistingImplementationCandidates {
  implementations: Array<{ path: string; symbolName: string | null; reason: string; routes: string[] }>;
  relatedTests: string[];
  unresolved: boolean;
}

export async function findExistingToolImplementations(
  engine: WorkspaceIntelligenceEngine,
  intent: string,
  options: { limit?: number } = {},
): Promise<ExistingImplementationCandidates> {
  const response = await engine.search({
    query: intent,
    intent: 'symbol_lookup',
    limit: Math.max(1, Math.min(20, options.limit ?? 8)),
    freshness: 'background',
    assembleContext: false,
  });
  if (response.abstained || response.results.length === 0) {
    return { implementations: [], relatedTests: [], unresolved: true };
  }
  const relatedTests = new Set<string>();
  for (const result of response.results.slice(0, 4)) {
    const navigation = await engine.codeNavigation({ action: 'related_tests', path: result.path });
    for (const test of navigation.relatedTests) relatedTests.add(test);
  }
  return {
    implementations: response.results.map((result) => ({
      path: result.path,
      symbolName: result.symbolName,
      reason: result.reason,
      routes: result.routes,
    })),
    relatedTests: [...relatedTests],
    unresolved: false,
  };
}

/** APNI-X helper: compact evidence from traces. Ranking is never treated as correctness. */
export interface SearchLearningEvidence {
  searches: number;
  byQueryClass: Record<string, number>;
  routeUse: Record<string, number>;
  averageDurationMs: number;
  fallbackCount: number;
  staleCount: number;
  truncatedCount: number;
  cancelledCount: number;
  errorCount: number;
  zeroResultCount: number;
}

export function summarizeSearchTracesForLearning(traces: readonly SearchTrace[]): SearchLearningEvidence {
  const byQueryClass: Record<string, number> = {};
  const routeUse: Record<string, number> = {};
  let totalDuration = 0;
  let fallbackCount = 0;
  let staleCount = 0;
  let truncatedCount = 0;
  let cancelledCount = 0;
  let errorCount = 0;
  let zeroResultCount = 0;
  for (const trace of traces) {
    byQueryClass[trace.queryClass] = (byQueryClass[trace.queryClass] ?? 0) + 1;
    for (const route of trace.routes) routeUse[route.route] = (routeUse[route.route] ?? 0) + 1;
    totalDuration += trace.latencyMs.total;
    if (trace.routes.some((route) => route.candidates === 0)) fallbackCount += 1;
    if (trace.freshness === 'stale' || trace.freshness === 'possibly_stale') staleCount += 1;
    if (trace.truncated) truncatedCount += 1;
    if (trace.cancelled) cancelledCount += 1;
    if (trace.errors.length > 0) errorCount += trace.errors.length;
    if (trace.candidateCounts.final === 0) zeroResultCount += 1;
  }
  return {
    searches: traces.length,
    byQueryClass,
    routeUse,
    averageDurationMs: traces.length === 0 ? 0 : Number((totalDuration / traces.length).toFixed(2)),
    fallbackCount,
    staleCount,
    truncatedCount,
    cancelledCount,
    errorCount,
    zeroResultCount,
  };
}

/** Normalize a context package into research citations without mutating the source. */
export function citationsFromContextPackage(context: ContextPackage): Array<{ path: string; startLine: number; endLine: number; revision: string | null }> {
  return context.excerpts.map((excerpt) => ({
    path: excerpt.path,
    startLine: excerpt.startLine,
    endLine: excerpt.endLine,
    revision: excerpt.revision,
  }));
}

export type { NavigationLocation };
