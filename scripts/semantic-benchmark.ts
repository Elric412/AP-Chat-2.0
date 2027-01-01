/**
 * Paired retrieval benchmark for Project Brain.
 *
 * It measures the retrieval layer, not answer quality: for each workload it
 * records what the structural path returns and what the hybrid path returns,
 * with latency, evidence count, cited characters and how many cited ranges the
 * workspace reader verified. Model, provider and prompt are therefore identical
 * by construction; an agent-level answer-quality comparison needs a configured
 * model and is not attempted here.
 *
 * Usage:
 *   BENCH_WORKSPACE=/path/to/repo BENCH_ALLOW_INDEX=true \
 *   APCHAT_SEMANTIC_ALLOW_STDIO=true npm run bench:semantic
 */

import fs from 'node:fs';
import path from 'node:path';
import { MemoryProjectStore } from '../src/project-brain/store';
import { ProjectBrainService } from '../src/project-brain/service';
import { ServerWorkspaceSource } from '../src/project-brain/sources';
import { NativeSemanticProvider } from '../src/project-brain/semantic/native-provider';
import { SemanticRetrievalService } from '../src/project-brain/semantic/service';
import { MemorySemanticIndexStore } from '../src/project-brain/semantic/store';
import type { ContextPackage } from '../src/project-brain/types';

const WORKLOADS: readonly { id: string; kind: 'semantic' | 'exact' | 'mixed'; query: string }[] = [
  { id: 'unknown-location', kind: 'semantic', query: 'where is the workspace index built and published' },
  { id: 'multi-layer-trace', kind: 'semantic', query: 'trace how a chat turn reaches a provider adapter' },
  { id: 'permission-enforcement', kind: 'mixed', query: 'where is capability invocation authorized before execution' },
  { id: 'compare-implementations', kind: 'semantic', query: 'compare the browser and server chat executors' },
  { id: 'dependencies-and-tests', kind: 'semantic', query: 'which tests cover the execution kernel' },
  { id: 'error-description', kind: 'semantic', query: 'an index build is discarded because the workspace moved' },
  { id: 'design-rationale', kind: 'semantic', query: 'why are project indexes disposable derived data' },
  { id: 'documents', kind: 'semantic', query: 'what does the architecture ownership document say about durable runs' },
  { id: 'exact-symbol', kind: 'exact', query: '`buildContextPackage`' },
  { id: 'mixed-query', kind: 'mixed', query: 'how does `resolveTurnPolicy` affect tool gates' },
];

interface Row {
  id: string;
  kind: string;
  query: string;
  baselineMs: number;
  treatmentMs: number;
  baselineEvidence: number;
  treatmentEvidence: number;
  semanticEvidence: number;
  verifiedRanges: number;
  baselineChars: number;
  treatmentChars: number;
}

function now(): number {
  return Number(process.hrtime.bigint() / 1_000n) / 1_000;
}

function charsOf(pkg: ContextPackage): number {
  return pkg.excerpts.reduce((total, excerpt) => total + excerpt.text.length, 0);
}

