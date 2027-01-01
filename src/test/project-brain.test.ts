import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryWorkspaceSource, ServerWorkspaceSource } from '../project-brain/sources';
import { ProjectIndexer, checkFreshness } from '../project-brain/indexer';
import { ProjectBrainService } from '../project-brain/service';
import { MemoryProjectStore } from '../project-brain/store';
import { decidePath, DEFAULT_INVENTORY_POLICY, fileKindOf, languageOf } from '../project-brain/inventory';
import { indexGraph } from '../project-brain/graph';
import { validateManifest } from '../apx/manifest';
import { createProjectBrainModule, PROJECT_BRAIN_CAPABILITIES } from '../project-brain/apx';

const MATH_V1 = `import { log } from './logger';

/** Add two numbers. */
export function add(a: number, b: number): number {
  log('add');
  return a + b;
}

export class Calculator {
  multiply(a: number, b: number): number {
    return a * b;
  }
}

export const VERSION = '1';
`;

const MATH_V2 = `import { log } from './logger';

/** Add two numbers. */
export function add(a: number, b: number): number {
  log('add');
  return a + b + 0;
}

export function subtract(a: number, b: number): number {
  return a - b;
}

export class Calculator {
  multiply(a: number, b: number): number {
    return a * b;
  }
}

export const VERSION = '2';
`;

function fixtureFiles(): Record<string, string> {
  return {
    'src/math.ts': MATH_V1,
    'src/logger.ts': `/** Write a line. */\nexport function log(message: string): void {\n  console.log(message);\n}\n`,
    'src/math.test.ts': `import { add, Calculator } from './math';\n\ntest('adds', () => {\n  expect(add(1, 2)).toBe(3);\n  expect(new Calculator().multiply(2, 3)).toBe(6);\n});\n`,
    'src/helpers.py': `import os\n\nclass Helper:\n    def run(self):\n        return os.getcwd()\n\ndef top_level():\n    return 1\n`,
    'docs/guide.md': `# Guide\n\nThe core lives in src/math.ts and exposes Calculator.\n`,
    'package.json': JSON.stringify({ name: 'fixture', dependencies: { react: '18.0.0' }, devDependencies: { vitest: '3.0.0' } }),
    'node_modules/react/index.js': 'module.exports = {};',
    '.env': 'SECRET_TOKEN=super-secret',
    'keys/server.pem': '-----BEGIN PRIVATE KEY-----',
    'assets/logo.png': '\u0000PNG',
    'src/.hidden.ts': 'export const hidden = 1;',
  };
}

async function indexFixture(files: Record<string, string> = fixtureFiles()) {
  const source = new MemoryWorkspaceSource(files, 'fixture');
  const indexer = new ProjectIndexer(source, 'proj-1', () => 1_000);
  const result = await indexer.build(null);
  return { source, indexer, snapshot: result.snapshot, metrics: result.metrics };
}

describe('workspace inventory policy', () => {
  it('excludes dependencies, secrets, binaries and hidden files', () => {
    expect(decidePath('node_modules/react/index.js').action).toBe('exclude');
    expect(decidePath('.env').action).toBe('exclude');
    expect(decidePath('.env.local').action).toBe('exclude');
    expect(decidePath('deploy/server.pem').action).toBe('exclude');
    expect(decidePath('src/.hidden.ts').action).toBe('exclude');
    expect(decidePath('src/math.ts').action).toBe('include');
    expect(decidePath('../../etc/passwd').action).toBe('exclude');
    expect(decidePath('src/math.ts', { ...DEFAULT_INVENTORY_POLICY, exclude: ['src'] }).action).toBe('exclude');
  });

  it('classifies languages and kinds deterministically', () => {
    expect(languageOf('src/a.tsx')).toBe('typescript');
    expect(languageOf('src/a.py')).toBe('python');
    expect(fileKindOf('src/a.test.ts', 'typescript')).toBe('test');
    expect(fileKindOf('docs/readme.md', 'markdown')).toBe('documentation');
    expect(fileKindOf('package.json', 'json')).toBe('manifest');
    expect(fileKindOf('src/app.ts', 'typescript')).toBe('source');
  });
});

