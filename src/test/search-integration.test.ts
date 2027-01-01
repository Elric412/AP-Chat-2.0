import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getToolSpec, selectTools } from '../tools/registry';
import { executeSearchTraceInspect, executeWorkspaceCodeNavigation, executeWorkspaceGrep, executeWorkspaceSearch } from '../search/tool-service';
import { closeAllSearchEngines, getSearchEngine } from '../search/engine';
import { MemoryProjectStore } from '../project-brain/store';
import { ProjectBrainService } from '../project-brain/service';
import { ServerWorkspaceSource } from '../project-brain/sources';
import { createProjectBrainRetrievalAdapter } from '../server/project-brain/search-integration';
import type { SemanticProvider } from '../search/semantic';
import type { LspNavigationBridge } from '../search/lsp-bridge';

function makeRepo(): { base: string; root: string; storeDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-search-int-'));
  const root = path.join(base, 'workspace');
  const storeDir = path.join(base, 'index');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'engine.ts'), [
    'export class ConsolidationService {',
    '  consolidateMemory(records: string[]): string[] {',
    '    return normalizeRecords(records);',
    '  }',
    '}',
    '',
    'export function normalizeRecords(records: string[]): string[] {',
    '  return records.slice();',
    '}',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'engine.test.ts'), 'import { normalizeRecords } from "./engine";\nnormalizeRecords([]);\n');
  return { base, root, storeDir };
}

describe('search tool registration', () => {
  it('registers the three search contracts plus trace inspection as server sandbox tools', () => {
    for (const name of ['workspace_grep', 'workspace_search', 'workspace_code_navigation', 'search_trace_inspect']) {
      const spec = getToolSpec(name);
      expect(spec).toBeDefined();
      expect(spec?.surface).toBe('server');
      expect(spec?.gate).toBe('sandbox');
      expect(spec?.definition.requiresApproval).toBe(false);
    }
    const selection = selectTools({ webSearchEnabled: false, sandboxEnabled: true, surface: 'server' });
    const names = selection.definitions.map((definition) => definition.name);
    expect(names).toEqual(expect.arrayContaining(['workspace_grep', 'workspace_search', 'workspace_code_navigation', 'search_trace_inspect']));
    const browser = selectTools({ webSearchEnabled: false, sandboxEnabled: true, surface: 'browser' });
    expect(browser.definitions.map((definition) => definition.name)).not.toContain('workspace_grep');
  });
});

describe('tool service execution', () => {
  const repos: string[] = [];
  afterEach(() => {
    closeAllSearchEngines();
    for (const base of repos.splice(0)) fs.rmSync(base, { recursive: true, force: true });
  });

  it('runs grep, search, code navigation and trace inspection through the tool service', async () => {
    const repo = makeRepo();
    repos.push(repo.base);
    const ctx = { workspaceId: 'ws-tool', root: repo.root, allowedRoots: [repo.root], storeDir: repo.storeDir };

    const grep = await executeWorkspaceGrep(ctx, { pattern: 'normalizeRecords', include_hidden: false });
    expect(grep.complete).toBe(true);
    expect(grep.coverage).toBe('exhaustive');
    expect(grep.matches.some((match: { path: string }) => match.path === 'src/engine.ts')).toBe(true);

    const search = await executeWorkspaceSearch(ctx, { query: 'how is memory consolidated', limit: 5 });
    expect(search.results.length).toBeGreaterThan(0);
    expect(search.context?.excerpts.every((excerpt: { verified: boolean }) => excerpt.verified)).toBe(true);

    const navigation = await executeWorkspaceCodeNavigation(ctx, { action: 'callers', symbol: 'normalizeRecords' });
    expect(navigation.locations.some((location: { symbolName: string | null }) => location.symbolName === 'consolidateMemory')).toBe(true);

    const trace = await executeSearchTraceInspect(ctx, { search_id: search.searchId });
    expect('searchId' in trace && trace.searchId === search.searchId).toBe(true);
    const recent = await executeSearchTraceInspect(ctx, { limit: 10 });
    expect('traces' in recent && recent.traces.length >= 2).toBe(true);
    await expect(executeSearchTraceInspect(ctx, { search_id: 'missing' })).rejects.toThrow(/no search trace/);
  });

  it('rejects invalid tool arguments', async () => {
    const repo = makeRepo();
    repos.push(repo.base);
    const ctx = { workspaceId: 'ws-invalid', root: repo.root, allowedRoots: [repo.root], storeDir: repo.storeDir };
    await expect(executeWorkspaceGrep(ctx, {})).rejects.toThrow(/at least one/);
    await expect(executeWorkspaceSearch(ctx, { query: '   ' })).rejects.toThrow(/non-empty/);
    await expect(executeWorkspaceCodeNavigation(ctx, { action: 'explode' })).rejects.toThrow(/action/);
  });
});

