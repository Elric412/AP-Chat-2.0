/**
 * Execution-kernel reliability and latency benchmark.
 *
 * Measures the harness, not the model: durable commit latency under the
 * authoritative SQLite configuration, run completion with bounded concurrency,
 * duplicate dispatch detection, false completion, and how scheduling cost grows
 * with graph size (store round trips per node).
 *
 * Usage: npm run bench:execution
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../src/execution/store';
import { ExecutionKernel } from '../src/execution/kernel';
import { ToolRegistry } from '../src/execution/tools';
import { VerifierRegistry } from '../src/execution/verification';
import { compileTask } from '../src/execution/compiler';

const TRIALS = Number(process.env.BENCH_TRIALS ?? 8);
const COMMIT_SAMPLES = Number(process.env.BENCH_COMMITS ?? 200);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-benchmark-'));

interface TrialResult {
  ms: number;
  status: string;
  verdict: string | null;
  attempts: number;
  duplicateDispatches: number;
  artifacts: number;
}

function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[index].toFixed(2));
}

function makeKernel(name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const kernel = new ExecutionKernel({
    store,
    tools: new ToolRegistry(),
    verifiers: new VerifierRegistry(),
    dataDir: dir,
  });
  return { dir, store, kernel };
}

/**
 * Count store round trips. Scheduling passes used to issue one full node-state
 * read per node and one attempt query per node, so the count grew
 * quadratically with graph size; this makes that regressions visible.
 */
function countStoreCalls(store: ExecutionStore): { reset: () => void; count: () => number } {
  let calls = 0;
  const proto = Object.getPrototypeOf(store) as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (!descriptor || typeof descriptor.value !== 'function' || name === 'constructor') continue;
    const original = descriptor.value as (...args: unknown[]) => unknown;
    (store as Record<string, unknown>)[name] = function wrapped(this: unknown, ...args: unknown[]) {
      calls += 1;
      return original.apply(this, args);
    };
  }
  return { reset: () => { calls = 0; }, count: () => calls };
}

function compileReport(kernel: ExecutionKernel, index: number) {
  return compileTask({
    userId: 'benchmark',
    request: {
      request: `Write ${index} inventory reports.`,
      deliverables: [0, 1, 2].map((item) => ({
        path: `reports/report-${index}-${item}.md`,
        content: `# Report ${index}/${item}\n\nrow,value\nitem,${item}\n`,
        criterion: 'contains: row,value',
      })),
    },
    tools: kernel.tools.descriptors(),
  });
}

async function runTrial(name: string, index: number, concurrency: number): Promise<TrialResult> {
  const { store, kernel } = makeKernel(`${name}-${index}`);
  const compiled = compileReport(kernel, index);
  if (compiled.status !== 'compiled') throw new Error('benchmark fixture failed to compile');
  const created = kernel.createRun(compiled);
  const started = performance.now();
  await kernel.pump('benchmark', { maxConcurrent: concurrency, maxSteps: 200 });
  const elapsed = performance.now() - started;
  const snapshot = kernel.snapshot(created.runId)!;
  const dispatched = snapshot.journal.filter((entry) => entry.kind === 'attempt_dispatched');
  const perAttempt = new Map<string, number>();
  for (const entry of dispatched) {
    const attemptId = String(entry.payload.attemptId);
    perAttempt.set(attemptId, (perAttempt.get(attemptId) ?? 0) + 1);
  }
  const duplicateDispatches = [...perAttempt.values()].filter((count) => count > 1).length;
  store.close();
  return {
    ms: Number(elapsed.toFixed(2)),
    status: snapshot.run.status,
    verdict: snapshot.run.verdict,
    attempts: snapshot.attempts.length,
    duplicateDispatches,
    artifacts: snapshot.artifacts.length,
  };
}

async function measureCommitLatency(): Promise<{
  p50: number;
  p95: number;
  max: number;
  durability: { journalMode: string; synchronous: string; walAutocheckpoint: number };
}> {
  const { store, kernel } = makeKernel('commits');
  const compiled = compileReport(kernel, 999);
  if (compiled.status !== 'compiled') throw new Error('benchmark fixture failed to compile');
  const created = kernel.createRun(compiled);
  const samples: number[] = [];
  for (let index = 0; index < COMMIT_SAMPLES; index += 1) {
    const started = performance.now();
    store.recordUsage(created.runId, { toolCalls: 1 });
    samples.push(performance.now() - started);
  }
  const durability = store.durability();
  store.close();
  return {
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: Number(Math.max(...samples).toFixed(2)),
    durability,
  };
}