describe('project indexing', () => {
  it('inventories only policy-approved files and extracts declarations', async () => {
    const { snapshot } = await indexFixture();
    const paths = snapshot.files.map((file) => file.path);
    expect(paths).toContain('src/math.ts');
    expect(paths).toContain('src/helpers.py');
    expect(paths).not.toContain('.env');
    expect(paths).not.toContain('keys/server.pem');
    expect(paths).not.toContain('assets/logo.png');
    expect(paths).not.toContain('src/.hidden.ts');

    const names = snapshot.symbols.map((symbol) => symbol.name);
    expect(names).toContain('add');
    expect(names).toContain('Calculator');
    expect(names).toContain('multiply');
    expect(names).toContain('log');
    expect(names).toContain('Helper');
    expect(names).toContain('top_level');

    const add = snapshot.symbols.find((symbol) => symbol.name === 'add' && symbol.file === 'src/math.ts')!;
    expect(add.startLine).toBe(4);
    expect(add.exported).toBe(true);
    expect(add.doc).toContain('Add two numbers');
    expect(add.endLine).toBeGreaterThan(add.startLine);

    const method = snapshot.symbols.find((symbol) => symbol.name === 'multiply')!;
    expect(method.kind).toBe('method');
    expect(method.container).toBe('Calculator');
  });

  it('builds imports, tested_by and documentation edges with provenance', async () => {
    const { snapshot } = await indexFixture();
    const imports = snapshot.edges.find((edge) => edge.kind === 'imports' && edge.from === 'src/math.ts');
    expect(imports?.to).toBe('src/logger.ts');
    expect(imports?.confidence).toBeGreaterThan(0.9);
    expect(imports?.provenance).toBe('path-resolution');

    const testedBy = snapshot.edges.find((edge) => edge.kind === 'tested_by');
    expect(testedBy).toMatchObject({ from: 'src/math.ts', to: 'src/math.test.ts' });

    const documented = snapshot.edges.find((edge) => edge.kind === 'documents' && edge.from === 'docs/guide.md');
    expect(documented?.to).toBe('src/math.ts');
    expect(documented?.confidence).toBeGreaterThanOrEqual(0.9);

    const reference = snapshot.edges.find((edge) => edge.kind === 'references' && edge.from === 'src/math.test.ts');
    expect(reference?.confidence).toBeLessThan(1);
    expect(reference?.provenance).toBe('identifier-scan');

    expect(snapshot.packages).toEqual(['react', 'vitest']);
    expect(snapshot.summary.status).toBe('ready');
    expect(snapshot.summary.testFileCount).toBe(1);
  });

  it('reuses unchanged files on an incremental build', async () => {
    const files = fixtureFiles();
    const source = new MemoryWorkspaceSource(files, 'fixture');
    const indexer = new ProjectIndexer(source, 'proj-1');
    const first = await indexer.build(null);
    files['src/math.ts'] = MATH_V2;
    const second = await indexer.build(first.snapshot);
    expect(second.metrics.changed).toBe(1);
    expect(second.metrics.reused).toBeGreaterThan(0);
    expect(second.snapshot.revisionId).not.toBe(first.snapshot.revisionId);
    expect(second.snapshot.symbols.some((symbol) => symbol.name === 'subtract')).toBe(true);
    // Unchanged files keep their symbols without being re-parsed.
    expect(second.snapshot.symbols.some((symbol) => symbol.name === 'log')).toBe(true);
  });

  it('returns the previous snapshot when nothing changed', async () => {
    const source = new MemoryWorkspaceSource(fixtureFiles(), 'fixture');
    const indexer = new ProjectIndexer(source, 'proj-1');
    const first = await indexer.build(null);
    const second = await indexer.build(first.snapshot);
    expect(second.metrics.changed + second.metrics.added + second.metrics.removed).toBe(0);
    expect(second.snapshot.revisionId).toBe(first.snapshot.revisionId);
  });

  it('detects a stale index without rebuilding', async () => {
    const files = fixtureFiles();
    const source = new MemoryWorkspaceSource(files, 'fixture');
    const built = await new ProjectIndexer(source, 'proj-1').build(null);
    expect((await checkFreshness(source, built.snapshot)).stale).toBe(false);
    files['src/math.ts'] = MATH_V2;
    const freshness = await checkFreshness(source, built.snapshot);
    expect(freshness.stale).toBe(true);
    expect(freshness.reason).toContain('workspace moved');
  });

  it('refuses to publish when the workspace moved during the build', async () => {
    const source = new MemoryWorkspaceSource(fixtureFiles(), 'fixture');
    let reads = 0;
    const racy = new MemoryWorkspaceSource(fixtureFiles(), 'fixture');
    const originalRevision = racy.revision.bind(racy);
    racy.revision = async () => {
      reads += 1;
      const value = await originalRevision();
      return reads === 1 ? value : `${value}-moved`;
    };
    await expect(new ProjectIndexer(racy, 'proj').build(null)).rejects.toThrow(/changed while indexing/);
    expect(reads).toBeGreaterThan(1);
    expect(source.ref.kind).toBe('memory');
  });

  it('cancels an in-flight build', async () => {
    const source = new MemoryWorkspaceSource(fixtureFiles(), 'fixture');
    const controller = new AbortController();
    controller.abort();
    await expect(new ProjectIndexer(source, 'proj').build(null, { signal: controller.signal })).rejects.toThrow(/cancelled/);
  });
});

