// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask } from '../execution/compiler';
import { forkRun, reconstructRun, renderTimeline, simulateRun } from '../execution/replay';

const NOW = 1_700_000_000_000;
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-replay-'));
  cleanup.push(dir);
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const kernel = new ExecutionKernel({
    store,
    tools: new ToolRegistry(),
    verifiers: new VerifierRegistry(),
    dataDir: dir,
    now: () => NOW,
  });
  return { dir, store, kernel };
}

function plan(kernel: ExecutionKernel, deliverables = [
  { path: 'reports/a.json', content: '{"name":"Alpha","qty":1}', criterion: 'json_keys: name' },
  { path: 'reports/b.md', content: '# Beta\n', criterion: 'contains: Beta' },
]) {
  return compileTask({
    userId: 'user_replay',
    request: { request: 'Write the replay fixtures.', deliverables },
    tools: kernel.tools.descriptors(),
    now: NOW,
  });
}

describe('replay and observability', () => {
  it('reconstructs a run with a causal timeline and trace spans', async () => {
    const { store, kernel } = harness();
    const compiled = plan(kernel);
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    const reconstruction = reconstructRun(store, created.runId)!;
    expect(reconstruction.compatibility.status).toBe('compatible');
    expect(reconstruction.timeline.length).toBeGreaterThan(6);
    expect(reconstruction.attempts).toHaveLength(2);
    const dispatched = reconstruction.timeline.filter((entry) => entry.kind === 'attempt_dispatched');
    expect(dispatched).toHaveLength(2);
    const caused = reconstruction.timeline.filter((entry) => entry.parentRunSeq !== null);
    expect(caused.length).toBeGreaterThan(0);
    expect(reconstruction.spans.filter((span) => span.kind === 'tool')).toHaveLength(2);
    expect(renderTimeline(reconstruction)).toContain('attempt_dispatched');
    store.close();
  });

  it('simulates from recorded results without executing a single tool', async () => {
    const { store, kernel } = harness();
    const compiled = plan(kernel);
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    const attemptsBefore = store.listAttempts(created.runId).length;
    const simulation = simulateRun(store, created.runId, { verifiers: new VerifierRegistry(), now: NOW })!;
    expect(simulation.executedToolCalls).toBe(0);
    expect(simulation.verdict).toBe('VERIFIED');
    expect(simulation.missing).toEqual([]);
    expect(simulation.nodes.filter((node) => node.source === 'recorded')).toHaveLength(2);
    expect(store.listAttempts(created.runId).length).toBe(attemptsBefore);
    store.close();
  });

  it('stops simulation with an explicit gap instead of executing missing work', async () => {
    const { store, kernel } = harness();
    const compiled = plan(kernel);
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    // No pump: nothing has executed.
    const simulation = simulateRun(store, created.runId, { verifiers: new VerifierRegistry(), now: NOW })!;
    expect(simulation.verdict).toBe('UNVERIFIED');
    expect(simulation.missing).toHaveLength(2);
    expect(simulation.executedToolCalls).toBe(0);
    expect(store.listAttempts(created.runId)).toHaveLength(0);
    store.close();
  });

  it('forks a run without mutating the original history', async () => {
    const { store, kernel } = harness();
    const compiled = plan(kernel);
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    const before = kernel.snapshot(created.runId)!;
    const originalJournal = store.listJournal(created.runId).length;
    const originalAttempts = before.attempts.map((attempt) => attempt.id);
    const originalVersion = before.run.version;

    const fork = forkRun(store, kernel, created.runId, 'what if the report were regenerated?');
    await kernel.pump('worker-b');

    const afterOriginal = kernel.snapshot(created.runId)!;
    expect(afterOriginal.run.version).toBe(originalVersion);
    expect(afterOriginal.run.status).toBe('SUCCEEDED');
    expect(store.listJournal(created.runId)).toHaveLength(originalJournal);
    expect(afterOriginal.attempts.map((attempt) => attempt.id)).toEqual(originalAttempts);

    const forked = kernel.snapshot(fork.runId)!;
    expect(forked.run.status).toBe('SUCCEEDED');
    expect(forked.run.parentRunId).toBeNull();
    expect(forked.attempts.length).toBe(2);
    expect(forked.attempts.every((attempt) => !originalAttempts.includes(attempt.id))).toBe(true);
    expect(forked.run.intent.supersedes).toBe(before.run.intent.id);
    store.close();
  });

  it('reports incompatible history instead of silently reinterpreting it', async () => {
    const { store, kernel } = harness();
    const compiled = plan(kernel);
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const weird = structuredClone(compiled);
    weird.graph!.nodes[0] = { ...weird.graph!.nodes[0], kind: 'future_kind' as never };
    const created = kernel.createRun(weird);
    const reconstruction = reconstructRun(store, created.runId)!;
    expect(reconstruction.compatibility.status).toBe('incompatible');
    expect(reconstruction.compatibility.reasons.join(' ')).toContain('future_kind');
    const simulation = simulateRun(store, created.runId, { now: NOW })!;
    expect(simulation.compatible).toBe(false);
    expect(simulation.verdict).toBe('INCONCLUSIVE');
    store.close();
  });
});