describe('optional semantic and LSP boundaries', () => {
  const repos: string[] = [];
  afterEach(() => {
    closeAllSearchEngines();
    for (const base of repos.splice(0)) fs.rmSync(base, { recursive: true, force: true });
  });

  it('skips a remote semantic provider without host authorization and uses an authorized local one', async () => {
    const repo = makeRepo();
    repos.push(repo.base);
    const hits = [{ path: 'src/engine.ts', lineStart: 1, lineEnd: 8, score: 0.9, matchKind: 'semantic' as const }];
    const makeProvider = (local: boolean): SemanticProvider => ({
      info: () => ({ providerId: 'test', modelId: 'test-model', modelVersion: '1', dimensions: 4, local }),
      available: async () => true,
      search: async () => hits,
    });
    const remote = getSearchEngine({ workspaceId: 'ws-sem-remote', root: repo.root, allowedRoots: [repo.root], storeDir: repo.storeDir, semantic: makeProvider(false) });
    const remoteResponse = await remote.search({ query: 'conceptual discovery of record normalization', assembleContext: false });
    expect(remoteResponse.routes.find((route) => route.route === 'semantic')?.candidates ?? 0).toBe(0);
    expect(remoteResponse.results.some((result) => result.routes.includes('semantic'))).toBe(false);
    expect(remoteResponse.notes.some((note) => note.includes('explicit host authorization'))).toBe(true);

    const local = getSearchEngine({ workspaceId: 'ws-sem-local', root: repo.root, allowedRoots: [repo.root], storeDir: repo.storeDir, semantic: makeProvider(true) });
    const localResponse = await local.search({ query: 'conceptual discovery of record normalization', assembleContext: false });
    expect(localResponse.routes.some((route) => route.route === 'semantic')).toBe(true);
    expect(localResponse.results.some((result) => result.routes.includes('semantic'))).toBe(true);
  });

  it('merges language-server definition locations and keeps their provenance', async () => {
    const repo = makeRepo();
    repos.push(repo.base);
    const lsp: LspNavigationBridge = {
      available: async () => true,
      definition: async () => [{
        path: 'src/engine.ts', lineStart: 7, lineEnd: 9, symbolId: null, symbolName: 'normalizeRecords', symbolKind: null,
        provenance: 'language_server', confidence: 1, resolutionState: 'resolved', sourceRevision: null,
      }],
    };
    const engine = getSearchEngine({ workspaceId: 'ws-lsp', root: repo.root, allowedRoots: [repo.root], storeDir: repo.storeDir, lsp });
    await engine.refreshIndex();
    const result = await engine.codeNavigation({ action: 'definition', symbol: 'normalizeRecords', path: 'src/engine.ts', line: 7 });
    expect(result.locations.some((location) => location.provenance === 'language_server')).toBe(true);
    expect(result.locations.some((location) => location.provenance === 'syntax_adapter')).toBe(true);
  });
});

describe('Project Brain integration', () => {
  it('delegates context packages and navigation to the shared engine for server workspaces', async () => {
    const repo = makeRepo();
    try {
      const store = new MemoryProjectStore();
      const service = new ProjectBrainService(store, (ref) => {
        if (ref.kind !== 'server') return null;
        return new ServerWorkspaceSource({ root: ref.locator, allowedRoots: [repo.root], maxFileBytes: 1_000_000 }, ref.id);
      });
      const project = service.createProject({
        name: 'demo',
        ownerId: 'u1',
        source: { kind: 'server', id: 'demo-proj', locator: repo.root },
      });
      service.attachRetrieval(createProjectBrainRetrievalAdapter({ service, allowedRoots: [repo.root], storeDir: repo.storeDir }));

      const search = await service.intelligentSearch(project.id, 'u1', 'where is memory consolidated', { freshness: 'wait' });
      expect(search).not.toBeNull();
      expect(search?.results.length).toBeGreaterThan(0);

      const pkg = await service.contextPackage(project.id, 'u1', 'memory consolidation service');
      expect(pkg.notes.some((note) => note.includes('workspace intelligence engine'))).toBe(true);
      expect(pkg.excerpts.length).toBeGreaterThan(0);
      expect(pkg.revision.indexRevisionId).toMatch(/^search-gen-/);

      const nav = await service.workspaceCodeNavigation(project.id, 'u1', { action: 'definition', symbol: 'ConsolidationService' });
      expect(nav?.locations[0]?.path).toBe('src/engine.ts');
      await expect(service.intelligentSearch(project.id, 'other-user', 'x')).rejects.toThrow(/belongs to another user/);
      void getSearchEngine;
    } finally {
      closeAllSearchEngines();
      fs.rmSync(repo.base, { recursive: true, force: true });
    }
  });
});
