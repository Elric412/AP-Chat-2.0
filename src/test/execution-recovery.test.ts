// @vitest-environment jsdom
/**
 * Crash recovery, reconciliation and fencing.
 *
 * The recurring rule under test: a dispatched effect is never assumed failed,
 * an unknown outcome is never blindly repeated, and a stale worker can never
 * overwrite newer committed state.
 */

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uuidv7 } from '../lib/uuid';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry, FS_WRITE } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask, type CompileResult } from '../execution/compiler';
import { computeFingerprints, computeGraphHash } from '../execution/graph';
import { deriveVerificationPlan } from '../execution/verification-plan';
import type {
  AcceptanceCriterion,
  AttemptRecord,
  ExecutionGraph,
  ExecutableTool,
  GraphNode,
  IntentContract,
  PermissionEnvelope,
  PlanRevision,
  RiskClass,
  TaskSpec,
} from '../execution/types';

const NOW = 1_700_000_000_000;
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface TicketOptions {
  crashAfterEffect: boolean;
  reconcile: boolean;
}

function ticketTool(options: TicketOptions): ExecutableTool {
  const effect = {
    kind: 'non_idempotent_write' as const,
    nativeIdempotencyKey: false,
    canQueryStatus: options.reconcile,
    canPartiallySucceed: false,
    compensationAvailable: true,
    safeToRetry: options.reconcile ? ('after_reconcile' as const) : ('never' as const),
    timeoutMeaning: 'unknown' as const,
  };
  return {
    descriptor: {
      id: 'external.ticket.test',
      version: '1.0.0',
      description: 'Simulated external ticket service with optional status queries.',
      effect,
      risk: 'high',
      resources: ['.external'],
      inputSchema: { requiredKeys: ['title'] },
      limits: { timeoutMs: 5_000, maxArtifactBytes: 1024, maxOutputChars: 1_000 },
      alwaysRequiresApproval: true,
    },
    async execute(input, ctx) {
      const serviceDir = path.join(ctx.workspaceDir, '.external');
      fs.mkdirSync(serviceDir, { recursive: true });
      const ledger = path.join(serviceDir, 'ops.jsonl');
      const fd = fs.openSync(ledger, 'a');
      try {
        fs.writeSync(fd, `${JSON.stringify({ opId: ctx.logicalActionId, title: String(input.title) })}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (options.crashAfterEffect) {
        throw new Error('simulated process death after the external effect');
      }
      return { ok: true, output: { ok: true, externalRef: `ticket:${ctx.logicalActionId}` }, externalRef: `ticket:${ctx.logicalActionId}` };
    },
    async reconcile(logicalActionId, _input, ctx) {
      if (!options.reconcile) return { state: 'unknown' };
      const ledger = path.join(ctx.workspaceDir, '.external', 'ops.jsonl');
      if (!fs.existsSync(ledger)) return { state: 'failed' };
      const found = fs
        .readFileSync(ledger, 'utf8')
        .split('\n')
        .filter(Boolean)
        .some((line) => (JSON.parse(line) as { opId?: string }).opId === logicalActionId);
      return found
        ? { state: 'succeeded', output: { ok: true, externalRef: `ticket:${logicalActionId}` }, externalRef: `ticket:${logicalActionId}` }
        : { state: 'failed' };
    },
  };
}

function singleNodePlan(tool: ExecutableTool, options: { requiresApproval?: boolean } = {}): CompileResult {
  const criterion: AcceptanceCriterion = {
    id: 'crit_external',
    requirementId: 'req_1',
    description: 'the external operation executed successfully',
    criterionClass: 'deterministic',
    mandatory: true,
    check: { type: 'evidence_recorded', source: 'execution_result' },
  };
  const intent: IntentContract = {
    id: `intent_${uuidv7()}`,
    version: 1,
    createdAt: NOW,
    userId: 'user_recovery',
    originalRequest: 'Create one external ticket.',
    normalizedObjective: 'Create one external ticket.',
    requirements: [
      {
        id: 'req_1',
        text: 'Create one external ticket.',
        kind: 'requirement',
        provenance: { source: 'user_explicit', confidence: 1 },
        mandatory: true,
      },
    ],
    assumptions: [],
    ambiguities: [],
    deliverables: [{ id: 'deliverable_1', kind: 'external_action', description: 'a ticket' }],
    acceptanceCriteria: [criterion],
    riskClass: 'high' as RiskClass,
    verificationRequirement: 'independent',
  };
  const permissions: PermissionEnvelope = {
    maxEffect: tool.descriptor.effect.kind,
    tools: [tool.descriptor.id],
    resources: ['.', '.external'],
    allowDelegation: false,
    maxChildAgents: 0,
  };
  const spec: TaskSpec = {
    id: `spec_${uuidv7()}`,
    intentId: intent.id,
    originalRequest: intent.originalRequest,
    requiredCapabilities: [],
    permissions,
    budget: {
      maxToolCalls: 6,
      maxRetries: 2,
      maxWallClockMs: 60_000,
      maxArtifactBytes: 1024 * 1024,
      maxNodes: 6,
    },
    riskClass: 'high',
    verificationStrategy: 'independent_review',
    completionPolicy: { minimumEvidence: 'deterministic', allowPartial: true },
    createdAt: NOW,
  };
  const node: GraphNode = {
    id: 'node_ticket',
    kind: 'tool',
    title: 'Create one external ticket',
    dependencies: [],
    tool: tool.descriptor.id,
    toolVersion: tool.descriptor.version,
    input: { title: 'inventory report' },
    acceptance: [criterion.id],
    policy: {
      timeoutMs: 5_000,
      maxAttempts: 1,
      retryOn: [],
      limits: tool.descriptor.limits,
      concurrencyKey: 'external:ticket',
    },
    effect: tool.descriptor.effect,
    risk: 'high',
    requiresApproval: options.requiresApproval ?? true,
    verification: { required: true, verifierIds: ['execution.result_ok'] },
  };
  const graph: ExecutionGraph = {
    id: `graph_${uuidv7()}`,
    runId: `run_${uuidv7()}`,
    revision: 1,
    createdAt: NOW,
    nodes: [node],
    graphHash: computeGraphHash({ nodes: [node] }),
    nodeFingerprints: {},
  };
  graph.nodeFingerprints = computeFingerprints(graph, [criterion]);
  const revision: PlanRevision = {
    id: `rev_${uuidv7()}`,
    runId: graph.runId,
    revision: 1,
    previousRevision: null,
    reason: 'recovery fixture',
    changedNodes: [{ nodeId: node.id, change: 'added' }],
    preservedNodes: [],
    invalidatedNodes: [],
    addedNodes: [node.id],
    removedNodes: [],
    dependencyChanges: [],
    assumptions: [],
    approvalRequired: true,
    createdAt: NOW,
    graphHash: graph.graphHash,
  };
  return {
    status: 'compiled',
    intent,
    spec,
    graph,
    revision,
    verificationPlan: deriveVerificationPlan(intent),
    problems: [],
    warnings: [],
    discovered: [],
  };
}

function harness(dir: string, tools: ToolRegistry, hostId = 'host-a') {
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const kernel = new ExecutionKernel({
    store,
    tools,
    verifiers: new VerifierRegistry(),
    dataDir: dir,
    hostId,
    now: () => NOW,
    approvalTtlMs: 60 * 60_000,
  });
  return { store, kernel };
}

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-recovery-'));
  cleanup.push(dir);
  return dir;
}

function opsCount(dir: string, runId: string): number {
  const ledger = path.join(dir, 'runs', runId, 'workspace', '.external', 'ops.jsonl');
  if (!fs.existsSync(ledger)) return 0;
  return fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).length;
}

describe('execution recovery', () => {
  it('marks an interrupted external effect unknown, then reconciles it without repeating it', async () => {
    const dir = makeDir();
    const initial = harness(dir, new ToolRegistry([ticketTool({ crashAfterEffect: true, reconcile: true })]));
    const plan = singleNodePlan(initial.kernel.tools.require('external.ticket.test'));
    const created = initial.kernel.createRun(plan);
    await initial.kernel.pump('worker-a');
    const approval = initial.kernel.snapshot(created.runId)!.approvals[0];
    expect(initial.kernel.approve(created.runId, approval.id, 'user_recovery', 'approved').ok).toBe(true);
    await initial.kernel.pump('worker-a');

    const crashed = initial.kernel.snapshot(created.runId)!;
    expect(crashed.run.status).toBe('NEEDS_ATTENTION');
    expect(crashed.attempts).toHaveLength(1);
    expect(crashed.attempts[0].status).toBe('OUTCOME_UNKNOWN');
    expect(crashed.journal.some((entry) => entry.kind === 'attempt_unknown')).toBe(true);
    expect(opsCount(dir, created.runId)).toBe(1);

    // Process restart: new connection, new host identity, same database.
    initial.store.close();
    const recovered = harness(dir, new ToolRegistry([ticketTool({ crashAfterEffect: false, reconcile: true })]), 'host-b');
    const report = await recovered.kernel.recover('restart');
    expect(report.ok).toBe(true);
    expect(report.unknownOutcomes).toBe(1);
    expect(report.reconciled).toBe(1);
    const afterRecovery = recovered.kernel.snapshot(created.runId)!;
    expect(afterRecovery.attempts).toHaveLength(1);
    expect(afterRecovery.journal.some((entry) => entry.kind === 'attempt_reconciled')).toBe(true);

    await recovered.kernel.pump('restart');
    const final = recovered.kernel.snapshot(created.runId)!;
    expect(final.run.status).toBe('SUCCEEDED');
    expect(final.run.verdict).toBe('VERIFIED');
    expect(final.attempts).toHaveLength(1);
    // Exactly one external side effect, before and after recovery.
    expect(opsCount(dir, created.runId)).toBe(1);
    recovered.store.close();
  });

  it('refuses to retry an unresolved outcome the tool cannot reconcile', async () => {
    const dir = makeDir();
    const { store, kernel } = harness(
      dir,
      new ToolRegistry([ticketTool({ crashAfterEffect: true, reconcile: false })]),
    );
    const plan = singleNodePlan(kernel.tools.require('external.ticket.test'));
    const created = kernel.createRun(plan);
    await kernel.pump('worker-a');
    const approval = kernel.snapshot(created.runId)!.approvals[0];
    kernel.approve(created.runId, approval.id, 'user_recovery', 'approved');
    await kernel.pump('worker-a');

    const report = await kernel.recover('restart');
    expect(report.unresolved).toBe(1);
    expect(report.reconciled).toBe(0);
    await kernel.pump('worker-a');
    const snapshot = kernel.snapshot(created.runId)!;
    expect(snapshot.run.status).toBe('NEEDS_ATTENTION');
    expect(snapshot.attempts).toHaveLength(1);
    expect(snapshot.attempts[0].status).toBe('OUTCOME_UNKNOWN');
    expect(snapshot.artifacts).toHaveLength(0);
    // No blind retry means still exactly one external side effect.
    expect(opsCount(dir, created.runId)).toBe(1);
    expect(snapshot.journal.filter((entry) => entry.kind === 'attempt_dispatched')).toHaveLength(1);
    store.close();
  });

  it('recovers work committed before dispatch and performs it exactly once', async () => {
    const dir = makeDir();
    const first = harness(dir, new ToolRegistry());
    const compiled = compileTask({
      userId: 'user_recovery',
      request: {
        request: 'Write a durable report.',
        deliverables: [{ path: 'reports/durable.md', content: '# Durable\n', criterion: 'contains: Durable' }],
      },
      tools: first.kernel.tools.descriptors(),
      now: NOW,
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = first.kernel.createRun(compiled);
    // Close before any scheduling pass: the run and its wake-up are durable.
    first.store.close();

    const second = harness(dir, new ToolRegistry(), 'host-b');
    const report = await second.kernel.recover('restart');
    expect(report.ok).toBe(true);
    await second.kernel.pump('restart');
    const snapshot = second.kernel.snapshot(created.runId)!;
    expect(snapshot.run.status).toBe('SUCCEEDED');
    expect(snapshot.attempts).toHaveLength(1);
    expect(snapshot.journal.filter((entry) => entry.kind === 'attempt_dispatched')).toHaveLength(1);
    second.store.close();
  });

  it('does not repeat completed work after a restart', async () => {
    const dir = makeDir();
    const first = harness(dir, new ToolRegistry());
    const compiled = compileTask({
      userId: 'user_recovery',
      request: {
        request: 'Write a completed report.',
        deliverables: [{ path: 'reports/done.md', content: '# Done\n' }],
      },
      tools: first.kernel.tools.descriptors(),
      now: NOW,
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = first.kernel.createRun(compiled);
    await first.kernel.pump('worker-a');
    const before = first.kernel.snapshot(created.runId)!;
    expect(before.run.status).toBe('SUCCEEDED');
    const attemptIds = before.attempts.map((attempt) => attempt.id);
    const artifactHashes = before.artifacts.map((artifact) => artifact.sha256);
    first.store.close();

    const second = harness(dir, new ToolRegistry(), 'host-b');
    await second.kernel.recover('restart');
    await second.kernel.pump('restart');
    const after = second.kernel.snapshot(created.runId)!;
    expect(after.attempts.map((attempt) => attempt.id)).toEqual(attemptIds);
    expect(after.artifacts.map((artifact) => artifact.sha256)).toEqual(artifactHashes);
    expect(after.run.status).toBe('SUCCEEDED');
    second.store.close();
  });

  it('rejects a stale worker update through fencing tokens', async () => {
    const dir = makeDir();
    const { store, kernel } = harness(dir, new ToolRegistry());
    const compiled = compileTask({
      userId: 'user_recovery',
      request: { request: 'Write a fencing report.', deliverables: [{ path: 'reports/f.md', content: 'f' }] },
      tools: kernel.tools.descriptors(),
      now: NOW,
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    const attempt: AttemptRecord = {
      id: `attempt_${uuidv7()}`,
      runId: created.runId,
      revisionId: created.revisionId,
      nodeId: compiled.graph!.nodes[0].id,
      logicalActionId: 'action_fencing',
      workerId: 'worker-old',
      fencingToken: 7,
      toolId: 'fs.write',
      toolVersion: '1.0.0',
      idempotencyKey: 'key-fencing',
      inputHash: 'hash',
      input: {},
      envelopeRef: 'envelope',
      approvalRef: null,
      effect: FS_WRITE.descriptor.effect,
      status: 'PREPARED',
      iteration: 0,
      dispatch: { state: 'not_dispatched', at: null, externalRef: null },
      result: { state: 'none', ref: null, outputHash: null, output: null },
      verificationRef: null,
      failure: null,
      preparedAt: NOW,
      updatedAt: NOW,
      closedAt: null,
      leaseExpiresAt: null,
    };
    store.insertAttempt(attempt);
    expect(store.updateAttempt(attempt.id, { status: 'CLOSED' }, { fence: 8 })).toBe(false);
    expect(store.getAttempt(attempt.id)!.status).toBe('PREPARED');
    expect(store.updateAttempt(attempt.id, { status: 'CLOSED' }, { fence: 7 })).toBe(true);
    expect(store.getAttempt(attempt.id)!.status).toBe('CLOSED');
    store.close();
  });

  it('restores a backup with the same authoritative verdict and journal', async () => {
    const dir = makeDir();
    const { store, kernel } = harness(dir, new ToolRegistry());
    const compiled = compileTask({
      userId: 'user_recovery',
      request: { request: 'Write a backed-up report.', deliverables: [{ path: 'reports/backup.md', content: '# Backup\n' }] },
      tools: kernel.tools.descriptors(),
      now: NOW,
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    const before = kernel.snapshot(created.runId)!;
    const schema = store.schemaVersion();
    const backupPath = path.join(dir, 'backup', 'kernel.db');
    store.backupTo(backupPath);
    store.close();

    const restored = new ExecutionStore(backupPath);
    expect(restored.integrityCheck().ok).toBe(true);
    expect(restored.schemaVersion()).toBe(schema);
    expect(restored.getRun(created.runId)!.status).toBe('SUCCEEDED');
    expect(restored.getRun(created.runId)!.verdict).toBe('VERIFIED');
    expect(restored.listJournal(created.runId)).toHaveLength(before.journal.length);
    expect(restored.listAttempts(created.runId)).toHaveLength(before.attempts.length);
    restored.close();
  });

  it('reports a tampered artifact as unreadable instead of passing it through', async () => {
    const dir = makeDir();
    const { store, kernel } = harness(dir, new ToolRegistry());
    const compiled = compileTask({
      userId: 'user_recovery',
      request: { request: 'Write a protected report.', deliverables: [{ path: 'reports/protected.md', content: '# Protected\n' }] },
      tools: kernel.tools.descriptors(),
      now: NOW,
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    const artifact = store.listArtifacts(created.runId)[0];
    expect(kernel.readRunArtifact(created.runId, artifact.path)).toBe('# Protected\n');
    const storedPath = String(artifact.metadata.storedPath);
    fs.appendFileSync(storedPath, 'tampered');
    expect(kernel.readRunArtifact(created.runId, artifact.path)).toBeNull();
    store.close();
  });

  it('treats duplicate dispatch delivery as one attempt', async () => {
    const dir = makeDir();
    const { store, kernel } = harness(
      dir,
      new ToolRegistry([ticketTool({ crashAfterEffect: false, reconcile: true })]),
    );
    const plan = singleNodePlan(kernel.tools.require('external.ticket.test'));
    const created = kernel.createRun(plan);
    await kernel.pump('worker-a');
    const approval = kernel.snapshot(created.runId)!.approvals[0];
    kernel.approve(created.runId, approval.id, 'user_recovery', 'approved');
    await kernel.pump('worker-a');
    const attemptId = kernel.snapshot(created.runId)!.attempts[0].id;
    // A duplicate delivery must not call the tool again.
    await kernel.dispatchAttempt(attemptId, 'worker-duplicate');
    await kernel.dispatchAttempt(attemptId, 'worker-duplicate');
    expect(opsCount(dir, created.runId)).toBe(1);
    expect(kernel.snapshot(created.runId)!.attempts).toHaveLength(1);
    store.close();
  });
});
