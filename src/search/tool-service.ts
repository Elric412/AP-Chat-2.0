/**
 * Tool-facing service for the three search contracts.
 *
 * Tool inputs are untrusted: every field is validated or clamped here before a
 * request reaches the engine. The service resolves one workspace engine per
 * (workspace, root) so concurrent tool calls share an index and a refresh.
 */

import path from 'node:path';
import type { CodeNavigationRequest, GrepRequest, SearchRequest } from './types';
import { getSearchEngine, type WorkspaceIntelligenceEngine, type SearchEngineOptions } from './engine';
import type { LspNavigationBridge } from './lsp-bridge';
import type { SemanticProvider } from './semantic';

export interface SearchToolContext {
  workspaceId: string;
  root: string;
  allowedRoots?: readonly string[];
  storeDir?: string;
  signal?: AbortSignal;
  lsp?: LspNavigationBridge | null;
  semantic?: SemanticProvider | null;
  remoteEmbeddingAuthorized?: boolean;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  return list.length > 0 ? list : undefined;
}

function asBoundedInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function requireContext(ctx: SearchToolContext): SearchToolContext {
  if (!ctx.workspaceId || !ctx.root) throw new Error('workspace search requires a workspace id and root');
  return ctx;
}

function engineFor(ctx: SearchToolContext, options: Partial<SearchEngineOptions> = {}): WorkspaceIntelligenceEngine {
  const checked = requireContext(ctx);
  const engine = getSearchEngine({
    workspaceId: checked.workspaceId,
    root: checked.root,
    allowedRoots: checked.allowedRoots,
    storeDir: checked.storeDir ?? process.env.AP_CHAT_SEARCH_INDEX_DIR ?? path.join(process.env.AP_CHAT_DATA_DIR ?? path.join(process.cwd(), '.ap-chat-data'), 'search-index'),
    watch: true,
    ...options,
  });
  engine.configureProviders({
    ...(checked.lsp ? { lsp: checked.lsp } : {}),
    ...(checked.semantic ? { semantic: checked.semantic } : {}),
    ...(checked.remoteEmbeddingAuthorized ? { remoteEmbeddingAuthorized: true } : {}),
  });
  return engine;
}

export function parseGrepInput(input: Record<string, unknown>, signal?: AbortSignal): GrepRequest {
  const patterns = asStringArray(input.patterns) ?? (asString(input.pattern) ? [asString(input.pattern) as string] : []);
  if (patterns.length === 0) throw new Error('workspace_grep needs at least one non-empty pattern');
  if (patterns.length > 1_024) throw new Error('workspace_grep accepts at most 1024 patterns');
  const modeRaw = asString(input.mode);
  const mode = modeRaw === 'regex' || modeRaw === 'fixed' || modeRaw === 'word' || modeRaw === 'multi' || modeRaw === 'literal' ? modeRaw : undefined;
  const limitMax = asBoundedInt(input.max_matches, 1, 50_000, 1_000);
  const contextLines = asBoundedInt(input.context_lines, 0, 20, 0);
  const timeoutMs = asBoundedInt(input.timeout_ms, 100, 120_000, 30_000);
  const maxOutputBytes = asBoundedInt(input.max_output_bytes, 1_000, 16_000_000, 2_000_000);
  return {
    patterns,
    ...(mode ? { mode } : {}),
    caseSensitive: asBoolean(input.case_sensitive) ?? true,
    wholeWord: asBoolean(input.whole_word) ?? mode === 'word',
    unicodeWord: asBoolean(input.unicode_word) ?? false,
    multiline: asBoolean(input.multiline) ?? false,
    ...(asString(input.regex_flags) ? { regexFlags: asString(input.regex_flags) as string } : {}),
    countOnly: asBoolean(input.count_only) ?? false,
    filesOnly: asBoolean(input.files_only) ?? false,
    ...(asString(input.path) ? { path: asString(input.path) as string } : {}),
    ...(asStringArray(input.include_globs) ? { includeGlobs: asStringArray(input.include_globs) as string[] } : {}),
    ...(asStringArray(input.exclude_globs) ? { excludeGlobs: asStringArray(input.exclude_globs) as string[] } : {}),
    ...(asStringArray(input.extensions) ? { extensions: asStringArray(input.extensions) as string[] } : {}),
    ...(asStringArray(input.exclude_paths) ? { excludePaths: asStringArray(input.exclude_paths) as string[] } : {}),
    includeHidden: asBoolean(input.include_hidden) ?? false,
    useGitignore: asBoolean(input.use_gitignore) ?? true,
    followSymlinks: asBoolean(input.follow_symlinks) ?? false,
    limits: {
      maxMatches: limitMax,
      maxOutputBytes,
      maxMatchesPerFile: asBoundedInt(input.max_matches_per_file, 1, 10_000, 1_000),
      maxFileBytes: asBoundedInt(input.max_file_bytes, 1_024, 50_000_000, 2_000_000),
      maxBytesScanned: asBoundedInt(input.max_bytes_scanned, 1_024, 2_000_000_000, 200_000_000),
      timeoutMs,
      contextLines,
    },
    ...(signal ? { signal } : {}),
  };
}

