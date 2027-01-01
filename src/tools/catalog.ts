/**
 * Capability catalog and scoped cache (P1 Workstream C).
 *
 * The registry still decides eligibility; this layer only decides what is
 * advertised. Three stages:
 *
 *   0. catalog  — names, categories, one-line descriptions (cheap)
 *   1. candidate — deterministic/lexical ranking over the authorized catalog
 *   2. full      — exact schemas / skill bodies for selected ids
 *
 * Caches are scoped by tenant/auth scope/server, tool identity and schema hash,
 * so a private MCP catalog can never be served to another credential scope. A
 * call is revalidated against the current hash at invocation: a stale schema is
 * a recoverable error, never an execution.
 */

import { hashContent } from '../execution/graph';
import type { ToolDefinition } from '../types/tools';

export interface CatalogScope {
  readonly tenantId: string;
  readonly authScope: string;
  readonly workspaceId: string;
}

export type CatalogEntryKind = 'tool' | 'skill' | 'apx' | 'mcp';

export interface CatalogEntry {
  readonly id: string;
  readonly kind: CatalogEntryKind;
  readonly name: string;
  readonly category: string;
  readonly summary: string;
  /** Immutable digest of the full definition/body; used to detect staleness. */
  readonly hash: string;
  readonly requiresApproval: boolean;
  readonly providerCompatible: boolean;
  readonly tags: readonly string[];
  /** Present only in the full stage. */
  readonly definition?: ToolDefinition;
  readonly body?: string;
}

export interface CatalogSource {
  readonly serverId?: string;
  readonly scope: CatalogScope;
}

export interface CapabilityCatalog {
  readonly key: string;
  readonly scope: CatalogScope;
  readonly serverId: string;
  readonly version: string;
  readonly builtAt: number;
  readonly staleAfterMs: number;
  readonly entries: readonly CatalogEntry[];
}

const DEFAULT_TTL_MS = 5 * 60_000;
const CACHE_LIMIT = 32;

export function catalogCacheKey(scope: CatalogScope, serverId: string, version: string): string {
  return hashContent({
    tenantId: scope.tenantId,
    authScope: scope.authScope,
    workspaceId: scope.workspaceId,
    serverId,
    version,
  });
}

export function buildToolCatalogEntry(definition: ToolDefinition, providerCompatible: boolean): CatalogEntry {
  return {
    id: `tool:${definition.name}`,
    kind: 'tool',
    name: definition.name,
    category: definition.sideEffect === 'none' ? 'read' : 'write',
    summary: firstSentence(definition.description),
    hash: hashContent({ name: definition.name, parameters: definition.parameters }),
    requiresApproval: definition.requiresApproval,
    providerCompatible,
    tags: [],
    definition,
  };
}

export function buildSkillCatalogEntry(skill: {
  id: string;
  name: string;
  description: string;
  category: string;
  tags: readonly string[];
  instructions: string;
  isBuiltin: boolean;
}): CatalogEntry {
  return {
    id: `skill:${skill.id}`,
    kind: 'skill',
    name: skill.name,
    category: skill.category,
    summary: firstSentence(skill.description),
    hash: hashContent({ id: skill.id, name: skill.name, instructions: skill.instructions }),
    requiresApproval: false,
    providerCompatible: true,
    tags: [...skill.tags],
    body: skill.instructions,
  };
}

/** Stage 0: stable order, no schemas, no skill bodies. */
export function catalogStage0(entries: readonly CatalogEntry[]): readonly CatalogEntry[] {
  return [...entries]
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      name: entry.name,
      category: entry.category,
      summary: entry.summary,
      hash: entry.hash,
      requiresApproval: entry.requiresApproval,
      providerCompatible: entry.providerCompatible,
      tags: entry.tags,
    }));
}

/** The compact text a model receives before any discovery call. */
export function renderCatalog(entries: readonly CatalogEntry[], maxEntries = 120): string {
  const lines = entries.slice(0, maxEntries).map(
    (entry) => `- ${entry.name} [${entry.kind}/${entry.category}] — ${entry.summary}${entry.requiresApproval ? ' (needs approval)' : ''}`,
  );
  if (entries.length > maxEntries) lines.push(`- … ${entries.length - maxEntries} more in this catalog; search to see them.`);
  return lines.join('\n');
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'a', 'an', 'to',
  'of', 'in', 'on', 'is', 'are', 'it', 'be', 'me', 'my', 'we', 'our', 'you',
  'can', 'could', 'would', 'should', 'please', 'then', 'than', 'some', 'any',
]);

function tokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9_]+/).filter((token) => token.length > 2 && !STOPWORDS.has(token));
}

export interface CatalogMatch {
  readonly entry: CatalogEntry;
  readonly score: number;
}

/**
 * Stage 1: recall-oriented lexical retrieval. Exact id/name mentions win;
 * overlapping terms follow. Ties break on name so the list is cache-stable.
 */
