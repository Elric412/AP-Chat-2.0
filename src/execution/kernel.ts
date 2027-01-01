/**
 * Durable execution kernel.
 *
 * One host, one SQLite writer, bounded in-process workers. The kernel owns run
 * state, node state, attempt state, dispatch, retries, recovery, verification
 * gates and completion. Model output never writes any of these directly.
 *
 * Crash safety rests on three rules:
 *   1. A state transition and its journal/outbox rows commit together.
 *   2. An attempt is marked DISPATCHED before the tool is called, so a crash
 *      leaves evidence that an effect may exist.
 *   3. Only the newest fencing token may commit an attempt result.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { uuidv7 } from '../lib/uuid';
import { compileTask, type CompileResult } from './compiler';
import { attenuatePermissions, authorizeAction, checkBudget, retryDecision, approvalBindingKey, type BudgetUsage } from './policy';
import {
  computeFingerprints,
  deriveNodeStatuses,
  hashContent,
  stableStringify,
  topologicalOrder,
} from './graph';
import { deriveNodeStatuses as deriveStatuses } from './graph';
import {
  evaluateCompletion,
  getQualifiedVerifiers,
  VerifierRegistry,
  type EvidenceDraft,
  type VerificationContext,
} from './verification';
import { ToolRegistry, safeResolve } from './tools';
import type {
  AcceptanceCriterion,
  ApprovalRecord,
  ArtifactRecord,
  AttemptRecord,
  CompletionVerdict,
  EvidenceRecord,
  ExecutionGraph,
  ExecutionRequestInput,
  FailureInfo,
  GraphNode,
  IntentContract,
  JournalEntry,
  JournalKind,
  NodeStatus,
  PermissionEnvelope,
  PlanRevision,
  RunId,
  RunStatus,
  TaskSpec,
  TraceSpan,
} from './types';
import { RUN_TERMINAL, NODE_TERMINAL, EXECUTION_RUNTIME_VERSION } from './types';
import { ExecutionStore, type OutboxRow, type RunRow } from './store';
import type { ChangeRecorderPort } from './workspace-changes';

export interface KernelOptions {
  store: ExecutionStore;
  tools: ToolRegistry;
  verifiers?: VerifierRegistry;
  /** Root for per-run workspaces and artifact objects. */
  dataDir: string;
  hostId?: string;
  now?: () => number;
  onJournal?: (entry: JournalEntry) => void;
  attemptLeaseMs?: number;
  hostLeaseTtlMs?: number;
  approvalTtlMs?: number;
  /** Best-effort notification after a run reaches a terminal state. */
  onRunFinalized?: (runId: string) => void;
  /** Captures workspace mutations around each tool attempt as a change set. */
  workspaceChanges?: ChangeRecorderPort;
  /** Compiles a child request with an already-attenuated permission envelope. */
  childCompiler?: (input: {
    objective: string;
    request: string;
    permissions: PermissionEnvelope;
    parentRunId: string;
    parentNodeId: string;
  }) => CompileResult;
}

export interface CreateRunResult {
  runId: RunId;
  revisionId: string;
  status: RunStatus;
}

export interface CreateRunOptions {
  parentRunId?: string | null;
  parentNodeId?: string | null;
  /**
   * APX execution snapshot: the version-complete set of plugins, providers,
   * contracts, profile, scope and policy a run was admitted under. It is
   * journaled inside the same transaction as the run, so a run can never exist
   * without its pinning record.
   */
  apxSnapshot?: unknown;
}

export interface RecoveryReport {
  ok: boolean;
  hostFence: number;
  owner?: string;
  integrity: { ok: boolean; messages: string[] };
  runsInspected: number;
  unknownOutcomes: number;
  reconciled: number;
  unresolved: number;
  expiredApprovals: number;
  reDispatched: number;
  finalized: number;
  problems: string[];
}

export interface KernelSnapshot {
  run: RunRow;
  revision: PlanRevision;
  graph: ExecutionGraph;
  nodeStates: Record<string, NodeStatus>;
  attempts: AttemptRecord[];
  journal: JournalEntry[];
  evidence: EvidenceRecord[];
  artifacts: ArtifactRecord[];
  approvals: ApprovalRecord[];
  spans: TraceSpan[];
}

function isTerminalRun(status: RunStatus): boolean {
  return RUN_TERMINAL.includes(status);
}

function failureFrom(error: unknown, now: number): FailureInfo {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'AbortError' || name === 'TimeoutError' || /timed out|aborted/i.test(message)) {
    return { class: 'timeout', message, retryable: true, at: now };
  }
  const toolClass = (error as { failureClass?: string } | null)?.failureClass;
  if (toolClass === 'permanent') return { class: 'permanent', message, retryable: false, at: now };
  if (toolClass === 'transient') return { class: 'transient', message, retryable: true, at: now };
  // A host policy/authorization refusal is raised before the provider runs, so
  // it cannot have produced an external effect. Classifying it as an unknown
  // outcome would report a false uncertainty and block an otherwise safe retry.
  if (toolClass === 'policy_denied') return { class: 'policy_denied', message, retryable: false, at: now };
  return { class: 'permanent', message, retryable: false, at: now };
}

export class ExecutionKernel {
  public readonly store: ExecutionStore;
  public readonly tools: ToolRegistry;
  public readonly verifiers: VerifierRegistry;
  public readonly qualifiedVerifiers: string[];
  public readonly hostId: string;
  private readonly dataDir: string;
  private readonly nowFn: () => number;
  private readonly onJournal?: (entry: JournalEntry) => void;
  private readonly attemptLeaseMs: number;
  private readonly hostLeaseTtlMs: number;
  private readonly approvalTtlMs: number;
  private readonly childCompiler?: KernelOptions['childCompiler'];
  private readonly onRunFinalized?: KernelOptions['onRunFinalized'];
  private readonly workspaceChanges?: ChangeRecorderPort;
  private hostFence = 0;
  private hostClaimed = false;

  constructor(options: KernelOptions) {
    this.store = options.store;
    this.tools = options.tools;
    this.verifiers = options.verifiers ?? new VerifierRegistry();
    this.qualifiedVerifiers = getQualifiedVerifiers(this.verifiers).qualified;
    this.dataDir = options.dataDir;
    this.nowFn = options.now ?? (() => Date.now());
    this.onJournal = options.onJournal;
    this.hostId = options.hostId ?? `host-${uuidv7().slice(0, 8)}`;
    this.attemptLeaseMs = options.attemptLeaseMs ?? 30_000;
    this.hostLeaseTtlMs = options.hostLeaseTtlMs ?? 30_000;
    this.approvalTtlMs = options.approvalTtlMs ?? 15 * 60_000;
    this.childCompiler = options.childCompiler;
    this.onRunFinalized = options.onRunFinalized;
    this.workspaceChanges = options.workspaceChanges;
  }

  public now(): number {
    return this.nowFn();
  }

  private journal(
    runId: string,
    kind: JournalKind,
    payload: Record<string, unknown>,
    options: { causationId?: string | null; correlationId?: string | null } = {},
  ): void {
    const entry = this.store.appendJournal({
      runId,
      ts: this.now(),
      kind,
      causationId: options.causationId ?? null,
      correlationId: options.correlationId ?? null,
      payload,
    });
    this.onJournal?.(entry);
  }

  private runDirs(runId: string): { workspaceDir: string; artifactDir: string } {
    return {
      workspaceDir: path.join(this.dataDir, 'runs', runId, 'workspace'),
      artifactDir: path.join(this.dataDir, 'runs', runId, 'artifacts'),
    };
  }

  // ── Run creation ────────────────────────────────────────────────────

  /**
   * Persist a compiled plan as a durable run. Node states, the initial plan
   * revision, the journal entry and the wake-up outbox row all commit in one
   * transaction, so there is no window where a run exists with no work queued.
   */
  public createRun(compiled: CompileResult, options: CreateRunOptions = {}): CreateRunResult {
    if (compiled.status !== 'compiled' || !compiled.spec || !compiled.graph || !compiled.revision) {
      throw new Error(`cannot create a run from a ${compiled.status} compilation`);
    }
    const { spec, graph, revision, intent } = compiled;
    if (revision.runId !== graph.runId) throw new Error('plan revision and graph disagree on the run id');
    const now = this.now();
    const runId = graph.runId;
    const initialStates = new Map<string, NodeStatus>(graph.nodes.map((node) => [node.id, 'BLOCKED']));
    for (const [nodeId, status] of deriveNodeStatuses(graph, initialStates)) initialStates.set(nodeId, status);

    this.store.tx(() => {
      this.store.insertRun({
        id: runId,
        userId: intent.userId,
        status: 'READY',
        intent,
        spec,
        verdict: null,
        verdictReport: null,
        error: null,
        createdAt: now,
        updatedAt: now,
        parentRunId: options.parentRunId ?? null,
        parentNodeId: options.parentNodeId ?? null,
        hostOwner: null,
        hostFence: 0,
        version: 1,
      });
      this.store.insertRevision(revision, graph);
      this.store.initNodeStates(runId, revision.id, initialStates, now);
      this.journal(runId, 'run_created', {
        intentId: intent.id,
        specId: spec.id,
        riskClass: intent.riskClass,
        verificationRequirement: intent.verificationRequirement,
        originalRequest: intent.originalRequest,
        requirements: intent.requirements.length,
        criteria: intent.acceptanceCriteria.length,
        nodes: graph.nodes.length,
        parentRunId: options.parentRunId ?? null,
        runtimeVersion: EXECUTION_RUNTIME_VERSION,
        ...(compiled.synthesis
          ? { synthesis: { ...compiled.synthesis } }
          : {}),
      });
      if (options.apxSnapshot) {
        this.journal(runId, 'apx_snapshot', { snapshot: options.apxSnapshot });
      }
      this.journal(runId, 'plan_revision', {
        revisionId: revision.id,
        revision: revision.revision,
        reason: revision.reason,
        graphHash: revision.graphHash,
        preserved: revision.preservedNodes,
        invalidated: revision.invalidatedNodes,
        added: revision.addedNodes,
      });
      this.store.enqueueOutbox({ runId, nodeId: '*', kind: 'advance_run', payload: {} });
    });
    return { runId, revisionId: revision.id, status: 'READY' };
  }

