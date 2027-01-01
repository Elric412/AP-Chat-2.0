import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceRoot, WorkspaceContainmentError, isSensitivePath } from '../search/workspace';
import { runGrep } from '../search/grep';
import { compileMatcher, SearchValidationError } from '../search/matchers';
import { identifierTerms, tokenizeCode, detectLanguage, fileKindOf } from '../search/language';
import { buildLexicalDocument, LexicalIndex, fileIdFor, searchPaths, contentHashOf } from '../search/lexical';
import { parseFile, buildStructuralFileData } from '../search/structural';
import { WorkspaceIntelligenceEngine, closeAllSearchEngines } from '../search/engine';
import { classifyQuery, decomposeQuery, fuseCandidates } from '../search/planner';
import { parseGrepInput, parseSearchInput } from '../search/tool-service';

function textOf(value: string | Buffer): string {
  return typeof value === 'string' ? value : value.toString('utf8');
}

function makeWorkspace(files: Record<string, string | Buffer>): { root: string; cleanup: () => void; storeDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-search-test-'));
  const root = path.join(base, 'workspace');
  const storeDir = path.join(base, 'index');
  fs.mkdirSync(root, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return { root, cleanup: () => fs.rmSync(base, { recursive: true, force: true }), storeDir };
}

const SAMPLE_FILES: Record<string, string | Buffer> = {
  'src/memory.ts': [
    'export interface MemoryRecord { id: string; value: string }',
    '',
    '/** Consolidate overlapping memories into one durable record. */',
    'export function consolidateMemory(records: MemoryRecord[]): MemoryRecord[] {',
    '  return mergeRecords(records);',
    '}',
    '',
    'export function mergeRecords(records: MemoryRecord[]): MemoryRecord[] {',
    '  return records.slice().sort((a, b) => a.id.localeCompare(b.id));',
    '}',
    '',
    'export class MemoryEngine {',
    '  public retain(record: MemoryRecord): void {',
    '    persistRecord(record);',
    '  }',
    '}',
    'import { persistRecord } from "./persist";',
  ].join('\n'),
  'src/persist.ts': 'export function persistRecord(record: { id: string }) {\n  return record.id;\n}\n',
  'src/memory.test.ts': 'import { consolidateMemory } from "./memory";\nimport { describe, it } from "vitest";\ndescribe("consolidateMemory", () => { it("keeps records", () => { consolidateMemory([]); }); });\n',
  'docs/memory.md': '# Memory Consolidation\n\nThe MemoryEngine consolidates duplicate records during cleanup.\n\n## Retention Policy\n\nRecords are retained for 30 days.\n',
  'src/ignore.test.ts': 'const needle = "consolidateMemory";\n',
  '.gitignore': 'src/ignore.test.ts\nignored-dir/\n',
  'ignored-dir/hidden.ts': 'export const consolidateMemory = () => "ignored";\n',
  '.env': 'API_KEY=consolidateMemory\n',
  'data/binary.bin': Buffer.from([0, 1, 2, 3, 0, 65, 66]),
  'src/unicode.ts': 'export const label = "café consolidation";\n',
};

describe('workspace containment', () => {
  it('rejects traversal, symlink escape, sensitive paths and outside roots', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-search-sec-'));
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside.txt');
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.writeFileSync(outside, 'secret');
    fs.writeFileSync(path.join(root, 'sub', 'ok.txt'), 'ok');
    fs.symlinkSync(outside, path.join(root, 'escape.txt'));
    const workspace = new WorkspaceRoot(root, { allowedRoots: [root] });
    expect(workspace.resolve('sub/ok.txt').relative).toBe('sub/ok.txt');
    expect(() => workspace.resolve('../outside.txt')).toThrow(WorkspaceContainmentError);
    expect(() => workspace.resolve('escape.txt')).toThrow(WorkspaceContainmentError);
    expect(() => workspace.resolve('.env')).toThrow(WorkspaceContainmentError);
    expect(isSensitivePath('config/server.pem')).toBe(true);
    expect(() => new WorkspaceRoot(root, { allowedRoots: [path.join(base, 'other')] })).toThrow(WorkspaceContainmentError);
    fs.rmSync(base, { recursive: true, force: true });
  });
});

