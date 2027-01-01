/**
 * Project Brain → workspace search engine adapter.
 *
 * Project Brain stays the domain layer for project identity, revision summaries
 * and higher-level knowledge. Retrieval over local server workspaces is
 * delegated to the first-party workspace intelligence engine; non-filesystem
 * sources (sandbox, GitHub, memory) return null and keep the existing
 * snapshot-based path.
 */

import type { ContextPackage as BrainContextPackage, EdgeKind, FileKind as BrainFileKind, SymbolKind } from '../../project-brain/types';
import type { ProjectBrainService, ProjectRetrievalAdapter } from '../../project-brain/service';
import type { LspManager, ProjectContext } from '../../lsp/manager';
import { createLspNavigationBridge } from './lsp-bridge';
import type { CodeNavigationRequest, CodeNavigationResponse, ContextPackage as SearchContextPackage, SearchResponse } from '../../search/types';
import { getSearchEngine } from '../../search/engine';
import { detectLanguage, fileKindOf } from '../../search/language';

function mapFileKind(kind: string): BrainFileKind {
  switch (kind) {
    case 'source':
    case 'test':
    case 'documentation':
    case 'config':
    case 'manifest':
      return kind;
    default:
      return 'other';
  }
}

function mapEdgeKind(type: string): EdgeKind {
  switch (type) {
    case 'imports':
      return 'imports';
    case 'exports':
    case 'defines':
    case 'contains':
      return 'defines';
    case 'tested_by':
      return 'tested_by';
    case 'documents':
      return 'documents';
    case 'calls':
    case 'references':
    case 'extends':
    case 'implements':
    default:
      return 'references';
  }
}

function mapSymbolKind(kind: string): SymbolKind {
  switch (kind) {
    case 'function':
    case 'method':
      return kind === 'method' ? 'method' : 'function';
    case 'class':
      return 'class';
    case 'interface':
      return 'interface';
    case 'type':
    case 'heading':
    case 'key':
      return 'type';
    case 'enum':
      return 'enum';
    case 'variable':
    case 'property':
      return 'variable';
    case 'module':
      return 'module';
    default:
      return 'unknown';
  }
}

async function resolveRoot(service: ProjectBrainService, projectId: string, ownerId: string): Promise<{ projectId: string; name: string; root: string } | null> {
  try {
    const project = service.getProject(projectId, ownerId);
    const source = service.sourceFor(project);
    const root = source.localWorkspaceRoot?.() ?? null;
    if (!root) return null;
    return { projectId: project.id, name: project.name, root };
  } catch {
    return null;
  }
}

export function mapSearchResponseToBrainContext(
  response: SearchResponse,
  context: SearchContextPackage | null,
  project: { id: string; name: string },
): BrainContextPackage {
  const packageValue: BrainContextPackage = {
    project,
    revision: {
      indexRevisionId: response.indexGeneration === null ? null : `search-gen-${response.indexGeneration}`,
      sourceRevision: context?.excerpts[0]?.revision ?? null,
      stale: response.freshness === 'stale' || response.freshness === 'possibly_stale' || response.freshness === 'indexing',
      indexedAt: null,
    },
    files: response.results.map((result) => {
      const language = detectLanguage(result.path);
      return {
        path: result.path,
        kind: mapFileKind(fileKindOf(result.path, language)),
        language: language as string,
        score: result.relevanceScore,
        reason: result.reason,
      };
    }),
    symbols: (context?.relatedSymbols ?? []).map((symbol) => {
      const file = response.results.find((result) => result.symbolId === symbol.symbolId)?.path ?? '';
      return {
        id: symbol.symbolId,
        file,
        name: symbol.qualifiedName,
        kind: mapSymbolKind(symbol.kind),
        lines: [symbol.startLine, symbol.endLine] as [number, number],
        reason: 'related structural symbol',
      };
    }),
    relationships: (context?.relationships ?? []).slice(0, 40).map((edge) => ({
      from: edge.sourceId,
      to: edge.targetId,
      kind: mapEdgeKind(edge.relationshipType),
      confidence: edge.confidence ?? 0.5,
      provenance: edge.provenance,
    })),
    tests: (context?.relatedTests ?? []).map((testPath) => ({ path: testPath, covers: response.query, confidence: 0.8 })),
    excerpts: (context?.excerpts ?? []).map((excerpt) => ({
      path: excerpt.path,
      startLine: excerpt.startLine,
      endLine: excerpt.endLine,
      text: excerpt.text,
      reason: excerpt.verified ? excerpt.reason : `${excerpt.reason} (stale excerpt)`,
    })),
    truncated: response.truncated || context?.truncated === true,
    confidence: response.results.some((result) => result.confidence === 'strong')
      ? 'high'
      : response.results.some((result) => result.confidence === 'partial')
        ? 'medium'
        : 'low',
    notes: [
      ...response.notes,
      ...(response.abstentionReason ? [response.abstentionReason] : []),
      ...(context?.notes ?? []),
      'retrieval provided by the AP-Chat workspace intelligence engine',
    ],
  };
  return packageValue;
}

export interface ProjectSearchIntegrationOptions {
  service: ProjectBrainService;
  allowedRoots: readonly string[];
  storeDir: string;
  lsp?: LspManager;
}

export function createProjectBrainRetrievalAdapter(options: ProjectSearchIntegrationOptions): ProjectRetrievalAdapter {
  const contexts = new Map<string, ProjectContext>();
  const bridge = options.lsp
    ? createLspNavigationBridge(options.lsp, (workspaceId) => contexts.get(workspaceId) ?? null)
    : null;
  const remember = (workspaceId: string, ownerId: string, root: string): void => {
    if (!options.lsp) return;
    contexts.set(workspaceId, {
      projectId: workspaceId,
      ownerId,
      workspaceRoot: root,
      allowedRoots: options.allowedRoots,
      sourceKind: 'server',
    });
  };
  const engineFor = (resolved: { projectId: string; root: string }, ownerId: string) => {
    remember(resolved.projectId, ownerId, resolved.root);
    return getSearchEngine({
      workspaceId: resolved.projectId,
      root: resolved.root,
      allowedRoots: options.allowedRoots,
      storeDir: options.storeDir,
      ...(bridge ? { lsp: bridge } : {}),
    });
  };
  return {
    async search(input) {
      const resolved = await resolveRoot(options.service, input.projectId, input.ownerId);
      if (!resolved) return null;
      const engine = engineFor(resolved, input.ownerId);
      return engine.search({
        query: input.query,
        limit: input.limit ?? 20,
        freshness: input.freshness ?? 'background',
        assembleContext: true,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    async contextPackage(input): Promise<BrainContextPackage | null> {
      const resolved = await resolveRoot(options.service, input.projectId, input.ownerId);
      if (!resolved) return null;
      const engine = engineFor(resolved, input.ownerId);
      const response = await engine.search({
        query: input.query,
        limit: 20,
        freshness: 'background',
        assembleContext: true,
        maxContextFiles: input.maxFiles,
        maxContextChars: input.maxExcerptChars,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return mapSearchResponseToBrainContext(response, response.context, { id: resolved.projectId, name: resolved.name });
    },
    async codeNavigation(input: { projectId: string; ownerId: string; request: CodeNavigationRequest; signal?: AbortSignal }): Promise<CodeNavigationResponse | null> {
      const resolved = await resolveRoot(options.service, input.projectId, input.ownerId);
      if (!resolved) return null;
      const engine = engineFor(resolved, input.ownerId);
      return engine.codeNavigation(input.request);
    },
  };
}