  public listRuns(userId: string): RunRow[] {
    return this.store.listRuns({ userId });
  }

  public getRun(runId: string, userId?: string): RunRow | null {
    const run = this.store.getRun(runId);
    if (!run) return null;
    if (userId && run.userId !== userId) return null;
    return run;
  }

  public snapshot(runId: string, userId?: string): KernelSnapshot | null {
    const run = this.getRun(runId, userId);
    if (!run) return null;
    const latest = this.store.latestRevision(runId);
    if (!latest) return null;
    const states = this.store.getNodeStates(runId, latest.revision.id);
    return {
      run,
      revision: latest.revision,
      graph: latest.graph,
      nodeStates: Object.fromEntries(states),
      attempts: this.store.listAttempts(runId),
      journal: this.store.listJournal(runId),
      evidence: this.store.listEvidence(runId),
      artifacts: this.store.listArtifacts(runId),
      approvals: this.store.listApprovals(runId),
      spans: this.store.listSpans(runId),
    };
  }

  // ── Host ownership ──────────────────────────────────────────────────

  public claimHost(): boolean {
    const claim = this.store.claimHost(this.hostId, this.hostLeaseTtlMs, this.now());
    if (claim.ok) {
      this.hostFence = claim.fence;
      this.hostClaimed = true;
      return true;
    }
    return false;
  }

  public renewHost(): boolean {
    if (!this.hostClaimed) return false;
    const renewed = this.store.renewHost(this.hostId, this.hostLeaseTtlMs, this.now());
    if (!renewed) {
      this.hostClaimed = false;
    }
    return renewed;
  }

  public releaseHost(): void {
    if (!this.hostClaimed) return;
    this.store.releaseHost(this.hostId);
    this.hostClaimed = false;
  }

  public hostFenceToken(): number {
    return this.hostFence;
  }

  // ── Scheduling ──────────────────────────────────────────────────────

  /**
   * Drive every eligible run one step and process the transactional outbox.
   * Bounded: at most `maxSteps` scheduling passes, and at most `maxConcurrent`
   * dispatches per pass.
   */
  public async pump(
    workerId = `worker-${uuidv7().slice(0, 6)}`,
    options: { maxSteps?: number; maxConcurrent?: number } = {},
  ): Promise<{ processed: number; prepared: number }> {
    if (this.hostClaimed) {
      this.renewHost();
    }
    const maxSteps = options.maxSteps ?? 200;
    const maxConcurrent = Math.max(1, Math.min(4, options.maxConcurrent ?? 2));
    let processed = 0;
    let prepared = 0;
    for (let step = 0; step < maxSteps; step += 1) {
      const runs = this.store
        .listRuns({ status: ['READY', 'RUNNING', 'WAITING', 'CREATED'], limit: 100 })
        .filter((run) => !isTerminalRun(run.status));
      let scheduled = 0;
      for (const run of runs) {
        scheduled += this.advanceRun(run.id, workerId);
      }
      prepared += scheduled;

      const claimed = this.store.claimOutbox(workerId, maxConcurrent, this.attemptLeaseMs, this.now());
      if (claimed.length === 0) {
        if (scheduled === 0) break;
        continue;
      }
      await Promise.all(claimed.map((row) => this.handleOutbox(row, workerId, { advanceAfterDispatch: false })));
      processed += claimed.length;
    }
    return { processed, prepared };
  }

