/**
 * Project Brain benchmark.
 *
 * Measures a real full build and, with `--twice`, an incremental build over the
 * same workspace so the saving from reusing unchanged files is visible instead
 * of assumed.
 *
 *   npx tsx scripts/project-brain-benchmark.ts .
 *   npx tsx scripts/project-brain-benchmark.ts . --twice
 */

import path from 'node:path';
import { ServerWorkspaceSource } from '../src/project-brain/sources';
import { ProjectIndexer } from '../src/project-brain/indexer';
import { architectureOf, indexGraph } from '../src/project-brain/graph';
import { search } from '../src/project-brain/retrieval';

async function main(): Promise<void> {
  const root = path.resolve(process.argv[2] ?? process.cwd());
  const twice = process.argv.includes('--twice');
  const source = new ServerWorkspaceSource({ root, allowedRoots: [root], maxFileBytes: 1_000_000 }, 'benchmark');
  const indexer = new ProjectIndexer(source, 'benchmark');

  const first = await indexer.build(null);
  const summary = first.snapshot.summary;
  console.log('full build');
  console.log(`  files:      ${summary.fileCount}`);
  console.log(`  symbols:    ${summary.symbolCount}`);
  console.log(`  edges:      ${summary.edgeCount}`);
  console.log(`  test files: ${summary.testFileCount}`);
  console.log(`  languages:  ${summary.languages.join(', ') || 'none'}`);
  console.log(`  duration:   ${first.metrics.durationMs}ms`);
  console.log(`  revision:   ${summary.revisionId}`);

  const graph = indexGraph(first.snapshot);
  console.log(`  index nodes: ${graph.symbolsById.size} symbols, ${first.snapshot.edges.length} edges`);

  const started = performance.now();
  const hits = search(first.snapshot, 'execution kernel capability provider', 10);
  console.log(`  retrieval:  ${hits.length} hits in ${(performance.now() - started).toFixed(2)}ms`);
  for (const hit of hits.slice(0, 5)) {
    console.log(`    ${hit.score.toFixed(1).padStart(5)} ${hit.path}${hit.line ? `:${hit.line}` : ''} — ${hit.reason}`);
  }

  const architecture = architectureOf(first.snapshot);
  console.log(`  modules:    ${architecture.modules.length} directories, ${architecture.entryPoints.length} entry points`);

  if (twice) {
    const second = await indexer.build(first.snapshot);
    console.log('incremental build (no workspace change)');
    console.log(`  duration:   ${second.metrics.durationMs}ms`);
    console.log(`  reused:     ${second.metrics.reused} files`);
    console.log(`  changed:    ${second.metrics.changed}, added: ${second.metrics.added}, removed: ${second.metrics.removed}`);
    const ratio = first.metrics.durationMs > 0 ? (second.metrics.durationMs / first.metrics.durationMs) * 100 : 0;
    console.log(`  relative:   ${ratio.toFixed(1)}% of the full build`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
