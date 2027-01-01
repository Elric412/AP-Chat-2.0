import { describe, expect, it } from 'vitest';
import { ToolScheduler, ToolReadCoordinator, buildScopedToolCacheKey, type ScheduledToolTask } from '../tools/scheduler';
import { resolveToolLocks, lockKeysOverlap } from '../tools/concurrency';
import { toolContractFor } from '../tools/tool-contract';
import { getToolSpec } from '../tools/registry';

function createLatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, release: resolve };
}

describe('Tool Execution Engine X', () => {
  it('runs independent read-only calls concurrently', async () => {
    const scheduler = new ToolScheduler({ maxConcurrent: 8 });
    const gate = createLatch();
    const started: string[] = [];

    const tasks: Array<ScheduledToolTask<string>> = Array.from({ length: 4 }, (_, i) => ({
      id: `r${i}`,
      toolName: 'read_file',
      args: { path: `src/f${i}.ts` },
      sideEffect: 'none',
      parallelSafe: true,
      execute: async () => {
        started.push(`r${i}`);
        await gate.promise;
        return `ok-${i}`;
      },
    }));

    const run = scheduler.runBatch(tasks);
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toHaveLength(4);
    gate.release();
    const results = await run;
    expect(results.get('r0')).toBe('ok-0');
    expect(results.get('r3')).toBe('ok-3');
    expect(scheduler.metrics.peakConcurrent).toBe(4);
  });

  it('serializes writes to the same file while running writes to distinct files concurrently', async () => {
    const scheduler = new ToolScheduler({ maxConcurrent: 8 });
    let activeSame = 0;
    let peakSame = 0;
    let activeDistinct = 0;
    let peakDistinct = 0;

    const samePathTasks: Array<ScheduledToolTask<string>> = Array.from({ length: 3 }, (_, i) => ({
      id: `s${i}`,
      toolName: 'write_file',
      args: { path: 'src/shared.ts' },
      sideEffect: 'idempotent',
      execute: async () => {
        activeSame += 1;
        peakSame = Math.max(peakSame, activeSame);
        await new Promise((r) => setTimeout(r, 10));
        activeSame -= 1;
        return `s${i}`;
      },
    }));

    await scheduler.runBatch(samePathTasks);
    expect(peakSame).toBe(1);

    const distinctGate = createLatch();
    const distinctTasks: Array<ScheduledToolTask<string>> = ['a.ts', 'b.ts', 'c.ts'].map((p) => ({
      id: p,
      toolName: 'write_file',
      args: { path: p },
      sideEffect: 'idempotent',
      execute: async () => {
        activeDistinct += 1;
        peakDistinct = Math.max(peakDistinct, activeDistinct);
        await distinctGate.promise;
        activeDistinct -= 1;
        return p;
      },
    }));

    const run = scheduler.runBatch(distinctTasks);
    await new Promise((r) => setTimeout(r, 5));
    expect(peakDistinct).toBe(3);
    distinctGate.release();
    await run;
  });

  it('deduplicates identical in-flight reads and rebinds call IDs without duplicating work', async () => {
    const scheduler = new ToolScheduler({ maxConcurrent: 8, readCacheTtlMs: 5000 });
    let executions = 0;
    const key = buildScopedToolCacheKey('tenantA:conv1', 'read_file', { path: 'config.json' });

    const tasks: Array<ScheduledToolTask<{ callId: string; data: string }>> = Array.from({ length: 5 }, (_, i) => ({
      id: `c${i}`,
      toolName: 'read_file',
      args: { path: 'config.json' },
      sideEffect: 'none',
      parallelSafe: true,
      cacheKey: key,
      rebind: (value, taskId) => ({ ...value, callId: taskId }),
      execute: async () => {
        executions += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { callId: `c${i}`, data: 'v1' };
      },
    }));

    const results = await scheduler.runBatch(tasks);
    expect(executions).toBe(1);
    expect(scheduler.metrics.deduped).toBe(4);
    for (let i = 0; i < 5; i++) {
      expect(results.get(`c${i}`)).toEqual({ callId: `c${i}`, data: 'v1' });
    }
  });

  it('isolates cache scopes and invalidates cached reads after overlapping write', async () => {
    const coordinator = new ToolReadCoordinator(10_000);
    const scheduler = new ToolScheduler({ maxConcurrent: 4 }, coordinator);
    const keyA = buildScopedToolCacheKey('scopeA', 'read_file', { path: 'src/app.ts' });
    const keyB = buildScopedToolCacheKey('scopeB', 'read_file', { path: 'src/app.ts' });

    await scheduler.runBatch([
      { id: 'rA1', toolName: 'read_file', args: { path: 'src/app.ts' }, sideEffect: 'none', parallelSafe: true, cacheKey: keyA, execute: async () => 'A1' },
      { id: 'rB1', toolName: 'read_file', args: { path: 'src/app.ts' }, sideEffect: 'none', parallelSafe: true, cacheKey: keyB, execute: async () => 'B1' },
    ]);

    const r2 = await scheduler.runBatch([
      { id: 'rA2', toolName: 'read_file', args: { path: 'src/app.ts' }, sideEffect: 'none', parallelSafe: true, cacheKey: keyA, execute: async () => 'A2' },
    ]);
    expect(r2.get('rA2')).toBe('A1');
    expect(scheduler.metrics.cacheHits).toBe(1);

    await scheduler.runBatch([
      { id: 'w1', toolName: 'write_file', args: { path: 'src/app.ts' }, sideEffect: 'idempotent', execute: async () => 'wrote' },
    ]);

    const r3 = await scheduler.runBatch([
      { id: 'rA3', toolName: 'read_file', args: { path: 'src/app.ts' }, sideEffect: 'none', parallelSafe: true, cacheKey: keyA, execute: async () => 'A3' },
    ]);
    expect(r3.get('rA3')).toBe('A3');
  });

  it('enforces per-domain concurrency caps and stops starting pending work on abort', async () => {
    const scheduler = new ToolScheduler({ maxConcurrent: 10, perDomainLimits: { 'net:web': 2 } });
    let activeWeb = 0;
    let peakWeb = 0;

    const webTasks: Array<ScheduledToolTask<string>> = Array.from({ length: 6 }, (_, i) => ({
      id: `w${i}`,
      toolName: 'web_search',
      args: { query: `q${i}` },
      sideEffect: 'none',
      parallelSafe: true,
      execute: async () => {
        activeWeb += 1;
        peakWeb = Math.max(peakWeb, activeWeb);
        await new Promise((r) => setTimeout(r, 8));
        activeWeb -= 1;
        return `res-${i}`;
      },
    }));

    await scheduler.runBatch(webTasks);
    expect(peakWeb).toBe(2);

    const controller = new AbortController();
    let startedAfterAbort = 0;
    const cancelTasks: Array<ScheduledToolTask<string>> = Array.from({ length: 4 }, (_, i) => ({
      id: `k${i}`,
      toolName: 'write_file',
      args: { path: 'same.ts' },
      sideEffect: 'idempotent',
      execute: async () => {
        startedAfterAbort += 1;
        if (i === 0) controller.abort();
        await new Promise((r) => setTimeout(r, 5));
        return `k${i}`;
      },
    }));
    await scheduler.runBatch(cancelTasks, { signal: controller.signal });
    expect(startedAfterAbort).toBe(1);
    expect(scheduler.metrics.cancelled).toBeGreaterThanOrEqual(3);
  });

  it('replenishes immediately when a fast task completes alongside a slow straggler', async () => {
    const scheduler = new ToolScheduler({ maxConcurrent: 2 });
    const slowGate = createLatch();
    const order: string[] = [];

    const tasks: Array<ScheduledToolTask<string>> = [
      { id: 'slow', toolName: 'read_file', args: { path: 'slow.ts' }, sideEffect: 'none', parallelSafe: true, execute: async () => { order.push('start:slow'); await slowGate.promise; order.push('end:slow'); return 'slow'; } },
      { id: 'fast1', toolName: 'read_file', args: { path: 'f1.ts' }, sideEffect: 'none', parallelSafe: true, execute: async () => { order.push('start:fast1'); return 'f1'; } },
      { id: 'fast2', toolName: 'read_file', args: { path: 'f2.ts' }, sideEffect: 'none', parallelSafe: true, execute: async () => { order.push('start:fast2'); slowGate.release(); return 'f2'; } },
    ];

    await scheduler.runBatch(tasks);
    expect(order.indexOf('start:fast2')).toBeLessThan(order.indexOf('end:slow'));
  });

  it('detects directory/file lock overlaps and populates ToolContract concurrency', () => {
    expect(lockKeysOverlap('file:src/a', 'file:src/a/b.ts')).toBe(true);
    expect(lockKeysOverlap('fs:tree', 'file:src/a/b.ts')).toBe(true);
    expect(resolveToolLocks('write_file', { path: '/sandbox/src/x.ts' }).locks).toEqual([{ key: 'file:src/x.ts', mode: 'write' }]);
    const spec = getToolSpec('read_file');
    if (spec) {
      expect(toolContractFor(spec).execution.concurrency).toEqual({ mode: 'parallel' });
    }
    const writeSpec = getToolSpec('write_file');
    if (writeSpec) {
      expect(toolContractFor(writeSpec).execution.concurrency).toEqual({ mode: 'serialized', key: 'fs:file' });
    }
  });
});
