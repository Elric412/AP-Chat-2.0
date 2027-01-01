/**
 * Adapts AP-Chat's existing LspManager to the search engine's LSP navigation
 * boundary. Transport, process lifecycle and permission checks stay in the LSP
 * manager; this module only maps requests and normalizes result shapes.
 */

import type { LspManager, ProjectContext } from '../../lsp/manager';
import type { CallHierarchyResult, LspLocationResult, WorkspaceSymbolsResult } from '../../lsp/types';
import type { LspBridgeRequest, LspNavigationBridge } from '../../search/lsp-bridge';
import type { NavigationLocation, SymbolKind } from '../../search/types';

const SEARCH_SYMBOL_KINDS = new Set<string>(['function', 'method', 'class', 'interface', 'type', 'enum', 'variable', 'property', 'module', 'namespace', 'heading', 'key', 'section']);

function mapSymbolKind(kindName: string): SymbolKind | null {
  const lowered = kindName.toLowerCase();
  return SEARCH_SYMBOL_KINDS.has(lowered) ? (lowered as SymbolKind) : null;
}

function locationsFromResult(result: LspLocationResult): NavigationLocation[] {
  if (result.state === 'failed' || result.state === 'unavailable' || result.state === 'unsupported') return [];
  return result.locations.slice(0, 200).map((location) => ({
    path: location.path,
    lineStart: location.range.start.line + 1,
    lineEnd: (location.range.end?.line ?? location.range.start.line) + 1,
    symbolId: null,
    symbolName: null,
    symbolKind: null,
    provenance: 'language_server' as const,
    providerId: result.serverId,
    confidence: result.state === 'complete' ? 1 : 0.8,
    resolutionState: result.state === 'complete' ? 'resolved' : 'unresolved',
    sourceRevision: null,
  }));
}

function locationsFromCallHierarchy(result: CallHierarchyResult): NavigationLocation[] {
  if (result.state === 'failed' || result.state === 'unavailable' || result.state === 'unsupported') return [];
  return result.items.slice(0, 200).map((entry) => ({
    path: entry.item.path,
    lineStart: entry.item.selectionRange.start.line + 1,
    lineEnd: (entry.item.range.end?.line ?? entry.item.selectionRange.start.line) + 1,
    symbolId: null,
    symbolName: entry.item.name,
    symbolKind: null,
    provenance: 'language_server' as const,
    providerId: result.serverId,
    confidence: 1,
    resolutionState: 'resolved' as const,
    sourceRevision: null,
  }));
}

export function locationsFromWorkspaceSymbols(result: WorkspaceSymbolsResult): NavigationLocation[] {
  if (result.state === 'failed' || result.state === 'unavailable' || result.state === 'unsupported') return [];
  const out: NavigationLocation[] = [];
  for (const symbol of result.symbols.slice(0, 200)) {
    if (!symbol.path || !symbol.range) continue;
    out.push({
      path: symbol.path,
      lineStart: symbol.range.start.line + 1,
      lineEnd: (symbol.range.end?.line ?? symbol.range.start.line) + 1,
      symbolId: null,
      symbolName: symbol.name,
      symbolKind: mapSymbolKind(symbol.kindName),
      provenance: 'language_server',
      providerId: result.serverId,
      confidence: 1,
      resolutionState: 'resolved',
      sourceRevision: null,
    });
  }
  return out;
}

export function createLspNavigationBridge(
  manager: LspManager,
  contextForWorkspace: (workspaceId: string) => ProjectContext | null,
): LspNavigationBridge {
  const contextFor = (request: LspBridgeRequest): ProjectContext | null => contextForWorkspace(request.workspaceId);
  return {
    available: async () => manager.supported,
    definition: async (request) => {
      const ctx = contextFor(request);
      if (!ctx) return [];
      return locationsFromResult(await manager.definition(ctx, request.path, { line: request.line, character: request.character ?? 0 }));
    },
    references: async (request) => {
      const ctx = contextFor(request);
      if (!ctx) return [];
      return locationsFromResult(await manager.references(ctx, request.path, { line: request.line, character: request.character ?? 0 }, true));
    },
    implementation: async (request) => {
      const ctx = contextFor(request);
      if (!ctx) return [];
      return locationsFromResult(await manager.implementation(ctx, request.path, { line: request.line, character: request.character ?? 0 }));
    },
    callHierarchy: async (request) => {
      const ctx = contextFor(request);
      if (!ctx) return [];
      return locationsFromCallHierarchy(await manager.callHierarchy(ctx, request.path, { line: request.line, character: request.character ?? 0 }, request.direction));
    },
    workspaceSymbols: async (request) => {
      const ctx = contextForWorkspace(request.workspaceId);
      if (!ctx) return [];
      return locationsFromWorkspaceSymbols(await manager.workspaceSymbols(ctx, request.query));
    },
  };
}
