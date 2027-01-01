/**
 * Workspace intelligence engine.
 *
 * Owns workspace containment, the active immutable index generation, shared
 * index builds, the three retrieval contracts (grep, search, code navigation),
 * context assembly, result verification and search traces.
 *
 * One engine instance serves one workspace root. Concurrent queries read the
 * same active generation; a refresh builds a new generation and publishes it
 * atomically, so a search never observes a partially updated index.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  CodeNavigationRequest,
  CodeNavigationResponse,
  ContextPackage,
  GrepReport,
  GrepRequest,
  IndexFreshness,
  IndexStatus,
  NavigationAction,
  NavigationLocation,
  QueryClass,
  RankedResult,
  RelationshipRecord,
  RetrievalCandidate,
  RetrievalRoute,
  SearchRequest,
  SearchResponse,
  SearchTrace,
  SymbolRecord,
} from './types';
import { SEARCH_SCHEMA_VERSION } from './types';
import { WorkspaceRoot } from './workspace';
import { runGrep } from './grep';
import { normalizeRelativePath } from './workspace';
import { searchPaths } from './lexical';
import {
  buildGeneration,
  checkGenerationFreshness,
  describeIndexStatus,
  SearchIndexStore,
  type LoadedGeneration,
} from './index-lifecycle';
import {
  classifyQuery,
  decomposeQuery,
  fuseCandidates,
  type QueryPlan,
} from './planner';
import { rankCandidates, rankExactMatches } from './ranking';
import { assembleContext } from './context';
import { findSymbols, findSymbolAtLine, traverseGraph } from './graph';
import { TraceStore, queryHashOf, redactQueryPreview } from './trace';
import { SemanticRankingLane, type SemanticProvider } from './semantic';
import { runLspLane, type LspNavigationBridge } from './lsp-bridge';

export interface SearchEngineOptions {
  workspaceId: string;
  root: string;
  allowedRoots?: readonly string[];
  storeDir?: string;
  semantic?: SemanticProvider;
  remoteEmbeddingAuthorized?: boolean;
  lsp?: LspNavigationBridge | null;
  watch?: boolean;
  maxFileBytes?: number;
}

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 20;
const MAX_ENGINES = 16;

function defaultStoreDir(): string {
  return process.env.AP_CHAT_SEARCH_INDEX_DIR ?? path.join(os.tmpdir(), 'ap-chat-search-index');
}

export class WorkspaceIntelligenceEngine {
  public readonly workspaceId: string;
  public readonly root: WorkspaceRoot;
  public readonly store: SearchIndexStore;
  private readonly traces: TraceStore;
  private semantic: SemanticProvider | null;
  private remoteEmbeddingAuthorized: boolean;
  private lsp: LspNavigationBridge | null;
  private readonly notes: string[] = [];
  private readonly responseCache = new Map<string, SearchResponse>();
  private reconcileTimer: NodeJS.Timeout | null = null;
  private active: LoadedGeneration | null | undefined = undefined;
  private building: Promise<LoadedGeneration> | null = null;
  private staleReason: string | null = null;
  private lastFreshnessCheck = 0;
  private watcher: fs.FSWatcher | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private pendingWatchEvents = 0;
  private closed = false;

  constructor(options: SearchEngineOptions) {
    this.workspaceId = options.workspaceId;
    this.root = new WorkspaceRoot(options.root, { allowedRoots: options.allowedRoots, maxFileBytes: options.maxFileBytes });
    this.store = new SearchIndexStore(options.storeDir ?? defaultStoreDir(), options.workspaceId);
    this.traces = new TraceStore(this.store.workspaceDir);
    this.semantic = options.semantic ?? null;
    this.remoteEmbeddingAuthorized = options.remoteEmbeddingAuthorized === true;
    this.lsp = options.lsp ?? null;
    if (options.watch === true) this.startWatcher();
  }

  /** Attach providers after construction (used by server tool execution). */
  public configureProviders(options: { lsp?: LspNavigationBridge | null; semantic?: SemanticProvider | null; remoteEmbeddingAuthorized?: boolean }): void {
    if (options.lsp && !this.lsp) this.lsp = options.lsp;
    if (options.semantic && !this.semantic) this.semantic = options.semantic;
    if (options.remoteEmbeddingAuthorized === true) this.remoteEmbeddingAuthorized = true;
  }

  private loadActiveOnce(): void {
    if (this.active === undefined) {
      try {
        this.active = this.store.loadActive();
      } catch {
        this.active = null;
      }
    }
  }

  private currentFreshness(): IndexFreshness {
    this.loadActiveOnce();
    if (!this.active) return this.building ? 'indexing' : 'unavailable';
    if (this.building) return 'indexing';
    if (this.staleReason) return 'stale';
    return 'fresh';
  }

  public status(): IndexStatus {
    this.loadActiveOnce();
    return describeIndexStatus(this.store, this.active ?? null, this.building !== null, this.staleReason);
  }

  public async ensureIndex(policy: 'wait' | 'background' | 'off' = 'wait'): Promise<{ loaded: LoadedGeneration | null; freshness: IndexFreshness; notes: string[] }> {
    this.loadActiveOnce();
    const notes: string[] = [];
    if (policy === 'off') {
      if (!this.active) return { loaded: null, freshness: 'unavailable', notes: ['freshness policy is off and no index is available'] };
      return { loaded: this.active, freshness: this.staleReason ? 'stale' : 'possibly_stale', notes: ['freshness policy is off; the active generation was not checked'] };
    }
    if (!this.active) {
      if (policy === 'background') {
        void this.refreshIndex().catch(() => undefined);
        return { loaded: null, freshness: 'indexing', notes: ['no index exists yet; a background build was started'] };
      }
      try {
        const loaded = await this.refreshIndex();
        return { loaded, freshness: 'fresh', notes };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { loaded: null, freshness: 'unavailable', notes: [`index build failed: ${message}`] };
      }
    }
    if (this.staleReason && policy === 'wait') {
      try {
        const loaded = await this.refreshIndex();
        return { loaded, freshness: 'fresh', notes };
      } catch (error) {
        notes.push(`refresh failed: ${error instanceof Error ? error.message : String(error)}; serving the previous generation`);
      }
    }
    this.lastFreshnessCheck = Date.now();
    const freshness = await checkGenerationFreshness(this.root, this.active);
    if (freshness.fresh) {
      this.staleReason = null;
      return { loaded: this.active, freshness: 'fresh', notes };
    }
    this.staleReason = freshness.reason ?? 'the workspace changed since indexing';
    notes.push(this.staleReason);
    if (this.staleReason) {
      if (policy === 'wait') {
        try {
          const loaded = await this.refreshIndex();
          return { loaded, freshness: 'fresh', notes };
        } catch (error) {
          notes.push(`refresh failed: ${error instanceof Error ? error.message : String(error)}; serving the stale generation`);
        }
      } else {
        void this.refreshIndex().catch(() => undefined);
        return { loaded: this.active, freshness: this.building ? 'indexing' : 'stale', notes };
      }
    }
    return { loaded: this.active, freshness: 'fresh', notes };
  }

  public async refreshIndex(options: { force?: boolean } = {}): Promise<LoadedGeneration> {
    if (this.closed) throw new Error('search engine is closed');
    this.loadActiveOnce();
    if (this.building) return this.building;
    const task: Promise<LoadedGeneration> = (async () => {
      if (this.active && options.force !== true) {
        const fresh = await checkGenerationFreshness(this.root, this.active);
        if (fresh.fresh) {
          this.staleReason = null;
          this.lastFreshnessCheck = Date.now();
          return this.active;
        }
      }
      const result = await buildGeneration(this.store, this.root, {
        previous: this.active ?? null,
        force: options.force === true,
      });
      return result.loaded;
    })()
      .then((loaded) => {
        this.active = loaded;
        this.responseCache.clear();
        this.staleReason = null;
        this.lastFreshnessCheck = Date.now();
        return loaded;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.store.recordError(message);
        this.store.recordBuildJobFailure(message);
        throw error;
      })
      .finally(() => {
        if (this.building === task) this.building = null;
      });
    this.building = task;
    return task;
  }

  // ─── Exact search contract ───────────────────────────────────────────────

  public async grep(request: GrepRequest): Promise<GrepReport> {
    this.loadActiveOnce();
    const started = Date.now();
    const report = await runGrep(this.root, request);
    report.freshness = report.cancelled || report.timedOut ? 'unavailable' : this.currentFreshness();
    this.recordTrace({
      searchId: `grep_${randomUUID().slice(0, 12)}`,
      workspaceId: this.workspaceId,
      queryHash: queryHashOf(request.patterns.join('|')),
      queryPreview: redactQueryPreview(request.patterns.join(' | ')),
      queryClass: request.mode === 'regex' ? 'regex' : 'exhaustive_occurrence',
      mode: 'grep',
      routes: [{ route: 'grep', candidates: report.matchesFound, latencyMs: Date.now() - started, weight: 1 }],
      filters: { extensions: [...(request.extensions ?? [])], includePaths: [...(request.includePaths ?? [])], excludePaths: [...(request.excludePaths ?? [])] },
      candidateCounts: { perRoute: { grep: report.matchesFound }, fused: report.matchesFound, final: report.matches.length },
      latencyMs: { total: Date.now() - started, perRoute: { grep: Date.now() - started }, ranking: 0, context: 0 },
      rankingConfiguration: 'exhaustive-no-ranking',
      indexGeneration: this.active?.snapshot.manifest.generation ?? null,
      freshness: report.freshness,
      truncated: report.truncated,
      cancelled: report.cancelled,
      bytesScanned: report.bytesScanned,
      filesVisited: report.filesVisited,
      cacheHits: 0,
      errors: report.errors,
      contextTokensProduced: 0,
      createdAt: Date.now(),
    });
    return report;
  }

  // ─── Ranked search contract ──────────────────────────────────────────────

  public async search(request: SearchRequest): Promise<SearchResponse> {
    const started = Date.now();
    const searchId = `srch_${randomUUID().slice(0, 12)}`;
    const original = request.query.trim();
    if (!original) throw new Error('search query cannot be empty');
    const plan = decomposeQuery(original, classifyQuery(original, request.intent));
    const limit = Math.max(1, Math.min(MAX_LIMIT, request.limit ?? DEFAULT_LIMIT));
    const queryHash = queryHashOf(original);

    if (plan.isExact) return this.runExactSearch(plan, request, started, searchId, queryHash);

    let policy = request.freshness ?? 'background';
    this.loadActiveOnce();
    if (!this.active && policy !== 'off') policy = 'wait';
    const synced = await this.ensureIndex(policy);
    const loaded = synced.loaded;
    const notes = [...synced.notes];
    if (!loaded) {
      const response: SearchResponse = {
        query: plan.normalized,
        originalQuery: original,
        queryClass: plan.queryClass,
        mode: 'lexical',
        coverage: 'ranked',
        freshness: 'unavailable',
        indexGeneration: null,
        results: [],
        context: null,
        routes: [],
        expandedQueries: plan.expandedQueries,
        truncated: false,
        cancelled: request.signal?.aborted === true,
        abstained: true,
        abstentionReason: 'no usable workspace index is available',
        notes,
        elapsedMs: Date.now() - started,
        searchId,
      };
      this.recordSearchTrace(response, plan, started, queryHash, [], { bytesScanned: 0, filesVisited: 0 }, 0);
      return response;
    }
    const freshness = synced.freshness;
    if (request.signal?.aborted) {
      const cancelled: SearchResponse = {
        query: plan.normalized,
        originalQuery: original,
        queryClass: plan.queryClass,
        mode: 'hybrid',
        coverage: 'ranked',
        freshness,
        indexGeneration: loaded.snapshot.manifest.generation,
        results: [],
        context: null,
        routes: [],
        expandedQueries: plan.expandedQueries,
        truncated: false,
        cancelled: true,
        abstained: true,
        abstentionReason: 'the search was cancelled before retrieval started',
        notes,
        elapsedMs: Date.now() - started,
        searchId,
      };
      this.recordSearchTrace(cancelled, plan, started, queryHash, [], { bytesScanned: 0, filesVisited: 0 }, 0);
      return cancelled;
    }

    const cacheKey = JSON.stringify([
      original,
      plan.queryClass,
      limit,
      request.freshness ?? 'default',
      request.includePaths ?? [],
      request.excludePaths ?? [],
      request.extensions ?? [],
      request.includeGlobs ?? [],
      request.excludeGlobs ?? [],
      request.includeHidden === true,
      request.useGitignore !== false,
      request.semantic !== false,
      request.assembleContext !== false,
      request.maxContextChars ?? 12_000,
      request.maxContextFiles ?? 6,
      loaded.snapshot.manifest.generation,
    ]);
    if (freshness === 'fresh' && request.signal?.aborted !== true) {
      const cached = this.responseCache.get(cacheKey);
      if (cached) {
        const cachedResponse: SearchResponse = {
          ...cached,
          searchId,
          freshness,
          notes: [...cached.notes, 'served from the in-memory result cache for this index generation'],
          elapsedMs: Date.now() - started,
        };
        this.recordSearchTrace(
          cachedResponse,
          plan,
          started,
          queryHash,
          cachedResponse.routes.map((route) => ({ ...route, latencyMs: 0, candidates: route.candidates })),
          { bytesScanned: 0, filesVisited: loaded.snapshot.files.length },
          1,
          0,
          0,
        );
        return cachedResponse;
      }
    }

    const laneStats: Array<{ route: RetrievalRoute; candidates: number; latencyMs: number; weight: number }> = [];
    const candidates: RetrievalCandidate[] = [];
    const routeOrder = plan.routes.filter((route) => route !== 'graph' && route !== 'grep');
    const graphExpansion: RetrievalCandidate[] = [];
    const filters = {
      includePaths: request.includePaths,
      excludePaths: request.excludePaths,
      extensions: request.extensions,
    };

    for (const route of routeOrder) {
      const laneStarted = Date.now();
      let laneCandidates: RetrievalCandidate[] = [];
      try {
        if (route === 'path' || route === 'filename') {
          laneCandidates = this.pathLane(plan, loaded, request);
        } else if (route === 'lexical') {
          laneCandidates = this.lexicalLane(plan, loaded, filters, request);
        } else if (route === 'symbol') {
          laneCandidates = this.symbolLane(plan, loaded);
        } else if (route === 'semantic') {
          laneCandidates = await this.semanticLane(plan, request, notes);
        }
      } catch (error) {
        notes.push(`${route} route failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      candidates.push(...laneCandidates);
      laneStats.push({ route, candidates: laneCandidates.length, latencyMs: Date.now() - laneStarted, weight: 1 });
    }

    if (plan.routes.includes('graph')) {
      const laneStarted = Date.now();
      try {
        const expanded = this.graphLane(loaded, candidates);
        graphExpansion.push(...expanded);
      } catch (error) {
        notes.push(`graph route failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      candidates.push(...graphExpansion);
      laneStats.push({ route: 'graph', candidates: graphExpansion.length, latencyMs: Date.now() - laneStarted, weight: 1 });
    }

    const fused = fuseCandidates({ candidates });
    const exactTerms = plan.original
      .split(/[\s,;()[\]{}"'`]+/)
      .map((token) => token.replace(/^[^A-Za-z_$]+|[^A-Za-z0-9_$]+$/g, ''))
      .filter((token) => token.length >= 3 && /^[A-Za-z_$][\w$]*$/.test(token));
    const rankingStarted = Date.now();
    const ranked = rankCandidates(
      fused,
      { terms: plan.terms, exactTerms, queryClass: plan.queryClass, freshness, loaded },
      limit,
    );
    const rankingMs = Date.now() - rankingStarted;
    const results = ranked.results;
    const abstained = results.length === 0;

    let context: ContextPackage | null = null;
    let contextMs = 0;
    if (request.assembleContext !== false) {
      const contextStarted = Date.now();
      context = await assembleContext({
        root: this.root,
        loaded,
        query: original,
        results,
        terms: plan.terms,
        maxFiles: request.maxContextFiles,
        maxChars: request.maxContextChars,
      });
      contextMs = Date.now() - contextStarted;
      for (const note of context.notes) notes.push(note);
      if (context.truncated) notes.push('context assembly reached its configured bound');
    }

    const mode = this.modeFor(candidates, plan);
    const response: SearchResponse = {
      query: plan.normalized,
      originalQuery: original,
      queryClass: plan.queryClass,
      mode,
      coverage: 'ranked',
      freshness,
      indexGeneration: loaded.snapshot.manifest.generation,
      results,
      context,
      routes: laneStats,
      expandedQueries: plan.expandedQueries,
      truncated: results.length >= limit || context?.truncated === true,
      cancelled: false,
      abstained,
      abstentionReason: abstained ? 'no indexed evidence matched the query above the relevance floor' : null,
      notes,
      elapsedMs: Date.now() - started,
      searchId,
    };
    if (freshness === 'fresh' && !response.cancelled) {
      this.responseCache.set(cacheKey, response);
      if (this.responseCache.size > 128) {
        const oldest = this.responseCache.keys().next().value as string | undefined;
        if (oldest !== undefined) this.responseCache.delete(oldest);
      }
    }
    this.recordSearchTrace(
      response,
      plan,
      started,
      queryHash,
      laneStats,
      { bytesScanned: 0, filesVisited: loaded.snapshot.files.length },
      0,
      rankingMs,
      contextMs,
    );
    return response;
  }

  private async runExactSearch(
    plan: QueryPlan,
    request: SearchRequest,
    started: number,
    searchId: string,
    queryHash: string,
  ): Promise<SearchResponse> {
    const pattern = plan.regexPattern ?? plan.exactLiteral ?? plan.normalized;
    const caseSensitive = request.caseSensitive ?? plan.queryClass === 'exact_literal';
    const report = await runGrep(this.root, {
      patterns: [pattern],
      mode: plan.regexPattern !== null ? 'regex' : 'literal',
      ...(plan.regexPattern !== null && plan.regexFlags ? { regexFlags: plan.regexFlags } : {}),
      caseSensitive,
      includeGlobs: request.includeGlobs,
      excludeGlobs: request.excludeGlobs,
      extensions: request.extensions,
      includePaths: request.includePaths,
      excludePaths: request.excludePaths,
      includeHidden: request.includeHidden,
      useGitignore: request.useGitignore,
      signal: request.signal,
      limits: { maxMatches: 5_000, timeoutMs: 20_000 },
    });
    const freshness: IndexFreshness = report.cancelled || report.timedOut ? 'unavailable' : this.currentFreshness();
    const results = rankExactMatches(report.matches, freshness, ['grep-exact', plan.regexPattern !== null ? 'regex' : 'literal']);
    const loaded = this.active ?? null;
    let context: ContextPackage | null = null;
    if (request.assembleContext !== false && loaded && results.length > 0) {
      context = await assembleContext({
        root: this.root,
        loaded,
        query: plan.original,
        results,
        terms: plan.terms,
        maxFiles: request.maxContextFiles,
        maxChars: request.maxContextChars,
      });
    }
    const notes: string[] = [];
    if (report.truncated) notes.push('the exact search hit a result or output limit; coverage is limited');
    if (report.cancelled) notes.push('the exact search was cancelled; coverage is limited');
    if (report.timedOut) notes.push('the exact search timed out; coverage is limited');
    if (report.errors.length > 0) notes.push(`${report.errors.length} search error(s); inspect errors for details`);
    if (!loaded) notes.push('exact search is index-independent; context assembly was skipped because no index is available');
    const response: SearchResponse = {
      query: plan.normalized,
      originalQuery: plan.original,
      queryClass: plan.queryClass,
      mode: 'grep',
      coverage: report.coverage,
      freshness,
      indexGeneration: loaded?.snapshot.manifest.generation ?? null,
      results,
      context,
      routes: [{ route: 'grep', candidates: report.matchesFound, latencyMs: report.elapsedMs, weight: 1 }],
      expandedQueries: [],
      truncated: report.truncated || report.timedOut || report.cancelled,
      cancelled: report.cancelled,
      abstained: results.length === 0,
      abstentionReason: results.length === 0
        ? report.complete
          ? 'no occurrence matched the query in the declared scope'
          : 'no match was found before the search stopped; coverage is limited'
        : null,
      notes,
      elapsedMs: Date.now() - started,
      searchId,
    };
    this.recordSearchTrace(
      response,
      plan,
      started,
      queryHash,
      response.routes,
      { bytesScanned: report.bytesScanned, filesVisited: report.filesVisited },
      0,
      0,
      context ? Date.now() - started : 0,
      report.errors,
    );
    return response;
  }

  private pathLane(plan: QueryPlan, loaded: LoadedGeneration, request: SearchRequest): RetrievalCandidate[] {
    const paths = loaded.snapshot.files.map((file) => file.relativePath);
    const queries = [...new Set([plan.pathQuery, plan.normalized, ...plan.terms.slice(0, 5)].filter((value): value is string => Boolean(value && value.trim())))];
    const best = new Map<string, { score: number; reason: string; matchKind: 'literal' | 'fuzzy'; route: RetrievalRoute }>();
    for (const query of queries) {
      const hits = searchPaths(paths, query, {
        limit: 25,
        extensions: request.extensions,
        includePaths: request.includePaths,
        excludePaths: request.excludePaths,
        glob: /\*/.test(query),
        fuzzy: query === plan.pathQuery || query === plan.normalized || /[./\\]/.test(query),
      });
      for (const hit of hits) {
        const route: RetrievalRoute = /filename|fuzzy/.test(hit.reason) ? 'filename' : 'path';
        const existing = best.get(hit.path);
        if (!existing || existing.score < hit.score) {
          best.set(hit.path, { score: hit.score, reason: hit.reason, matchKind: hit.matchKind, route });
        }
      }
    }
    const ordered = [...best.entries()].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0])).slice(0, 30);
    const candidates: RetrievalCandidate[] = [];
    for (let index = 0; index < ordered.length; index += 1) {
      const [relativePath, entry] = ordered[index] ?? [];
      if (!relativePath || !entry) continue;
      const file = loaded.fileByPath.get(relativePath);
      if (!file) continue;
      candidates.push({
        path: relativePath,
        lineStart: 1,
        lineEnd: Math.max(1, file.lineCount),
        byteStart: 0,
        byteEnd: file.sizeBytes,
        symbolId: null,
        symbolName: null,
        symbolKind: null,
        route: entry.route,
        routeRank: index + 1,
        routeScore: entry.score,
        routeRanks: { [entry.route]: index + 1 },
        excerpt: null,
        contentHash: file.contentHash,
        matchKind: entry.matchKind,
        reason: entry.reason,
      });
    }
    return candidates;
  }

  private lexicalLane(plan: QueryPlan, loaded: LoadedGeneration, filters: { includePaths?: readonly string[]; excludePaths?: readonly string[]; extensions?: readonly string[] }, request: SearchRequest): RetrievalCandidate[] {
    const merged = new Map<string, { fileId: string; path: string; score: number; matchedTerms: Set<string>; exactIdentifier: boolean; exactSymbol: boolean; reason: string; profile: string }>();
    const queries = [plan.normalized, ...plan.expandedQueries];
    for (const query of queries) {
      if (!query.trim()) continue;
      const hits = loaded.lexical.search(query, {
        limit: 30,
        includePaths: filters.includePaths,
        excludePaths: filters.excludePaths,
        extensions: filters.extensions,
      });
      for (const hit of hits) {
        const existing = merged.get(hit.path);
        if (!existing) {
          merged.set(hit.path, {
            fileId: hit.fileId,
            path: hit.path,
            score: hit.score,
            matchedTerms: new Set(hit.matchedTerms),
            exactIdentifier: hit.exactIdentifier,
            exactSymbol: hit.exactSymbol,
            reason: hit.reason,
            profile: hit.profile,
          });
        } else {
          existing.score = Math.max(existing.score, hit.score);
          for (const term of hit.matchedTerms) existing.matchedTerms.add(term);
          existing.exactIdentifier = existing.exactIdentifier || hit.exactIdentifier;
          existing.exactSymbol = existing.exactSymbol || hit.exactSymbol;
          if (hit.exactSymbol) existing.reason = hit.reason;
        }
      }
    }
    if (request.signal?.aborted) return [];
    const ordered = [...merged.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, 40);
    return ordered.map((hit, index) => {
      const file = loaded.fileByPath.get(hit.path);
      return {
        path: hit.path,
        lineStart: 1,
        lineEnd: Math.max(1, file?.lineCount ?? 1),
        byteStart: 0,
        byteEnd: file?.sizeBytes ?? 0,
        symbolId: null,
        symbolName: null,
        symbolKind: null,
        route: 'lexical' as const,
        routeRank: index + 1,
        routeScore: hit.score,
        routeRanks: { lexical: index + 1 },
        excerpt: null,
        contentHash: file?.contentHash ?? null,
        matchKind: 'literal' as const,
        reason: hit.reason,
        matchedTerms: [...hit.matchedTerms],
        profile: hit.profile,
      };
    });
  }

  private symbolLane(plan: QueryPlan, loaded: LoadedGeneration): RetrievalCandidate[] {
    const graph = loaded.graph;
    const scores = new Map<string, { score: number; reason: string }>();
    const terms = [...new Set([plan.original.replace(/^["']|["']$/g, ''), ...plan.terms])].filter((term) => term.length >= 2);
    for (const term of terms.slice(0, 12)) {
      const lower = term.toLowerCase();
      const exactMatches = graph.symbolsByName.get(term) ?? [];
      for (const symbol of exactMatches) {
        const existing = scores.get(symbol.symbolId);
        if (!existing || existing.score < 10) scores.set(symbol.symbolId, { score: 10, reason: 'exact symbol definition' });
      }
      for (const symbol of loaded.symbols) {
        if (scores.size > 300) break;
        if (scores.has(symbol.symbolId)) continue;
        const nameLower = symbol.name.toLowerCase();
        const qualifiedLower = symbol.qualifiedName.toLowerCase();
        if (qualifiedLower === lower) {
          scores.set(symbol.symbolId, { score: 9.5, reason: 'exact qualified symbol match' });
        } else if (nameLower.startsWith(lower)) {
          scores.set(symbol.symbolId, { score: 7, reason: 'symbol name prefix' });
        } else if (nameLower.includes(lower) || qualifiedLower.includes(lower)) {
          scores.set(symbol.symbolId, { score: 4.5, reason: 'symbol name contains the term' });
        }
      }
    }
    const ordered = [...scores.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 30);
    const candidates: RetrievalCandidate[] = [];
    for (let index = 0; index < ordered.length; index += 1) {
      const entry = ordered[index];
      if (!entry) continue;
      const [symbolId, info] = entry;
      const symbol = graph.symbolsById.get(symbolId);
      if (!symbol) continue;
      const file = loaded.fileById.get(symbol.fileId);
      if (!file) continue;
      const matched = plan.terms.filter((term) => symbol.name.toLowerCase().includes(term) || symbol.qualifiedName.toLowerCase().includes(term));
      candidates.push({
        path: file.relativePath,
        lineStart: symbol.startLine,
        lineEnd: symbol.endLine,
        byteStart: symbol.startByte,
        byteEnd: symbol.endByte,
        symbolId: symbol.symbolId,
        symbolName: symbol.name,
        symbolKind: symbol.kind,
        route: 'symbol',
        routeRank: index + 1,
        routeScore: info.score,
        routeRanks: { symbol: index + 1 },
        excerpt: symbol.signature ?? symbol.doc ?? null,
        contentHash: file.contentHash,
        matchKind: 'symbol',
        reason: info.reason,
        matchedTerms: matched,
        profile: file.fileKind === 'test' ? 'test' : 'source',
      });
    }
    return candidates;
  }

  private async semanticLane(plan: QueryPlan, request: SearchRequest, notes: string[]): Promise<RetrievalCandidate[]> {
    if (!this.semantic || request.semantic === false) return [];
    const info = this.semantic.info();
    if (!info) {
      notes.push('semantic retrieval is not configured; lexical and structural routes only');
      return [];
    }
    if (!info.local && !this.remoteEmbeddingAuthorized) {
      notes.push('remote embeddings need explicit host authorization; semantic route skipped');
      return [];
    }
    const lane = new SemanticRankingLane(this.semantic, this.remoteEmbeddingAuthorized);
    const hits = await lane.run({
      workspaceId: this.workspaceId,
      query: plan.normalized,
      limit: 20,
      signal: request.signal,
    });
    return hits.map(({ hit, rank }) => ({
      path: hit.path,
      lineStart: hit.lineStart,
      lineEnd: hit.lineEnd,
      byteStart: 0,
      byteEnd: 0,
      symbolId: hit.symbolId ?? null,
      symbolName: null,
      symbolKind: null,
      route: 'semantic' as const,
      routeRank: rank,
      routeScore: hit.score,
      routeRanks: { semantic: rank },
      excerpt: hit.excerpt ?? null,
      contentHash: null,
      matchKind: hit.matchKind ?? 'semantic',
      reason: 'semantic similarity',
      matchedTerms: plan.terms,
      profile: 'semantic',
    }));
  }

  private graphLane(loaded: LoadedGeneration, candidates: readonly RetrievalCandidate[]): RetrievalCandidate[] {
    const seeds = candidates.filter((candidate) => candidate.symbolId !== null).slice(0, 6);
    const seen = new Set<string>();
    const results: RetrievalCandidate[] = [];
    for (const seed of seeds) {
      if (!seed.symbolId) continue;
      const nodes = traverseGraph(loaded.graph, seed.symbolId, 'both', {
        types: ['calls', 'references', 'imports', 'extends', 'implements', 'tested_by', 'contains'],
        maxDepth: 1,
        limit: 40,
      });
      for (const node of nodes) {
        const key = `${node.id}:${node.via.relationshipType}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const symbol = loaded.graph.symbolsById.get(node.id);
        if (symbol) {
          const file = loaded.fileById.get(symbol.fileId);
          if (!file) continue;
          results.push({
            path: file.relativePath,
            lineStart: symbol.startLine,
            lineEnd: symbol.endLine,
            byteStart: symbol.startByte,
            byteEnd: symbol.endByte,
            symbolId: symbol.symbolId,
            symbolName: symbol.name,
            symbolKind: symbol.kind,
            route: 'graph',
            routeRank: results.length + 1,
            routeScore: 2,
            routeRanks: { graph: results.length + 1 },
            excerpt: symbol.signature ?? null,
            contentHash: file.contentHash,
            matchKind: 'symbol',
            reason: `related through ${node.via.relationshipType}`,
            matchedTerms: [],
            profile: file.fileKind === 'test' ? 'test' : 'source',
          });
          continue;
        }
        const file = loaded.fileById.get(node.id);
        if (file) {
          results.push({
            path: file.relativePath,
            lineStart: 1,
            lineEnd: Math.max(1, file.lineCount),
            byteStart: 0,
            byteEnd: file.sizeBytes,
            symbolId: null,
            symbolName: null,
            symbolKind: null,
            route: 'graph',
            routeRank: results.length + 1,
            routeScore: 1.5,
            routeRanks: { graph: results.length + 1 },
            excerpt: null,
            contentHash: file.contentHash,
            matchKind: 'literal',
            reason: `related file through ${node.via.relationshipType}`,
            matchedTerms: [],
            profile: file.fileKind === 'test' ? 'test' : 'general',
          });
        }
      }
    }
    return results.slice(0, 40);
  }

  private modeFor(candidates: readonly RetrievalCandidate[], plan: QueryPlan): SearchResponse['mode'] {
    const used = new Set(candidates.map((candidate) => candidate.route));
    if (used.size === 0) return plan.routes.includes('path') && plan.routes.length <= 2 ? 'path' : 'hybrid';
    if (used.has('semantic') && used.size > 1) return 'hybrid';
    if ([...used].every((route) => route === 'path' || route === 'filename')) return 'path';
    if ([...used].every((route) => route === 'symbol' || route === 'graph')) return 'symbol';
    if (used.has('lexical') && used.size === 1) return 'lexical';
    if (used.has('semantic') && used.size === 1) return 'semantic';
    if (used.has('graph') && used.size === 1) return 'graph';
    return 'hybrid';
  }

  // ─── Code navigation contract ────────────────────────────────────────────

  public async codeNavigation(request: CodeNavigationRequest): Promise<CodeNavigationResponse> {
    const started = Date.now();
    const limit = Math.max(1, Math.min(200, request.limit ?? 50));
    const maxDepth = Math.max(1, Math.min(5, request.maxDepth ?? 2));
    const notes: string[] = [];
    const synced = await this.ensureIndex('wait');
    const loaded = synced.loaded;
    notes.push(...synced.notes);
    const base: CodeNavigationResponse = {
      action: request.action,
      target: null,
      locations: [],
      relationships: [],
      symbols: [],
      relatedTests: [],
      truncated: false,
      freshness: synced.freshness,
      indexGeneration: loaded?.snapshot.manifest.generation ?? null,
      notes,
      elapsedMs: Date.now() - started,
    };
    if (!loaded) {
      notes.push('no workspace index is available for code navigation');
      return { ...base, elapsedMs: Date.now() - started };
    }
    const graph = loaded.graph;
    let targetFileId: string | null = null;
    let symbols: SymbolRecord[] = [];
    const requestedSymbol = request.symbol?.trim() ?? '';
    if (requestedSymbol) symbols = findSymbols(graph, requestedSymbol, 10);
    if (request.path) {
      let normalizedPath: string | null = null;
      try {
        normalizedPath = normalizeRelativePath(request.path);
      } catch {
        notes.push(`path ${request.path} is outside the workspace`);
      }
      if (normalizedPath !== null) {
        const file = loaded.fileByPath.get(normalizedPath);
        if (file) {
          targetFileId = file.fileId;
          if (request.line !== undefined && symbols.length === 0) {
            const symbol = findSymbolAtLine(graph, file.fileId, request.line);
            if (symbol) symbols = [symbol];
          }
        } else {
          notes.push(`${normalizedPath} is not in the active index`);
        }
      }
    }
    if (symbols.length > 1 && request.action !== 'symbols') notes.push(`symbol matched ${symbols.length} declarations; returning the bounded set`);
    if (requestedSymbol && symbols.length === 0) notes.push(`no declaration named ${requestedSymbol} was found in the structural index`);

    const target = {
      symbol: symbols[0]?.name ?? (requestedSymbol || null),
      path: targetFileId ? loaded.fileById.get(targetFileId)?.relativePath ?? request.path ?? null : request.path ?? null,
    };

    const locations: NavigationLocation[] = [];
    const relationships: RelationshipRecord[] = [];
    const relatedTests = new Set<string>();
    const seenRelationships = new Set<string>();
    const addEdge = (edge: RelationshipRecord): void => {
      const key = `${edge.relationshipType}|${edge.sourceId}|${edge.targetId}|${edge.sourceLine ?? ''}`;
      if (seenRelationships.has(key)) return;
      seenRelationships.add(key);
      relationships.push(edge);
    };
    const locationFromSymbol = (symbol: SymbolRecord): NavigationLocation | null => {
      const file = loaded.fileById.get(symbol.fileId);
      if (!file) return null;
      return {
        path: file.relativePath,
        lineStart: symbol.startLine,
        lineEnd: symbol.endLine,
        symbolId: symbol.symbolId,
        symbolName: symbol.name,
        symbolKind: symbol.kind,
        provenance: symbol.provenance,
        confidence: 1,
        resolutionState: 'resolved',
        sourceRevision: loaded.snapshot.manifest.sourceRevision,
      };
    };
    const locationFromEdge = (edge: RelationshipRecord, prefer: 'source' | 'target'): NavigationLocation | null => {
      const nodeId = prefer === 'source' ? edge.sourceId : edge.targetId;
      const symbol = graph.symbolsById.get(nodeId);
      if (symbol) return locationFromSymbol(symbol);
      const file = loaded.fileById.get(nodeId);
      if (file) {
        return {
          path: file.relativePath,
          lineStart: edge.sourceLine ?? 1,
          lineEnd: edge.sourceLine ?? 1,
          symbolId: null,
          symbolName: null,
          symbolKind: null,
          provenance: edge.provenance,
          confidence: edge.confidence,
          resolutionState: edge.resolutionState,
          sourceRevision: edge.sourceRevision,
        };
      }
      const edgeFile = edge.sourceFileId ? loaded.fileById.get(edge.sourceFileId) : undefined;
      if (!edgeFile) return null;
      return {
        path: edgeFile.relativePath,
        lineStart: edge.sourceLine ?? 1,
        lineEnd: edge.sourceLine ?? 1,
        symbolId: null,
        symbolName: null,
        symbolKind: null,
        provenance: edge.provenance,
        confidence: edge.confidence,
        resolutionState: edge.resolutionState,
        sourceRevision: edge.sourceRevision,
      };
    };
    const pushEdge = (edge: RelationshipRecord, prefer: 'source' | 'target'): void => {
      addEdge(edge);
      const location = locationFromEdge(edge, prefer);
      if (location) locations.push(location);
    };

    const lspRequest = request.path && request.line !== undefined
      ? { workspaceId: this.workspaceId, path: request.path, line: Math.max(0, request.line - 1), character: 0 }
      : null;

    switch (request.action) {
      case 'symbols': {
        const query = requestedSymbol.toLowerCase();
        const pool = symbols.length > 0 ? symbols : loaded.symbols.filter((symbol) => {
          if (!query) return true;
          if (request.path && loaded.fileById.get(symbol.fileId)?.relativePath !== request.path) return false;
          return symbol.name.toLowerCase().includes(query) || symbol.qualifiedName.toLowerCase().includes(query);
        });
        for (const symbol of pool) {
          const location = locationFromSymbol(symbol);
          if (location) locations.push(location);
        }
        break;
      }
      case 'definition': {
        for (const symbol of symbols) {
          const location = locationFromSymbol(symbol);
          if (location) locations.push(location);
        }
        if (lspRequest) {
          const lsp = await runLspLane(this.lsp, 'definition', lspRequest);
          locations.push(...lsp.locations);
          notes.push(...lsp.notes);
        }
        break;
      }
      case 'references': {
        for (const symbol of symbols) {
          for (const edge of graph.incoming.get(symbol.symbolId) ?? []) {
            if (edge.relationshipType !== 'references' && edge.relationshipType !== 'calls') continue;
            pushEdge(edge, 'source');
          }
        }
        if (lspRequest) {
          const lsp = await runLspLane(this.lsp, 'references', lspRequest);
          locations.push(...lsp.locations);
          notes.push(...lsp.notes);
        }
        break;
      }
      case 'implementation': {
        const targets = new Set(symbols.map((symbol) => symbol.symbolId));
        for (const edge of loaded.snapshot.relationships) {
          if (edge.relationshipType !== 'implements' && edge.relationshipType !== 'extends') continue;
          if (!targets.has(edge.targetId)) continue;
          pushEdge(edge, 'source');
        }
        if (targets.size === 0) notes.push('implementation search needs a resolved interface or class symbol');
        if (lspRequest) {
          const lsp = await runLspLane(this.lsp, 'implementation', lspRequest);
          locations.push(...lsp.locations);
          notes.push(...lsp.notes);
        }
        break;
      }
      case 'callers': {
        for (const symbol of symbols) {
          for (const edge of graph.incoming.get(symbol.symbolId) ?? []) {
            if (edge.relationshipType !== 'calls' && edge.relationshipType !== 'references') continue;
            pushEdge(edge, 'source');
          }
        }
        if (lspRequest) {
          const lsp = await runLspLane(this.lsp, 'incoming', lspRequest);
          locations.push(...lsp.locations);
          notes.push(...lsp.notes);
        }
        break;
      }
      case 'callees': {
        for (const symbol of symbols) {
          for (const edge of graph.outgoing.get(symbol.symbolId) ?? []) {
            if (edge.relationshipType !== 'calls') continue;
            pushEdge(edge, 'target');
          }
        }
        if (lspRequest) {
          const lsp = await runLspLane(this.lsp, 'outgoing', lspRequest);
          locations.push(...lsp.locations);
          notes.push(...lsp.notes);
        }
        break;
      }
      case 'imports': {
        const fileIds = new Set<string>();
        if (targetFileId) fileIds.add(targetFileId);
        for (const symbol of symbols) fileIds.add(symbol.fileId);
        let unresolved = 0;
        for (const fileId of fileIds) {
          for (const edge of graph.outgoing.get(fileId) ?? []) {
            if (edge.relationshipType !== 'imports') continue;
            addEdge(edge);
            const targetFile = loaded.fileById.get(edge.targetId);
            if (targetFile) {
              locations.push({
                path: targetFile.relativePath,
                lineStart: 1,
                lineEnd: Math.max(1, targetFile.lineCount),
                symbolId: null,
                symbolName: null,
                symbolKind: null,
                provenance: edge.provenance,
                confidence: edge.confidence,
                resolutionState: edge.resolutionState,
                sourceRevision: edge.sourceRevision,
              });
            } else {
              unresolved += 1;
            }
          }
        }
        if (unresolved > 0) notes.push(`${unresolved} import(s) could not be resolved to workspace files (external or unresolved modules)`);
        break;
      }
      case 'exports': {
        const fileIds = new Set<string>();
        if (targetFileId) fileIds.add(targetFileId);
        for (const symbol of symbols) fileIds.add(symbol.fileId);
        for (const fileId of fileIds) {
          for (const edge of graph.outgoing.get(fileId) ?? []) {
            if (edge.relationshipType !== 'exports') continue;
            pushEdge(edge, 'target');
          }
        }
        break;
      }
      case 'inheritance': {
        for (const symbol of symbols) {
          for (const edge of graph.outgoing.get(symbol.symbolId) ?? []) {
            if (edge.relationshipType === 'extends' || edge.relationshipType === 'implements') pushEdge(edge, 'target');
          }
          for (const edge of graph.incoming.get(symbol.symbolId) ?? []) {
            if (edge.relationshipType === 'extends' || edge.relationshipType === 'implements') pushEdge(edge, 'source');
          }
        }
        break;
      }
      case 'related_tests': {
        const fileIds = new Set<string>();
        if (targetFileId) fileIds.add(targetFileId);
        for (const symbol of symbols) fileIds.add(symbol.fileId);
        for (const fileId of fileIds) {
          for (const edge of graph.incoming.get(fileId) ?? []) {
            if (edge.relationshipType !== 'tested_by') continue;
            addEdge(edge);
            const testFile = loaded.fileById.get(edge.targetId);
            if (testFile) {
              relatedTests.add(testFile.relativePath);
              locations.push({
                path: testFile.relativePath,
                lineStart: 1,
                lineEnd: Math.max(1, testFile.lineCount),
                symbolId: null,
                symbolName: null,
                symbolKind: null,
                provenance: edge.provenance,
                confidence: edge.confidence,
                resolutionState: edge.resolutionState,
                sourceRevision: edge.sourceRevision,
              });
            }
          }
        }
        // Convention fallback is explicitly heuristic.
        for (const fileId of fileIds) {
          const file = loaded.fileById.get(fileId);
          if (!file) continue;
          const stem = (file.relativePath.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
          for (const candidate of loaded.snapshot.files) {
            if (candidate.fileKind !== 'test' || candidate.fileId === fileId) continue;
            const candidateName = (candidate.relativePath.split('/').pop() ?? '').toLowerCase();
            if (stem.length >= 3 && candidateName.includes(stem.toLowerCase()) && !relatedTests.has(candidate.relativePath)) {
              relatedTests.add(candidate.relativePath);
              locations.push({
                path: candidate.relativePath,
                lineStart: 1,
                lineEnd: Math.max(1, candidate.lineCount),
                symbolId: null,
                symbolName: null,
                symbolKind: null,
                provenance: 'heuristic',
                confidence: 0.4,
                resolutionState: 'unresolved',
                sourceRevision: loaded.snapshot.manifest.sourceRevision,
              });
            }
          }
        }
        break;
      }
      case 'dependencies': {
        const fileIds = new Set<string>();
        if (targetFileId) fileIds.add(targetFileId);
        for (const symbol of symbols) fileIds.add(symbol.fileId);
        for (const fileId of fileIds) {
          const nodes = traverseGraph(graph, fileId, 'outgoing', { types: ['imports'], maxDepth, limit });
          for (const node of nodes) {
            addEdge(node.via);
            const file = loaded.fileById.get(node.id);
            if (file) {
              locations.push({
                path: file.relativePath,
                lineStart: 1,
                lineEnd: Math.max(1, file.lineCount),
                symbolId: null,
                symbolName: null,
                symbolKind: null,
                provenance: node.via.provenance,
                confidence: node.via.confidence,
                resolutionState: node.via.resolutionState,
                sourceRevision: node.via.sourceRevision,
              });
            }
          }
        }
        break;
      }
      case 'trace': {
        const seeds = symbols.length > 0 ? symbols.map((symbol) => symbol.symbolId) : targetFileId ? [targetFileId] : [];
        for (const seed of seeds) {
          const nodes = traverseGraph(graph, seed, 'both', {
            types: ['calls', 'references', 'imports', 'extends', 'implements', 'tested_by'],
            maxDepth,
            limit,
          });
          for (const node of nodes) {
            addEdge(node.via);
            const symbol = graph.symbolsById.get(node.id);
            if (symbol) {
              const location = locationFromSymbol(symbol);
              if (location) locations.push({ ...location, provenance: node.via.provenance, resolutionState: node.via.resolutionState });
            } else {
              const file = loaded.fileById.get(node.id);
              if (file) {
                locations.push({
                  path: file.relativePath,
                  lineStart: 1,
                  lineEnd: Math.max(1, file.lineCount),
                  symbolId: null,
                  symbolName: null,
                  symbolKind: null,
                  provenance: node.via.provenance,
                  confidence: node.via.confidence,
                  resolutionState: node.via.resolutionState,
                  sourceRevision: node.via.sourceRevision,
                });
              }
            }
          }
        }
        break;
      }
      case 'impact': {
        const fileIds = new Set<string>();
        if (targetFileId) fileIds.add(targetFileId);
        for (const symbol of symbols) fileIds.add(symbol.fileId);
        for (const symbol of symbols) {
          const callers = traverseGraph(graph, symbol.symbolId, 'incoming', { types: ['calls', 'references', 'implements', 'extends'], maxDepth, limit });
          for (const node of callers) {
            addEdge(node.via);
            const nodeSymbol = graph.symbolsById.get(node.id);
            if (nodeSymbol) {
              const location = locationFromSymbol(nodeSymbol);
              if (location) locations.push(location);
            } else {
              const location = locationFromEdge(node.via, 'source');
              if (location) locations.push(location);
            }
          }
        }
        for (const fileId of fileIds) {
          const dependents = traverseGraph(graph, fileId, 'incoming', { types: ['imports'], maxDepth, limit });
          for (const node of dependents) {
            addEdge(node.via);
            const file = loaded.fileById.get(node.id);
            if (!file) continue;
            locations.push({
              path: file.relativePath,
              lineStart: 1,
              lineEnd: Math.max(1, file.lineCount),
              symbolId: null,
              symbolName: null,
              symbolKind: null,
              provenance: node.via.provenance,
              confidence: node.via.confidence,
              resolutionState: node.via.resolutionState,
              sourceRevision: node.via.sourceRevision,
            });
            for (const edge of graph.incoming.get(file.fileId) ?? []) {
              if (edge.relationshipType !== 'tested_by') continue;
              const testFile = loaded.fileById.get(edge.targetId);
              if (testFile) relatedTests.add(testFile.relativePath);
            }
          }
        }
        notes.push('impact analysis uses parsed imports and heuristic call/reference edges; absence of a dependent is not proof of safety');
        break;
      }
    }

    const deduped: NavigationLocation[] = [];
    const seenLocations = new Set<string>();
    for (const location of locations) {
      const key = `${location.path}:${location.lineStart}:${location.lineEnd}:${location.symbolId ?? ''}:${location.provenance}`;
      if (seenLocations.has(key)) continue;
      seenLocations.add(key);
      deduped.push(location);
    }
    deduped.sort((a, b) => a.path.localeCompare(b.path) || a.lineStart - b.lineStart || a.lineEnd - b.lineEnd);
    const truncated = deduped.length > limit;
    const selectedLocations = deduped.slice(0, limit);
    const selectedSymbols = symbols.slice(0, limit);
    return {
      action: request.action as NavigationAction,
      target,
      locations: selectedLocations,
      relationships: relationships.slice(0, 100),
      symbols: selectedSymbols,
      relatedTests: [...relatedTests].slice(0, 50),
      truncated,
      freshness: synced.freshness,
      indexGeneration: loaded.snapshot.manifest.generation,
      notes,
      elapsedMs: Date.now() - started,
    };
  }

  // ─── Observability ───────────────────────────────────────────────────────

  private recordTrace(trace: SearchTrace): void {
    this.traces.record(trace);
  }

  private recordSearchTrace(
    response: SearchResponse,
    plan: QueryPlan,
    started: number,
    queryHash: string,
    routes: SearchResponse['routes'],
    scan: { bytesScanned: number; filesVisited: number },
    cacheHits: number,
    rankingMs = 0,
    contextMs = 0,
    errors: SearchTrace['errors'] = [],
  ): void {
    const perRoute: Record<string, number> = {};
    for (const route of routes) perRoute[route.route] = route.candidates;
    this.recordTrace({
      searchId: response.searchId,
      workspaceId: this.workspaceId,
      queryHash,
      queryPreview: redactQueryPreview(plan.original),
      queryClass: plan.queryClass,
      mode: response.mode,
      routes: routes.map((route) => ({ ...route })),
      filters: { extensions: [...(plan.terms.length ? [] : [])], includePaths: [], excludePaths: [] },
      candidateCounts: {
        perRoute,
        fused: response.results.length,
        final: response.results.length,
      },
      latencyMs: {
        total: Date.now() - started,
        perRoute: Object.fromEntries(routes.map((route) => [route.route, route.latencyMs])),
        ranking: rankingMs,
        context: contextMs,
      },
      rankingConfiguration: `rrf-k60;profile=code-aware-v1;class=${plan.queryClass}`,
      indexGeneration: response.indexGeneration,
      freshness: response.freshness,
      truncated: response.truncated,
      cancelled: response.cancelled,
      bytesScanned: scan.bytesScanned,
      filesVisited: scan.filesVisited,
      cacheHits,
      errors,
      contextTokensProduced: response.context?.tokenEstimate ?? 0,
      createdAt: Date.now(),
    });
  }

  public trace(searchId: string): SearchTrace | null {
    return this.traces.get(searchId);
  }

  public listTraces(limit = 20): SearchTrace[] {
    return this.traces.list(limit);
  }

  public engineNotes(): string[] {
    return [...this.notes];
  }

  // ─── Watcher ─────────────────────────────────────────────────────────────

  private startWatcher(): void {
    try {
      this.watcher = fs.watch(this.root.canonicalRoot, { recursive: true }, () => {
        this.pendingWatchEvents += 1;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null;
          this.pendingWatchEvents = 0;
          this.staleReason = 'workspace changed (filesystem watcher)';
          this.lastFreshnessCheck = 0;
          if (!this.building && !this.closed) void this.refreshIndex().catch(() => undefined);
        }, 400);
        if (this.watchTimer.unref) this.watchTimer.unref();
      });
      this.reconcileTimer = setInterval(() => {
        if (this.closed || this.building || !this.active) return;
        void checkGenerationFreshness(this.root, this.active).then((fresh) => {
          if (fresh.fresh || this.closed || this.building) return;
          this.staleReason = fresh.reason ?? 'periodic workspace reconciliation';
          this.lastFreshnessCheck = 0;
          return this.refreshIndex();
        }).catch((error: unknown) => {
          this.notes.push(`periodic reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }, 30_000);
      this.reconcileTimer.unref?.();
      this.watcher.on('error', () => {
        this.notes.push('filesystem watcher failed; queries reconcile freshness against the workspace');
        try {
          this.watcher?.close();
        } catch {
          // Already closed.
        }
        this.watcher = null;
      });
    } catch {
      this.notes.push('filesystem watcher is unavailable on this platform; queries reconcile freshness against the workspace');
      this.watcher = null;
    }
  }

  public close(): void {
    this.closed = true;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    try {
      this.watcher?.close();
    } catch {
      // Already closed.
    }
    this.watcher = null;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    this.responseCache.clear();
  }
}

// ─── Engine registry ────────────────────────────────────────────────────────

const engines = new Map<string, WorkspaceIntelligenceEngine>();

export function getSearchEngine(options: SearchEngineOptions): WorkspaceIntelligenceEngine {
  const root = new WorkspaceRoot(options.root, { allowedRoots: options.allowedRoots, maxFileBytes: options.maxFileBytes });
  const storeDir = options.storeDir ?? defaultStoreDir();
  const key = `${options.workspaceId}\0${root.canonicalRoot}\0${path.resolve(storeDir)}`;
  const existing = engines.get(key);
  if (existing) return existing;
  if (engines.size >= MAX_ENGINES) {
    const oldest = engines.keys().next().value;
    if (oldest) {
      engines.get(oldest)?.close();
      engines.delete(oldest);
    }
  }
  const engine = new WorkspaceIntelligenceEngine({ ...options, root: root.canonicalRoot, storeDir });
  engines.set(key, engine);
  return engine;
}

export function closeAllSearchEngines(): void {
  for (const engine of engines.values()) engine.close();
  engines.clear();
}

export { SEARCH_SCHEMA_VERSION };