export function parseSearchInput(input: Record<string, unknown>, signal?: AbortSignal): SearchRequest {
  const query = asString(input.query);
  if (!query) throw new Error('workspace_search needs a non-empty query');
  const intent = asString(input.intent);
  const knownIntent = ['exact_literal', 'exhaustive_occurrence', 'regex', 'file_discovery', 'identifier_lookup', 'symbol_lookup', 'conceptual', 'architectural', 'dependency_analysis', 'change_impact', 'historical', 'trace_to_code'];
  const freshness = asString(input.freshness);
  return {
    query: query.slice(0, 4_000),
    ...(intent && knownIntent.includes(intent) ? { intent: intent as SearchRequest['intent'] } : { intent: 'auto' as const }),
    limit: asBoundedInt(input.limit, 1, 100, 20),
    maxCandidates: asBoundedInt(input.max_candidates, 10, 500, 100),
    ...(asStringArray(input.include_paths) ? { includePaths: asStringArray(input.include_paths) as string[] } : {}),
    ...(asStringArray(input.exclude_paths) ? { excludePaths: asStringArray(input.exclude_paths) as string[] } : {}),
    ...(asStringArray(input.extensions) ? { extensions: asStringArray(input.extensions) as string[] } : {}),
    ...(asStringArray(input.include_globs) ? { includeGlobs: asStringArray(input.include_globs) as string[] } : {}),
    ...(asStringArray(input.exclude_globs) ? { excludeGlobs: asStringArray(input.exclude_globs) as string[] } : {}),
    includeHidden: asBoolean(input.include_hidden) ?? false,
    useGitignore: asBoolean(input.use_gitignore) ?? true,
    semantic: asBoolean(input.semantic) ?? true,
    assembleContext: asBoolean(input.assemble_context) ?? true,
    maxContextChars: asBoundedInt(input.max_context_chars, 400, 60_000, 12_000),
    maxContextFiles: asBoundedInt(input.max_context_files, 1, 20, 6),
    ...(freshness === 'wait' || freshness === 'background' || freshness === 'off' ? { freshness } : {}),
    ...(asBoolean(input.case_sensitive) !== undefined ? { caseSensitive: asBoolean(input.case_sensitive) as boolean } : {}),
    ...(signal ? { signal } : {}),
  };
}

export function parseCodeNavigationInput(input: Record<string, unknown>, signal?: AbortSignal): CodeNavigationRequest {
  const action = asString(input.action);
  const actions = ['definition', 'references', 'implementation', 'callers', 'callees', 'imports', 'exports', 'inheritance', 'related_tests', 'dependencies', 'trace', 'impact', 'symbols'];
  if (!action || !actions.includes(action)) throw new Error(`workspace_code_navigation needs action: ${actions.join(', ')}`);
  return {
    action: action as CodeNavigationRequest['action'],
    ...(asString(input.symbol) ? { symbol: asString(input.symbol) as string } : {}),
    ...(asString(input.path) ? { path: asString(input.path) as string } : {}),
    ...(typeof input.line === 'number' && Number.isFinite(input.line) ? { line: asBoundedInt(input.line, 1, 10_000_000, 1) } : {}),
    limit: asBoundedInt(input.limit, 1, 200, 50),
    maxDepth: asBoundedInt(input.max_depth, 1, 5, 2),
    ...(signal ? { signal } : {}),
  };
}

export async function executeWorkspaceGrep(ctx: SearchToolContext & { search?: Partial<SearchEngineOptions> }, input: Record<string, unknown>) {
  const engine = engineFor(ctx, ctx.search);
  const request = parseGrepInput(input, ctx.signal);
  const report = await engine.grep(request);
  if (input.refresh_index === true) await engine.refreshIndex().catch(() => undefined);
  return report;
}

export async function executeWorkspaceSearch(ctx: SearchToolContext & { search?: Partial<SearchEngineOptions> }, input: Record<string, unknown>) {
  const engine = engineFor(ctx, ctx.search);
  const request = parseSearchInput(input, ctx.signal);
  return engine.search(request);
}

export async function executeWorkspaceCodeNavigation(ctx: SearchToolContext & { search?: Partial<SearchEngineOptions> }, input: Record<string, unknown>) {
  const engine = engineFor(ctx, ctx.search);
  const request = parseCodeNavigationInput(input, ctx.signal);
  return engine.codeNavigation(request);
}

export async function executeSearchTraceInspect(ctx: SearchToolContext & { search?: Partial<SearchEngineOptions> }, input: Record<string, unknown>) {
  const engine = engineFor(ctx, ctx.search);
  const searchId = asString(input.search_id);
  if (searchId) {
    const trace = engine.trace(searchId);
    if (!trace) throw new Error(`no search trace with id ${searchId}`);
    return trace;
  }
  const limit = asBoundedInt(input.limit, 1, 100, 20);
  return { traces: engine.listTraces(limit), status: engine.status() };
}

/** Shared status helper for tools and integrations. */
export function searchEngineStatus(ctx: SearchToolContext & { search?: Partial<SearchEngineOptions> }) {
  return engineFor(ctx, ctx.search).status();
}

export { getSearchEngine };
