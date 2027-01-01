import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspManager, type ProjectContext } from '../lsp/manager';
import { DEFAULT_LSP_CONFIG, mergeDefinitions } from '../lsp/configuration';
import { detectRoot } from '../lsp/root-detection';
import { BUILT_IN_SERVERS, matchServersForFile } from '../lsp/registry';
import { offsetToPosition, positionToOffset, toServerPosition, fromServerPosition } from '../lsp/positions';
import { DocumentStore } from '../lsp/document-store';
import { dedupeDiagnostics, makeCollectionResult } from '../lsp/diagnostics';
import { validateWorkspaceEdit } from '../lsp/workspace-edit';
import { formatDiagnosticsForModel } from '../lsp/formatting';
import type { ServerDefinition } from '../lsp/registry';
import type { SourcedDiagnostic } from '../lsp/types';

function tmpWorkspace(files: Record<string, string>): { root: string; ctx: ProjectContext } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(root, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return {
    root,
    ctx: {
      projectId: 'p1',
      ownerId: 'u1',
      workspaceRoot: root,
      allowedRoots: [root],
      sourceKind: 'server',
    },
  };
}

function fakeDefinition(mode = 'normal'): ServerDefinition {
  return {
    id: 'fake',
    displayName: 'Fake LSP',
    extensions: ['.ts'],
    languageIds: ['typescript'],
    rootMarkers: ['package.json'],
    command: ['node', path.join(process.cwd(), 'scripts/fake-lsp-server.mjs')],
    priority: 10,
    coRun: false,
    startupTimeoutMs: 5000,
    envDefaults: { LSP_FAKE_MODE: mode },
  };
}

function fakeManager(mode: string): LspManager {
  const definitions = [fakeDefinition(mode)];
  return new LspManager({
    config: {
      ...DEFAULT_LSP_CONFIG,
      enabled: true,
      diagnosticsTimeoutMs: 1500,
      startupTimeoutMs: 5000,
    },
    definitions,
    supportedRuntime: true,
  });
}

async function withManager<T>(mode: string, files: Record<string, string>, run: (ctx: ProjectContext, manager: LspManager) => Promise<T>): Promise<T> {
  const previous = process.env.LSP_FAKE_MODE;
  process.env.LSP_FAKE_MODE = mode;
  const { ctx } = tmpWorkspace(files);
  const manager = fakeManager(mode);
  try {
    return await run(ctx, manager);
  } finally {
    await manager.shutdown();
    if (previous === undefined) delete process.env.LSP_FAKE_MODE;
    else process.env.LSP_FAKE_MODE = previous;
  }
}

describe('positions and document sync', () => {
  it('converts UTF-16 client offsets with emoji and astral text', () => {
    const text = 'a😀b\nc';
    const pos = offsetToPosition(text, text.indexOf('b'));
    expect(pos).toEqual({ line: 0, character: 3 });
    const offset = positionToOffset(text, pos);
    expect(offset).toBe(text.indexOf('b'));
  });

  it('round-trips UTF-8 server positions through client offsets', () => {
    const text = 'éclair\nsecond';
    const clientPos = fromServerPosition(text, { line: 0, character: 2 }, 'utf-8');
    expect(clientPos.line).toBe(0);
    const back = positionToOffset(text, clientPos);
    expect(text.slice(0, back)).toBe('é');
    const serverPos = toServerPosition(text, clientPos, 'utf-8');
    expect(serverPos.character).toBeLessThanOrEqual(2);
  });

  it('computes a single incremental change for a small edit', () => {
    const store = new DocumentStore(10);
    store.open('file:///x.ts', '/tmp/x.ts', 'const x = 1;\n');
    const change = store.incrementalChange('const x = 1;\n', 'const x = 2;\n', 'utf-16');
    expect(change).not.toBeNull();
    expect(change?.text).toBe('2');
  });

  it('returns null when text is unchanged', () => {
    const store = new DocumentStore(10);
    expect(store.incrementalChange('same\n', 'same\n', 'utf-16')).toBeNull();
  });
});