describe('project graph queries', () => {
  it('finds definitions, references, tests and dependency paths', async () => {
    const { snapshot } = await indexFixture();
    const graph = indexGraph(snapshot);
    const { findDefinitions, referencesTo, testsFor, dependencyPath, architectureOf: architecture } = await import('../project-brain/graph');
    const add = findDefinitions(graph, 'add')[0];
    expect(add.file).toBe('src/math.ts');
    const reference = referencesTo(graph, add.id);
    expect(reference.some((edge) => edge.from === 'src/math.test.ts')).toBe(true);
    expect(testsFor(graph, 'src/math.ts').map((test) => test.path)).toContain('src/math.test.ts');
    expect(dependencyPath(graph, 'src/math.test.ts', 'src/logger.ts')).toEqual(['src/math.test.ts', 'src/math.ts', 'src/logger.ts']);
    const map = architecture(snapshot);
    expect(map.languages.find((entry) => entry.language === 'typescript')?.files).toBeGreaterThan(0);
    expect(map.mostImported.some((entry) => entry.path === 'src/logger.ts')).toBe(true);
  });

  it('reports impact with explicit coverage limits', async () => {
    const files = fixtureFiles();
    const service = new ProjectBrainService(new MemoryProjectStore(), () => new MemoryWorkspaceSource(files, 'f'));
    const project = service.createProject({ name: 'Fixture', ownerId: 'u1', source: { kind: 'memory', id: 'f', locator: 'f' } });
    await service.index(project.id, 'u1');
    const impact = service.impact(project.id, 'u1', { kind: 'file', ref: 'src/logger.ts' });
    expect(impact.directDependents.map((entry) => entry.path)).toContain('src/math.ts');
    expect(impact.transitivelyAffected.map((entry) => entry.path)).toContain('src/math.test.ts');
    expect(impact.relatedTests.length).toBeGreaterThan(0);
    expect(impact.coverage.semanticIndex).toBe(false);
    expect(impact.coverage.note).toContain('not visible');
  });
});