describe('language and tokenization', () => {
  it('splits identifiers while preserving exact forms', () => {
    expect(identifierTerms('calculateMemoryRetentionPolicy')).toEqual(expect.arrayContaining(['calculatememoryretentionpolicy', 'calculate', 'memory', 'retention', 'policy']));
    expect(identifierTerms('memory_retention_policy')).toEqual(expect.arrayContaining(['memory', 'retention', 'policy']));
    expect(identifierTerms('memory-retention-policy')).toEqual(expect.arrayContaining(['memory', 'retention', 'policy']));
    const tokenized = tokenizeCode('const calculateMemoryRetentionPolicy = 1;');
    expect(tokenized.exactIdentifiers).toContain('calculateMemoryRetentionPolicy');
    expect(tokenized.terms).toContain('retention');
    expect(detectLanguage('src/App.tsx')).toBe('typescript');
    expect(fileKindOf('src/App.test.ts')).toBe('test');
    expect(fileKindOf('docs/guide.md')).toBe('documentation');
  });
});

describe('matchers', () => {
  it('finds literals, multiple patterns, word boundaries and regex', () => {
    const buffer = Buffer.from('alpha beta alpha bitter alphabet\n', 'utf8');
    const literal = compileMatcher({ patterns: ['alpha'] });
    expect(literal.find(buffer).matches.map((m) => m.start)).toEqual([0, 11, 24]);
    const multi = compileMatcher({ patterns: ['alpha', 'bitter'] });
    const multiMatches = multi.find(buffer).matches;
    expect(multiMatches.length).toBe(4);
    expect(new Set(multiMatches.map((m) => m.patternIndex))).toEqual(new Set([0, 1]));
    const word = compileMatcher({ patterns: ['alpha'], wholeWord: true });
    expect(word.find(buffer).matches.length).toBe(2);
    const insensitive = compileMatcher({ patterns: ['ALPHA'], caseSensitive: false });
    expect(insensitive.find(buffer).matches.length).toBe(3);
    const regex = compileMatcher({ patterns: ['alph[a-z]+'], mode: 'regex' });
    expect(regex.find(buffer).matches.length).toBe(3); // alpha x2 and alphabet
    expect(() => compileMatcher({ patterns: ['('], mode: 'regex' })).toThrow(SearchValidationError);
    expect(() => compileMatcher({ patterns: [] })).toThrow(SearchValidationError);
  });

  it('supports overlapping Aho-Corasick matches across patterns', () => {
    const matcher = compileMatcher({ patterns: ['he', 'she', 'his', 'hers'] });
    const result = matcher.find(Buffer.from('ushers', 'utf8'));
    expect(result.matches.length).toBe(3);
  });

  it('handles multiline regex with accurate byte offsets', () => {
    const buffer = Buffer.from('first café\nsecond line\n', 'utf8');
    const matcher = compileMatcher({ patterns: ['café[\\s\\S]*second'], mode: 'regex', multiline: true });
    const matches = matcher.find(buffer).matches;
    expect(matches.length).toBe(1);
    expect(buffer.subarray(matches[0]!.start, matches[0]!.end).toString('utf8')).toBe('café\nsecond');
  });
});

