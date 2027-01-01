// @vitest-environment jsdom
/**
 * Vertical slice: compile → durable run → bounded worker → authorized dispatch
 * → artifact + evidence commit → verification → verified completion.
 *
 * These tests use the real SQLite store, the real tools and the real kernel.
 * Nothing about execution or verification is mocked.
 */

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask, type CompileResult } from '../execution/compiler';
import type { ExecutionRequestInput } from '../execution/types';

const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeHarness(options: { now?: () => number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-kernel-'));
  cleanup.push(dir);
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const tools = new ToolRegistry();
  const kernel = new ExecutionKernel({
    store,
    tools,
    verifiers: new VerifierRegistry(),
    dataDir: dir,
    hostId: 'test-host',
    now: options.now,
    approvalTtlMs: 60 * 60_000,
  });
  return { dir, store, kernel, tools };
}

const REPORT_REQUEST: ExecutionRequestInput = {
  request:
    'Create a small inventory report: write alpha.json and beta.json under reports/, then write summary.md that lists both products.',
  deliverables: [
    { path: 'reports/alpha.json', content: JSON.stringify({ name: 'Alpha', qty: 3 }), criterion: 'json_keys: name, qty' },
    { path: 'reports/beta.json', content: JSON.stringify({ name: 'Beta', qty: 5 }), criterion: 'json_keys: name, qty' },
    {
      path: 'reports/summary.md',
      content: '# Inventory\n\n{{source:reports/alpha.json}}\n{{source:reports/beta.json}}\n',
      criterion: 'contains: Alpha, Beta',
    },
  ],
};

function compile(request: ExecutionRequestInput, tools: ToolRegistry): CompileResult {
  return compileTask({
    userId: 'user_test',
    request,
    tools: tools.descriptors(),
    now: 1_700_000_000_000,
  });
}

describe('execution kernel — vertical slice', () => {
  it('compiles, executes and verifies a multi-artifact task end to end', async () => {
    const { store, kernel, tools } = makeHarness();
    const compiled = compile(REPORT_REQUEST, tools);
    expect(compiled.status).toBe('compiled');
    expect(compiled.intent.originalRequest).toBe(REPORT_REQUEST.request);
    expect(compiled.intent.acceptanceCriteria.length).toBeGreaterThanOrEqual(5);
    expect(compiled.graph?.nodes.some((node) => node.kind === 'verification')).toBe(true);

    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a', { maxSteps: 50 });
    const snapshot = kernel.snapshot(created.runId);
    expect(snapshot).not.toBeNull();

    expect(snapshot!.run.status).toBe('SUCCEEDED');
    expect(snapshot!.run.verdict).toBe('VERIFIED');
    expect(snapshot!.artifacts.map((artifact) => artifact.path).sort()).toEqual([
      'reports/alpha.json',
      'reports/beta.json',
      'reports/summary.md',
    ]);
    for (const artifact of snapshot!.artifacts) {
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(artifact.bytes).toBeGreaterThan(0);
    }
    const summary = kernel.readRunArtifact(created.runId, 'reports/summary.md');
    expect(summary).toContain('Alpha');
    expect(summary).toContain('Beta');

    // Evidence supports every mandatory criterion.
    for (const criterion of compiled.intent.acceptanceCriteria.filter((item) => item.mandatory)) {
      const rows = snapshot!.evidence.filter((row) => row.criterionId === criterion.id);
      expect(rows.length, `no evidence for ${criterion.id}`).toBeGreaterThan(0);
    }

    // The journal explains the run and every attempt is dispatched once.
    const kinds = snapshot!.journal.map((entry) => entry.kind);
    expect(kinds).toContain('run_created');
    expect(kinds).toContain('plan_revision');
    expect(kinds).toContain('attempt_prepared');
    expect(kinds).toContain('attempt_dispatched');
    expect(kinds).toContain('attempt_result');
    expect(kinds).toContain('verdict');
    expect(snapshot!.journal.filter((entry) => entry.kind === 'attempt_dispatched')).toHaveLength(3);
    expect(snapshot!.journal.some((entry) => entry.kind === 'verdict' && entry.payload.verdict === 'VERIFIED')).toBe(true);

    // Trace spans carry causal links from attempts.
    const toolSpans = snapshot!.spans.filter((span) => span.kind === 'tool');
    expect(toolSpans).toHaveLength(3);
    expect(toolSpans.every((span) => span.attemptId !== null && span.endTs !== null)).toBe(true);

    // Completed work is not repeated.
    const attemptsBefore = snapshot!.attempts.length;
    await kernel.pump('worker-a', { maxSteps: 10 });
    expect(kernel.snapshot(created.runId)!.attempts).toHaveLength(attemptsBefore);

    // Durability: the rows are really in SQLite, not just in memory.
    expect(store.integrityCheck().ok).toBe(true);
    expect(store.listJournal(created.runId).length).toBe(snapshot!.journal.length);
  });

  it('separates execution success from semantic verification', async () => {
    const { kernel, tools } = makeHarness();
    const compiled = compile(
      {
        request: 'Write a JSON inventory file under reports/.',
        deliverables: [
          { path: 'reports/broken.json', content: 'not-json-at-all', criterion: 'json_keys: name' },
        ],
      },
      tools,
    );
    expect(compiled.status).toBe('compiled');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');

    const snapshot = kernel.snapshot(created.runId)!;
    // The tool executed and its artifact was committed…
    expect(snapshot.attempts[0].status).toBe('CLOSED');
    expect(snapshot.artifacts.map((artifact) => artifact.path)).toContain('reports/broken.json');
    // …but the deliverable does not satisfy its criterion.
    const failedEvidence = snapshot.evidence.filter((row) => row.result === 'fail');
    expect(failedEvidence.length).toBeGreaterThan(0);
    expect(snapshot.run.verdict).toBe('FAILED');
    expect(snapshot.run.status).toBe('FAILED');
    expect(snapshot.run.verdictReport).not.toBeNull();
  });

  it('blocks a dispatched effect until an exact-action approval is consumed', async () => {
    const { kernel, tools } = makeHarness();
    const compiled = compile(
      {
        request: 'Write a single approved report.',
        deliverables: [{ path: 'reports/approved.md', content: '# Approved\n', criterion: 'contains: Approved' }],
        approvalsRequired: true,
        riskClass: 'high',
      },
      tools,
    );
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');

    let snapshot = kernel.snapshot(created.runId)!;
    expect(snapshot.run.status).toBe('WAITING');
    expect(snapshot.approvals).toHaveLength(1);
    expect(snapshot.attempts[0].status).toBe('PREPARED');
    expect(snapshot.journal.some((entry) => entry.kind === 'approval_requested')).toBe(true);

    const approval = snapshot.approvals[0];
    const result = kernel.approve(created.runId, approval.id, 'user_test', 'approved');
    expect(result.ok).toBe(true);
    await kernel.pump('worker-a');

    snapshot = kernel.snapshot(created.runId)!;
    expect(snapshot.run.status).toBe('SUCCEEDED');
    expect(snapshot.run.verdict).toBe('VERIFIED');
    expect(snapshot.approvals[0].consumedAt).not.toBeNull();

    // Reuse is refused; the approval is single-use.
    const reuse = kernel.approve(created.runId, approval.id, 'user_test', 'approved');
    expect(reuse.ok).toBe(false);
    expect(reuse.reason).toMatch(/already resolved/);
  });

  it('fails closed when an approval is denied', async () => {
    const { kernel, tools } = makeHarness();
    const compiled = compile(
      {
        request: 'Write a report that will be denied.',
        deliverables: [{ path: 'reports/denied.md', content: '# Denied\n' }],
        approvalsRequired: true,
        riskClass: 'high',
      },
      tools,
    );
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    const approval = kernel.snapshot(created.runId)!.approvals[0];
    expect(kernel.approve(created.runId, approval.id, 'user_test', 'denied').ok).toBe(true);
    await kernel.pump('worker-a');
    const snapshot = kernel.snapshot(created.runId)!;
    expect(snapshot.run.status).toBe('FAILED');
    expect(snapshot.attempts[0].status).toBe('ABORTED');
    expect(snapshot.artifacts).toHaveLength(0);
  });

  it('runs independent nodes concurrently without duplicate dispatches', async () => {
    const { kernel, tools } = makeHarness();
    const compiled = compile(
      {
        request: 'Write four independent files.',
        deliverables: [
          { path: 'reports/one.md', content: 'one' },
          { path: 'reports/two.md', content: 'two' },
          { path: 'reports/three.md', content: 'three' },
          { path: 'reports/four.md', content: 'four' },
        ],
      },
      tools,
    );
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a', { maxConcurrent: 2, maxSteps: 100 });
    const snapshot = kernel.snapshot(created.runId)!;
    expect(snapshot.run.status).toBe('SUCCEEDED');
    const dispatches = snapshot.journal.filter((entry) => entry.kind === 'attempt_dispatched');
    expect(dispatches).toHaveLength(4);
    expect(new Set(dispatches.map((entry) => entry.payload.attemptId)).size).toBe(4);
    const workers = new Set(snapshot.attempts.map((attempt) => attempt.workerId));
    expect(workers.size).toBeGreaterThanOrEqual(1);
  });

  it('supports pause, resume and cancellation with durable state', async () => {
    const { kernel, tools } = makeHarness();
    const compiled = compile(
      {
        request: 'Write two reports.',
        deliverables: [
          { path: 'reports/a.md', content: 'a' },
          { path: 'reports/b.md', content: 'b' },
        ],
      },
      tools,
    );
    const created = kernel.createRun(compiled);
    expect(kernel.pause(created.runId)).toBe(true);
    expect(kernel.snapshot(created.runId)!.run.status).toBe('SUSPENDED');
    await kernel.pump('worker-a');
    expect(kernel.snapshot(created.runId)!.attempts).toHaveLength(0);
    expect(kernel.resume(created.runId)).toBe(true);
    await kernel.pump('worker-a');
    expect(kernel.snapshot(created.runId)!.run.status).toBe('SUCCEEDED');

    const second = compile(
      {
        request: 'Write one report to cancel.',
        deliverables: [{ path: 'reports/cancel.md', content: 'x' }],
      },
      tools,
    );
    const cancelled = kernel.createRun(second);
    expect(kernel.cancel(cancelled.runId, 'user_test')).toBe(true);
    const snapshot = kernel.snapshot(cancelled.runId)!;
    expect(snapshot.run.status).toBe('CANCELLED');
    expect(snapshot.graph.nodes.every((node) => ['CANCELLED', 'SUCCEEDED'].includes(snapshot.nodeStates[node.id]))).toBe(true);
  });
});
