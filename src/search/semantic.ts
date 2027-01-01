/**
 * Optional semantic retrieval boundary.
 *
 * Semantic retrieval is a provider interface, not a required backend. The core
 * engine runs lexical and structural retrieval with no provider, no model
 * assets and no remote calls. A host may attach a local or explicitly
 * authorized remote provider; source content only leaves the host when that
 * provider was configured by the host itself.
 */

import type { IndexFreshness, SearchMatch, SymbolRecord } from './types';

export interface SemanticProviderInfo {
  providerId: string;
  modelId: string;
  modelVersion: string;
  dimensions: number;
  local: boolean;
}

export interface SemanticQuery {
  workspaceId: string;
  query: string;
  limit: number;
  /** True only when the host already approved sending content to a remote model. */
  remoteAuthorized: boolean;
  signal?: AbortSignal;
}

export interface SemanticHit {
  path: string;
  lineStart: number;
  lineEnd: number;
  score: number;
  symbolId?: string | null;
  excerpt?: string | null;
  matchKind?: SearchMatch['matchKind'];
}

export interface SemanticProvider {
  info(): SemanticProviderInfo | null;
  available(): Promise<boolean>;
  search(query: SemanticQuery): Promise<SemanticHit[]>;
}

export interface SemanticCapability {
  enabled: boolean;
  info: SemanticProviderInfo | null;
  reason: string | null;
  freshness: IndexFreshness;
}

export function semanticUnavailable(reason: string): SemanticProvider {
  return {
    info: () => null,
    available: async () => false,
    search: async () => [],
    ...(reason ? {} : {}),
  };
}

/** A thin adapter that sorts a provider's hits and reports its identity. */
export class SemanticRankingLane {
  constructor(
    private readonly provider: SemanticProvider,
    private readonly remoteAuthorized = false,
  ) {}

  public async run(input: { workspaceId: string; query: string; limit: number; signal?: AbortSignal }): Promise<Array<{ hit: SemanticHit; rank: number }>> {
    const available = await this.provider.available().catch(() => false);
    if (!available) return [];
    const hits = await this.provider
      .search({ ...input, remoteAuthorized: this.remoteAuthorized })
      .catch(() => []);
    return hits
      .filter((hit) => hit.path && Number.isFinite(hit.score))
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
      .slice(0, Math.max(1, input.limit))
      .map((hit, index) => ({ hit, rank: index + 1 }));
  }
}

export function symbolHint(hit: SemanticHit, symbolsById: ReadonlyMap<string, SymbolRecord>): SymbolRecord | null {
  return hit.symbolId ? symbolsById.get(hit.symbolId) ?? null : null;
}
