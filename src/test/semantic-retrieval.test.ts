import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryProjectStore } from '../project-brain/store';
import { ProjectBrainService } from '../project-brain/service';
import { ServerWorkspaceSource } from '../project-brain/sources';
import { isSupportedVersion, NativeSemanticProvider, parseVersion, selectSearchTool } from '../project-brain/semantic/native-provider';
import { SemanticRetrievalService } from '../project-brain/semantic/service';
import { MemorySemanticIndexStore } from '../project-brain/semantic/store';
import { fuseEvidence, planQuery } from '../project-brain/semantic/hybrid';
import { resolveEvidencePath } from '../project-brain/semantic/normalize';
import type { SemanticIndexState, SemanticProvider } from '../project-brain/semantic/types';

const here = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_FIXTURE = path.join(here, 'fixtures', 'semantic-mcp-legacy.mjs');
const MODERN_FIXTURE = path.join(here, 'fixtures', 'semantic-mcp-modern.mjs');
const POSIX = process.platform !== 'win32';

function makeExecutable(file: string): string {
  fs.chmodSync(file, 0o755);
  return file;
}

function makeWorkspace(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const lines = Array.from({ length: 30 }, (_, index) => `// line ${index + 1}`);
  lines[9] = 'export function checkPermission(user, tool) {';
  lines[10] = '  const allowed = user.permissions.includes(tool);';
  lines[11] = '  return allowed;';
  lines[29] = '}';
  fs.writeFileSync(path.join(root, 'src', 'auth.ts'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(root, 'src', 'auth.test.ts'), "import { checkPermission } from './auth';\n");
  return root;
}

function hostEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    APCHAT_SEMANTIC_ALLOW_STDIO: 'true',
  };
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() - started > timeoutMs) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('version and tool gating', () => {
  it('accepts the pinned 0.3.x line and refuses the old and future lines', () => {
    expect(isSupportedVersion('0.3.1')).toBe(true);
    expect(isSupportedVersion('0.3.7')).toBe(true);
    expect(isSupportedVersion('0.2.1')).toBe(false);
    expect(isSupportedVersion('0.4.0')).toBe(false);
    expect(isSupportedVersion('1.0.0')).toBe(false);
    expect(isSupportedVersion(null)).toBe(false);
    expect(parseVersion('zg 0.3.1 (native)')).toBe('0.3.1');
  });

  it('selects the semantic search capability and nothing else', () => {
    expect(selectSearchTool(['zvec_grep_search', 'zvec_grep_rg'])).toBe('zvec_grep_search');
    expect(selectSearchTool(['managed_semantic_search'])).toBe('managed_semantic_search');
    expect(selectSearchTool(['index_status'])).toBeNull();
  });
});

describe('query routing and evidence fusion', () => {
  it('routes exact anchors to the deterministic path', () => {
    expect(planQuery('find `loadTheme`').mode).toBe('exact');
    expect(planQuery('rg -F "loadTheme" src').mode).toBe('exact');
  });

  it('routes an unknown-location description to semantic retrieval', () => {
    const plan = planQuery('how are agent permissions inherited across nested tools');
    expect(plan.mode).toBe('semantic');
    expect(plan.anchors).toEqual([]);
  });

  it('routes a mixed request and keeps known anchors supplemental', () => {
    const plan = planQuery('trace how `checkPermission` flows through the nested tool runner');
    expect(plan.mode).toBe('mixed');
    expect(plan.anchors).toContain('checkPermission');
  });

  it('fuses ranks, merges duplicate coordinates and never drops deterministic evidence', () => {
    const fused = fuseEvidence({
      structural: [
        { kind: 'symbol', path: 'src/auth.ts', line: 12, name: 'checkPermission', score: 10, reason: 'exact symbol name' },
        { kind: 'file', path: 'src/runner.ts', line: null, name: 'src/runner.ts', score: 2, reason: 'identifier appears in the file' },
      ],
      semantic: [
        { path: 'src/auth.ts', startLine: 10, endLine: 14, matchedStartLine: 12, excerpt: 'code', score: 0.9, rank: 1, matchedBy: 'hybrid', symbol: 'checkPermission', freshness: 'fresh', routes: ['semantic'] },
        { path: 'src/other.ts', startLine: 3, endLine: 5, matchedStartLine: null, excerpt: null, score: 0.4, rank: 2, matchedBy: 'vector', symbol: null, freshness: 'possibly_stale', routes: ['semantic'] },
      ],
      limit: 10,
    });
    const auth = fused.find((entry) => entry.path === 'src/auth.ts')!;
    expect(auth.routes).toEqual(expect.arrayContaining(['structural', 'semantic']));
    expect(auth.structuralScore).toBe(10);
    expect(auth.endLine).toBe(14);
    expect(fused.some((entry) => entry.path === 'src/runner.ts')).toBe(true);
    expect(fused.find((entry) => entry.path === 'src/other.ts')?.freshness).toBe('possibly_stale');
  });
});