describe('exhaustive grep', () => {
  let fixture: ReturnType<typeof makeWorkspace>;
  beforeEach(() => { fixture = makeWorkspace(SAMPLE_FILES); });
  afterEach(() => fixture.cleanup());

  it('searches all eligible text files, respects gitignore, hidden and sensitive policy', async () => {
    const root = new WorkspaceRoot(fixture.root);
    const report = await runGrep(root, { patterns: ['consolidateMemory'], caseSensitive: true });
    expect(report.complete).toBe(true);
    expect(report.coverage).toBe('exhaustive');
    const paths = report.matches.map((match) => match.path);
    expect(paths).toContain('src/memory.ts');
    expect(paths).toContain('src/memory.test.ts');
    expect(paths).not.toContain('src/ignore.test.ts'); // .gitignore
    expect(paths).not.toContain('ignored-dir/hidden.ts');
    expect(paths).not.toContain('.env');
    expect(report.matches.find((match) => match.path === 'src/memory.ts')?.lineStart).toBe(4);
    expect(report.errors).toEqual([]);
  });

  it('reports accurate lines, columns, context and byte ranges', async () => {
    const root = new WorkspaceRoot(fixture.root);
    const report = await runGrep(root, { patterns: ['MemoryEngine'], limits: { contextLines: 2 } });
    const match = report.matches.find((entry) => entry.path === 'docs/memory.md');
    expect(match).toBeDefined();
    expect(match!.lineStart).toBe(3);
    expect(match!.excerpt).toContain('# Memory Consolidation');
    const codeMatch = report.matches.find((entry) => entry.path === 'src/memory.ts');
    expect(codeMatch).toBeDefined();
    expect(codeMatch!.columnStart).toBe(14);
  });

  it('finds multi-pattern, regex, word and unicode matches', async () => {
    const root = new WorkspaceRoot(fixture.root);
    const multi = await runGrep(root, { patterns: ['MemoryEngine', 'persistRecord'], mode: 'multi' });
    expect(multi.matches.some((match) => match.matchKind === 'multi_literal')).toBe(true);
    expect(multi.matches.some((match) => match.pattern === 'persistRecord')).toBe(true);
    const regex = await runGrep(root, { patterns: ['consolidate[A-Z]\\w+'], mode: 'regex' });
    expect(regex.matches.some((match) => match.path === 'src/memory.ts')).toBe(true);
    const word = await runGrep(root, { patterns: ['persistRecord'], mode: 'word' });
    expect(word.matches.every((match) => match.matchKind === 'word')).toBe(true);
    const unicode = await runGrep(root, { patterns: ['café'], unicodeWord: true, wholeWord: true });
    expect(unicode.matches.some((match) => match.path === 'src/unicode.ts')).toBe(true);
  });

  it('reports truncation and limited coverage instead of claiming exhaustive results', async () => {
    const root = new WorkspaceRoot(fixture.root);
    const report = await runGrep(root, { patterns: ['consolidateMemory'], limits: { maxMatches: 1 } });
    expect(report.truncated).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.coverage).toBe('limited');
    expect(report.matchesFound).toBeGreaterThanOrEqual(1);
  });

  it('reports cancellation as incomplete coverage', async () => {
    const root = new WorkspaceRoot(fixture.root);
    const controller = new AbortController();
    controller.abort();
    const report = await runGrep(root, { patterns: ['consolidateMemory'], signal: controller.signal });
    expect(report.cancelled).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.coverage).toBe('limited');
  });

  it('returns counts and supports filesOnly and invalid regex reporting', async () => {
    const root = new WorkspaceRoot(fixture.root);
    const counted = await runGrep(root, { patterns: ['consolidateMemory'], countOnly: true });
    expect(counted.matches).toEqual([]);
    expect(counted.counts.length).toBeGreaterThan(0);
    expect(counted.matchesFound).toBeGreaterThan(0);
    const invalid = await runGrep(root, { patterns: ['['], mode: 'regex' });
    expect(invalid.errors[0]?.code).toBe('invalid_pattern');
    expect(invalid.coverage).toBe('limited');
  });

  it('skips binary files and reports oversized files as incomplete coverage', async () => {
    const root = new WorkspaceRoot(fixture.root);
    const report = await runGrep(root, { patterns: ['consolidateMemory'], limits: { maxFileBytes: 10 } });
    expect(report.skipped.tooLarge).toBeGreaterThan(0);
    expect(report.coverage).toBe('limited');
    expect(report.skipped.binary).toBeGreaterThanOrEqual(0);
  });
});