  private async handleOutbox(
    row: OutboxRow,
    workerId: string,
    options: { advanceAfterDispatch?: boolean } = {},
  ): Promise<void> {
    try {
      if (row.kind === 'dispatch_attempt') {
        const attemptId = typeof row.payload.attemptId === 'string' ? row.payload.attemptId : null;
        if (attemptId) await this.dispatchAttempt(attemptId, workerId, { advance: options.advanceAfterDispatch });
        this.store.completeOutbox(row.id, this.now());
        return;
      }
      this.advanceRun(row.runId, workerId);
      this.store.completeOutbox(row.id, this.now());
    } catch (error) {
      const now = this.now();
      this.store.releaseOutbox(row.id, now + Math.min(5_000, 250 * (row.attempts + 1)));
      this.journal(row.runId, 'error', {
        stage: 'outbox',
        kind: row.kind,
        nodeId: row.nodeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Prepare ready nodes, finalise committed attempts, run verification gates and
   * settle the run. Returns the number of scheduling actions taken.
   */
  public advanceRun(runId: string, workerId = 'advance'): number {
    let run = this.store.getRun(runId);
    if (!run || isTerminalRun(run.status)) return 0;
    const latest = this.store.latestRevision(runId);
    if (!latest) {
      this.journal(runId, 'error', { error: 'run has no plan revision' });
      this.store.updateRun(runId, { status: 'FAILED', error: 'run has no plan revision', updatedAt: this.now() });
      return 0;
    }
    const { graph, revision } = latest;

    if (run.status === 'WAITING') {
      const approvals = this.store.listApprovals(runId);
      if (approvals.some((approval) => approval.consumedAt === null)) return 0;
      if (approvals.some((approval) => approval.decision === 'denied')) return 0;
      if (!this.store.updateRun(runId, { status: 'RUNNING', updatedAt: this.now() }, { expectStatus: ['WAITING'] })) {
        return 0;
      }
      run = this.store.getRun(runId) ?? run;
    } else if (run.status === 'READY' || run.status === 'CREATED') {
      if (!this.store.updateRun(runId, { status: 'RUNNING', updatedAt: this.now() }, { expectStatus: ['READY', 'CREATED'] })) {
        return 0;
      }
      this.journal(runId, 'run_status', { from: run.status, to: 'RUNNING', workerId });
      run = this.store.getRun(runId) ?? run;
    }
    if (run.status === 'SUSPENDED' || run.status === 'NEEDS_ATTENTION') return 0;

    const now = this.now();
    const states = this.store.getNodeStates(runId, revision.id);
    let actions = 0;
    const attempts = this.store.listAttempts(runId);
    const attemptsByNode = new Map<string, AttemptRecord[]>();
    for (const attempt of attempts) {
      const existing = attemptsByNode.get(attempt.nodeId);
      if (existing) existing.push(attempt);
      else attemptsByNode.set(attempt.nodeId, [attempt]);
    }
    let usage: BudgetUsage | null = null;
    const criteriaById = new Map(run.intent.acceptanceCriteria.map((criterion) => [criterion.id, criterion]));
    let failedFast = false;

    for (const node of topologicalOrder(graph.nodes)) {
      const status = states.get(node.id) ?? 'BLOCKED';
      if (NODE_TERMINAL.includes(status)) continue;
      let dependenciesOk = true;
      for (let i = 0; i < node.dependencies.length; i += 1) {
        if (states.get(node.dependencies[i]) !== 'SUCCEEDED') {
          dependenciesOk = false;
          break;
        }
      }
      if (!dependenciesOk) continue;

      if (node.kind === 'verification') {
        if (status === 'RUNNING') continue;
        const gateStatus = this.executeVerificationGate(run, revision, node);
        states.set(node.id, gateStatus);
        actions += 1;
        continue;
      }
      if (node.kind === 'approval') {
        this.ensurePlanApproval(run, node);
        actions += 1;
        break;
      }
      if (node.kind === 'delegate') {
        const outcome = this.advanceDelegation(run, node);
        if (outcome === 'waiting') {
          states.set(node.id, 'RUNNING');
          break;
        }
        const refreshed = this.store.getNodeStates(runId, revision.id).get(node.id);
        if (refreshed) states.set(node.id, refreshed);
        actions += 1;
        continue;
      }
      if (node.kind === 'note') {
        this.store.setNodeStatus(runId, revision.id, node.id, 'SUCCEEDED', now);
        this.journal(runId, 'node_status', { nodeId: node.id, status: 'SUCCEEDED', note: node.input.note ?? null });
        states.set(node.id, 'SUCCEEDED');
        actions += 1;
        continue;
      }

      const nodeAttempts = attemptsByNode.get(node.id) ?? [];
      let committed: AttemptRecord | undefined;
      let persisted: AttemptRecord | undefined;
      let unknown: AttemptRecord | undefined;
      let activePending = false;
      for (let i = nodeAttempts.length - 1; i >= 0; i -= 1) {
        const attempt = nodeAttempts[i];
        if (!committed && attempt.status === 'CLOSED' && attempt.result.state === 'committed') {
          committed = attempt;
        } else if (!persisted && attempt.status === 'RESULT_PERSISTED') {
          persisted = attempt;
        } else if (!unknown && (attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING')) {
          unknown = attempt;
        } else if (attempt.status === 'PREPARED' || attempt.status === 'DISPATCHED') {
          activePending = true;
        }
      }

      const settledAttempt = committed ?? persisted;
      if (settledAttempt) {
        const nodeStatus = this.finalizeSuccessfulAttempt(run, graph, node, settledAttempt, workerId, {
          attemptKnownOpen: !committed,
          criteriaById,
        });
        states.set(node.id, nodeStatus);
        if (nodeStatus === 'FAILED') failedFast = true;
        actions += 1;
        continue;
      }
      if (unknown) {
        this.markNeedsAttention(runId, `attempt ${unknown.id} has an unknown outcome`, unknown.id);
        continue;
      }
      if (activePending) continue;

      if (!usage) usage = this.store.getUsage(runId);
      const budget = checkBudget(run.spec.budget, usage, now, { retry: nodeAttempts.length > 0 });
      if (!budget.ok) {
        this.store.setNodeStatus(runId, revision.id, node.id, 'FAILED', now);
        states.set(node.id, 'FAILED');
        failedFast = true;
        this.journal(runId, 'budget', { nodeId: node.id, reason: budget.reason });
        this.journal(runId, 'node_status', { nodeId: node.id, status: 'FAILED', reason: budget.reason });
        this.markRunFailed(runId, budget.reason);
        continue;
      }

      const nextStatus = this.prepareAttempt(run, revision, graph, node, workerId, nodeAttempts.length, attemptsByNode);
      states.set(node.id, nextStatus);
      if (nextStatus === 'FAILED') failedFast = true;
      else usage.nodes += 1;
      actions += 1;
    }

    if (!failedFast) {
      this.maybeFinalizeRun(runId, revision, graph, workerId, { run, states, attempts });
    }
    return actions;
  }

  // Attempt preparation

  private resolveInput(
    graph: ExecutionGraph,
    node: GraphNode,
    attemptsByNode?: ReadonlyMap<string, AttemptRecord[]>,
  ): Record<string, unknown> {
    const input: Record<string, unknown> = { ...node.input };
    for (const [name, reference] of Object.entries(node.inputRefs ?? {})) {
      const attempts = attemptsByNode
        ? (attemptsByNode.get(reference.nodeId) ?? [])
        : this.store.listAttempts(graph.runId, { nodeId: reference.nodeId });
      const committed = [...attempts]
        .reverse()
        .find((attempt) => attempt.status === 'RESULT_PERSISTED' || attempt.status === 'CLOSED');
      let value: unknown = committed?.result.output ?? null;
      for (const key of reference.path ?? []) {
        value = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
      }
      input[name] = reference.template
        ? reference.template.split(`{{${name}}}`).join(String(value))
        : value;
    }
    return input;
  }

  private authorizationTarget(node: GraphNode): string | null {
    if (typeof node.input.path === 'string') return node.input.path;
    if (typeof node.input.directory === 'string') return node.input.directory;
    return null;
  }

  private prepareAttempt(
    run: RunRow,
    revision: { id: string },
    graph: ExecutionGraph,
    node: GraphNode,
    workerId: string,
    iteration: number,
    attemptsByNode?: ReadonlyMap<string, AttemptRecord[]>,
  ): NodeStatus {
    const now = this.now();
    const tool = this.tools.get(node.tool ?? '');
    if (!tool) {
      this.store.setNodeStatus(run.id, revision.id, node.id, 'FAILED', now);
      this.journal(run.id, 'error', { nodeId: node.id, error: `tool ${node.tool} is not registered` });
      this.markRunFailed(run.id, `tool ${node.tool} is not registered`);
      return 'FAILED';
    }
    const input = this.resolveInput(graph, node, attemptsByNode);
    const inputHash = hashContent(input);
    const logicalActionId = `action_${hashContent({ runId: run.id, revisionId: revision.id, nodeId: node.id })}`;
    const idempotencyKey = `idem_${hashContent({ logicalActionId, inputHash })}`;
    const target = this.authorizationTarget(node);
    const verdict = authorizeAction({
      descriptor: tool.descriptor,
      envelope: run.spec.permissions,
      target,
      untrusted: input.untrusted === true,
      requestedBy: 'compiler',
    });

    if (verdict.decision === 'deny') {
      this.store.tx(() => {
        this.store.insertAttempt({
          id: `attempt_${uuidv7()}`,
          runId: run.id,
          revisionId: revision.id,
          nodeId: node.id,
          logicalActionId,
          workerId,
          fencingToken: this.store.nextCounter('attempt_fence'),
          toolId: tool.descriptor.id,
          toolVersion: tool.descriptor.version,
          idempotencyKey,
          inputHash,
          input,
          envelopeRef: `envelope:${run.id}`,
          approvalRef: null,
          effect: tool.descriptor.effect,
          status: 'ABORTED',
          iteration,
          dispatch: { state: 'not_dispatched', at: null, externalRef: null },
          result: { state: 'none', ref: null, outputHash: null, output: null },
          verificationRef: null,
          failure: { class: 'policy_denied', message: verdict.reasons.join('; '), retryable: false, at: now },
          preparedAt: now,
          updatedAt: now,
          closedAt: now,
          leaseExpiresAt: null,
        });
        this.store.setNodeStatus(run.id, revision.id, node.id, 'FAILED', now);
        this.journal(run.id, 'error', { nodeId: node.id, policy: verdict, reason: verdict.reasons.join('; ') });
        this.journal(run.id, 'node_status', { nodeId: node.id, status: 'FAILED', reason: verdict.reasons.join('; ') });
      });
      this.markRunFailed(run.id, verdict.reasons.join('; '));
      return 'FAILED';
    }

    // A compiler can demand approval for a node the tool policy would allow; the stricter wins.
    const approvalRequired = verdict.decision === 'approval_required' || node.requiresApproval;
    const binding = {
      principal: run.userId,
      toolId: tool.descriptor.id,
      operation: node.id,
      target: target ?? node.id,
      paramsHash: inputHash,
      scope: `envelope:${run.id}`,
      policyVersion: verdict.policyVersion,
    };

    this.store.tx(() => {
      const fence = this.store.nextCounter('attempt_fence');
      const attemptId = `attempt_${uuidv7()}`;
      let approvalRef: string | null = null;
      if (approvalRequired) {
        approvalRef = `approval_${uuidv7()}`;
        this.store.insertApproval({
          id: approvalRef,
          runId: run.id,
          nodeId: node.id,
          attemptId,
          principal: run.userId,
          toolId: tool.descriptor.id,
          operation: node.id,
          target: target ?? node.id,
          paramsHash: inputHash,
          scope: `envelope:${run.id}`,
          policyVersion: verdict.policyVersion,
          expiresAt: now + this.approvalTtlMs,
          consumedAt: null,
          decision: null,
          decidedBy: null,
          createdAt: now,
        });
        this.journal(run.id, 'approval_requested', {
          approvalId: approvalRef,
          nodeId: node.id,
          attemptId,
          toolId: tool.descriptor.id,
          bindingKey: approvalBindingKey(binding),
          expiresAt: now + this.approvalTtlMs,
          reasons: verdict.reasons,
        });
      }
      this.store.insertAttempt({
        id: attemptId,
        runId: run.id,
        revisionId: revision.id,
        nodeId: node.id,
        logicalActionId,
        workerId,
        fencingToken: fence,
        toolId: tool.descriptor.id,
        toolVersion: tool.descriptor.version,
        idempotencyKey,
        inputHash,
        input,
        envelopeRef: `envelope:${run.id}`,
        approvalRef,
        effect: tool.descriptor.effect,
        status: 'PREPARED',
        iteration,
        dispatch: { state: 'not_dispatched', at: null, externalRef: null },
        result: { state: 'none', ref: null, outputHash: null, output: null },
        verificationRef: null,
        failure: null,
        preparedAt: now,
        updatedAt: now,
        closedAt: null,
        leaseExpiresAt: null,
      });
      this.store.setNodeStatus(run.id, revision.id, node.id, 'RUNNING', now);
      this.journal(run.id, 'attempt_prepared', {
        attemptId,
        nodeId: node.id,
        toolId: tool.descriptor.id,
        toolVersion: tool.descriptor.version,
        iteration,
        inputHash,
        fencingToken: fence,
        workerContract: {
          workerId,
          objective: node.title,
          deliverable: node.acceptance,
          permittedTools: run.spec.permissions.tools,
          maxEffect: run.spec.permissions.maxEffect,
          budget: run.spec.budget,
          deadlineMs: node.policy.timeoutMs,
        },
      });
      this.store.recordUsage(run.id, { nodes: 1 });
      if (approvalRequired) {
        this.store.updateRun(run.id, { status: 'WAITING', updatedAt: now }, { expectStatus: ['RUNNING'] });
        this.journal(run.id, 'run_status', { to: 'WAITING', reason: 'awaiting approval', approvalId: approvalRef });
      } else {
        this.store.enqueueOutbox({
          runId: run.id,
          nodeId: node.id,
          kind: 'dispatch_attempt',
          payload: { attemptId },
        });
      }
    });
    return 'RUNNING';
  }

  // Dispatch

  private approvalIsValidFor(approval: ApprovalRecord, attempt: AttemptRecord, node: GraphNode): boolean {
    if (approval.decision !== 'approved') return false;
    if (approval.expiresAt <= this.now()) return false;
    const binding = {
      principal: approval.principal,
      toolId: attempt.toolId,
      operation: node.id,
      target: typeof node.input.path === 'string' ? node.input.path : node.id,
      paramsHash: attempt.inputHash,
      scope: attempt.envelopeRef,
      policyVersion: approval.policyVersion,
    };
    return approvalBindingKey(binding) === approvalBindingKey({
      principal: approval.principal,
      toolId: approval.toolId,
      operation: approval.operation,
      target: approval.target,
      paramsHash: approval.paramsHash,
      scope: approval.scope,
      policyVersion: approval.policyVersion,
    });
  }

  /** Call the tool for a prepared attempt. Safe to invoke repeatedly. */
  public async dispatchAttempt(
    attemptId: string,
    workerId: string,
    options: { advance?: boolean } = {},
  ): Promise<void> {
    const attempt = this.store.getAttempt(attemptId);
    if (!attempt || attempt.status !== 'PREPARED') return;
    const run = this.store.getRun(attempt.runId);
    if (!run || isTerminalRun(run.status)) return;
    if (run.status === 'SUSPENDED' || run.status === 'CANCELLED') return;
    const revisionRow = this.store.getRevision(attempt.revisionId);
    if (!revisionRow) return;
    const node = revisionRow.graph.nodes.find((candidate) => candidate.id === attempt.nodeId);
    if (!node) return;
    const tool = this.tools.get(attempt.toolId);
    if (!tool) {
      this.markNeedsAttention(run.id, `tool ${attempt.toolId} disappeared before dispatch`, attempt.id);
      return;
    }

    if (attempt.approvalRef) {
      const approval = this.store.getApproval(attempt.approvalRef);
      if (!approval || !this.approvalIsValidFor(approval, attempt, node)) {
        this.journal(run.id, 'error', {
          nodeId: node.id,
          attemptId: attempt.id,
          error: 'dispatch blocked: approval missing, expired, mismatched or not granted',
        });
        return;
      }
    }

    const now = this.now();
    const dirs = this.runDirs(run.id);
    const spanId = `span_${uuidv7()}`;
    const dispatched = this.store.tx(() => {
      const updated = this.store.updateAttempt(
        attempt.id,
        {
          status: 'DISPATCHED',
          workerId,
          dispatch: { state: 'dispatched', at: now, externalRef: null },
          updatedAt: now,
          leaseExpiresAt: now + this.attemptLeaseMs,
        },
        { fence: attempt.fencingToken, expectStatus: ['PREPARED'] },
      );
      if (!updated) return false;
      this.journal(run.id, 'attempt_dispatched', {
        attemptId: attempt.id,
        nodeId: node.id,
        toolId: attempt.toolId,
        fencingToken: attempt.fencingToken,
        idempotencyKey: attempt.idempotencyKey,
        effect: attempt.effect.kind,
      }, { causationId: attempt.id });
      this.store.addSpan({
        spanId,
        parentSpanId: null,
        runId: run.id,
        nodeId: node.id,
        attemptId: attempt.id,
        kind: 'tool',
        name: attempt.toolId,
        startTs: now,
        endTs: null,
        status: 'ok',
        attributes: {
          effect: attempt.effect.kind,
          inputHash: attempt.inputHash,
          fencingToken: attempt.fencingToken,
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': attempt.toolId,
        },
      });
      this.store.recordUsage(run.id, { toolCalls: 1 });
      return true;
    });
    if (!dispatched) return;
    // Construct the live snapshot directly rather than re-reading SQLite; updateAttempt succeeded above.
    const liveAttempt: AttemptRecord = {
      ...attempt,
      status: 'DISPATCHED',
      workerId,
      dispatch: { state: 'dispatched', at: now, externalRef: null },
      updatedAt: now,
      leaseExpiresAt: now + this.attemptLeaseMs,
    };

    // Capture the workspace before the tool runs so every mutation path —
    // including shell and interpreter child processes — leaves a preimage.
    const changeCapture = this.workspaceChanges?.beginChangeCapture({
      workspaceId: `run:${run.id}`,
      runId: run.id,
      rootDir: dirs.workspaceDir,
      objective: run.intent.normalizedObjective || run.intent.originalRequest || run.id,
      tool: attempt.toolId,
      process: 'kernel-tool',
      surface: 'kernel',
      nodeId: node.id,
      attemptId: liveAttempt.id,
    }) ?? null;
    const finishChangeCapture = () => {
      if (!changeCapture || !this.workspaceChanges) return null;
      return this.workspaceChanges.finishChangeCapture(changeCapture, {
        attemptId: liveAttempt.id,
        nodeId: node.id,
        tool: attempt.toolId,
        process: 'kernel-tool',
      });
    };

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException('tool timeout', 'TimeoutError')),
      Math.min(node.policy.timeoutMs, tool.descriptor.limits.timeoutMs),
    );
    let outcome;
    try {
      if (controller.signal.aborted) throw new DOMException('tool timeout', 'TimeoutError');
      outcome = await tool.execute(liveAttempt.input, {
        runId: run.id,
        nodeId: node.id,
        attemptId: liveAttempt.id,
        workerId,
        idempotencyKey: liveAttempt.idempotencyKey,
        logicalActionId: liveAttempt.logicalActionId,
        signal: controller.signal,
        workspaceDir: dirs.workspaceDir,
        artifactDir: dirs.artifactDir,
        now: () => this.now(),
      });
    } catch (error) {
      clearTimeout(timer);
      const changes = finishChangeCapture();
      if (changes) {
        this.journal(run.id, 'note', {
          type: 'workspace_change',
          changeSetId: changes.id,
          paths: changes.paths,
          entryCount: changes.entryCount,
          outcome: 'tool_error',
        }, { causationId: attempt.id });
      }
      this.handleAttemptFailure(run.id, liveAttempt, node, error);
      return;
    } finally {
      clearTimeout(timer);
    }

    if (!outcome.ok) {
      const failure = outcome.failure ?? { class: 'permanent' as const, message: 'tool reported failure', retryable: false };
      const changes = finishChangeCapture();
      if (changes) {
        this.journal(run.id, 'note', {
          type: 'workspace_change',
          changeSetId: changes.id,
          paths: changes.paths,
          entryCount: changes.entryCount,
          outcome: 'tool_failure_result',
        }, { causationId: attempt.id });
      }
      this.handleAttemptFailure(run.id, liveAttempt, node, Object.assign(new Error(failure.message), { failureClass: failure.class }));
      return;
    }

    const changeSummary = finishChangeCapture();
    const committedAt = this.now();
    let persistedAttempt: AttemptRecord | null = null;
    this.store.tx(() => {
      const output = outcome.output;
      const outputHash = hashContent(output);
      const nextResult: AttemptRecord['result'] = {
        state: 'committed',
        ref: `result:${attempt.id}`,
        outputHash,
        output,
      };
      const nextDispatch: AttemptRecord['dispatch'] = {
        state: 'dispatched',
        at: liveAttempt.dispatch.at ?? committedAt,
        externalRef: outcome.externalRef ?? null,
      };
      const updated = this.store.updateAttempt(
        attempt.id,
        {
          status: 'RESULT_PERSISTED',
          result: nextResult,
          dispatch: nextDispatch,
          failure: null,
          updatedAt: committedAt,
          leaseExpiresAt: null,
        },
        { fence: attempt.fencingToken, expectStatus: ['DISPATCHED'] },
      );
      if (!updated) {
        this.journal(run.id, 'error', {
          nodeId: node.id,
          attemptId: attempt.id,
          error: 'stale worker attempted to commit a result',
          fencingToken: attempt.fencingToken,
        });
        return;
      }
      for (const artifact of outcome.artifacts ?? []) {
        this.store.putArtifact({
          id: `artifact_${uuidv7()}`,
          runId: run.id,
          nodeId: node.id,
          path: artifact.path,
          sha256: artifact.sha256,
          bytes: artifact.bytes,
          mime: artifact.mime,
          createdAt: committedAt,
          metadata: artifact.storedPath ? { storedPath: artifact.storedPath } : {},
        });
        this.journal(run.id, 'artifact', {
          nodeId: node.id,
          attemptId: attempt.id,
          path: artifact.path,
          sha256: artifact.sha256,
          bytes: artifact.bytes,
        }, { causationId: attempt.id });
        this.journal(run.id, 'evidence', {
          nodeId: node.id,
          source: 'execution_result',
          observationType: 'artifact.persisted',
          artifactRef: artifact.path,
          sha256: artifact.sha256,
          note: 'artifact metadata committed after the file was made durable',
        });
      }
      this.journal(run.id, 'attempt_result', {
        attemptId: attempt.id,
        nodeId: node.id,
        outputHash,
        externalRef: outcome.externalRef ?? null,
        artifacts: (outcome.artifacts ?? []).map((artifact) => artifact.path),
        changeSetId: changeSummary?.id ?? null,
      }, { causationId: attempt.id });
      this.store.endSpan(spanId, 'ok', committedAt);
      this.store.recordUsage(run.id, {
        artifactBytes: (outcome.artifacts ?? []).reduce((sum, artifact) => sum + artifact.bytes, 0),
      });
      persistedAttempt = {
        ...liveAttempt,
        status: 'RESULT_PERSISTED',
        result: nextResult,
        dispatch: nextDispatch,
        failure: null,
        updatedAt: committedAt,
        leaseExpiresAt: null,
      };
    });
    if (!persistedAttempt) return;

    this.finalizeSuccessfulAttempt(run, revisionRow.graph, node, persistedAttempt, workerId, {
      attemptKnownOpen: true,
    });
    if (options.advance !== false) {
      this.advanceRun(run.id, workerId);
    }
  }

  private handleAttemptFailure(runId: string, attempt: AttemptRecord, node: GraphNode, error: unknown): void {
    const now = this.now();
    const failure = failureFrom(error, now);
    const attempts = this.store.listAttempts(runId, { nodeId: node.id });
    const decision = retryDecision(attempt.effect, failure, {
      attemptsUsed: attempts.length,
      maxAttempts: node.policy.maxAttempts,
    });
    const unknownOutcome =
      failure.class !== 'policy_denied' &&
      attempt.dispatch.state === 'dispatched' &&
      attempt.effect.kind !== 'read_only' &&
      (decision === 'reconcile_then_retry' || (decision === 'do_not_retry' && attempt.effect.timeoutMeaning === 'unknown'));

    const span = this.store.getOpenAttemptSpan(runId, attempt.id);

    if (unknownOutcome) {
      this.store.tx(() => {
        const updated = this.store.updateAttempt(
          attempt.id,
          {
            status: 'OUTCOME_UNKNOWN',
            failure: { ...failure, class: 'unknown_outcome' },
            updatedAt: now,
            leaseExpiresAt: null,
          },
          { fence: attempt.fencingToken, expectStatus: ['DISPATCHED'] },
        );
        if (!updated) return;
        if (span) this.store.endSpan(span.spanId, 'unknown', now, { failure: failure.message });
        this.journal(runId, 'attempt_unknown', {
          attemptId: attempt.id,
          nodeId: node.id,
          effect: attempt.effect.kind,
          error: failure.message,
          retryDecision: decision,
          note: 'the action may have taken effect; it will not be repeated without reconciliation',
        }, { causationId: attempt.id });
      });
      this.markNeedsAttention(runId, `attempt ${attempt.id} has an unknown external outcome`, attempt.id);
      return;
    }

    this.store.tx(() => {
      const closed = this.store.updateAttempt(
        attempt.id,
        {
          status: 'CLOSED',
          failure,
          updatedAt: now,
          closedAt: now,
          leaseExpiresAt: null,
        },
        { fence: attempt.fencingToken, expectStatus: ['DISPATCHED'] },
      );
      if (!closed) return;
      if (span) this.store.endSpan(span.spanId, 'error', now, { failure: failure.message });
      this.journal(runId, 'attempt_aborted', {
        attemptId: attempt.id,
        nodeId: node.id,
        failure,
        retryDecision: decision,
      }, { causationId: attempt.id });
    });

    if (decision === 'retry_same_key') {
      const analysis = this.store.getRun(runId);
      const latest = this.store.latestRevision(runId);
      if (!analysis || !latest) return;
      const freshNode = latest.graph.nodes.find((candidate) => candidate.id === node.id);
      if (!freshNode) return;
      this.store.recordUsage(runId, { retries: 1 });
      this.journal(runId, 'note', {
        nodeId: node.id,
        note: `retrying ${attempt.toolId} under the same idempotency key`,
        attempt: attempt.iteration + 1,
      });
      this.prepareAttempt(analysis, latest.revision, latest.graph, freshNode, attempt.workerId, attempts.length);
      return;
    }

    if (decision === 'reconcile_then_retry') {
      this.store.setNodeStatus(runId, attempt.revisionId, node.id, 'RUNNING', now);
      this.markNeedsAttention(runId, `attempt ${attempt.id} needs reconciliation before retry`, attempt.id);
      return;
    }

    this.store.setNodeStatus(runId, attempt.revisionId, node.id, 'FAILED', now);
    this.journal(runId, 'node_status', { nodeId: node.id, status: 'FAILED', reason: failure.message });
    const compensationId = this.store.latestRevision(runId)?.graph.compensations?.[node.id];
    if (compensationId && attempt.effect.compensationAvailable) {
      this.journal(runId, 'note', { nodeId: node.id, compensation: compensationId, note: 'scheduling compensation path' });
    }
    this.markRunFailed(runId, failure.message);
  }

  // ── Node completion and evidence ────────────────────────────────────

  /**
   * Snapshot a run's artifacts once. Evidence collection used to list the whole
   * artifact table for each node and then again for each artifact read, so a
   * verification pass over N nodes issued O(N²) row scans.
   */
  private artifactIndex(runId: string): {
    views: Array<{ path: string; sha256: string; bytes: number; mime: string }>;
    byPath: Map<string, ArtifactRecord>;
  } {
    const records = this.store.listArtifacts(runId);
    return {
      views: records.map((artifact) => ({
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
        mime: artifact.mime,
      })),
      byPath: new Map(records.map((artifact) => [artifact.path, artifact])),
    };
  }

  /**
   * Read an artifact's bytes and verify them against the committed digest.
   * A tampered or truncated object is reported as unreadable, never passed off
   * as the artifact the run claims to have produced.
   */
  private readArtifact(
    runId: string,
    relativePath: string,
    index?: Map<string, ArtifactRecord>,
    readCache?: Map<string, string | null>,
  ): string | null {
    if (readCache && readCache.has(relativePath)) {
      return readCache.get(relativePath) ?? null;
    }
    const artifact = index
      ? index.get(relativePath) ?? null
      : this.store.listArtifacts(runId).find((candidate) => candidate.path === relativePath);
    try {
      const storedPath =
        artifact && typeof artifact.metadata.storedPath === 'string' ? artifact.metadata.storedPath : null;
      if (artifact && storedPath && fs.existsSync(storedPath)) {
        const content = fs.readFileSync(storedPath, 'utf8');
        const digest = crypto.createHash('sha256').update(content).digest('hex');
        if (digest !== artifact.sha256) {
          this.journal(runId, 'error', {
            artifact: relativePath,
            error: 'artifact content no longer matches its committed digest',
            expected: artifact.sha256,
            observed: digest,
          });
          readCache?.set(relativePath, null);
          return null;
        }
        readCache?.set(relativePath, content);
        return content;
      }
      const dirs = this.runDirs(runId);
      const target = safeResolve(dirs.workspaceDir, relativePath);
      if (!fs.existsSync(target)) {
        readCache?.set(relativePath, null);
        return null;
      }
      const content = fs.readFileSync(target, 'utf8');
      if (artifact) {
        const digest = crypto.createHash('sha256').update(content).digest('hex');
        if (digest !== artifact.sha256) {
          readCache?.set(relativePath, null);
          return null;
        }
      }
      readCache?.set(relativePath, content);
      return content;
    } catch {
      readCache?.set(relativePath, null);
      return null;
    }
  }

  private collectEvidenceForNode(
    run: RunRow,
    _graph: ExecutionGraph,
    node: GraphNode,
    attempt: AttemptRecord,
    artifacts: ReturnType<ExecutionKernel['artifactIndex']>,
    options: {
      criteriaById?: ReadonlyMap<string, AcceptanceCriterion>;
      readCache?: Map<string, string | null>;
    } = {},
  ): { evidence: EvidenceRecord[]; failed: boolean } {
    if (node.acceptance.length === 0) return { evidence: [], failed: false };
    const now = this.now();
    const persisted: EvidenceRecord[] = [];
    let failed = false;
    const readCache = options.readCache ?? new Map<string, string | null>();
    const criteriaById = options.criteriaById;

    for (const criterionId of node.acceptance) {
      const criterion = criteriaById
        ? criteriaById.get(criterionId)
        : run.intent.acceptanceCriteria.find((candidate) => candidate.id === criterionId);
      if (!criterion || !criterion.check) continue;
      const verifier = this.verifiers.forCheck(criterion.check);
      if (!verifier) continue;
      const context: VerificationContext = {
        runId: run.id,
        nodeId: node.id,
        criterion,
        output: attempt.result.output,
        artifacts: artifacts.views,
        readArtifact: (artifactPath) => this.readArtifact(run.id, artifactPath, artifacts.byPath, readCache),
      };
      let drafts: EvidenceDraft[] = [];
      try {
        drafts = verifier.verify(context);
      } catch (error) {
        drafts = [
          {
            source: 'artifact_check',
            observationType: 'verifier.error',
            expected: 'verifier runs',
            observed: error instanceof Error ? error.message : String(error),
            method: verifier.id,
            result: 'unknown',
            confidence: 0,
          },
        ];
      }
      for (const draft of drafts) {
        const record: EvidenceRecord = {
          id: `ev_${hashContent({
            runId: run.id,
            criterionId: criterion.id,
            verifier: `${verifier.id}@${verifier.version}`,
            method: draft.method,
            result: draft.result,
            observed: draft.observed,
          })}`,
          runId: run.id,
          nodeId: node.id,
          criterionId: criterion.id,
          requirementId: criterion.requirementId,
          source: draft.source,
          observationType: draft.observationType,
          artifactRef: draft.artifactRef ?? null,
          expected: draft.expected,
          observed: draft.observed,
          method: draft.method,
          verifierId: verifier.id,
          verifierVersion: verifier.version,
          observedAt: now,
          result: draft.result,
          confidence: draft.confidence,
          provenance: {
            trust: draft.source === 'model_judgment' ? 'untrusted' : 'trusted',
            derivedFrom: [],
          },
        };
        persisted.push(record);
        if (criterion.mandatory && draft.result === 'fail') failed = true;
      }
    }
    return { evidence: persisted, failed };
  }

  private finalizeSuccessfulAttempt(
    run: RunRow,
    graph: ExecutionGraph,
    node: GraphNode,
    attempt: AttemptRecord,
    workerId: string,
    options: {
      attemptKnownOpen?: boolean;
      criteriaById?: ReadonlyMap<string, AcceptanceCriterion>;
    } = {},
  ): NodeStatus {
    const now = this.now();
    const artifacts = node.acceptance.length > 0 ? this.artifactIndex(run.id) : { views: [], byPath: new Map() };
    const { evidence, failed } = this.collectEvidenceForNode(run, graph, node, attempt, artifacts, {
      criteriaById: options.criteriaById,
    });
    const status: NodeStatus = failed ? 'FAILED' : 'SUCCEEDED';
    this.store.tx(() => {
      for (const record of evidence) {
        this.store.addEvidence(record);
        this.journal(run.id, 'evidence', {
          nodeId: node.id,
          criterionId: record.criterionId,
          evidenceId: record.id,
          source: record.source,
          result: record.result,
          observed: record.observed,
        }, { causationId: attempt.id });
      }
      if (options.attemptKnownOpen || attempt.status !== 'CLOSED') {
        this.store.updateAttempt(
          attempt.id,
          { status: 'CLOSED', closedAt: now, updatedAt: now, verificationRef: evidence.length > 0 ? evidence[0].id : null },
          { fence: attempt.fencingToken },
        );
      }
      this.store.setNodeStatus(run.id, attempt.revisionId, node.id, status, now);
      this.journal(run.id, 'node_status', {
        nodeId: node.id,
        status,
        attemptId: attempt.id,
        workerId,
        evidence: evidence.map((record) => ({ id: record.id, criterionId: record.criterionId, result: record.result })),
      }, { causationId: attempt.id });
    });
    if (failed) {
      this.markRunFailed(run.id, `node ${node.id} failed its acceptance criteria`);
    }
    return status;
  }

  // Verification

  public verifyRun(runId: string): import('./types').VerificationReport | null {
    const run = this.store.getRun(runId);
    const latest = this.store.latestRevision(runId);
    if (!run || !latest) return null;
    const { graph, revision } = latest;
    const states = this.store.getNodeStates(runId, revision.id);
    const allAttempts = this.store.listAttempts(runId);
    const latestCommittedByNode = new Map<string, AttemptRecord>();
    let unknownAttempt: AttemptRecord | undefined;
    for (let i = allAttempts.length - 1; i >= 0; i -= 1) {
      const attempt = allAttempts[i];
      if (!unknownAttempt && (attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING')) {
        unknownAttempt = attempt;
      }
      if (!latestCommittedByNode.has(attempt.nodeId) && (attempt.status === 'RESULT_PERSISTED' || attempt.status === 'CLOSED')) {
        latestCommittedByNode.set(attempt.nodeId, attempt);
      }
    }

    const criteriaById = new Map(run.intent.acceptanceCriteria.map((criterion) => [criterion.id, criterion]));
    const artifacts = this.artifactIndex(runId);
    const readCache = new Map<string, string | null>();

    for (const node of graph.nodes) {
      if (node.acceptance.length === 0) continue;
      const committed = latestCommittedByNode.get(node.id);
      if (!committed) continue;
      const { evidence } = this.collectEvidenceForNode(run, graph, node, committed, artifacts, {
        criteriaById,
        readCache,
      });
      for (const record of evidence) this.store.addEvidence(record);
    }

    const executionComplete = graph.nodes.every((node) => NODE_TERMINAL.includes(states.get(node.id) ?? 'BLOCKED'));
    const evidence = this.store.listEvidence(runId);
    const report = evaluateCompletion({
      runId,
      revisionId: revision.id,
      spec: run.spec,
      criteria: run.intent.acceptanceCriteria,
      evidence,
      executionComplete: executionComplete || Boolean(unknownAttempt),
      graph,
      qualifiedVerifiers: this.qualifiedVerifiers,
      // A failed node is not itself blocked: failing/missing evidence decides FAILED vs UNVERIFIED.
      blockedReason: unknownAttempt
        ? `attempt ${unknownAttempt.id} may have caused an effect whose outcome is unknown`
        : null,
      now: this.now(),
    });
    this.store.updateRun(runId, {
      verdict: report.verdict,
      verdictReport: report as unknown as Record<string, unknown>,
      updatedAt: this.now(),
    });
    this.journal(runId, 'verdict', {
      verdict: report.verdict,
      reasons: report.reasons,
      criteria: report.criteria,
      revisionId: revision.id,
    });
    return report;
  }

  private executeVerificationGate(run: RunRow, revision: { id: string }, node: GraphNode): NodeStatus {
    const now = this.now();
    this.store.setNodeStatus(run.id, revision.id, node.id, 'RUNNING', now);
    const report = this.verifyRun(run.id);
    const status: NodeStatus = report?.verdict === 'FAILED' ? 'FAILED' : 'SUCCEEDED';
    this.store.setNodeStatus(run.id, revision.id, node.id, status, now);
    this.journal(run.id, 'node_status', {
      nodeId: node.id,
      status,
      verdict: report?.verdict ?? 'UNVERIFIED',
      verifierIds: node.verification.verifierIds,
    });
    return status;
  }

  private ensurePlanApproval(run: RunRow, node: GraphNode): void {
    const existing = this.store.listApprovals(run.id).find((approval) => approval.nodeId === node.id);
    const now = this.now();
    if (!existing) {
      const graphHash = this.store.latestRevision(run.id)?.graph.graphHash ?? 'unknown';
      const approvalId = `approval_${uuidv7()}`;
      this.store.tx(() => {
        this.store.insertApproval({
          id: approvalId,
          runId: run.id,
          nodeId: node.id,
          attemptId: null,
          principal: run.userId,
          toolId: 'plan',
          operation: node.id,
          target: graphHash,
          paramsHash: graphHash,
          scope: `plan:${run.id}`,
          policyVersion: 'execution-policy/1',
          expiresAt: now + this.approvalTtlMs,
          consumedAt: null,
          decision: null,
          decidedBy: null,
          createdAt: now,
        });
        this.journal(run.id, 'approval_requested', {
          approvalId,
          nodeId: node.id,
          kind: 'plan',
          graphHash,
          expiresAt: now + this.approvalTtlMs,
        });
        this.store.updateRun(run.id, { status: 'WAITING', updatedAt: now }, { expectStatus: ['RUNNING'] });
      });
      return;
    }
    if (existing.decision === 'approved' && existing.consumedAt !== null) {
      this.store.setNodeStatus(run.id, this.store.latestRevision(run.id)!.revision.id, node.id, 'SUCCEEDED', now);
    }
  }

  // ── Delegation (bounded, permission-attenuated) ─────────────────────

  private advanceDelegation(run: RunRow, node: GraphNode): 'waiting' | 'advanced' {
    if (!node.delegation) {
      this.store.setNodeStatus(run.id, this.store.latestRevision(run.id)!.revision.id, node.id, 'FAILED', this.now());
      this.markRunFailed(run.id, `delegate node ${node.id} has no contract`);
      return 'advanced';
    }
    const latest = this.store.latestRevision(run.id)!;
    const children = this.store.listChildRuns(run.id, node.id);
    if (children.length === 0) {
      const attenuated = attenuatePermissions(run.spec.permissions, {
        tools: run.spec.permissions.tools,
        resources: run.spec.permissions.resources,
        maxEffect: run.spec.permissions.maxEffect,
        allowDelegation: false,
        maxChildAgents: 0,
      });
      if (!attenuated.ok) {
        this.store.setNodeStatus(run.id, latest.revision.id, node.id, 'FAILED', this.now());
        this.markRunFailed(run.id, attenuated.reason);
        return 'advanced';
      }
      if (!this.childCompiler) {
        this.journal(run.id, 'error', { nodeId: node.id, error: 'delegation is not enabled on this host' });
        this.store.setNodeStatus(run.id, latest.revision.id, node.id, 'FAILED', this.now());
        this.markRunFailed(run.id, 'delegation is not enabled on this host');
        return 'advanced';
      }
      const compiled = this.childCompiler({
        objective: node.delegation.objective,
        request: node.delegation.request,
        permissions: attenuated.envelope,
        parentRunId: run.id,
        parentNodeId: node.id,
      });
      if (compiled.status !== 'compiled') {
        this.journal(run.id, 'error', {
          nodeId: node.id,
          error: 'child task did not compile',
          problems: compiled.problems,
        });
        this.store.setNodeStatus(run.id, latest.revision.id, node.id, 'FAILED', this.now());
        this.markRunFailed(run.id, 'child task did not compile');
        return 'advanced';
      }
      this.store.setNodeStatus(run.id, latest.revision.id, node.id, 'RUNNING', this.now());
      const child = this.createRun(compiled, { parentRunId: run.id, parentNodeId: node.id });
      this.journal(run.id, 'note', {
        nodeId: node.id,
        delegation: 'child run created',
        childRunId: child.runId,
        permissions: attenuated.envelope,
      });
      return 'waiting';
    }
    const child = children[0];
    if (isTerminalRun(child.status) || child.status === 'NEEDS_ATTENTION') {
      const succeeded = child.status === 'SUCCEEDED' && child.verdict !== 'FAILED';
      this.store.tx(() => {
        this.store.addEvidence({
          id: `ev_${hashContent({ runId: run.id, nodeId: node.id, childRunId: child.id, verdict: child.verdict })}`,
          runId: run.id,
          nodeId: node.id,
          criterionId: node.acceptance[0] ?? null,
          requirementId: null,
          source: 'execution_result',
          observationType: 'delegation.child_verdict',
          artifactRef: null,
          expected: 'child run completes and is verified',
          observed: `child ${child.id} finished ${child.status} with verdict ${child.verdict ?? 'none'}`,
          method: 'delegation.child_verdict@1',
          verifierId: 'delegation.child_verdict',
          verifierVersion: '1',
          observedAt: this.now(),
          result: succeeded ? 'pass' : 'fail',
          confidence: 1,
          provenance: { trust: 'trusted', derivedFrom: [] },
        });
        this.store.setNodeStatus(run.id, latest.revision.id, node.id, succeeded ? 'SUCCEEDED' : 'FAILED', this.now());
        this.journal(run.id, 'node_status', {
          nodeId: node.id,
          status: succeeded ? 'SUCCEEDED' : 'FAILED',
          childRunId: child.id,
          childVerdict: child.verdict,
        });
      });
      if (!succeeded) this.markRunFailed(run.id, `child run ${child.id} did not verify`);
      return 'advanced';
    }
    return 'waiting';
  }

  // ── Run state helpers ───────────────────────────────────────────────

  private maybeFinalizeRun(
    runId: string,
    revision: { id: string },
    graph: ExecutionGraph,
    workerId: string,
    preloaded?: { run: RunRow; states: Map<string, NodeStatus>; attempts: AttemptRecord[] },
  ): void {
    const run = preloaded?.run ?? this.store.getRun(runId);
    if (!run || isTerminalRun(run.status)) return;
    const states = preloaded?.states ?? this.store.getNodeStates(runId, revision.id);
    if (graph.nodes.some((node) => states.get(node.id) === 'FAILED')) {
      this.markRunFailed(runId, 'a node failed');
      return;
    }
    if (!graph.nodes.every((node) => NODE_TERMINAL.includes(states.get(node.id) ?? 'BLOCKED'))) {
      return;
    }
    const attempts = preloaded?.attempts ?? this.store.listAttempts(runId);
    const unknown = attempts.find((attempt) => attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING');
    if (unknown) {
      this.markNeedsAttention(runId, 'an attempt has an unresolved external outcome', unknown.id);
      return;
    }
    const report = this.verifyRun(runId);
    if (!report) return;
    const status = statusForVerdict(report.verdict);
    const now = this.now();
    const updated = this.store.updateRun(
      runId,
      { status, verdict: report.verdict, verdictReport: report as unknown as Record<string, unknown>, updatedAt: now },
      { expectStatus: ['RUNNING', 'WAITING'] },
    );
    if (updated) {
      this.journal(runId, 'run_status', { to: status, verdict: report.verdict, workerId });
      this.notifyFinalized(runId);
    }
  }

  private notifyFinalized(runId: string): void {
    if (!this.onRunFinalized) return;
    try {
      this.onRunFinalized(runId);
    } catch {
      // Learning/telemetry consumers never decide whether a run is terminal.
    }
  }

  private markRunFailed(runId: string, reason: string): void {
    const run = this.store.getRun(runId);
    if (!run || isTerminalRun(run.status)) return;
    const now = this.now();
    // Record a verdict before the nodes are cancelled, so a failed run still
    // explains which criteria could not be established.
    try {
      this.verifyRun(runId);
    } catch {
      // A verification failure must not prevent the run from being closed.
    }
    const revision = this.store.latestRevision(runId);
    if (revision) {
      const states = this.store.getNodeStates(runId, revision.revision.id);
      for (const node of revision.graph.nodes) {
        const status = states.get(node.id) ?? 'BLOCKED';
        if (status === 'READY' || status === 'BLOCKED' || status === 'RUNNING') {
          this.store.setNodeStatus(runId, revision.revision.id, node.id, 'CANCELLED', now);
        }
      }
    }
    this.store.updateRun(
      runId,
      { status: 'FAILED', error: reason, updatedAt: now },
      { expectStatus: ['READY', 'RUNNING', 'WAITING', 'NEEDS_ATTENTION', 'CREATED'] },
    );
    this.journal(runId, 'run_status', { to: 'FAILED', reason });
    this.notifyFinalized(runId);
  }

  private markNeedsAttention(runId: string, reason: string, attemptId?: string): void {
    const run = this.store.getRun(runId);
    if (!run || isTerminalRun(run.status) || run.status === 'NEEDS_ATTENTION') return;
    this.store.updateRun(runId, { status: 'NEEDS_ATTENTION', updatedAt: this.now() });
    this.journal(runId, 'run_status', { to: 'NEEDS_ATTENTION', reason, attemptId: attemptId ?? null });
  }

  // ── Approvals, cancellation, pause ──────────────────────────────────

  public approve(
    runId: string,
    approvalId: string,
    principal: string,
    decision: 'approved' | 'denied',
  ): { ok: boolean; run: RunRow | null; reason?: string } {
    const approval = this.store.getApproval(approvalId);
    if (!approval || approval.runId !== runId) return { ok: false, run: null, reason: 'approval not found' };
    if (approval.expiresAt <= this.now()) return { ok: false, run: this.store.getRun(runId), reason: 'approval expired' };
    const consumed = this.store.consumeApproval(approvalId, principal, decision, this.now());
    if (!consumed) return { ok: false, run: this.store.getRun(runId), reason: 'approval already resolved' };

    const now = this.now();
    this.journal(runId, 'approval_resolved', { approvalId, decision, principal });
    const revision = this.store.latestRevision(runId);
    if (!revision) return { ok: false, run: this.store.getRun(runId), reason: 'run has no revision' };

    if (decision === 'denied') {
      if (approval.attemptId) {
        this.store.updateAttempt(approval.attemptId, {
          status: 'ABORTED',
          failure: { class: 'approval_denied', message: `denied by ${principal}`, retryable: false, at: now },
          closedAt: now,
          updatedAt: now,
        });
      }
      this.store.setNodeStatus(runId, revision.revision.id, approval.nodeId, 'FAILED', now);
      this.journal(runId, 'node_status', { nodeId: approval.nodeId, status: 'FAILED', reason: 'approval denied' });
      this.markRunFailed(runId, `approval denied by ${principal}`);
      return { ok: true, run: this.store.getRun(runId) };
    }

    if (approval.toolId === 'plan') {
      this.store.setNodeStatus(runId, revision.revision.id, approval.nodeId, 'SUCCEEDED', now);
      this.journal(runId, 'node_status', { nodeId: approval.nodeId, status: 'SUCCEEDED', reason: 'plan approved' });
      this.store.updateRun(runId, { status: 'RUNNING', updatedAt: now }, { expectStatus: ['WAITING'] });
      this.store.enqueueOutbox({ runId, nodeId: '*', kind: 'advance_run', payload: {} });
      return { ok: true, run: this.store.getRun(runId) };
    }

    if (approval.attemptId) {
      this.store.updateRun(runId, { status: 'RUNNING', updatedAt: now }, { expectStatus: ['WAITING', 'NEEDS_ATTENTION'] });
      this.store.enqueueOutbox({
        runId,
        nodeId: approval.nodeId,
        kind: 'dispatch_attempt',
        payload: { attemptId: approval.attemptId },
      });
    }
    return { ok: true, run: this.store.getRun(runId) };
  }

  public cancel(runId: string, principal = 'user'): boolean {
    const run = this.store.getRun(runId);
    if (!run || isTerminalRun(run.status)) return false;
    const now = this.now();
    const revision = this.store.latestRevision(runId);
    this.store.tx(() => {
      if (revision) {
        const states = this.store.getNodeStates(runId, revision.revision.id);
        for (const node of revision.graph.nodes) {
          const status = states.get(node.id) ?? 'BLOCKED';
          if (!NODE_TERMINAL.includes(status)) {
            this.store.setNodeStatus(runId, revision.revision.id, node.id, 'CANCELLED', now);
          }
        }
      }
      for (const attempt of this.store.listAttempts(runId)) {
        if (attempt.status === 'PREPARED') {
          this.store.updateAttempt(attempt.id, { status: 'ABORTED', closedAt: now, updatedAt: now }, { fence: attempt.fencingToken });
        } else if (attempt.status === 'DISPATCHED') {
          this.store.updateAttempt(
            attempt.id,
            {
              status: 'OUTCOME_UNKNOWN',
              failure: { class: 'cancelled', message: 'cancelled while dispatched; effect may exist', retryable: false, at: now },
              updatedAt: now,
            },
            { fence: attempt.fencingToken },
          );
        }
      }
      for (const approval of this.store.listApprovals(runId)) {
        if (approval.consumedAt === null) {
          this.store.consumeApproval(approval.id, principal, 'denied', now);
        }
      }
      this.store.updateRun(runId, { status: 'CANCELLED', updatedAt: now });
      this.journal(runId, 'run_status', { to: 'CANCELLED', principal });
    });
    return true;
  }

  public pause(runId: string): boolean {
    const updated = this.store.updateRun(runId, { status: 'SUSPENDED', updatedAt: this.now() }, { expectStatus: ['READY', 'RUNNING', 'WAITING'] });
    if (updated) this.journal(runId, 'run_status', { to: 'SUSPENDED' });
    return updated;
  }

  public resume(runId: string): boolean {
    const updated = this.store.updateRun(runId, { status: 'RUNNING', updatedAt: this.now() }, { expectStatus: ['SUSPENDED'] });
    if (updated) {
      this.journal(runId, 'run_status', { to: 'RUNNING', reason: 'resumed' });
      this.store.enqueueOutbox({ runId, nodeId: '*', kind: 'advance_run', payload: {} });
    }
    return updated;
  }

  // ── Recovery and reconciliation ─────────────────────────────────────

  /**
   * Startup sequence: ownership lock, integrity, interrupted attempts,
   * reconciliation, approval restoration, permission revalidation, resume.
   *
   * A dispatched attempt is never assumed to have failed. It becomes
   * OUTCOME_UNKNOWN, is reconciled when the tool supports a status query, and
   * otherwise stays unresolved with the run in NEEDS_ATTENTION.
   */
  public async recover(workerId = 'recovery'): Promise<RecoveryReport> {
    const now = this.now();
    const integrity = this.store.integrityCheck();
    const report: RecoveryReport = {
      ok: false,
      hostFence: 0,
      integrity,
      runsInspected: 0,
      unknownOutcomes: 0,
      reconciled: 0,
      unresolved: 0,
      expiredApprovals: 0,
      reDispatched: 0,
      finalized: 0,
      problems: [],
    };
    if (!integrity.ok) {
      report.problems.push('database integrity check failed');
      return report;
    }
    const claim = this.store.claimHost(this.hostId, this.hostLeaseTtlMs, now);
    if (!claim.ok) {
      report.problems.push(`execution host is owned by ${claim.owner}`);
      return report;
    }
    this.hostFence = claim.fence;
    this.hostClaimed = true;
    report.hostFence = claim.fence;
    this.journal('*', 'recovery', {
      event: 'started',
      hostId: this.hostId,
      hostFence: claim.fence,
      integrity: integrity.messages,
    });

    const runs = this.store.listRuns({ status: ['READY', 'RUNNING', 'WAITING', 'CREATED', 'NEEDS_ATTENTION'], limit: 200 });
    report.runsInspected = runs.length;

    for (const run of runs) {
      const revision = this.store.latestRevision(run.id);
      if (!revision) {
        report.problems.push(`run ${run.id} has no revision`);
        this.markNeedsAttention(run.id, 'run has no plan revision');
        continue;
      }
      const missingTools = revision.graph.nodes
        .filter((node) => node.tool && !this.tools.get(node.tool))
        .map((node) => node.tool);
      if (missingTools.length > 0) {
        report.problems.push(`run ${run.id} references unregistered tools: ${[...new Set(missingTools)].join(', ')}`);
        this.markNeedsAttention(run.id, 'a tool required by this run is no longer registered');
        continue;
      }

      // Expire approvals that were never answered. Fail closed.
      for (const approval of this.store.listApprovals(run.id)) {
        if (approval.consumedAt === null && approval.expiresAt <= now) {
          this.store.consumeApproval(approval.id, 'recovery', 'denied', now);
          if (approval.attemptId) {
            this.store.updateAttempt(approval.attemptId, {
              status: 'ABORTED',
              failure: { class: 'approval_denied', message: 'approval expired', retryable: false, at: now },
              closedAt: now,
              updatedAt: now,
            });
          }
          report.expiredApprovals += 1;
          this.journal(run.id, 'approval_resolved', { approvalId: approval.id, decision: 'denied', reason: 'expired' });
        }
      }

      for (const attempt of this.store.listAttempts(run.id)) {
        // Count unknowns left behind by an earlier crash as well as ones this
        // recovery pass discovers.
        if (attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING') {
          report.unknownOutcomes += 1;
        }
        if (attempt.status === 'DISPATCHED') {
          const updated = this.store.updateAttempt(
            attempt.id,
            {
              status: 'OUTCOME_UNKNOWN',
              failure: {
                class: 'unknown_outcome',
                message: 'process stopped after dispatch and before the result was committed',
                retryable: false,
                at: now,
              },
              updatedAt: now,
              leaseExpiresAt: null,
            },
            { expectStatus: ['DISPATCHED'] },
          );
          if (updated) {
            report.unknownOutcomes += 1;
            this.journal(run.id, 'attempt_unknown', {
              attemptId: attempt.id,
              nodeId: attempt.nodeId,
              effect: attempt.effect.kind,
              reason: 'interrupted after dispatch',
            }, { causationId: attempt.id });
            this.journal(run.id, 'recovery', {
              event: 'attempt_marked_unknown',
              attemptId: attempt.id,
              nodeId: attempt.nodeId,
            });
          }
        }
        if (attempt.status === 'RESULT_PERSISTED') {
          const node = revision.graph.nodes.find((candidate) => candidate.id === attempt.nodeId);
          if (node) {
            this.finalizeSuccessfulAttempt(run, revision.graph, node, attempt, workerId);
            report.finalized += 1;
          }
        }
        if (attempt.status === 'PREPARED') {
          const approval = attempt.approvalRef ? this.store.getApproval(attempt.approvalRef) : null;
          const approved = !attempt.approvalRef || (approval?.decision === 'approved' && approval.consumedAt !== null);
          if (approved) {
            const pending = this.store.listOutbox(run.id).some(
              (row) => row.doneAt === null && row.payload.attemptId === attempt.id,
            );
            if (!pending) {
              this.store.enqueueOutbox({
                runId: run.id,
                nodeId: attempt.nodeId,
                kind: 'dispatch_attempt',
                payload: { attemptId: attempt.id },
              });
              report.reDispatched += 1;
              this.journal(run.id, 'recovery', { event: 'requeued_prepared_attempt', attemptId: attempt.id });
            }
          }
        }
      }

      // Reconcile every unknown outcome the tool can answer for.
      for (const attempt of this.store.listAttempts(run.id, { status: ['OUTCOME_UNKNOWN'] })) {
        const tool = this.tools.get(attempt.toolId);
        const node = revision.graph.nodes.find((candidate) => candidate.id === attempt.nodeId);
        if (!tool?.reconcile || !node) {
          report.unresolved += 1;
          continue;
        }
        this.store.updateAttempt(attempt.id, { status: 'RECONCILING', updatedAt: now }, { fence: attempt.fencingToken });
        this.journal(run.id, 'reconciliation', {
          event: 'started',
          attemptId: attempt.id,
          toolId: attempt.toolId,
          logicalActionId: attempt.logicalActionId,
        }, { causationId: attempt.id });
        const dirs = this.runDirs(run.id);
        let reconciled;
        try {
          reconciled = await tool.reconcile(attempt.logicalActionId, attempt.input, {
            runId: run.id,
            nodeId: node.id,
            attemptId: attempt.id,
            workerId: 'recovery',
            idempotencyKey: attempt.idempotencyKey,
            logicalActionId: attempt.logicalActionId,
            signal: new AbortController().signal,
            workspaceDir: dirs.workspaceDir,
            artifactDir: dirs.artifactDir,
            now: () => this.now(),
          });
        } catch {
          reconciled = { state: 'unknown' as const };
        }
        if (reconciled.state === 'succeeded') {
          const output = reconciled.output ?? { ok: true, reconciled: true };
          this.store.updateAttempt(
            attempt.id,
            {
              status: 'RESULT_PERSISTED',
              result: { state: 'committed', ref: `reconciled:${attempt.id}`, outputHash: hashContent(output), output },
              dispatch: { state: 'dispatched', at: attempt.dispatch.at, externalRef: reconciled.externalRef ?? null },
              failure: null,
              updatedAt: this.now(),
              leaseExpiresAt: null,
            },
            { fence: attempt.fencingToken },
          );
          const fresh = this.store.getAttempt(attempt.id);
          if (fresh) this.finalizeSuccessfulAttempt(run, revision.graph, node, fresh, workerId);
          report.reconciled += 1;
          this.journal(run.id, 'attempt_reconciled', {
            attemptId: attempt.id,
            nodeId: node.id,
            state: 'succeeded',
            note: 'the external operation is known to have taken effect; it was not repeated',
          }, { causationId: attempt.id });
        } else if (reconciled.state === 'failed') {
          this.store.updateAttempt(
            attempt.id,
            {
              status: 'CLOSED',
              failure: { class: 'permanent', message: 'reconciliation established the operation did not take effect', retryable: true, at: this.now() },
              closedAt: this.now(),
              updatedAt: this.now(),
            },
            { fence: attempt.fencingToken },
          );
          this.store.setNodeStatus(run.id, revision.revision.id, node.id, 'READY', this.now());
          report.reconciled += 1;
          this.journal(run.id, 'attempt_reconciled', {
            attemptId: attempt.id,
            nodeId: node.id,
            state: 'failed',
            note: 'safe to retry because reconciliation established no effect',
          }, { causationId: attempt.id });
        } else {
          report.unresolved += 1;
          this.store.updateAttempt(
            attempt.id,
            {
              status: 'OUTCOME_UNKNOWN',
              failure: {
                class: 'unknown_outcome',
                message: 'reconciliation could not establish whether the external operation took effect',
                retryable: false,
                at: this.now(),
              },
              updatedAt: this.now(),
            },
            { fence: attempt.fencingToken },
          );
          this.journal(run.id, 'reconciliation', {
            event: 'unresolved',
            attemptId: attempt.id,
            nodeId: node.id,
          }, { causationId: attempt.id });
        }
      }

      const stillUnknown = this.store
        .listAttempts(run.id)
        .find((attempt) => attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING');
      if (stillUnknown) {
        this.markNeedsAttention(run.id, 'external outcome remains unresolved after reconciliation', stillUnknown.id);
        continue;
      }

      const current = this.store.getRun(run.id) ?? run;
      const openApprovals = this.store.listApprovals(run.id).filter((approval) => approval.consumedAt === null);
      if (current.status === 'WAITING' && openApprovals.length === 0) {
        this.store.updateRun(run.id, { status: 'RUNNING', updatedAt: now }, { expectStatus: ['WAITING', 'NEEDS_ATTENTION'] });
        this.journal(run.id, 'recovery', { event: 'resumed_waiting_run' });
      }
      if (current.status === 'NEEDS_ATTENTION') {
        const states = this.store.getNodeStates(run.id, revision.revision.id);
        const hasWork = revision.graph.nodes.some((node) => {
          const status = states.get(node.id) ?? 'BLOCKED';
          return !NODE_TERMINAL.includes(status);
        });
        if (hasWork) {
          this.store.updateRun(run.id, { status: 'RUNNING', updatedAt: now }, { expectStatus: ['NEEDS_ATTENTION'] });
          this.journal(run.id, 'recovery', { event: 'unblocked_run', reason: 'no unknown outcomes remain' });
        } else {
          // Everything is terminal but the run never reached a verdict (for
          // example the last work was reconciled during this pass): finalize it
          // now rather than leaving it parked in NEEDS_ATTENTION forever.
          this.store.updateRun(run.id, { status: 'RUNNING', updatedAt: now }, { expectStatus: ['NEEDS_ATTENTION'] });
          this.journal(run.id, 'recovery', { event: 'finalizing_complete_run' });
          this.maybeFinalizeRun(run.id, revision.revision, revision.graph, workerId);
        }
      }
    }

    this.journal('*', 'recovery', {
      event: 'completed',
      runsInspected: report.runsInspected,
      unknownOutcomes: report.unknownOutcomes,
      reconciled: report.reconciled,
      unresolved: report.unresolved,
      expiredApprovals: report.expiredApprovals,
      reDispatched: report.reDispatched,
      finalized: report.finalized,
    });
    report.ok = true;
    return report;
  }

  /** Reconcile now, without a full restart. Same rules as recovery. */
  public async reconcileRun(runId: string): Promise<{ unknown: number; reconciled: number; unresolved: number }> {
    const before = this.store.listAttempts(runId, { status: ['OUTCOME_UNKNOWN'] }).length;
    await this.recover('reconcile');
    const after = this.store.listAttempts(runId, { status: ['OUTCOME_UNKNOWN', 'RECONCILING'] }).length;
    return { unknown: before, reconciled: Math.max(0, before - after), unresolved: after };
  }

  // ── Workspace helpers for routes/studio ─────────────────────────────

  public readRunArtifact(runId: string, artifactPath: string): string | null {
    return this.readArtifact(runId, artifactPath);
  }

  public workspacePath(runId: string): string {
    return this.runDirs(runId).workspaceDir;
  }
}

function statusForVerdict(verdict: CompletionVerdict): RunStatus {
  switch (verdict) {
    case 'VERIFIED':
    case 'PARTIALLY_VERIFIED':
      return 'SUCCEEDED';
    case 'FAILED':
      return 'FAILED';
    case 'BLOCKED':
    case 'UNVERIFIED':
    case 'INCONCLUSIVE':
      return 'NEEDS_ATTENTION';
  }
}

// Re-exported here because the kernel's scheduling math is part of its contract.
export { deriveStatuses, computeFingerprints, stableStringify };
export type { ExecutionRequestInput, IntentContract, TaskSpec };
