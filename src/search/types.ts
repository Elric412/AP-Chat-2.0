/**
 * Workspace intelligence search contracts.
 *
 * These types are the single source of truth for the first-party search
 * engine. They keep three retrieval contracts apart on purpose:
 *   - workspace_grep  deterministic, exhaustive exact matching
 *   - workspace_search  ranked, best-effort discovery
 *   - workspace_code_navigation  structural symbol and relationship lookup
 *
 * Every result reports coverage, freshness and provenance so an exhaustive
 * scan can never be confused with a top-K ranked retrieval.
 */

export const SEARCH_SCHEMA_VERSION = 1;
export const PARSER_VERSION = 'structural-adapter/1';
export const CHUNKER_VERSION = 'chunk-v1';
export const DEFAULT_EMBEDDING_MODEL_VERSION = 'none';

export type IndexFreshness = 'fresh' | 'possibly_stale' | 'stale' | 'indexing' | 'unavailable';

export type FileKind = 'source' | 'test' | 'documentation' | 'config' | 'manifest' | 'data' | 'other';

export type LanguageId =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'c'
  | 'cpp'
  | 'json'
  | 'yaml'
  | 'toml'
  | 'markdown'
  | 'unknown';

export interface FileRecord {
  fileId: string;
  workspaceId: string;
  relativePath: string;
  contentHash: string;
  sizeBytes: number;
  language: LanguageId;
  fileKind: FileKind;
  modificationTime: number;
  /** Optional change-time/inode identity used by freshness checks and caches. */
  ctimeMs?: number;
  inode?: number;
  generation: number;
  lineCount: number;
}

export interface SearchChunk {
  chunkId: string;
  fileId: string;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  kind: 'file' | 'symbol' | 'markdown_section' | 'config_block';
  parentSymbolId: string | null;
  contentHash: string;
}

export type SymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'variable'
  | 'property'
  | 'decorator'
  | 'module'
  | 'heading'
  | 'key'
  | 'unknown';

export interface SymbolRecord {
  symbolId: string;
  fileId: string;
  workspaceId: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  signature: string | null;
  doc: string | null;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  exported: boolean;
  containerSymbolId: string | null;
  parserLanguage: LanguageId;
  provenance: RelationshipProvenance;
}

export type RelationshipType =
  | 'defines'
  | 'contains'
  | 'imports'
  | 'exports'
  | 'calls'
  | 'references'
  | 'extends'
  | 'implements'
  | 'tested_by'
  | 'documents';

export type RelationshipProvenance =
  | 'tree_sitter'
  | 'syntax_adapter'
  | 'language_server'
  | 'scip'
  | 'import_resolution'
  | 'heuristic';

export type ResolutionState = 'resolved' | 'unresolved' | 'ambiguous';

export interface RelationshipRecord {
  sourceId: string;
  targetId: string;
  relationshipType: RelationshipType;
  provenance: RelationshipProvenance;
  confidence: number | null;
  resolutionState: ResolutionState;
  sourceRevision: string | null;
  sourceFileId: string | null;
  sourceLine: number | null;
}

export interface WorkspaceIndex {
  workspaceId: string;
  activeGeneration: number;
  schemaVersion: number;
  sourceRevision: string | null;
  configurationHash: string;
  parserVersion: string;
  chunkerVersion: string;
  embeddingModelVersion: string | null;
  freshness: IndexFreshness;
}

export interface IndexGenerationManifest {
  workspaceId: string;
  generation: number;
  schemaVersion: number;
  parserVersion: string;
  chunkerVersion: string;
  configurationHash: string;
  sourceRevision: string | null;
  builtAt: number;
  fileCount: number;
  symbolCount: number;
  relationshipCount: number;
  validated: boolean;
  poison: boolean;
}

export interface IndexBuildJobState {
  workspaceId: string;
  generation: number;
  status: 'running' | 'completed' | 'failed';
  phase: string;
  processed: number;
  total: number;
  attempts: number;
  startedAt: number;
  updatedAt: number;
  error: string | null;
}

export interface IndexStatus {
  workspaceId: string;
  freshness: IndexFreshness;
  activeGeneration: number | null;
  sourceRevision: string | null;
  indexedAt: number | null;
  fileCount: number;
  symbolCount: number;
  relationshipCount: number;
  staleReason: string | null;
  building: boolean;
  lastError: string | null;
  /** Last persisted build job state; survives restarts with the generation files. */
  buildJob?: IndexBuildJobState | null;
}

// ─── Exact search contract ───────────────────────────────────────────────