describe('lexical index and path search', () => {
  it('indexes code-aware terms, ranks symbol definitions and preserves exact identifiers', () => {
    const index = new LexicalIndex();
    const docA = buildLexicalDocument({
      fileId: fileIdFor('ws', 'src/memory.ts'),
      path: 'src/memory.ts',
      language: 'typescript',
      contentHash: contentHashOf('a'),
      sizeBytes: 10,
      content: textOf(SAMPLE_FILES['src/memory.ts']!),
      symbolNames: ['consolidateMemory', 'MemoryEngine'],
      qualifiedNames: ['consolidateMemory', 'MemoryEngine.retain'],
      imports: ['./persist'],
      exports: ['consolidateMemory', 'MemoryEngine'],
    });
    const docB = buildLexicalDocument({
      fileId: fileIdFor('ws', 'src/notes.ts'),
      path: 'src/notes.ts',
      language: 'typescript',
      contentHash: contentHashOf('b'),
      sizeBytes: 10,
      content: 'const note = "memory is mentioned in prose only";\n',
    });
    index.addDocument(docA);
    index.addDocument(docB);
    const hits = index.search('consolidateMemory', { limit: 5 });
    expect(hits[0]?.path).toBe('src/memory.ts');
    expect(hits[0]?.exactIdentifier).toBe(true);
    expect(hits[0]?.exactSymbol).toBe(true);
    const split = index.search('memory consolidation', { limit: 5 });
    expect(split[0]?.path).toBe('src/memory.ts');
    const roundTrip = LexicalIndex.deserialize(index.serialize());
    expect(roundTrip.size).toBe(2);
    expect(roundTrip.search('MemoryEngine')[0]?.path).toBe('src/memory.ts');
  });

  it('searches paths by exact name, glob, substring and fuzzy matching', () => {
    const paths = ['src/memory/consolidation.ts', 'src/memory.ts', 'docs/guide.md', 'src/server/runtime.ts'];
    expect(searchPaths(paths, 'src/memory.ts')[0]?.reason).toBe('exact path match');
    expect(searchPaths(paths, 'memory.ts')[0]?.reason).toBe('exact filename match');
    const glob = searchPaths(paths, 'src/**/*.ts');
    expect(glob.length).toBe(3);
    const fuzzy = searchPaths(paths, 'cnsldtn');
    expect(fuzzy[0]?.path).toBe('src/memory/consolidation.ts');
    expect(fuzzy[0]?.matchKind).toBe('fuzzy');
  });
});

describe('structural parser and code navigation', () => {
  let fixture: ReturnType<typeof makeWorkspace>;
  let engine: WorkspaceIntelligenceEngine;
  beforeEach(async () => {
    fixture = makeWorkspace(SAMPLE_FILES);
    engine = new WorkspaceIntelligenceEngine({ workspaceId: 'ws-nav', root: fixture.root, storeDir: fixture.storeDir });
    await engine.refreshIndex();
  });
  afterEach(() => { engine.close(); closeAllSearchEngines(); fixture.cleanup(); });

  it('extracts symbols, imports, exports and chunks with explicit provenance', async () => {
    const parsed = parseFile('src/memory.ts', 'typescript', textOf(SAMPLE_FILES['src/memory.ts']!));
    expect(parsed.supported).toBe(true);
    expect(parsed.provenance).toBe('syntax_adapter');
    expect(parsed.symbols.map((symbol) => symbol.name)).toEqual(expect.arrayContaining(['consolidateMemory', 'mergeRecords', 'MemoryEngine', 'retain']));
    expect(parsed.imports[0]?.specifier).toBe('./persist');
    expect(parsed.exports).toContain('consolidateMemory');
    const data = buildStructuralFileData({ fileId: 'f_1', workspaceId: 'ws', path: 'src/memory.ts', language: 'typescript', fileKind: 'source', content: textOf(SAMPLE_FILES['src/memory.ts']!) });
    expect(data.chunks.some((chunk) => chunk.kind === 'symbol')).toBe(true);
    expect(data.symbols.every((symbol) => symbol.provenance === 'syntax_adapter')).toBe(true);
    const markdown = parseFile('docs/memory.md', 'markdown', textOf(SAMPLE_FILES['docs/memory.md']!));
    expect(markdown.symbols.map((symbol) => symbol.kind)).toContain('heading');
    const unsupported = parseFile('weird.xyz', 'unknown', 'x');
    expect(unsupported.supported).toBe(false);
  });

  it('navigates definitions, callers, callees, imports, related tests and impact', async () => {
    const definition = await engine.codeNavigation({ action: 'definition', symbol: 'consolidateMemory' });
    expect(definition.locations[0]?.path).toBe('src/memory.ts');
    expect(definition.locations[0]?.provenance).toBe('syntax_adapter');

    const callees = await engine.codeNavigation({ action: 'callees', symbol: 'consolidateMemory' });
    expect(callees.locations.some((location) => location.symbolName === 'mergeRecords')).toBe(true);
    expect(callees.relationships.every((edge) => edge.resolutionState === 'unresolved')).toBe(true);

    const callers = await engine.codeNavigation({ action: 'callers', symbol: 'mergeRecords' });
    expect(callers.locations.some((location) => location.symbolName === 'consolidateMemory')).toBe(true);

    const imports = await engine.codeNavigation({ action: 'imports', path: 'src/memory.ts' });
    expect(imports.locations.some((location) => location.path === 'src/persist.ts')).toBe(true);

    const tests = await engine.codeNavigation({ action: 'related_tests', path: 'src/memory.ts' });
    expect(tests.relatedTests).toContain('src/memory.test.ts');

    const impact = await engine.codeNavigation({ action: 'impact', symbol: 'consolidateMemory' });
    expect(impact.locations.some((location) => location.path === 'src/memory.test.ts')).toBe(true);
    expect(impact.notes.some((note) => note.includes('absence of a dependent is not proof of safety'))).toBe(true);
  });
});

