/**
 * Search engine benchmark: baseline vs first-party engine.
 *
 * Runs on a deterministic generated repository so numbers are repeatable. It
 * measures:
 *   - legacy Project Brain index build + term-array retrieval
 *   - shell `grep -rn` exact search (if grep is available)
 *   - workspace_grep exact search (cold and warm), throughput, cancellation
 *   - workspace_search ranked retrieval, Recall@5, MRR, abstention quality
 *   - index build time, incremental refresh, index size, memory, concurrency
 *
 * Results are written as JSON next to this run and printed as a table.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { MemoryWorkspaceSource } from '../src/project-brain/sources';
import { ProjectIndexer } from '../src/project-brain/indexer';
import { search as legacySearch, buildContextPackage as legacyContext } from '../src/project-brain/retrieval';
import { WorkspaceIntelligenceEngine, closeAllSearchEngines } from '../src/search/engine';
import { WorkspaceRoot } from '../src/search/workspace';
import { runGrep } from '../src/search/grep';

interface QuerySpec {
  query: string;
  expected: string[];
  answerable: boolean;
}

const FILE_COUNT = 360;
const STOPWORDS = /consolidate|memory|retention|policy|workspace|telemetry|pipeline/i;

function buildFixture(root: string): QuerySpec[] {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\nignored/\n');
  const topics = [
    { name: 'memory', symbol: 'MemoryConsolidationEngine', file: 'src/memory-consolidation.ts', query: 'where is memory consolidation performed', expected: ['src/memory-consolidation.ts'], answerable: true },
    { name: 'retention', symbol: 'MemoryRetentionPolicy', file: 'src/retention-policy.ts', query: 'memory retention policy cleanup', expected: ['src/retention-policy.ts'], answerable: true },
    { name: 'workspace', symbol: 'WorkspaceInitializationCoordinator', file: 'src/workspace-initialization.ts', query: 'how does workspace initialization coordinate recovery', expected: ['src/workspace-initialization.ts'], answerable: true },
    { name: 'telemetry', symbol: 'TelemetryBatchExporter', file: 'src/telemetry-batch.ts', query: 'telemetry batch export flush interval', expected: ['src/telemetry-batch.ts'], answerable: true },
    { name: 'pipeline', symbol: 'QueryPlannerPipeline', file: 'src/query-planner-pipeline.ts', query: 'cost aware query planner pipeline routes', expected: ['src/query-planner-pipeline.ts'], answerable: true },
  ];
  const queries: QuerySpec[] = topics.map((topic) => ({ query: topic.query, expected: topic.expected, answerable: true }));
  queries.push({ query: 'kubernetes pod autoscaler admission webhook', expected: [], answerable: false });

  for (let index = 0; index < FILE_COUNT; index += 1) {
    const topic = topics[index % topics.length]!;
    const variant = index < topics.length ? '' : `Variant${index}`;
    const lines: string[] = [];
    lines.push(`// Module ${index} for ${topic.name} ${variant}`);
    lines.push(`import { helper${index} } from './helper-${index % 24}';`);
    lines.push(`export interface ${topic.symbol}${variant}Options { limit: number; windowMs: number; label: string }`);
    lines.push(`export function ${topic.symbol}${variant}(options: ${topic.symbol}${variant}Options): string[] {`);
    lines.push(`  const result: string[] = [];`);
    for (let statement = 0; statement < 18; statement += 1) {
      lines.push(`  // ${topic.name} step ${statement} keeps bounded state for ${variant || 'core'}`);
      lines.push(`  result.push(helper${index}('${topic.name}', '${variant || 'core'}', ${statement}, options.limit));`);
    }
    lines.push(`  return result;`);
    lines.push(`}`);
    lines.push(`export class ${topic.symbol}${variant}Coordinator {`);
    lines.push(`  private readonly policy = 'retention';`);
    lines.push(`  run(input: string[]): string[] { return ${topic.symbol}${variant}({ limit: input.length, windowMs: 1000, label: 'run' }); }`);
    lines.push(`}`);
    const target = index < topics.length ? topic.file : `src/${topic.name}/${topic.name}-module-${index}.ts`;
    const absolute = path.join(root, target);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, `${lines.join('\n')}\n`);
    if (index < topics.length) {
      fs.writeFileSync(path.join(root, 'tests', `${topic.name}-consolidation.test.ts`), `import { ${topic.symbol} } from '../${topic.file.replace(/\.ts$/, '')}';\n${topic.symbol}({ limit: 1, windowMs: 1, label: 'test' });\n`);
    }
  }
  fs.writeFileSync(path.join(root, 'docs', 'memory.md'), '# Memory Consolidation\n\nMemoryConsolidationEngine performs consolidation of duplicate records.\n\n## Retention Policy\n\nMemoryRetentionPolicy keeps records for 30 days.\n');
  fs.mkdirSync(path.join(root, 'ignored'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ignored', 'secret.ts'), 'export const MemoryConsolidationEngine = 1;\n');
  fs.mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'dep', 'index.ts'), 'export const MemoryConsolidationEngine = 2;\n');
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'bundle.js'), 'const MemoryConsolidationEngine = 3;\n');
  return queries;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

async function time<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - started };
}

function legacyFiles(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'ignored') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files[path.relative(root, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return files;
}

function metricsFor(ranked: Array<{ path: string }>, expected: readonly string[]): { recallAt5: number; mrr: number; top1: boolean } {
  if (expected.length === 0) return { recallAt5: 0, mrr: 0, top1: false };
  const top5 = ranked.slice(0, 5).map((result) => result.path);
  const hits = expected.filter((file) => top5.includes(file)).length;
  let mrr = 0;
  for (let index = 0; index < ranked.length; index += 1) {
    if (expected.includes(ranked[index]!.path)) {
      mrr = 1 / (index + 1);
      break;
    }
  }
  return { recallAt5: hits / expected.length, mrr, top1: ranked[0] ? expected.includes(ranked[0].path) : false };
}

async function main(): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-search-bench-'));
  const root = path.join(base, 'repo');
  const storeDir = path.join(base, 'index');
  fs.mkdirSync(root, { recursive: true });
  const queries = buildFixture(root);
  const results: Record<string, unknown> = {};

  try {
    // Baseline 1: legacy Project Brain index + term-array retrieval.
    const files = legacyFiles(root);
    const source = new MemoryWorkspaceSource(files, 'bench');
    const indexer = new ProjectIndexer(source, 'bench');
    const legacyBuild = await time(async () => indexer.build(null));
    const legacyLatencies: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      for (const spec of queries) {
        const started = performance.now();
        legacySearch(legacyBuild.result.snapshot, spec.query, 10);
        legacyLatencies.push(performance.now() - started);
      }
    }
    const legacyPairs = queries.map((spec) => {
      const hits = legacySearch(legacyBuild.result.snapshot, spec.query, 10);
      return { path: hits[0]?.path ?? '', ...metricsFor(hits.map((hit) => ({ path: hit.path })), spec.expected) };
    });
    const legacyContextTime = await time(async () => legacyContext(legacyBuild.result.snapshot, queries[0]!.query, { readFile: async (file) => files[file] ?? null }));

    // Baseline 2: shell grep.
    let shellGrep: Record<string, unknown> = { available: false };
    const shellStarted = performance.now();
    const shell = spawnSync('grep', ['-rn', '--exclude-dir=node_modules', '--exclude-dir=dist', 'MemoryConsolidationEngine', root], { encoding: 'utf8', timeout: 30_000 });
    if (!shell.error) {
      shellGrep = {
        available: true,
        ms: performance.now() - shellStarted,
        lines: (shell.stdout ?? '').trim().split('\n').filter(Boolean).length,
        exitCode: shell.status,
      };
    }

    // New engine.
    const engine = new WorkspaceIntelligenceEngine({ workspaceId: 'bench', root, allowedRoots: [root], storeDir });
    const grepRoot = new WorkspaceRoot(root, { allowedRoots: [root] });
    const coldGrep = await time(async () => runGrep(grepRoot, { patterns: ['MemoryConsolidationEngine'] }));
    const warmGrepLatencies: number[] = [];
    let warmMatches = 0;
    for (let run = 0; run < 7; run += 1) {
      const timed = await time(async () => runGrep(grepRoot, { patterns: ['MemoryConsolidationEngine'] }));
      warmGrepLatencies.push(timed.ms);
      warmMatches = timed.result.matchesFound;
    }
    const cancelledController = new AbortController();
    cancelledController.abort();
    const cancelStarted = performance.now();
    const cancelled = await runGrep(grepRoot, { patterns: ['MemoryConsolidationEngine'], signal: cancelledController.signal });
    const cancelMs = performance.now() - cancelStarted;

    const coldIndex = await time(async () => engine.refreshIndex());
    const warmIndexMs = coldIndex.ms;
    const searchLatencies: number[] = [];
    const allPairs: Array<{ query: string; expected: string[]; ranked: Array<{ path: string; relevanceScore: number; confidence: string }>; recallAt5: number; mrr: number; top1: boolean; abstained: boolean }> = [];
    for (const spec of queries) {
      const timed = await time(async () => engine.search({ query: spec.query, limit: 10, freshness: 'wait', assembleContext: true }));
      searchLatencies.push(timed.ms);
      const metric = metricsFor(timed.result.results, spec.expected);
      allPairs.push({
        query: spec.query,
        expected: spec.expected,
        ranked: timed.result.results.slice(0, 5).map((result) => ({ path: result.path, relevanceScore: result.relevanceScore, confidence: result.confidence })),
        recallAt5: metric.recallAt5,
        mrr: metric.mrr,
        top1: metric.top1,
        abstained: timed.result.abstained,
      });
    }
    const answerable = allPairs.filter((pair) => pair.expected.length > 0);
    const unanswerable = allPairs.filter((pair) => pair.expected.length === 0);

    // Incremental refresh after one file change.
    fs.writeFileSync(path.join(root, 'src', 'memory-consolidation.ts'), `${fs.readFileSync(path.join(root, 'src', 'memory-consolidation.ts'), 'utf8')}\n// incremental change\n`);
    const incremental = await time(async () => engine.refreshIndex());
    const unchangedRefresh = await time(async () => engine.refreshIndex());
    const firstSpec = queries[0]!;
    await engine.search({ query: firstSpec.query, limit: 10, freshness: 'wait', assembleContext: true });
    const cachedQuery = await time(async () => engine.search({ query: firstSpec.query, limit: 10, freshness: 'wait', assembleContext: true }));

    // Concurrency: 1, 4, 8 searches.
    const concurrency: Record<string, number> = {};
    for (const workers of [1, 4, 8]) {
      const started = performance.now();
      await Promise.all(Array.from({ length: workers }, (_, index) => engine.search({ query: queries[index % queries.length]!.query, limit: 5, freshness: 'wait', assembleContext: false })));
      concurrency[`queries_${workers}`] = Number(((performance.now() - started) / workers).toFixed(2));
    }

    // Direct grep cancellation latency and query throughput.
    const filesPerSecond = coldGrep.result.filesVisited / Math.max(0.001, coldGrep.ms / 1000);
    const bytesPerSecond = coldGrep.result.bytesScanned / Math.max(0.001, coldGrep.ms / 1000);
    const indexBytes = fs.existsSync(engine.store.generationFile(1))
      ? fs.statSync(engine.store.generationFile(1)).size
      : 0;
    const manifest = engine.store.readManifest();

    results.baseline = {
      legacyBuildMs: Number(legacyBuild.ms.toFixed(2)),
      legacyFileCount: legacyBuild.result.snapshot.files.length,
      legacySearchP50Ms: Number(percentile(legacyLatencies, 50).toFixed(3)),
      legacySearchP95Ms: Number(percentile(legacyLatencies, 95).toFixed(3)),
      legacyContextMs: Number(legacyContextTime.ms.toFixed(2)),
      legacyRecallAt5: Number((legacyPairs.reduce((sum, pair) => sum + pair.recallAt5, 0) / legacyPairs.length).toFixed(3)),
      legacyMrr: Number((legacyPairs.reduce((sum, pair) => sum + pair.mrr, 0) / legacyPairs.length).toFixed(3)),
      shellGrep,
    };
    results.exactSearch = {
      coldGrepMs: Number(coldGrep.ms.toFixed(2)),
      warmGrepP50Ms: Number(percentile(warmGrepLatencies, 50).toFixed(2)),
      warmGrepP95Ms: Number(percentile(warmGrepLatencies, 95).toFixed(2)),
      filesVisited: coldGrep.result.filesVisited,
      filesMatched: coldGrep.result.filesMatched,
      matchesFound: warmMatches,
      complete: coldGrep.result.complete,
      coverage: coldGrep.result.coverage,
      filesPerSecond: Math.round(filesPerSecond),
      bytesPerSecond: Math.round(bytesPerSecond),
      cancelCheckMs: Number(cancelMs.toFixed(3)),
      cancelled: cancelled.cancelled,
      cancelledCoverage: cancelled.coverage,
    };
    results.rankedSearch = {
      initialIndexMs: Number(coldIndex.ms.toFixed(2)),
      incrementalRefreshMs: Number(incremental.ms.toFixed(2)),
      unchangedRefreshMs: Number(unchangedRefresh.ms.toFixed(2)),
      cachedQueryMs: Number(cachedQuery.ms.toFixed(2)),
      indexBytes,
      generations: manifest.generations.length,
      searchP50Ms: Number(percentile(searchLatencies, 50).toFixed(2)),
      searchP95Ms: Number(percentile(searchLatencies, 95).toFixed(2)),
      recallAt5: Number((answerable.reduce((sum, pair) => sum + pair.recallAt5, 0) / Math.max(1, answerable.length)).toFixed(3)),
      mrr: Number((answerable.reduce((sum, pair) => sum + pair.mrr, 0) / Math.max(1, answerable.length)).toFixed(3)),
      top1Accuracy: Number((answerable.filter((pair) => pair.top1).length / Math.max(1, answerable.length)).toFixed(3)),
      abstentionOnNoAnswer: unanswerable.every((pair) => pair.abstained),
      perQuery: allPairs,
    };
    results.concurrency = concurrency;
    results.memory = {
      rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    };
    results.fixture = { files: FILE_COUNT, queries: queries.length, skippedWarmIndexMs: warmIndexMs };
    console.log(JSON.stringify(results, null, 2));
    const outPath = path.join(process.cwd(), '.agent-work', 'search-engine', 'benchmark-results.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
    engine.close();
  } finally {
    closeAllSearchEngines();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