export interface SearchError {
  path: string | null;
  code: 'unreadable' | 'permission' | 'escape' | 'invalid_pattern' | 'timeout' | 'too_large' | 'limit' | 'internal';
  message: string;
}

export interface SearchMatch {
  path: string;
  lineStart: number;
  lineEnd: number;
  byteStart: number;
  byteEnd: number;
  excerpt: string;
  matchKind: 'literal' | 'regex' | 'multi_literal' | 'word' | 'fuzzy' | 'symbol' | 'semantic';
  provenance: string[];
  pattern?: string;
  columnStart?: number;
  columnEnd?: number;
}

export interface GrepLimits {
  maxMatches?: number;
  maxOutputBytes?: number;
  maxFiles?: number;
  maxBytesScanned?: number;
  maxFileBytes?: number;
  maxLineLength?: number;
  timeoutMs?: number;
  contextLines?: number;
  maxMatchesPerFile?: number;
}

export interface GrepRequest {
  patterns: readonly string[];
  mode?: 'literal' | 'regex' | 'fixed' | 'word' | 'multi';
  caseSensitive?: boolean;
  wholeWord?: boolean;
  unicodeWord?: boolean;
  multiline?: boolean;
  regexFlags?: string;
  countOnly?: boolean;
  filesOnly?: boolean;
  path?: string;
  includeGlobs?: readonly string[];
  excludeGlobs?: readonly string[];
  extensions?: readonly string[];
  includePaths?: readonly string[];
  excludePaths?: readonly string[];
  includeHidden?: boolean;
  useGitignore?: boolean;
  followSymlinks?: boolean;
  limits?: GrepLimits;
  signal?: AbortSignal;
}

export interface GrepReport {
  matches: SearchMatch[];
  filesVisited: number;
  filesMatched: number;
  filesScanned: number;
  matchesFound: number;
  elapsedMs: number;
  bytesScanned: number;
  complete: boolean;
  truncated: boolean;
  cancelled: boolean;
  coverage: 'exhaustive' | 'limited';
  timedOut: boolean;
  searchMode: 'grep';
  scope: string;
  freshness: IndexFreshness;
  errors: SearchError[];
  skipped: { binary: number; tooLarge: number; ignored: number; symlink: number };
  /** Per-file match counts when countOnly or filesOnly is requested. */
  counts: Array<{ path: string; count: number }>;
}

// ─── Ranked search contract ──────────────────────────────────────────────

export type QueryClass =
  | 'exact_literal'
  | 'exhaustive_occurrence'
  | 'regex'
  | 'file_discovery'
  | 'identifier_lookup'
  | 'symbol_lookup'
  | 'conceptual'
  | 'architectural'
  | 'dependency_analysis'
  | 'change_impact'
  | 'historical'
  | 'trace_to_code';

export type RetrievalRoute =
  | 'path'
  | 'filename'
  | 'lexical'
  | 'symbol'
  | 'semantic'
  | 'graph'
  | 'grep';

export interface RetrievalCandidate {
  path: string;
  lineStart: number;
  lineEnd: number;
  byteStart: number;
  byteEnd: number;
  symbolId: string | null;
  symbolName: string | null;
  symbolKind: SymbolKind | null;
  route: RetrievalRoute;
  routeRank: number;
  routeScore: number;
  /** Individual route ranks preserved for diagnostics. */
  routeRanks: Partial<Record<RetrievalRoute, number>>;
  excerpt: string | null;
  contentHash: string | null;
  matchKind: SearchMatch['matchKind'];
  reason: string;
  matchedTerms?: string[];
  profile?: string;
}

export interface RankedResult {
  path: string;
  lineStart: number;
  lineEnd: number;
  byteStart: number;
  byteEnd: number;
  symbolId: string | null;
  symbolName: string | null;
  symbolKind: SymbolKind | null;
  kind: 'file' | 'chunk' | 'symbol' | 'doc_section' | 'config';
  relevanceScore: number;
  confidence: 'strong' | 'partial' | 'weak';
  matchedTerms: string[];
  routes: RetrievalRoute[];
  routeRanks: Partial<Record<RetrievalRoute, number>>;
  reason: string;
  excerpt: string | null;
  contentHash: string | null;
  freshness: IndexFreshness;
  provenance: string[];
}

export interface ContextExcerpt {
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  contentHash: string;
  verified: boolean;
  stale: boolean;
  revision: string | null;
  reason: string;
  symbolId: string | null;
}

