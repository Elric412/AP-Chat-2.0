/**
 * LSP navigation bridge.
 *
 * AP-Chat already owns a language-server manager. The search engine consumes
 * an injected bridge with normalized locations instead of duplicating LSP
 * transport. Every location keeps its provider identity; when a request is
 * unavailable, structural graph results remain and say they are lower
 * confidence.
 */

import type { NavigationLocation, RelationshipProvenance } from './types';

export interface LspBridgeRequest {
  workspaceId: string;
  path: string;
  line: number;
  character?: number;
}

export interface LspNavigationBridge {
  definition?(input: LspBridgeRequest): Promise<NavigationLocation[]>;
  references?(input: LspBridgeRequest): Promise<NavigationLocation[]>;
  implementation?(input: LspBridgeRequest): Promise<NavigationLocation[]>;
  callHierarchy?(input: LspBridgeRequest & { direction: 'incoming' | 'outgoing' }): Promise<NavigationLocation[]>;
  workspaceSymbols?(input: { workspaceId: string; query: string }): Promise<NavigationLocation[]>;
  available?(): Promise<boolean>;
}

export const LSP_PROVENANCE: RelationshipProvenance = 'language_server';

export function normalizeLspLocations(
  locations: ReadonlyArray<{ path: string; range: { start: { line: number; character?: number }; end?: { line: number; character?: number } }; symbolName?: string }>,
  providerId: string,
): NavigationLocation[] {
  return locations.slice(0, 200).map((location) => ({
    path: location.path,
    lineStart: location.range.start.line + 1,
    lineEnd: (location.range.end?.line ?? location.range.start.line) + 1,
    symbolId: null,
    symbolName: location.symbolName ?? null,
    symbolKind: null,
    provenance: 'language_server',
    confidence: 1,
    resolutionState: 'resolved',
    sourceRevision: null,
    ...(providerId ? { providerId } : {}),
  }));
}

export async function runLspLane(
  bridge: LspNavigationBridge | null,
  action: 'definition' | 'references' | 'implementation' | 'incoming' | 'outgoing',
  request: LspBridgeRequest,
): Promise<{ locations: NavigationLocation[]; notes: string[] }> {
  if (!bridge) return { locations: [], notes: [] };
  try {
    if (bridge.available && !(await bridge.available())) {
      return { locations: [], notes: ['language server is unavailable; results come from the structural graph'] };
    }
    let raw: NavigationLocation[] = [];
    if (action === 'definition' && bridge.definition) raw = await bridge.definition(request);
    else if (action === 'references' && bridge.references) raw = await bridge.references(request);
    else if (action === 'implementation' && bridge.implementation) raw = await bridge.implementation(request);
    else if ((action === 'incoming' || action === 'outgoing') && bridge.callHierarchy) {
      raw = await bridge.callHierarchy({ ...request, direction: action });
    }
    return {
      locations: raw.map((location) => ({ ...location, provenance: 'language_server' as const, resolutionState: 'resolved' as const })),
      notes: [],
    };
  } catch (error) {
    return {
      locations: [],
      notes: [`language server ${action} failed: ${error instanceof Error ? error.message : String(error)}; structural results only`],
    };
  }
}