describe('project service', () => {
  it('isolates projects by owner', async () => {
    const files = fixtureFiles();
    const service = new ProjectBrainService(new MemoryProjectStore(), () => new MemoryWorkspaceSource(files, 'f'));
    const project = service.createProject({ name: 'Mine', ownerId: 'u1', source: { kind: 'memory', id: 'f', locator: 'f' } });
    expect(() => service.status(project.id, 'u2')).toThrow(/another user/);
    expect(service.listProjects('u2')).toEqual([]);
  });

  it('indexes, searches and builds a cited context package', async () => {
    const files = fixtureFiles();
    const service = new ProjectBrainService(new MemoryProjectStore(), () => new MemoryWorkspaceSource(files, 'f'));
    const project = service.createProject({ name: 'Fixture', ownerId: 'u1', source: { kind: 'memory', id: 'f', locator: 'f' } });
    const run = await service.index(project.id, 'u1');
    expect(run.summary.fileCount).toBeGreaterThan(3);
    const hits = service.search(project.id, 'u1', 'add numbers');
    expect(hits.some((hit) => hit.path === 'src/math.ts')).toBe(true);
    const context = await service.contextPackage(project.id, 'u1', 'Calculator multiply');
    expect(context.symbols.some((symbol) => symbol.name.includes('multiply'))).toBe(true);
    expect(context.excerpts.some((excerpt) => excerpt.path === 'src/math.ts' && excerpt.text.includes('multiply'))).toBe(true);
    expect(context.revision.indexRevisionId).toBeTruthy();
    expect(context.tests.some((test) => test.path === 'src/math.test.ts')).toBe(true);
  });

  it('marks the index stale when the workspace moves after indexing', async () => {
    const files = fixtureFiles();
    const service = new ProjectBrainService(new MemoryProjectStore(), () => new MemoryWorkspaceSource(files, 'f'));
    const project = service.createProject({ name: 'Fixture', ownerId: 'u1', source: { kind: 'memory', id: 'f', locator: 'f' } });
    await service.index(project.id, 'u1');
    files['src/math.ts'] = MATH_V2;
    const freshness = await service.freshness(project.id, 'u1');
    expect(freshness.stale).toBe(true);
    expect(service.status(project.id, 'u1').index.stale).toBe(true);
  });
});

describe('server workspace containment', () => {
  let directory: string | null = null;
  afterEach(() => {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    directory = null;
  });

  it('reads inside the root and refuses to escape it', async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'));
    fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(path.dirname(directory), 'outside.txt'), 'outside');
    const source = new ServerWorkspaceSource({ root: directory, allowedRoots: [directory], maxFileBytes: 10_000 }, 'p');
    await expect(source.read('src/a.ts')).resolves.toContain('export const a');
    await expect(source.read('../outside.txt')).resolves.toBeNull();
    await expect(source.read('/etc/passwd')).resolves.toBeNull();
    const listing = await source.list();
    expect(listing.map((entry) => entry.path)).toContain('src/a.ts');
    fs.rmSync(path.join(path.dirname(directory), 'outside.txt'), { force: true });
  });

  it('rejects a root outside the allowed roots', () => {
    expect(() => new ServerWorkspaceSource({ root: '/etc', allowedRoots: ['/workspace'], maxFileBytes: 100 }, 'p')).toThrow(/outside the configured roots/);
  });
});

describe('project brain APX integration', () => {
  it('publishes a valid native manifest with read and write capabilities classified', () => {
    const service = new ProjectBrainService(new MemoryProjectStore(), () => null);
    const module = createProjectBrainModule({ service, ownerId: 'u1' });
    const validation = validateManifest(module.manifest);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
    const manifest = validation.manifest!;
    expect(manifest.runtime).toBe('native');
    expect(manifest.id).toBe('project-brain');
    expect(manifest.provides.capabilities).toHaveLength(PROJECT_BRAIN_CAPABILITIES.length);
    const refresh = manifest.provides.capabilities.find((capability) => capability.id === 'project.refresh_index')!;
    expect(refresh.sideEffect).toBe('idempotent_write');
    const search = manifest.provides.capabilities.find((capability) => capability.id === 'project.search')!;
    expect(search.sideEffect).toBe('read_only');
    expect(search.input).toMatchObject({ required: ['projectId', 'query'] });
  });
});