describe('registry and root detection', () => {
  it('matches typescript extensions and prefers it over deno outside deno roots', () => {
    const definition = BUILT_IN_SERVERS.find((s) => s.extensions.includes('.ts'));
    expect(definition?.id).toBe('typescript');
  });

  it('detects the workspace root from package.json', () => {
    const { root } = tmpWorkspace({ 'package.json': '{}', 'src/index.ts': 'export const a = 1;' });
    const typescript = BUILT_IN_SERVERS.find((s) => s.id === 'typescript');
    expect(typescript).not.toBeUndefined();
    const detected = detectRoot(typescript as ServerDefinition, path.join(root, 'src/index.ts'), root);
    expect(detected.root).toBe(root);
  });

  it('registers a custom definition through the configuration merge', () => {
    const config = { ...DEFAULT_LSP_CONFIG, custom: new Map([['custom-foo', { id: 'custom-foo', displayName: 'Custom Foo', extensions: ['.foo'], languageIds: ['foo'], command: ['node', 'server.js'], rootMarkers: [], priority: 5, coRun: false }]]) };
    const definitions = mergeDefinitions(config);
    expect(definitions.some((d) => d.id === 'custom-foo')).toBe(true);
  });

  it('covers every built-in row from the reference registry table', () => {
    const ids = new Set(BUILT_IN_SERVERS.map((s) => s.id));
    const required = [
      'astro', 'bash', 'clangd', 'csharp', 'clojure-lsp', 'dart', 'deno', 'elixir-ls',
      'eslint', 'fsharp', 'gleam', 'gopls', 'haskell-language-server', 'jdtls',
      'julia-ls', 'kotlin-ls', 'lua-ls', 'nixd', 'ocaml-lsp', 'oxlint', 'intelephense',
      'prisma', 'pyright', 'razor', 'ruby-lsp', 'rust', 'sourcekit-lsp', 'svelte',
      'terraform', 'tinymist', 'typescript', 'vue', 'yaml-ls', 'zig',
    ];
    for (const id of required) expect(ids.has(id), `missing ${id}`).toBe(true);
    const zig = BUILT_IN_SERVERS.find((s) => s.id === 'zig');
    expect(zig?.extensions).toContain('.zon');
  });

  it('reads budget values and the kill switch from the environment', async () => {
    const { parseLspConfigFromEnv } = await import('../lsp/configuration');
    const config = parseLspConfigFromEnv({
      LSP_ENABLED: '0',
      LSP_MAX_PROCESSES_PER_USER: '3',
      LSP_DIAGNOSTICS_TIMEOUT_MS: '1234',
      LSP_IDLE_TTL_MS: 'not-a-number',
      LSP_DOWNLOAD: '1',
    });
    expect(config.enabled).toBe(false);
    expect(config.maxProcessesPerUser).toBe(3);
    expect(config.diagnosticsTimeoutMs).toBe(1234);
    expect(config.idleTtlMs).toBe(DEFAULT_LSP_CONFIG.idleTtlMs);
    expect(config.downloadsEnabled).toBe(true);
  });

  it('suppresses the generic server inside a deno root', () => {
    const { root } = tmpWorkspace({ 'deno.json': '{}', 'main.ts': 'console.log(1);' });
    const matches = matchServersForFile(mergeDefinitions(DEFAULT_LSP_CONFIG), path.join(root, 'main.ts'));
    const ids = matches.map((d) => d.id);
    expect(ids).toContain('deno');
    expect(ids).not.toContain('typescript');
  });
});

describe('diagnostics contracts', () => {
  const diag = (overrides: Partial<SourcedDiagnostic>): SourcedDiagnostic => ({
    serverId: 'fake',
    serverVersion: '1',
    uri: 'file:///x.ts',
    path: 'x.ts',
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message: 'bad',
    documentVersion: 1,
    ...overrides,
  });

  it('deduplicates identical diagnostics only', () => {
    const a = diag({});
    const b = diag({});
    const c = diag({ message: 'other' });
    expect(dedupeDiagnostics([a, b, c])).toHaveLength(2);
  });

  it('never labels an empty timed-out result as complete', () => {
    const result = makeCollectionResult('timed_out', [], ['fake'], [], ['fake'], 1, 0, 10, [], false, 0);
    expect(result.state).toBe('timed_out');
    expect(result.diagnostics).toHaveLength(0);
    const text = formatDiagnosticsForModel(result);
    expect(text.toLowerCase()).toContain('timed out');
  });

  it('labels a complete empty result as clean', () => {
    const result = makeCollectionResult('complete', [], ['fake'], ['fake'], [], 1, 0, 10, [], false, 0);
    const text = formatDiagnosticsForModel(result);
    expect(text.toLowerCase()).toContain('clean');
  });
});