async function runScale(nodes: number, concurrency: number) {
  const { store, kernel } = makeKernel(`scale-${nodes}`);
  const counter = countStoreCalls(store);
  const compiled = compileTask({
    userId: 'benchmark',
    request: {
      request: `Write ${nodes} inventory reports.`,
      deliverables: Array.from({ length: nodes }, (_, item) => ({
        path: `reports/report-${item}.md`,
        content: `# Report ${item}\n\nrow,value\nitem,${item}\n`,
        criterion: 'contains: row,value',
      })),
    },
    tools: kernel.tools.descriptors(),
    budget: { maxRetries: 500, maxToolCalls: 500, maxNodes: 200 },
  });
  if (compiled.status !== 'compiled') throw new Error('scale fixture failed to compile');
  const created = kernel.createRun(compiled);
  counter.reset();
  const started = performance.now();
  await kernel.pump('benchmark', { maxConcurrent: concurrency, maxSteps: 10_000 });
  const elapsed = performance.now() - started;
  const snapshot = kernel.snapshot(created.runId)!;
  store.close();
  return {
    nodes,
    ms: Number(elapsed.toFixed(2)),
    storeCalls: counter.count(),
    verified: snapshot.run.status === 'SUCCEEDED' && snapshot.run.verdict === 'VERIFIED',
  };
}

const commit = await measureCommitLatency();
const single = [];
const concurrent = [];
for (let index = 0; index < TRIALS; index += 1) {
  single.push(await runTrial('single', index, 1));
  concurrent.push(await runTrial('concurrent', index, 3));
}

const summarize = (label: string, trials: TrialResult[]) => {
  const ms = trials.map((trial) => trial.ms);
  const correct = trials.filter(
    (trial) => trial.status === 'SUCCEEDED' && trial.verdict === 'VERIFIED' && trial.duplicateDispatches === 0,
  ).length;
  return {
    label,
    trials: trials.length,
    correct,
    falseCompletion: trials.filter((trial) => trial.verdict === 'VERIFIED' && trial.status !== 'SUCCEEDED').length,
    duplicateDispatches: trials.reduce((total, trial) => total + trial.duplicateDispatches, 0),
    latencyMs: { p50: percentile(ms, 50), p95: percentile(ms, 95), max: Math.max(...ms) },
    attemptsPerTrial: trials[0]?.attempts ?? 0,
    artifactsPerTrial: trials[0]?.artifacts ?? 0,
  };
};

const scale = [];
for (const nodes of [3, 16, 32]) scale.push(await runScale(nodes, 3));

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  authoritativeCommit: commit,
  concurrency: { single: summarize('maxConcurrent=1', single), bounded: summarize('maxConcurrent=3', concurrent) },
  scale,
  thresholds: {
    correctness: 'every trial SUCCEEDED + VERIFIED',
    duplicateDispatches: 0,
    falseCompletion: 0,
  },
};

console.log(JSON.stringify(report, null, 2));
fs.rmSync(root, { recursive: true, force: true });

const failures: string[] = [];
for (const scenario of [report.concurrency.single, report.concurrency.bounded]) {
  if (scenario.correct !== scenario.trials) failures.push(`${scenario.label}: ${scenario.trials - scenario.correct} incorrect runs`);
  if (scenario.duplicateDispatches !== 0) failures.push(`${scenario.label}: duplicate dispatches`);
}
for (const trial of scale) {
  if (!trial.verified) failures.push(`scale/${trial.nodes}: run was not SUCCEEDED + VERIFIED`);
}
// A 32-node plan is scheduled in a handful of passes; needing more than this
// many store round trips means per-node table scans came back.
const scaleCalls32 = scale.find((trial) => trial.nodes === 32)?.storeCalls ?? 0;
if (scaleCalls32 > 4500) {
  failures.push(`scale/32: ${scaleCalls32} store calls (budget 4500)`);
}
if (failures.length > 0) {
  console.error(`BENCHMARK FAILED: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('BENCHMARK OK');