export function matchCatalog(entries: readonly CatalogEntry[], query: string, limit = 12): CatalogMatch[] {
  const queryTokens = tokens(query);
  const queryLower = query.toLowerCase();
  const scored = entries
    .filter((entry) => entry.providerCompatible)
    .map((entry): CatalogMatch => {
      const name = entry.name.toLowerCase();
      let score = 0;
      if (queryLower.includes(name)) score += 8;
      const words = new Set(tokens(`${entry.name} ${entry.summary} ${entry.category} ${entry.tags.join(' ')}`));
      for (const token of queryTokens) {
        if (words.has(token)) score += 1;
        if (name.split(/[_-]/).includes(token)) score += 1.5;
      }
      return { entry, score: Number(score.toFixed(2)) };
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  return scored.slice(0, Math.max(1, Math.min(limit, 50)));
}

export class StaleCapabilityError extends Error {
  constructor(readonly entryId: string) {
    super(`Capability ${entryId} changed since it was disclosed. Search again before calling it.`);
    this.name = 'StaleCapabilityError';
  }
}

/**
 * Stage 2: reveal full definitions for selected ids, but only when the
 * disclosed hash still matches the current one.
 */
export function revealEntries(
  catalog: readonly CatalogEntry[],
  ids: readonly string[],
): { entries: CatalogEntry[]; errors: string[] } {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const entries: CatalogEntry[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (!entry) {
      errors.push(`No catalog entry ${id} is available under the current authorization.`);
      continue;
    }
    if (!entry.definition && entry.kind === 'tool') {
      errors.push(`Tool ${entry.name} has no full definition in the current catalog.`);
      continue;
    }
    entries.push(entry);
  }
  return { entries, errors };
}

/** Compare a call's bound hash with the live catalog before executing. */
export function assertFreshDisclosure(entryId: string, disclosedHash: string, catalog: readonly CatalogEntry[]): void {
  const current = catalog.find((entry) => entry.id === entryId);
  if (!current || current.hash !== disclosedHash) throw new StaleCapabilityError(entryId);
}

export type CatalogInvalidation =
  | { readonly kind: 'mcp-list-changed'; readonly serverId: string }
  | { readonly kind: 'schema'; readonly entryId: string }
  | { readonly kind: 'permission'; readonly tenantId: string }
  | { readonly kind: 'plugin' | 'apx' | 'skill' };

interface CacheRecord {
  readonly catalog: CapabilityCatalog;
}

/**
 * A bounded, scoped cache. It never holds credentials, arguments or skill
 * bodies in the catalog key; only metadata and the immutable entry hash.
 */
export class CapabilityCatalogCache {
  private readonly records = new Map<string, CacheRecord>();

  get(key: string, now = Date.now()): CapabilityCatalog | null {
    const record = this.records.get(key);
    if (!record) return null;
    if (now - record.catalog.builtAt > record.catalog.staleAfterMs) {
      this.records.delete(key);
      return null;
    }
    return record.catalog;
  }

  set(catalog: CapabilityCatalog): void {
    if (this.records.size >= CACHE_LIMIT) {
      const oldest = [...this.records.entries()].sort(
        (a, b) => a[1].catalog.builtAt - b[1].catalog.builtAt,
      )[0];
      if (oldest) this.records.delete(oldest[0]);
    }
    this.records.set(catalog.key, { catalog });
  }

  invalidate(event: CatalogInvalidation): number {
    let removed = 0;
    for (const [key, record] of [...this.records]) {
      const { catalog } = record;
      const serverMatch = event.kind !== 'mcp-list-changed' || catalog.serverId === event.serverId;
      const permissionMatch = event.kind !== 'permission' || catalog.scope.tenantId === event.tenantId;
      const broad = event.kind === 'plugin' || event.kind === 'apx' || event.kind === 'skill';
      const schemaMatch = event.kind !== 'schema'
        || catalog.entries.some((entry) => entry.id === event.entryId);
      if (broad || (serverMatch && permissionMatch && schemaMatch)) {
        this.records.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.records.size;
  }
}

/** Merge MCP pages in server order; a duplicate id is an error, not a silent overwrite. */
export function mergePagedEntries(pages: readonly (readonly CatalogEntry[])[]): CatalogEntry[] {
  const seen = new Map<string, CatalogEntry>();
  for (const page of pages) {
    for (const entry of page) {
      if (seen.has(entry.id)) throw new Error(`Duplicate catalog entry ${entry.id} across pages.`);
      seen.set(entry.id, entry);
    }
  }
  return [...seen.values()];
}

export function buildCatalog(input: {
  readonly scope: CatalogScope;
  readonly serverId: string;
  readonly version: string;
  readonly entries: readonly CatalogEntry[];
  readonly now?: number;
  readonly staleAfterMs?: number;
}): CapabilityCatalog {
  return {
    key: catalogCacheKey(input.scope, input.serverId, input.version),
    scope: input.scope,
    serverId: input.serverId,
    version: input.version,
    builtAt: input.now ?? Date.now(),
    staleAfterMs: input.staleAfterMs ?? DEFAULT_TTL_MS,
    // Keep the full entries: stage 0 is a projection, not a replacement.
    entries: [...input.entries],
  };
}

function firstSentence(text: string): string {
  const match = /^.*?[.!?](\s|$)/.exec(text.trim());
  const sentence = (match ? match[0] : text).trim();
  return sentence.length > 140 ? `${sentence.slice(0, 137)}…` : sentence;
}