describe('workspace edit staging', () => {
  it('rejects edits outside the workspace', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-edit-'));
    const result = validateWorkspaceEdit({ changes: { 'file:///outside/evil.ts': [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'x' }] } }, root);
    expect(result.ok).toBe(false);
  });

  it('accepts an edit inside the workspace with a content hash', () => {
    const { root } = tmpWorkspace({ 'a.ts': 'export const a = 1;' });
    const uri = `file://${path.join(root, 'a.ts')}`;
    const result = validateWorkspaceEdit({ changes: { [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: '// hi\n' }] } }, root);
    expect(result.ok).toBe(true);
    expect(result.operations).toHaveLength(1);
    expect(result.operations[0]?.kind).toBe('edit');
  });
});

describe('manager with the fake server', () => {
  let previousMode: string | undefined;

  beforeEach(() => {
    previousMode = process.env.LSP_FAKE_MODE;
  });

  afterEach(async () => {
    if (previousMode === undefined) delete process.env.LSP_FAKE_MODE;
    else process.env.LSP_FAKE_MODE = previousMode;
  });

  it('starts one server for concurrent diagnostics requests and reports push diagnostics', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'export const x = 1;\n' }, async (ctx, manager) => {
      const [a, b] = await Promise.all([
        manager.diagnostics(ctx, 'src/index.ts', { waitMs: 3000 }),
        manager.diagnostics(ctx, 'src/index.ts', { waitMs: 3000 }),
      ]);
      expect(a.state).toBe('complete');
      expect(b.state).toBe('complete');
      expect(a.diagnostics.length).toBeGreaterThan(0);
      expect(a.diagnostics[0]?.message).toContain('fake error');
      const status = manager.statusForProject(ctx);
      expect(status).toHaveLength(1);
      expect(status[0]?.state).toBe('ready');
      expect(status[0]?.serverId).toBe('fake');
    });
  });

  it('returns hover, definition, references, implementation and type definition', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'export const foo = 1;\nfoo;\n' }, async (ctx, manager) => {
      const hover = await manager.hover(ctx, 'src/index.ts', { line: 0, character: 7 });
      expect(hover).not.toBeNull();
      expect(hover?.text).toContain('const x');
      const definition = await manager.definition(ctx, 'src/index.ts', { line: 0, character: 7 });
      expect(definition.state).toBe('complete');
      expect(definition.locations).toHaveLength(1);
      const references = await manager.references(ctx, 'src/index.ts', { line: 0, character: 7 }, true);
      expect(references.locations.length).toBe(2);
      const implementation = await manager.implementation(ctx, 'src/index.ts', { line: 0, character: 7 });
      expect(implementation.locations).toHaveLength(1);
      const typeDefinition = await manager.typeDefinition(ctx, 'src/index.ts', { line: 0, character: 7 });
      expect(typeDefinition.locations).toHaveLength(1);
    });
  });

  it('returns document symbols and call hierarchy', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'function foo() {}\nfoo();\n' }, async (ctx, manager) => {
      const symbols = await manager.documentSymbols(ctx, 'src/index.ts');
      expect(symbols.state).toBe('complete');
      expect(symbols.symbols.length).toBeGreaterThan(0);
      expect(symbols.symbols[0]?.name).toBe('foo');
      const prepared = await manager.prepareCallHierarchy(ctx, 'src/index.ts', { line: 0, character: 10 });
      expect(prepared.state).toBe('complete');
      expect(prepared.items).toHaveLength(1);
      const incoming = await manager.callHierarchy(ctx, 'src/index.ts', { line: 0, character: 10 }, 'incoming');
      expect(incoming.state).toBe('complete');
      expect(incoming.items[0]?.item.name).toBe('caller');
    });
  });

  it('synchronizes didOpen once and didChange after a write', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'export const x = 1;\n' }, async (ctx, manager) => {
      const first = await manager.diagnostics(ctx, 'src/index.ts', { waitMs: 3000 });
      expect(first.state).toBe('complete');
      const absolute = path.join(ctx.workspaceRoot, 'src/index.ts');
      fs.writeFileSync(absolute, 'export const x = 2;\n');
      await manager.notifyWrite(ctx, 'src/index.ts');
      const second = await manager.diagnostics(ctx, 'src/index.ts', { waitMs: 3000 });
      expect(second.state).toBe('complete');
      expect(second.documentVersion).toBeGreaterThan(first.documentVersion ?? 0);
    });
  });

  it('rejects paths that escape the workspace', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'export const x = 1;' }, async (ctx, manager) => {
      const result = await manager.diagnostics(ctx, '../outside.ts');
      expect(result.state).toBe('failed');
      expect(result.clean).toBe(false);
    });
  });

  it('does not share a server between users for the same project path', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'export const x = 1;\n' }, async (ctx, manager) => {
      const first = await manager.diagnostics(ctx, 'src/index.ts', { waitMs: 3000 });
      expect(first.state).toBe('complete');
      const other: ProjectContext = { ...ctx, ownerId: 'u2' };
      await expect(manager.hover(other, 'src/index.ts', { line: 0, character: 7 })).resolves.not.toBeNull();
      const statuses = manager.statusForProject(ctx);
      const otherStatuses = manager.statusForProject(other);
      expect(statuses.some((s) => s.serverId === 'fake')).toBe(true);
      expect(otherStatuses.some((s) => s.serverId === 'fake')).toBe(true);
      expect(otherStatuses.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('returns unsupported for a GitHub-backed source without spawning', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'export const x = 1;' }, async (ctx, manager) => {
      const github: ProjectContext = { ...ctx, sourceKind: 'github' };
      const result = await manager.diagnostics(github, 'src/index.ts');
      expect(result.state).toBe('unsupported');
      expect(manager.statusForProject(github)).toHaveLength(0);
    });
  });

  it('returns timed_out, never clean, when the server is slow', async () => {
    const previous = process.env.LSP_FAKE_MODE;
    process.env.LSP_FAKE_MODE = 'slow-diagnostics';
    const { ctx } = tmpWorkspace({ 'package.json': '{}', 'src/index.ts': 'export const x = 1;\n' });
    const manager = new LspManager({
      config: { ...DEFAULT_LSP_CONFIG, enabled: true, diagnosticsTimeoutMs: 400 },
      definitions: [fakeDefinition('slow-diagnostics')],
      supportedRuntime: true,
    });
    try {
      const result = await manager.diagnostics(ctx, 'src/index.ts', { waitMs: 400 });
      expect(result.state).toBe('timed_out');
      expect(result.diagnostics).toHaveLength(0);
      expect(result.timedOutServers).toContain('fake');
    } finally {
      await manager.shutdown();
      if (previous === undefined) delete process.env.LSP_FAKE_MODE;
      else process.env.LSP_FAKE_MODE = previous;
    }
  });

  it('reports the open document count from the client itself', async () => {
    await withManager('normal', { 'package.json': '{}', 'src/index.ts': 'export const x = 1;\n' }, async (ctx, manager) => {
      const result = await manager.diagnostics(ctx, 'src/index.ts', { waitMs: 3000 });
      expect(result.state).toBe('complete');
      const status = manager.statusForProject(ctx);
      expect(status[0]?.openDocuments).toBe(1);
      const absolute = path.join(ctx.workspaceRoot, 'src/index.ts');
      fs.rmSync(absolute);
      await manager.notifyWrite(ctx, 'src/index.ts');
      expect(manager.statusForProject(ctx)[0]?.openDocuments).toBe(0);
    });
  });

  it('surfaces a crash-on-start as unavailable instead of hanging', async () => {
    const previous = process.env.LSP_FAKE_MODE;
    process.env.LSP_FAKE_MODE = 'crash-on-start';
    const { ctx } = tmpWorkspace({ 'package.json': '{}', 'src/index.ts': 'export const x = 1;\n' });
    const manager = new LspManager({
      config: { ...DEFAULT_LSP_CONFIG, enabled: true, diagnosticsTimeoutMs: 400, startupTimeoutMs: 3000 },
      definitions: [fakeDefinition('crash-on-start')],
      supportedRuntime: true,
    });
    try {
      const result = await manager.diagnostics(ctx, 'src/index.ts', { waitMs: 500 });
      expect(['failed', 'unavailable']).toContain(result.state);
    } finally {
      await manager.shutdown();
      if (previous === undefined) delete process.env.LSP_FAKE_MODE;
      else process.env.LSP_FAKE_MODE = previous;
    }
  });

  it('applies env filtering so provider secrets are not forwarded', async () => {
    const { buildChildEnv } = await import('../lsp/launcher');
    const env = buildChildEnv(fakeDefinition(), {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-secret',
      SUPABASE_SERVICE_ROLE_KEY: 'secret',
      HOME: '/home/user',
    });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(env.PATH).toBeDefined();
  });
});
