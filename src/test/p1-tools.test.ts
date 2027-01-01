import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '../types/tools';
import {
  assertFreshDisclosure,
  buildCatalog,
  buildSkillCatalogEntry,
  buildToolCatalogEntry,
  CapabilityCatalogCache,
  catalogStage0,
  matchCatalog,
  mergePagedEntries,
  renderCatalog,
  revealEntries,
  StaleCapabilityError,
  type CatalogScope,
} from '../tools/catalog';

function tool(name: string, description: string): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    requiresApproval: false,
    sideEffect: 'none',
    parallelSafe: true,
    timeoutMs: 5_000,
    retryPolicy: { maxAttempts: 1, retryable: false, idempotent: true },
  };
}

const scope: CatalogScope = { tenantId: 't1', authScope: 'key-a', workspaceId: 'w1' };

function catalog() {
  const entries = [
    buildToolCatalogEntry(tool('read_file', 'Read a file from the workspace.'), true),
    buildToolCatalogEntry(tool('write_file', 'Write a file to the workspace.'), true),
    buildToolCatalogEntry(tool('read_spill', 'Read a paged tool output by spill id.'), true),
    buildSkillCatalogEntry({
      id: 'ts', name: 'TypeScript', description: 'Use strict TypeScript conventions.',
      category: 'general', tags: ['types'], instructions: 'Prefer inference.', isBuiltin: true,
    }),
  ];
  return buildCatalog({ scope, serverId: 'local', version: 'v1', entries });
}

describe('progressive disclosure catalog', () => {
  it('stage 0 keeps metadata only, with stable order', () => {
    const stage0 = catalogStage0(catalog().entries);
    expect(stage0.every((entry) => entry.definition === undefined)).toBe(true);
    expect(stage0.every((entry) => entry.kind !== 'skill' || entry.body === undefined)).toBe(true);
    expect(stage0.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      'skill:TypeScript',
      'tool:read_file',
      'tool:read_spill',
      'tool:write_file',
    ]);
    expect(renderCatalog(stage0)).not.toContain('"properties"');
  });

  it('ranks the exact tool first and does not flood the result', () => {
    const matches = matchCatalog(catalog().entries, 'read spilled output', 2);
    expect(matches[0].entry.name).toBe('read_spill');
    expect(matches.length).toBeLessThanOrEqual(2);
  });

  it('reveals full definitions and refuses a stale schema', () => {
    const cat = catalog();
    const revealed = revealEntries(cat.entries, ['tool:read_file']);
    expect(revealed.entries[0].definition?.name).toBe('read_file');
    expect(() => assertFreshDisclosure('tool:read_file', 'deadbeef', cat.entries)).toThrow(StaleCapabilityError);
    expect(matchCatalog(cat.entries, 'write file').some((match) => match.entry.requiresApproval === false)).toBe(true);
  });

  it('scopes the cache by credential and workspace', () => {
    const cache = new CapabilityCatalogCache();
    const cat = catalog();
    cache.set(cat);
    expect(cache.get(cat.key, cat.builtAt)?.entries.length).toBe(4);
    const other = buildCatalog({ scope: { ...scope, authScope: 'key-b' }, serverId: 'local', version: 'v1', entries: [] });
    expect(cache.get(other.key)).toBeNull();
  });

  it('expires by TTL', () => {
    const cache = new CapabilityCatalogCache();
    const cat = catalog();
    cache.set(cat);
    expect(cache.get(cat.key, cat.builtAt + cat.staleAfterMs + 1)).toBeNull();
  });

  it('invalidates on list change, permission change and broad plugin events', () => {
    const cache = new CapabilityCatalogCache();
    const cat = catalog();
    cache.set(cat);
    expect(cache.invalidate({ kind: 'permission', tenantId: 't1' })).toBe(1);

    cache.set(cat);
    expect(cache.invalidate({ kind: 'mcp-list-changed', serverId: 'other-server' })).toBe(0);
    expect(cache.invalidate({ kind: 'mcp-list-changed', serverId: 'local' })).toBe(1);

    cache.set(cat);
    expect(cache.invalidate({ kind: 'skill' })).toBe(1);
  });

  it('merges pages in order and rejects duplicate ids', () => {
    const a = [buildToolCatalogEntry(tool('a', 'A tool.'), true)];
    const b = [buildToolCatalogEntry(tool('b', 'B tool.'), true)];
    expect(mergePagedEntries([a, b]).map((entry) => entry.name)).toEqual(['a', 'b']);
    expect(() => mergePagedEntries([a, a])).toThrow(/Duplicate/);
  });
});