async function main(): Promise<void> {
  const workspace = process.env.BENCH_WORKSPACE ? path.resolve(process.env.BENCH_WORKSPACE) : null;
  if (!workspace || !fs.existsSync(workspace)) {
    console.error('BENCH_WORKSPACE must point at an existing directory');
    process.exit(2);
  }
  const root = fs.realpathSync(workspace);
  const brain = new ProjectBrainService(
    new MemoryProjectStore(),
    () => new ServerWorkspaceSource({ root, allowedRoots: [root], maxFileBytes: 1_000_000 }, 'benchmark'),
  );
  const project = brain.createProject({ name: 'Benchmark workspace', ownerId: 'benchmark', source: { kind: 'server', id: root, locator: root } });
  const indexStart = now();
  const indexRun = await brain.index(project.id, 'benchmark');
  const indexMs = now() - indexStart;
  const provider = new NativeSemanticProvider({ allowedRoots: [root], launchCwd: root });
  const semantic = new SemanticRetrievalService({ brain, provider, store: new MemorySemanticIndexStore() });
  brain.attachSemantic(semantic);

  const status = await semantic.status(project.id, 'benchmark');
  let indexBuildMs: number | null = null;
  if (status.runtime.availability !== 'available') {
    console.error(`semantic retrieval is not available: ${status.runtime.reason ?? status.runtime.availability}`);
    console.error('no benchmark was written; an unavailable provider cannot be compared');
    await semantic.close();
    process.exit(1);
  }
  if (process.env.BENCH_ALLOW_INDEX === 'true') {
    const started = now();
    await semantic.startIndex(project.id, 'benchmark', { confirm: true });
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const current = await semantic.status(project.id, 'benchmark');
      if (current.index.phase !== 'queued' && current.index.phase !== 'indexing') break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    indexBuildMs = now() - started;
    const after = await semantic.status(project.id, 'benchmark');
    if (after.index.phase !== 'ready') {
      console.error(`index did not complete: ${after.index.error ?? after.index.phase}`);
    }
  }

  const rows: Row[] = [];
  for (const workload of WORKLOADS) {
    const baselineStart = now();
    const baseline = await brain.contextPackage(project.id, 'benchmark', workload.query, { maxFiles: 6 });
    const baselineMs = now() - baselineStart;
    const treatmentStart = now();
    const treatment = await semantic.search(project.id, 'benchmark', workload.query, { limit: 10 });
    const treatmentMs = now() - treatmentStart;
    rows.push({
      id: workload.id,
      kind: treatment.mode,
      query: workload.query,
      baselineMs: Number(baselineMs.toFixed(2)),
      treatmentMs: Number(treatmentMs.toFixed(2)),
      baselineEvidence: baseline.files.length + baseline.symbols.length,
      treatmentEvidence: treatment.evidence.length,
      semanticEvidence: treatment.evidence.filter((entry) => entry.routes.includes('semantic')).length,
      verifiedRanges: treatment.verification.verified,
      baselineChars: charsOf(baseline),
      treatmentChars: treatment.evidence.reduce((total, entry) => total + (entry.excerpt?.length ?? 0), 0),
    });
  }

  const result = {
    generatedAt: new Date().toISOString(),
    workspace: root,
    revision: indexRun.summary.sourceRevision,
    structuralIndex: { files: indexRun.summary.fileCount, symbols: indexRun.summary.symbolCount, ms: Number(indexMs.toFixed(2)) },
    semanticIndex: {
      availability: status.runtime.availability,
      version: status.runtime.version,
      protocolEra: status.runtime.protocolEra,
      model: status.index.model,
      buildMs: indexBuildMs === null ? null : Number(indexBuildMs.toFixed(2)),
      phase: status.index.phase,
    },
    rows,
    totals: {
      baselineMs: Number(rows.reduce((total, row) => total + row.baselineMs, 0).toFixed(2)),
      treatmentMs: Number(rows.reduce((total, row) => total + row.treatmentMs, 0).toFixed(2)),
      verifiedRanges: rows.reduce((total, row) => total + row.verifiedRanges, 0),
    },
  };

  const out = path.join(process.cwd(), 'bench', `semantic-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result, null, 2), 'utf8');
  console.log(`wrote ${out}`);
  for (const row of rows) {
    console.log(
      `${row.id.padEnd(22)} ${row.kind.padEnd(8)} baseline ${String(row.baselineMs).padStart(8)}ms  hybrid ${String(row.treatmentMs).padStart(8)}ms  evidence ${row.baselineEvidence}/${row.treatmentEvidence}  verified ${row.verifiedRanges}`,
    );
  }
  console.log('Index construction time is reported separately above; it is not folded into per-query latency.');
  await semantic.close();
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