describe('path validation', () => {
  const root = path.resolve('/workspace/demo');
  it('accepts a contained relative path and refuses every escape shape', () => {
    expect(resolveEvidencePath(root, 'src/a.ts')).toBe('src/a.ts');
    expect(resolveEvidencePath(root, './src/a.ts')).toBe('src/a.ts');
    expect(resolveEvidencePath(root, 'src\\a.ts')).toBe('src/a.ts');
    expect(resolveEvidencePath(root, '../secrets.txt')).toBeNull();
    expect(resolveEvidencePath(root, 'src/../../secrets.txt')).toBeNull();
    expect(resolveEvidencePath(root, '/etc/passwd')).toBeNull();
    expect(resolveEvidencePath(root, '//server/share/x')).toBeNull();
    expect(resolveEvidencePath(root, 'C:\\Users\\x')).toBeNull();
  });
});

describe.skipIf(!POSIX)('native provider over the real MCP transports', () => {
  let legacyRoot: string;
  let modernRoot: string;
  let legacy: NativeSemanticProvider;
  let modern: NativeSemanticProvider;

  beforeAll(() => {
    makeExecutable(LEGACY_FIXTURE);
    makeExecutable(MODERN_FIXTURE);
    legacyRoot = makeWorkspace('semantic-legacy-');
    modernRoot = makeWorkspace('semantic-modern-');
    legacy = new NativeSemanticProvider({
      allowedRoots: [legacyRoot],
      launchCwd: legacyRoot,
      hostEnv: hostEnv(),
      binPath: LEGACY_FIXTURE,
    });
    modern = new NativeSemanticProvider({
      allowedRoots: [modernRoot],
      launchCwd: modernRoot,
      hostEnv: hostEnv(),
      binPath: MODERN_FIXTURE,
    });
  });

  afterAll(async () => {
    await legacy.close();
    await modern.close();
    fs.rmSync(legacyRoot, { recursive: true, force: true });
    fs.rmSync(modernRoot, { recursive: true, force: true });
  });

  it('connects to a legacy server through initialize and keeps one session', async () => {
    const info = await legacy.runtime();
    expect(info.availability).toBe('available');
    expect(info.version).toBe('0.3.1');
    const first = await legacy.search({ root: legacyRoot, query: 'where permissions are checked', limit: 10 });
    expect(first.hits.map((hit) => hit.path)).toEqual(['src/auth.ts']);
    expect(first.hits[0].symbol).toBe('checkPermission');
    expect(first.notes.some((note) => note.includes('outside the workspace root'))).toBe(true);
    expect(first.notes.some((note) => note.includes('invalid line range'))).toBe(true);
    const second = await legacy.search({ root: legacyRoot, query: 'permission inheritance', limit: 5 });
    expect(second.hits.length).toBe(1);
    const after = await legacy.runtime();
    expect(after.protocolEra).toBe('legacy');
    expect(after.protocolVersion).toBe('2025-06-18');
  });

  it('negotiates the modern revision through discovery without initialize', async () => {
    const result = await modern.search({ root: modernRoot, query: 'modern lifecycle', limit: 5 });
    expect(result.hits.map((hit) => hit.path)).toEqual(['src/auth.ts']);
    expect(result.freshness).toBe('possibly_stale');
    const info = await modern.runtime();
    expect(info.protocolEra).toBe('modern');
    expect(info.protocolVersion).toBe('2026-07-28');
  });

  it('refuses a root outside the configured roots', async () => {
    await expect(legacy.search({ root: path.dirname(legacyRoot), query: 'x', limit: 3 })).rejects.toThrow(/outside the configured roots/);
  });
});

