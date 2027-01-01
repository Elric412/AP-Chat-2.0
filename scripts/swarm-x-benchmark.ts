/**
 * Deterministic reproducible benchmark for Swarm X and Tool Execution Engine X.
 * Measures real harness overhead, scheduling latency, fan-out concurrency,
 * pool drain latency, artifact indexing, and tool batching vs access-aware scheduling.
 *
 * Usage:
 *   npx tsx scripts/swarm-x-benchmark.ts --mode=baseline
 *   npx tsx scripts/swarm-x-benchmark.ts --mode=after
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AgentPool } from '../src/swarm/agent-pool';
import { TaskGraph } from '../src/swarm/task-graph';
import { ArtifactStore } from '../src/swarm/artifacts/artifact-store';
import { PartitionOptimizer } from '../src/swarm/oqr/partition-optimizer';
import { ToolScheduler, buildScopedToolCacheKey, type ScheduledToolTask } from '../src/tools/scheduler';
import { newGraphId, newRunId, newTaskId, newAgentId } from '../src/types/swarm/ids';
import type { TaskNode } from '../src/types/swarm/task-graph';

interface BenchmarkCaseResult {
  name: string;
  category: 'swarm' | 'tool' | 'coordination';
  durationMs: number;
  p50Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  throughputPerSec?: number;
  maxConcurrent?: number;
  firstWorkerStartMs?: number;
  fullFanOutMs?: number;
  parentWaitMs?: number;
  stragglerRatio?: number;
  cacheHits?: number;
  dedupCount?: number;
  duplicateExecutions?: number;
  dispatchOverheadMs?: number;
  notes?: string;
}

interface BenchmarkReport {
  mode: string;
  timestamp: string;
  nodeVersion: string;
  cases: BenchmarkCaseResult[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function round(n: number): number {
  return Number(n.toFixed(3));
}

function makeTaskNode(runId: ReturnType<typeof newRunId>, title: string, deps: ReturnType<typeof newTaskId>[] = []): TaskNode {
  return {
    id: newTaskId(),
    runId,
    title,
    instruction: title,
    status: 'pending',
    depth: 0,
    dependsOn: deps,
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: 'Specialist',
    agentSystemPrompt: '',
    result: null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
  };
}

interface SimToolCall {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  parallelSafe: boolean;
  sideEffect: 'none' | 'idempotent' | 'non_idempotent';
  delayMs: number;
  sig: string;
}

async function runLegacyToolLoop(calls: SimToolCall[], parallelLimit: number): Promise<{
  durationMs: number;
  maxConcurrent: number;
  executions: number;
  dedupCount: number;
  latencies: number[];
}> {
  const start = performance.now();
  let active = 0;
  let peak = 0;
  let executions = 0;
  let dedupCount = 0;
  const latencies: number[] = [];
  const inTurnReadPromises = new Map<string, Promise<void>>();

  const execOne = async (call: SimToolCall): Promise<void> => {
    const t0 = performance.now();
    if (call.sideEffect === 'none' && call.parallelSafe) {
      const existing = inTurnReadPromises.get(call.sig);
      if (existing) {
        dedupCount += 1;
        await existing;
        latencies.push(performance.now() - t0);
        return;
      }
      const p = (async () => {
        executions += 1;
        active += 1;
        peak = Math.max(peak, active);
        await sleep(call.delayMs);
        active -= 1;
      })();
      inTurnReadPromises.set(call.sig, p);
      await p;
      latencies.push(performance.now() - t0);
      return;
    }
    executions += 1;
    active += 1;
    peak = Math.max(peak, active);
    await sleep(call.delayMs);
    active -= 1;
    latencies.push(performance.now() - t0);
  };

  let idx = 0;
  while (idx < calls.length) {
    const cur = calls[idx]!;
    if (!cur.parallelSafe) {
      await execOne(cur);
      idx += 1;
      continue;
    }
    const batch: SimToolCall[] = [];
    while (idx < calls.length && calls[idx]!.parallelSafe) {
      batch.push(calls[idx]!);
      idx += 1;
    }
    if (batch.length === 1) {
      await execOne(batch[0]!);
    } else {
      for (let off = 0; off < batch.length; off += parallelLimit) {
        await Promise.all(batch.slice(off, off + parallelLimit).map(execOne));
      }
    }
  }

  return {
    durationMs: round(performance.now() - start),
    maxConcurrent: peak,
    executions,
    dedupCount,
    latencies,
  };
}

async function benchSwarmPoolFanout(name: string, count: number, poolSize: number, delayMs: number): Promise<BenchmarkCaseResult> {
  const pool = new AgentPool(poolSize);
  const start = performance.now();
  let active = 0;
  let peak = 0;
  let firstStart = Infinity;
  let lastStart = 0;
  const latencies: number[] = [];

  await Promise.all(Array.from({ length: count }, async () => {
    const queuedAt = performance.now();
    await pool.submit(async () => {
      const startedAt = performance.now() - start;
      firstStart = Math.min(firstStart, startedAt);
      lastStart = Math.max(lastStart, startedAt);
      active += 1;
      peak = Math.max(peak, active);
      await sleep(delayMs);
      active -= 1;
    });
    latencies.push(performance.now() - queuedAt);
  }));

  const durationMs = performance.now() - start;
  return {
    name,
    category: 'swarm',
    durationMs: round(durationMs),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    throughputPerSec: round((count / Math.max(durationMs, 0.001)) * 1000),
    maxConcurrent: peak,
    firstWorkerStartMs: round(firstStart === Infinity ? 0 : firstStart),
    fullFanOutMs: round(lastStart),
    notes: `pool=${poolSize}, tasks=${count}, taskDelay=${delayMs}ms`,
  };
}

async function benchSwarmStraggler(): Promise<BenchmarkCaseResult> {
  const delays = [80, 10, 10, 10, 10, 10, 10, 10];
  const pool = new AgentPool(4);
  const start = performance.now();
  let active = 0;
  let peak = 0;
  const durations: number[] = [];

  await Promise.all(delays.map(async (d) => {
    await pool.submit(async () => {
      const t0 = performance.now();
      active += 1;
      peak = Math.max(peak, active);
      await sleep(d);
      active -= 1;
      durations.push(performance.now() - t0);
    });
  }));

  const durationMs = performance.now() - start;
  const minDur = Math.min(...durations);
  const maxDur = Math.max(...durations);
  return {
    name: 'swarm_straggler_pool4',
    category: 'swarm',
    durationMs: round(durationMs),
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    maxConcurrent: peak,
    stragglerRatio: round(maxDur / Math.max(minDur, 0.001)),
    notes: '1x80ms + 7x10ms across pool=4',
  };
}

async function benchParentSpawnBlocking(mode: string): Promise<BenchmarkCaseResult> {
  const pool = new AgentPool(6);
  const start = performance.now();
  let parentWaitMs = 0;
  let active = 0;
  let peak = 0;

  await pool.submitWithSlot(async (slot) => {
    active += 1;
    peak = Math.max(peak, active);
    if (mode === 'after') {
      // Async spawn: enqueue all 4 children immediately, do parent's 30ms work concurrently, then join.
      const children = Array.from({ length: 4 }, () =>
        pool.submit(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await sleep(25);
          active -= 1;
        }),
      );
      await sleep(30);
      const waitStart = performance.now();
      await slot.yieldWhile(() => Promise.all(children));
      parentWaitMs = performance.now() - waitStart;
    } else {
      const waitStart = performance.now();
      await slot.yieldWhile(async () => {
        await Promise.all(Array.from({ length: 4 }, async () => {
          await pool.submit(async () => {
            active += 1;
            peak = Math.max(peak, active);
            await sleep(25);
            active -= 1;
          });
        }));
      });
      parentWaitMs = performance.now() - waitStart;
      await sleep(30);
    }
    active -= 1;
  });

  return {
    name: 'swarm_parent_spawn_4_plus_work',
    category: 'swarm',
    durationMs: round(performance.now() - start),
    parentWaitMs: round(parentWaitMs),
    maxConcurrent: peak,
    notes: mode === 'after'
      ? 'async spawn/join (parent overlaps 30ms work with 4x25ms children)'
      : 'blocking yieldWhile spawn (parent waits 25ms before starting 30ms independent work)',
  };
}

async function benchPoolDrainLatency(): Promise<BenchmarkCaseResult> {
  const samples: number[] = [];
  for (let i = 0; i < 10; i++) {
    const pool = new AgentPool(4);
    const t0 = performance.now();
    void pool.submit(async () => {
      await sleep(1);
    });
    await pool.drain();
    samples.push(performance.now() - t0);
  }
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    name: 'swarm_pool_drain_latency',
    category: 'swarm',
    durationMs: round(avg),
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    notes: '10 runs of 1ms task + pool.drain() (baseline polls every 25ms)',
  };
}

async function benchPoolDispatchOverhead(): Promise<BenchmarkCaseResult> {
  const iterations = 1000;
  const pool = new AgentPool(8);
  const start = performance.now();
  await Promise.all(Array.from({ length: iterations }, () => pool.submit(async () => 1)));
  const durationMs = performance.now() - start;
  return {
    name: 'swarm_pool_dispatch_overhead_1k',
    category: 'swarm',
    durationMs: round(durationMs),
    dispatchOverheadMs: round(durationMs / iterations),
    throughputPerSec: round((iterations / Math.max(durationMs, 0.001)) * 1000),
    notes: '1000 zero-delay pool submissions',
  };
}

async function benchArtifactLookup(): Promise<BenchmarkCaseResult> {
  const store = new ArtifactStore();
  const runId = newRunId();
  const taskIds = Array.from({ length: 50 }, () => newTaskId());
  const agentId = newAgentId();
  for (let i = 0; i < 500; i++) {
    await store.store({
      id: `art-${i}`,
      runId,
      taskId: taskIds[i % taskIds.length]!,
      type: i % 3 === 0 ? 'analysis' : 'code',
      summary: `artifact-${i}`,
      content: `content-${i}`,
      creatorAgentId: agentId,
      timestamp: i,
      validationState: 'accepted',
    });
  }
  const start = performance.now();
  let totalFound = 0;
  for (let i = 0; i < 200; i++) {
    totalFound += store.listByTask(taskIds[i % taskIds.length]!).length;
    totalFound += store.listByType(runId, 'analysis').length;
    totalFound += store.listByRun(runId).length;
  }
  const durationMs = performance.now() - start;
  return {
    name: 'coord_artifact_lookup_600_queries',
    category: 'coordination',
    durationMs: round(durationMs),
    throughputPerSec: round((600 / Math.max(durationMs, 0.001)) * 1000),
    notes: `500 artifacts, 600 queries (totalFound=${totalFound})`,
  };
}

async function benchTaskGraphReady(): Promise<BenchmarkCaseResult> {
  const runId = newRunId();
  const graph = new TaskGraph(newGraphId(), runId);
  const roots = Array.from({ length: 32 }, (_, i) => makeTaskNode(runId, `root-${i}`));
  for (const r of roots) graph.addNode(r);
  const children = Array.from({ length: 64 }, (_, i) => makeTaskNode(runId, `child-${i}`, [roots[i % roots.length]!.id]));
  for (const c of children) graph.addNode(c);

  const start = performance.now();
  for (let i = 0; i < 200; i++) {
    graph.getReadyNodes();
  }
  const durationMs = performance.now() - start;
  return {
    name: 'swarm_task_graph_ready_200x96',
    category: 'swarm',
    durationMs: round(durationMs),
    throughputPerSec: round((200 / Math.max(durationMs, 0.001)) * 1000),
    notes: '200 calls to getReadyNodes() on 96-node DAG',
  };
}

function benchOqrIndependentPartition(): BenchmarkCaseResult {
  const optimizer = new PartitionOptimizer();
  const decision = optimizer.decide({
    regions: [
      { id: 'r1', title: 'Auth', summary: 'Auth module', files: ['src/auth.ts'], workScore: 7 },
      { id: 'r2', title: 'Billing', summary: 'Billing module', files: ['src/billing.ts'], workScore: 7 },
      { id: 'r3', title: 'Search', summary: 'Search module', files: ['src/search.ts'], workScore: 7 },
      { id: 'r4', title: 'UI', summary: 'UI module', files: ['src/ui.ts'], workScore: 7 },
    ],
    boundaries: [],
    summary: '4 completely independent regions',
  });
  return {
    name: 'swarm_oqr_independent_regions_decision',
    category: 'swarm',
    durationMs: 0,
    maxConcurrent: decision.kind === 'fork' ? decision.regions.length : 1,
    notes: `decision=${decision.kind} (${decision.reason})`,
  };
}

async function runToolSchedulerBench(
  calls: SimToolCall[],
  maxConcurrent: number,
): Promise<{
  durationMs: number;
  maxConcurrent: number;
  executions: number;
  dedupCount: number;
  latencies: number[];
}> {
  const scheduler = new ToolScheduler({ maxConcurrent, readCacheTtlMs: 30_000 });
  const start = performance.now();
  const latencies: number[] = [];
  const tasks: Array<ScheduledToolTask<void>> = calls.map((call) => ({
    id: call.id,
    toolName: call.toolName,
    args: call.args,
    parallelSafe: call.parallelSafe,
    sideEffect: call.sideEffect,
    cacheKey: call.sideEffect === 'none' ? buildScopedToolCacheKey('bench', call.toolName, call.args) : undefined,
    execute: async () => {
      const t0 = performance.now();
      await sleep(call.delayMs);
      latencies.push(performance.now() - t0);
    },
  }));
  await scheduler.runBatch(tasks);
  return {
    durationMs: round(performance.now() - start),
    maxConcurrent: scheduler.metrics.peakConcurrent,
    executions: scheduler.metrics.executed,
    dedupCount: scheduler.metrics.deduped + scheduler.metrics.cacheHits,
    latencies,
  };
}

async function benchToolSuites(mode: string): Promise<BenchmarkCaseResult[]> {
  const runBatch = mode === 'after'
    ? (calls: SimToolCall[]) => runToolSchedulerBench(calls, 16)
    : (calls: SimToolCall[]) => runLegacyToolLoop(calls, 4);
  const results: BenchmarkCaseResult[] = [];

  const reads32: SimToolCall[] = Array.from({ length: 32 }, (_, i) => ({
    id: `r-${i}`,
    toolName: 'read_file',
    args: { path: `src/file-${i}.ts` },
    parallelSafe: true,
    sideEffect: 'none',
    delayMs: 5,
    sig: `read_file:${i}`,
  }));
  const r32 = await runBatch(reads32);
  results.push({
    name: 'tool_32_independent_reads',
    category: 'tool',
    durationMs: r32.durationMs,
    p50Ms: percentile(r32.latencies, 50),
    p95Ms: percentile(r32.latencies, 95),
    p99Ms: percentile(r32.latencies, 99),
    throughputPerSec: round((32 / Math.max(r32.durationMs, 0.001)) * 1000),
    maxConcurrent: r32.maxConcurrent,
    notes: mode === 'after' ? 'ToolScheduler sliding-window limit=16' : 'parallelLimit=4 (legacy chunked Promise.all)',
  });

  const mixed: SimToolCall[] = [
    ...Array.from({ length: 3 }, (_, i) => ({ id: `mr1-${i}`, toolName: 'read_file', args: { path: `r1-${i}.ts` }, parallelSafe: true, sideEffect: 'none' as const, delayMs: 10, sig: `r1-${i}` })),
    { id: 'mw-a', toolName: 'write_file', args: { path: 'a.ts' }, parallelSafe: false, sideEffect: 'idempotent', delayMs: 10, sig: 'w-a' },
    ...Array.from({ length: 3 }, (_, i) => ({ id: `mr2-${i}`, toolName: 'read_file', args: { path: `r2-${i}.ts` }, parallelSafe: true, sideEffect: 'none' as const, delayMs: 10, sig: `r2-${i}` })),
    { id: 'mw-b', toolName: 'write_file', args: { path: 'b.ts' }, parallelSafe: false, sideEffect: 'idempotent', delayMs: 10, sig: 'w-b' },
    ...Array.from({ length: 3 }, (_, i) => ({ id: `mr3-${i}`, toolName: 'read_file', args: { path: `r3-${i}.ts` }, parallelSafe: true, sideEffect: 'none' as const, delayMs: 10, sig: `r3-${i}` })),
    { id: 'mw-c', toolName: 'write_file', args: { path: 'c.ts' }, parallelSafe: false, sideEffect: 'idempotent', delayMs: 10, sig: 'w-c' },
  ];
  const rmixed = await runBatch(mixed);
  results.push({
    name: 'tool_mixed_reads_independent_writes',
    category: 'tool',
    durationMs: rmixed.durationMs,
    maxConcurrent: rmixed.maxConcurrent,
    throughputPerSec: round((mixed.length / Math.max(rmixed.durationMs, 0.001)) * 1000),
    notes: '9 independent reads + 3 independent writes (10ms each)',
  });

  const straggler: SimToolCall[] = [
    { id: 's-0', toolName: 'read_file', args: { path: 'slow.ts' }, parallelSafe: true, sideEffect: 'none', delayMs: 60, sig: 'slow' },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `s-${i + 1}`,
      toolName: 'read_file',
      args: { path: `fast-${i}.ts` },
      parallelSafe: true,
      sideEffect: 'none' as const,
      delayMs: 5,
      sig: `fast-${i}`,
    })),
  ];
  const rstrag = await runBatch(straggler);
  results.push({
    name: 'tool_straggler_chunks_16',
    category: 'tool',
    durationMs: rstrag.durationMs,
    p50Ms: percentile(rstrag.latencies, 50),
    p95Ms: percentile(rstrag.latencies, 95),
    maxConcurrent: rstrag.maxConcurrent,
    notes: mode === 'after' ? '1x60ms + 15x5ms (sliding window replenishes immediately)' : '1x60ms + 15x5ms (legacy chunked Promise.all limit=4 stalls entire chunk)',
  });

  const dupReads: SimToolCall[] = Array.from({ length: 16 }, (_, i) => ({
    id: `d-${i}`,
    toolName: 'read_file',
    args: { path: 'config.json' },
    parallelSafe: true,
    sideEffect: 'none',
    delayMs: 10,
    sig: 'read_file:config.json',
  }));
  const rdup = await runBatch(dupReads);
  results.push({
    name: 'tool_16_duplicate_reads_single_agent',
    category: 'tool',
    durationMs: rdup.durationMs,
    dedupCount: rdup.dedupCount,
    duplicateExecutions: rdup.executions - 1,
    notes: `executions=${rdup.executions} (ideal=1)`,
  });

  const samePath: SimToolCall[] = Array.from({ length: 4 }, (_, i) => ({
    id: `sp-${i}`,
    toolName: 'write_file',
    args: { path: 'shared.ts', content: `v${i}` },
    parallelSafe: false,
    sideEffect: 'idempotent',
    delayMs: 10,
    sig: `write:shared:${i}`,
  }));
  const rsp = await runBatch(samePath);
  results.push({
    name: 'tool_4_same_path_writes_serialized',
    category: 'tool',
    durationMs: rsp.durationMs,
    maxConcurrent: rsp.maxConcurrent,
    notes: 'must have maxConcurrent=1 for safety',
  });

  return results;
}

async function run(): Promise<void> {
  const modeArg = process.argv.find((a) => a.startsWith('--mode='));
  const mode = modeArg ? modeArg.slice('--mode='.length) : 'baseline';

  const cases: BenchmarkCaseResult[] = [
    await benchSwarmPoolFanout('swarm_4_independent_pool4', 4, 4, 20),
    await benchSwarmPoolFanout('swarm_8_independent_pool3', 8, 3, 20),
    await benchSwarmPoolFanout('swarm_8_independent_pool8', 8, 8, 20),
    await benchSwarmPoolFanout('swarm_16_independent_pool3', 16, 3, 15),
    await benchSwarmPoolFanout('swarm_16_independent_pool8', 16, 8, 15),
    await benchSwarmStraggler(),
    await benchParentSpawnBlocking(mode),
    await benchPoolDrainLatency(),
    await benchPoolDispatchOverhead(),
    await benchTaskGraphReady(),
    await benchArtifactLookup(),
    benchOqrIndependentPartition(),
    ...(await benchToolSuites(mode)),
  ];

  const report: BenchmarkReport = {
    mode,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    cases,
  };

  const outDir = path.resolve(process.cwd(), 'bench');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `swarm-x-${mode}.json`);
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`\n=== Swarm X + Tool Execution Benchmark (${mode}) ===`);
  for (const c of cases) {
    const extras = [
      c.maxConcurrent !== undefined ? `maxC=${c.maxConcurrent}` : null,
      c.firstWorkerStartMs !== undefined ? `1st=${c.firstWorkerStartMs}ms` : null,
      c.fullFanOutMs !== undefined ? `fan=${c.fullFanOutMs}ms` : null,
      c.parentWaitMs !== undefined ? `pWait=${c.parentWaitMs}ms` : null,
      c.stragglerRatio !== undefined ? `strag=${c.stragglerRatio}x` : null,
      c.dedupCount !== undefined ? `dedup=${c.dedupCount}` : null,
      c.dispatchOverheadMs !== undefined ? `oh=${c.dispatchOverheadMs}ms/op` : null,
    ].filter(Boolean).join(' ');
    console.log(`  ${c.name.padEnd(40)} ${String(c.durationMs).padStart(8)}ms  ${extras}`);
  }
  console.log(`Saved: ${outPath}\n`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