describe('intelligent search orchestration and generations', () => {
  let fixture: ReturnType<typeof makeWorkspace>;
  let engine: WorkspaceIntelligenceEngine;
  beforeEach(() => {
    fixture = makeWorkspace(SAMPLE_FILES);
    engine = new WorkspaceIntelligenceEngine({ workspaceId: 'ws-search', root: fixture.root, storeDir: fixture.storeDir });
  });
  afterEach(() => { engine.close(); closeAllSearchEngines(); fixture.cleanup(); });

  it('classifies exact, regex, symbol and conceptual queries deterministically', () => {
    expect(classifyQuery('"consolidateMemory"')).toBe('exact_literal');
    expect(classifyQuery('/consolidate\\w+/')).toBe('regex');
    expect(classifyQuery('find all occurrences of mergeRecords')).toBe('exhaustive_occurrence');
    expect(classifyQuery('callers of mergeRecords')).toBe('dependency_analysis');
    expect(classifyQuery('where is MemoryEngine defined')).toBe('symbol_lookup');
    expect(classifyQuery('src/**/*.ts')).toBe('file_discovery');
    expect(classifyQuery('how does memory consolidation work')).toBe('architectural');
    const plan = decomposeQuery('memory consolidation', 'conceptual');
    expect(plan.terms).toEqual(expect.arrayContaining(['memory', 'consolidation']));
    expect(plan.expandedQueries).toContain('consolidate');
  });

  it('routes exact search through exhaustive grep and reports coverage', async () => {
    const response = await engine.search({ query: '"consolidateMemory"', assembleContext: false });
    expect(response.mode).toBe('grep');
    expect(response.coverage).toBe('exhaustive');
    expect(response.results.length).toBeGreaterThan(0);
    expect(response.results.every((result) => result.routes.includes('grep'))).toBe(true);
    expect(response.abstained).toBe(false);
  });

  it('builds an index, ranks relevant files and assembles verified context', async () => {
    const response = await engine.search({ query: 'how does memory consolidation work', assembleContext: true });
    expect(response.indexGeneration).toBe(1);
    expect(response.freshness).toBe('fresh');
    expect(response.results.length).toBeGreaterThan(0);
    expect(response.results.slice(0, 3).some((result) => result.path === 'src/memory.ts')).toBe(true);
    expect(response.results[0]?.relevanceScore).toBeGreaterThan(0);
    expect(['strong', 'partial', 'weak']).toContain(response.results[0]?.confidence);
    expect(response.context).not.toBeNull();
    expect(response.context!.excerpts.length).toBeGreaterThan(0);
    expect(response.context!.excerpts.every((excerpt) => excerpt.verified)).toBe(true);
    expect(response.context!.excerpts[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/);
    const trace = engine.trace(response.searchId);
    expect(trace?.queryClass).toBe('architectural');
    expect(trace?.routes.some((route) => route.route === 'lexical')).toBe(true);
  });

  it('abstains when no evidence matches', async () => {
    const response = await engine.search({ query: 'quantum flux capacitor thermodynamics', assembleContext: false });
    expect(response.abstained).toBe(true);
    expect(response.results).toEqual([]);
    expect(response.abstentionReason).toBeTruthy();
  });

  it('creates immutable generations, detects stale indexes and refreshes on wait', async () => {
    const first = await engine.search({ query: 'MemoryEngine retention policy', freshness: 'wait', assembleContext: false });
    expect(first.indexGeneration).toBe(1);
    fs.writeFileSync(path.join(fixture.root, 'src', 'retention.ts'), 'export function retentionPolicyForMemory() { return 30; }\n');
    const stale = await engine.search({ query: 'retentionPolicyForMemory', freshness: 'background', assembleContext: false });
    expect(stale.freshness === 'stale' || stale.freshness === 'indexing').toBe(true);
    const refreshed = await engine.search({ query: 'retentionPolicyForMemory', freshness: 'wait', assembleContext: false });
    expect(refreshed.indexGeneration).toBeGreaterThanOrEqual(2);
    expect(refreshed.results.some((result) => result.path === 'src/retention.ts')).toBe(true);
    expect(fs.existsSync(engine.store.generationFile(1))).toBe(true);
    const manifest = engine.store.readManifest();
    expect(manifest.generations.some((entry) => entry.generation === 1 && entry.validated)).toBe(true);
    const status = engine.status();
    expect(status.buildJob?.status).toBe('completed');
    expect(status.buildJob?.generation).toBeGreaterThanOrEqual(1);
    expect(status.buildJob?.attempts).toBe(1);
  });

  it('marks excerpts stale when a file changes after indexing', async () => {
    const response = await engine.search({ query: 'MemoryEngine', freshness: 'wait', assembleContext: true });
    expect(response.context?.excerpts[0]?.verified).toBe(true);
    fs.writeFileSync(path.join(fixture.root, 'src', 'memory.ts'), 'export const changed = true;\n');
    // Read from the same active generation without refreshing to test verification.
    const loaded = engine.store.loadActive();
    expect(loaded).not.toBeNull();
    const { assembleContext } = await import('../search/context');
    const context = await assembleContext({
      root: engine.root,
      loaded: loaded!,
      query: 'MemoryEngine',
      results: response.results,
      terms: ['memoryengine'],
    });
    expect(context.excerpts.some((excerpt) => excerpt.stale)).toBe(true);
    expect(context.notes.some((note) => note.includes('stale'))).toBe(true);
  });

  it('shares one build across concurrent searches', async () => {
    const [a, b] = await Promise.all([
      engine.search({ query: 'memory consolidation', freshness: 'wait', assembleContext: false }),
      engine.search({ query: 'merge records', freshness: 'wait', assembleContext: false }),
    ]);
    expect(a.indexGeneration).toBe(1);
    expect(b.indexGeneration).toBe(1);
    expect(engine.store.readManifest().generations.length).toBe(1);
  });

  it('fuses routes with RRF and preserves route ranks', () => {
    const fused = fuseCandidates({
      candidates: [
        { path: 'src/a.ts', lineStart: 1, lineEnd: 10, byteStart: 0, byteEnd: 10, symbolId: null, symbolName: null, symbolKind: null, route: 'lexical', routeRank: 1, routeScore: 2, routeRanks: {}, excerpt: null, contentHash: null, matchKind: 'literal', reason: 'lexical' },
        { path: 'src/a.ts', lineStart: 1, lineEnd: 10, byteStart: 0, byteEnd: 10, symbolId: null, symbolName: null, symbolKind: null, route: 'path', routeRank: 2, routeScore: 50, routeRanks: {}, excerpt: null, contentHash: null, matchKind: 'literal', reason: 'path' },
        { path: 'src/b.ts', lineStart: 1, lineEnd: 10, byteStart: 0, byteEnd: 10, symbolId: null, symbolName: null, symbolKind: null, route: 'lexical', routeRank: 2, routeScore: 1, routeRanks: {}, excerpt: null, contentHash: null, matchKind: 'literal', reason: 'lexical' },
      ],
    });
    expect(fused[0]?.path).toBe('src/a.ts');
    expect(fused[0]?.routes).toEqual(expect.arrayContaining(['lexical', 'path']));
    expect(fused[0]?.routeRanks.lexical).toBe(1);
  });
});

describe('tool input validation', () => {
  it('validates and clamps untrusted arguments', () => {
    expect(() => parseGrepInput({})).toThrow(/at least one/);
    const grep = parseGrepInput({ patterns: ['x'], max_matches: 999_999, mode: 'regex' });
    expect(grep.limits?.maxMatches).toBe(50_000);
    expect(grep.mode).toBe('regex');
    expect(() => parseSearchInput({})).toThrow(/non-empty query/);
    const search = parseSearchInput({ query: 'memory', limit: 5000, intent: 'not-real' });
    expect(search.limit).toBe(100);
    expect(search.intent).toBe('auto');
  });
});