describe.skipIf(!POSIX)('semantic retrieval service with Project Brain ownership', () => {
  let root: string;
  let brain: ProjectBrainService;
  let provider: NativeSemanticProvider;
  let semantic: SemanticRetrievalService;
  let projectId: string;

  beforeAll(async () => {
    makeExecutable(LEGACY_FIXTURE);
    root = makeWorkspace('semantic-service-');
    brain = new ProjectBrainService(
      new MemoryProjectStore(),
      () => new ServerWorkspaceSource({ root, allowedRoots: [root], maxFileBytes: 100_000 }, 'server-project'),
    );
    const project = brain.createProject({ name: 'Semantic fixture', ownerId: 'u1', source: { kind: 'server', id: root, locator: root } });
    projectId = project.id;
    await brain.index(projectId, 'u1');
    provider = new NativeSemanticProvider({
      allowedRoots: [root],
      launchCwd: root,
      hostEnv: hostEnv(),
      binPath: LEGACY_FIXTURE,
    });
    semantic = new SemanticRetrievalService({ brain, provider, store: new MemorySemanticIndexStore() });
    brain.attachSemantic(semantic);
  });

  afterAll(async () => {
    await semantic.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('refuses index creation without an explicit confirmation', async () => {
    await expect(semantic.startIndex(projectId, 'u1', { confirm: false })).rejects.toThrow(/explicit confirmation/);
  });

  it('refuses a remote embedding model without separate consent', async () => {
    await expect(
      semantic.startIndex(projectId, 'u1', { confirm: true, model: 'qwen/qwen3.7-text-embedding' }),
    ).rejects.toThrow(/separate approval/);
  });

  it('keeps structural retrieval when no index has been approved', async () => {
    const status = await semantic.status(projectId, 'u1');
    expect(status.index.phase).toBe('absent');
    expect(status.supported).toBe(true);
    const result = await semantic.search(projectId, 'u1', 'how are permissions checked');
    expect(result.mode).toBe('semantic');
    expect(result.evidence.some((entry) => entry.routes.includes('structural'))).toBe(true);
    expect(result.notes.some((note) => note.includes('no approved semantic index'))).toBe(true);
  });

  it('creates an approved index in the background and reports ready only after the job completed', async () => {
    const accepted = await semantic.startIndex(projectId, 'u1', { confirm: true, model: 'local/potion-code-16m-v2' });
    expect(accepted.index.consent).toBe('granted');
    expect(accepted.index.model).toBe('local/potion-code-16m-v2');
    expect(['queued', 'indexing']).toContain(accepted.index.phase);
    const settled = await waitFor(
      () => semantic.status(projectId, 'u1'),
      (value) => value.index.phase !== 'queued' && value.index.phase !== 'indexing',
    );
    expect(settled.index.phase).toBe('ready');
    expect(settled.index.verified).toBe(false);
    expect(settled.consistency.aligned).toBe(true);
  });

  it('returns fused, verified evidence and marks the index verified', async () => {
    const result = await semantic.search(projectId, 'u1', 'how are agent permissions inherited across nested tools');
    const semanticHits = result.evidence.filter((entry) => entry.routes.includes('semantic'));
    expect(semanticHits.some((entry) => entry.path === 'src/auth.ts')).toBe(true);
    expect(result.evidence.some((entry) => entry.path.includes('etc'))).toBe(false);
    expect(result.verification.attempted).toBeGreaterThan(0);
    expect(result.verification.verified).toBeGreaterThan(0);
    const verified = result.evidence.find((entry) => entry.path === 'src/auth.ts');
    expect(verified?.excerpt).toContain('checkPermission');
    expect(verified?.reason).toContain('range verified');
    const status = await semantic.status(projectId, 'u1');
    expect(status.index.verified).toBe(true);
    expect(status.index.lastSearchAt).not.toBeNull();
  });

  it('skips semantic retrieval for an exact lookup', async () => {
    const result = await semantic.search(projectId, 'u1', 'find `checkPermission`');
    expect(result.mode).toBe('exact');
    expect(result.evidence.every((entry) => !entry.routes.includes('semantic'))).toBe(true);
    expect(result.notes.some((note) => note.includes('semantic retrieval was skipped'))).toBe(true);
  });

  it('merges semantic evidence into a context package without dumping the result set', async () => {
    const pkg = await brain.contextPackage(projectId, 'u1', 'where are permissions checked for a tool', { maxFiles: 3 });
    expect(pkg.semantic?.mode).toBe('semantic');
    expect(pkg.semantic?.evidence.length).toBeLessThanOrEqual(3);
    expect(pkg.excerpts.some((excerpt) => excerpt.path === 'src/auth.ts')).toBe(true);
    expect(pkg.notes.some((note) => /semantic/i.test(note)) || pkg.semantic?.notes.length === 0).toBe(true);
  });

  it('isolates the project by owner', async () => {
    await expect(semantic.status(projectId, 'intruder')).rejects.toThrow(/another user/);
    await expect(semantic.search(projectId, 'intruder', 'anything')).rejects.toThrow(/another user/);
  });

  it('removes the index only with a confirmation', async () => {
    await expect(semantic.remove(projectId, 'u1', { confirm: false })).rejects.toThrow(/explicit confirmation/);
    const removed = await semantic.remove(projectId, 'u1', { confirm: true });
    expect(removed.index.phase).toBe('absent');
  });

  it('surfaces a failed indexing job without breaking the structural index', async () => {
    const failingRoot = makeWorkspace('semantic-fail-index-');
    const failingBrain = new ProjectBrainService(
      new MemoryProjectStore(),
      () => new ServerWorkspaceSource({ root: failingRoot, allowedRoots: [failingRoot], maxFileBytes: 100_000 }, 'failing'),
    );
    const failingProject = failingBrain.createProject({ name: 'Failing', ownerId: 'u2', source: { kind: 'server', id: failingRoot, locator: failingRoot } });
    await failingBrain.index(failingProject.id, 'u2');
    const failingProvider = new NativeSemanticProvider({
      allowedRoots: [failingRoot],
      launchCwd: failingRoot,
      hostEnv: hostEnv(),
      binPath: LEGACY_FIXTURE,
    });
    const failingService = new SemanticRetrievalService({ brain: failingBrain, provider: failingProvider, store: new MemorySemanticIndexStore() });
    await failingService.startIndex(failingProject.id, 'u2', { confirm: true });
    const settled = await waitFor(
      () => failingService.status(failingProject.id, 'u2'),
      (value) => value.index.phase === 'failed',
    );
    expect(settled.index.phase).toBe('failed');
    expect(failingBrain.status(failingProject.id, 'u2').index.status).toBe('ready');
    await failingService.close();
    fs.rmSync(failingRoot, { recursive: true, force: true });
  });
});

describe('unavailable provider falls back to structure', () => {
  it('reports a missing executable and searches structurally', async () => {
    const root = makeWorkspace('semantic-missing-');
    const brain = new ProjectBrainService(
      new MemoryProjectStore(),
      () => new ServerWorkspaceSource({ root, allowedRoots: [root], maxFileBytes: 100_000 }, 'missing'),
    );
    const project = brain.createProject({ name: 'Missing', ownerId: 'u3', source: { kind: 'server', id: root, locator: root } });
    await brain.index(project.id, 'u3');
    const provider = new NativeSemanticProvider({
      allowedRoots: [root],
      launchCwd: root,
      hostEnv: hostEnv(),
      binPath: path.join(root, 'definitely-not-here'),
    });
    const service = new SemanticRetrievalService({ brain, provider, store: new MemorySemanticIndexStore() });
    const status = await service.status(project.id, 'u3');
    expect(status.runtime.availability).toBe('not_installed');
    const result = await service.search(project.id, 'u3', 'how are permissions checked');
    expect(result.evidence.some((entry) => entry.routes.includes('structural'))).toBe(true);
    expect(result.notes.some((note) => /no approved semantic index|unavailable/i.test(note))).toBe(true);
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports an incompatible version instead of replacing it', async () => {
    const root = makeWorkspace('semantic-old-');
    const oldBinary = path.join(root, 'zg-old');
    fs.writeFileSync(oldBinary, '#!/bin/sh\necho "zg 0.2.1"\n');
    makeExecutable(oldBinary);
    const provider = new NativeSemanticProvider({
      allowedRoots: [root],
      launchCwd: root,
      hostEnv: hostEnv(),
      binPath: oldBinary,
    });
    const info = await provider.runtime();
    expect(info.availability).toBe('incompatible');
    expect(info.version).toBe('0.2.1');
    expect(info.reason).toContain('0.3.1');
    await provider.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('service contract shape', () => {
  it('records nothing for a non-server workspace', async () => {
    const brain = new ProjectBrainService(new MemoryProjectStore(), () => null);
    const project = brain.createProject({ name: 'Virtual', ownerId: 'u4', source: { kind: 'github', id: 'o/r', locator: 'o/r' } });
    const provider: SemanticProvider = {
      runtime: async () => ({
        availability: 'available',
        reason: null,
        executable: '/fake',
        version: '0.3.1',
        pinnedVersion: '0.3.1',
        supportedRange: '>=0.3.1 <0.4.0',
        protocolEra: null,
        protocolVersion: null,
        connection: 'idle',
        tools: [],
        searchTool: null,
        hostManaged: true,
        platform: 'test',
        checkedAt: 1,
      }),
      search: async () => ({ hits: [], freshness: 'fresh', durationMs: 0, truncated: false, notes: [] }),
      startIndex: () => ({ jobId: 'j', state: 'queued', error: null, exitCode: null, lastLine: null }),
      indexJob: () => null,
      cancelIndex: () => false,
      dropIndex: async () => undefined,
      close: async () => undefined,
    };
    const service = new SemanticRetrievalService({ brain, provider, store: new MemorySemanticIndexStore() });
    const status = await service.status(project.id, 'u4');
    expect(status.supported).toBe(false);
    expect(status.unsupportedReason).toContain('structural retrieval only');
    const stored: SemanticIndexState | null = new MemorySemanticIndexStore().load(project.id);
    expect(stored).toBeNull();
    await expect(service.startIndex(project.id, 'u4', { confirm: true })).rejects.toThrow(/structural retrieval only/);
  });
});