export interface ContextPackage {
  query: string;
  results: RankedResult[];
  excerpts: ContextExcerpt[];
  relatedSymbols: SymbolRecord[];
  relationships: RelationshipRecord[];
  relatedTests: string[];
  truncated: boolean;
  tokenEstimate: number;
  notes: string[];
  abstained: boolean;
  abstentionReason: string | null;
}

export interface SearchRequest {
  query: string;
  intent?: QueryClass | 'auto';
  limit?: number;
  maxCandidates?: number;
  includePaths?: readonly string[];
  excludePaths?: readonly string[];
  extensions?: readonly string[];
  includeGlobs?: readonly string[];
  excludeGlobs?: readonly string[];
  includeHidden?: boolean;
  useGitignore?: boolean;
  semantic?: boolean;
  assembleContext?: boolean;
  maxContextChars?: number;
  maxContextFiles?: number;
  /** How ranked retrieval treats a stale index. Defaults to wait when no index exists, background when stale. */
  freshness?: 'wait' | 'background' | 'off';
  /** Exact-search case sensitivity. Defaults to true for quoted literals, false otherwise. */
  caseSensitive?: boolean;
  signal?: AbortSignal;
}

export interface SearchResponse {
  query: string;
  originalQuery: string;
  queryClass: QueryClass;
  mode: 'lexical' | 'path' | 'symbol' | 'hybrid' | 'semantic' | 'graph' | 'grep';
  coverage: 'ranked' | 'exhaustive' | 'limited';
  freshness: IndexFreshness;
  indexGeneration: number | null;
  results: RankedResult[];
  context: ContextPackage | null;
  routes: Array<{ route: RetrievalRoute; candidates: number; latencyMs: number; weight: number }>;
  expandedQueries: string[];
  truncated: boolean;
  cancelled: boolean;
  abstained: boolean;
  abstentionReason: string | null;
  notes: string[];
  elapsedMs: number;
  searchId: string;
}

// ─── Code navigation contract ────────────────────────────────────────────

export type NavigationAction =
  | 'definition'
  | 'references'
  | 'implementation'
  | 'callers'
  | 'callees'
  | 'imports'
  | 'exports'
  | 'inheritance'
  | 'related_tests'
  | 'dependencies'
  | 'trace'
  | 'impact'
  | 'symbols';

export interface CodeNavigationRequest {
  action: NavigationAction;
  symbol?: string;
  path?: string;
  line?: number;
  limit?: number;
  maxDepth?: number;
  signal?: AbortSignal;
}

export interface NavigationLocation {
  path: string;
  lineStart: number;
  lineEnd: number;
  symbolId: string | null;
  symbolName: string | null;
  symbolKind: SymbolKind | null;
  provenance: RelationshipProvenance;
  /** LSP server identity when provenance is language_server. */
  providerId?: string | null;
  confidence: number | null;
  resolutionState: ResolutionState | null;
  sourceRevision: string | null;
}

export interface CodeNavigationResponse {
  action: NavigationAction;
  target: { symbol: string | null; path: string | null } | null;
  locations: NavigationLocation[];
  relationships: RelationshipRecord[];
  symbols: SymbolRecord[];
  relatedTests: string[];
  truncated: boolean;
  freshness: IndexFreshness;
  indexGeneration: number | null;
  notes: string[];
  elapsedMs: number;
}

// ─── Observability ───────────────────────────────────────────────────────

export interface SearchTraceRoute {
  route: RetrievalRoute;
  candidates: number;
  latencyMs: number;
  weight: number;
}

export interface SearchTrace {
  searchId: string;
  workspaceId: string;
  queryHash: string;
  /** Bounded, redacted query text; full text is never required for diagnostics. */
  queryPreview: string;
  queryClass: QueryClass;
  mode: string;
  routes: SearchTraceRoute[];
  filters: {
    extensions: string[];
    includePaths: string[];
    excludePaths: string[];
  };
  candidateCounts: { perRoute: Record<string, number>; fused: number; final: number };
  latencyMs: {
    total: number;
    perRoute: Record<string, number>;
    ranking: number;
    context: number;
  };
  rankingConfiguration: string;
  indexGeneration: number | null;
  freshness: IndexFreshness;
  truncated: boolean;
  cancelled: boolean;
  bytesScanned: number;
  filesVisited: number;
  cacheHits: number;
  errors: SearchError[];
  contextTokensProduced: number;
  createdAt: number;
}

/** Minimal file-view contract for non-filesystem workspaces (sandbox, github). */
export interface WorkspaceFileView {
  list(): Promise<Array<{ path: string; bytes: number }>>;
  read(path: string): Promise<string | null>;
  revision(): Promise<string>;
}
