/**
 * Browser-local Execution Studio runtime.
 *
 * Used automatically when the app is served statically (for example on Vercel
 * without a Node/SQLite backend). It runs the exact same deterministic
 * compiler, static graph validator and evidence-based verification engine in
 * the browser and persists runs per session in localStorage.
 */

import { uuidv7 } from '../lib/uuid';
import { CapabilityRegistry } from './capabilities';
import { compileTask } from './compiler';
import { computeGraphHash, deriveNodeStatuses, hashContent, topologicalOrder } from './graph';
import {
  EXECUTION_RUNTIME_VERSION,
  isRunTerminal,
  transitionRunStatus,
  type AcceptanceCriterion,
  type ApprovalRecord,
  type ArtifactRecord,
  type EvidenceRecord,
  type ExecutionGraph,
  type GraphNode,
  type IntentContract,
  type NodeStatus,
  type PlanRevision,
  type RunStatus,
  type TaskSpec,
  type ToolDescriptor,
  type VerificationReport,
} from './types';
import {
  VerifierRegistry,
  evaluateCompletion,
  getQualifiedVerifiers,
  type VerificationContext,
} from './verification';
import type {
  CreateExecutionRunInput,
  ExecutionApproval,
  ExecutionArtifact,
  ExecutionAttempt,
  ExecutionEvidence,
  ExecutionJournalEntry,
  ExecutionRunSummary,
  ExecutionSimulation,
  ExecutionSnapshot,
  ExecutionTrace,
  ExecutionVerdict,
} from '../types/execution-studio';

const STORAGE_KEY_PREFIX = 'byok_execution_studio_v1:';
const APPROVAL_TTL_MS = 60 * 60 * 1000;
const ACTIVE_STATUSES = new Set(['CREATED', 'READY', 'RUNNING', 'WAITING']);

/**
 * Apply one run transition and stamp it. An illegal move is refused rather than
 * persisted, so a late event can never move a finished run backwards.
 */
function moveRun(record: StoredBrowserRun, next: RunStatus, now: number): boolean {
  if (!transitionRunStatus(record.run, next)) return false;
  record.run.updatedAt = now;
  return true;
}

const BROWSER_TOOLS: ToolDescriptor[] = [
  {
    id: 'fs.write',
    version: '1.0.0',
    description: 'Write a text artifact into the run workspace.',
    effect: {
      kind: 'idempotent_write',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'with_same_key',
      timeoutMeaning: 'no_effect',
    },
    risk: 'moderate',
    resources: ['.'],
    inputSchema: { requiredKeys: ['path', 'content'], optionalKeys: ['mime'] },
    limits: { timeoutMs: 15_000, maxArtifactBytes: 4 * 1024 * 1024, maxOutputChars: 4_000 },
    alwaysRequiresApproval: false,
  },
  {
    id: 'fs.read',
    version: '1.0.0',
    description: 'Read a text file from the run workspace.',
    effect: {
      kind: 'read_only',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'always',
      timeoutMeaning: 'no_effect',
    },
    risk: 'low',
    resources: ['.'],
    inputSchema: { requiredKeys: ['path'] },
    limits: { timeoutMs: 10_000, maxArtifactBytes: 4 * 1024 * 1024, maxOutputChars: 8_000 },
    alwaysRequiresApproval: false,
  },
  {
    id: 'fs.list',
    version: '1.0.0',
    description: 'List files inside the run workspace.',
    effect: {
      kind: 'read_only',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'always',
      timeoutMeaning: 'no_effect',
    },
    risk: 'low',
    resources: ['.'],
    inputSchema: { requiredKeys: [] },
    limits: { timeoutMs: 10_000, maxArtifactBytes: 1024 * 1024, maxOutputChars: 8_000 },
    alwaysRequiresApproval: false,
  },
  {
    id: 'text.render',
    version: '1.0.0',
    description: 'Render a text artifact from a template and workspace source files.',
    effect: {
      kind: 'idempotent_write',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'with_same_key',
      timeoutMeaning: 'no_effect',
    },
    risk: 'low',
    resources: ['.'],
    inputSchema: { requiredKeys: ['path', 'template'], optionalKeys: ['sources'] },
    limits: { timeoutMs: 15_000, maxArtifactBytes: 4 * 1024 * 1024, maxOutputChars: 4_000 },
    alwaysRequiresApproval: false,
  },
];

interface StoredBrowserRun {
  run: {
    id: string;
    userId: string;
    status: ExecutionSnapshot['run']['status'];
    intent: IntentContract;
    spec: TaskSpec;
    verdict: ExecutionVerdict | null;
    verdictReport: VerificationReport | null;
    error: string | null;
    createdAt: number;
    updatedAt: number;
    parentRunId: string | null;
    parentNodeId: string | null;
  };
  revision: PlanRevision;
  graph: ExecutionGraph;
  nodeStates: Record<string, NodeStatus>;
  attempts: ExecutionAttempt[];
  journal: ExecutionJournalEntry[];
  evidence: EvidenceRecord[];
  artifacts: ArtifactRecord[];
  approvals: ApprovalRecord[];
  spans: Array<{ spanId: string; kind: string; name: string; status: string }>;
  workspaceFiles: Record<string, string>;
  runSeq: number;
}

const memoryFallbackStore = new Map<string, StoredBrowserRun[]>();

function storageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId || 'default'}`;
}

function readRuns(userId: string): StoredBrowserRun[] {
  const key = storageKey(userId);
  if (typeof window === 'undefined') {
    return memoryFallbackStore.get(key) ?? [];
  }
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredBrowserRun[]) : [];
  } catch {
    return memoryFallbackStore.get(key) ?? [];
  }
}

function writeRuns(userId: string, runs: StoredBrowserRun[]): void {
  const key = storageKey(userId);
  const trimmed = runs.slice(0, 50);
  memoryFallbackStore.set(key, trimmed);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota issues; in-memory store still works for this session.
  }
}

function sha256LikeHex(content: string): string {
  const a = hashContent({ salt: 'a', content });
  const b = hashContent({ salt: 'b', content });
  const c = hashContent({ salt: 'c', content });
  const d = hashContent({ salt: 'd', content });
  return `${a}${b}${c}${d}`;
}

function utf8Bytes(content: string): number {
  return new TextEncoder().encode(content).length;
}

function appendJournal(
  record: StoredBrowserRun,
  kind: string,
  nodeId: string | null,
  attemptId: string | null,
  payload: Record<string, unknown>,
  ts = Date.now(),
): void {
  record.runSeq += 1;
  record.journal.push({
    runSeq: record.runSeq,
    ts,
    kind,
    nodeId,
    attemptId,
    payload,
  });
}

function toSnapshot(record: StoredBrowserRun): ExecutionSnapshot {
  const verdictReport = record.run.verdictReport
    ? {
        verdict: record.run.verdictReport.verdict,
        criteria: record.run.verdictReport.criteria.map((c) => ({
          criterionId: c.criterionId,
          state: c.state,
          detail: c.detail,
          evidenceIds: [...c.evidenceIds],
        })),
        reasons: [...record.run.verdictReport.reasons],
        executionComplete: record.run.verdictReport.executionComplete,
        checkedAt: record.run.verdictReport.checkedAt,
      }
    : null;

  return {
    run: {
      id: record.run.id,
      userId: record.run.userId,
      status: record.run.status,
      intent: record.run.intent as unknown as ExecutionSnapshot['run']['intent'],
      verdict: record.run.verdict,
      verdictReport,
      error: record.run.error,
      createdAt: record.run.createdAt,
      updatedAt: record.run.updatedAt,
      parentRunId: record.run.parentRunId,
      parentNodeId: record.run.parentNodeId,
    },
    revision: {
      id: record.revision.id,
      revision: record.revision.revision,
      reason: record.revision.reason,
      createdAt: record.revision.createdAt,
    },
    graph: {
      nodes: record.graph.nodes.map((node) => ({
        id: node.id,
        kind: node.kind,
        title: node.title,
        tool: node.tool,
        dependencies: [...node.dependencies],
        input: node.input,
        risk: node.risk,
      })),
    },
    nodeStates: { ...record.nodeStates },
    attempts: record.attempts.map((a) => ({ ...a })),
    journal: record.journal.map((j) => ({ ...j })),
    evidence: record.evidence.map((e): ExecutionEvidence => ({
      id: e.id,
      nodeId: e.nodeId ?? '',
      criterionId: e.criterionId,
      source: e.source,
      observationType: e.observationType,
      expected: e.expected,
      observed: e.observed,
      method: e.method,
      verifierId: e.verifierId,
      result: e.result,
      observedAt: e.observedAt,
    })),
    artifacts: record.artifacts.map((a): ExecutionArtifact => ({
      path: a.path,
      sha256: a.sha256,
      bytes: a.bytes,
      mime: a.mime,
    })),
    approvals: record.approvals.map((a): ExecutionApproval => ({
      id: a.id,
      nodeId: a.nodeId,
      attemptId: a.attemptId,
      toolId: a.toolId,
      target: a.target,
      paramsHash: a.paramsHash,
      expiresAt: a.expiresAt,
      consumedAt: a.consumedAt,
      decision: a.decision,
      decidedBy: a.decidedBy,
    })),
    spans: record.spans.map((s) => ({ ...s })),
  };
}

function executeNodeTools(
  record: StoredBrowserRun,
  node: GraphNode,
  now: number,
): { ok: boolean; output: Record<string, unknown>; error?: string } {
  if (node.tool === 'fs.write') {
    const filePath = String(node.input.path ?? '');
    const content = String(node.input.content ?? '');
    const mime = typeof node.input.mime === 'string' ? node.input.mime : 'text/plain';
    record.workspaceFiles[filePath] = content;
    const sha256 = sha256LikeHex(content);
    const bytes = utf8Bytes(content);
    const existingIdx = record.artifacts.findIndex((a) => a.path === filePath);
    const artifact: ArtifactRecord = {
      id: `art_${uuidv7().slice(0, 8)}`,
      runId: record.run.id,
      nodeId: node.id,
      path: filePath,
      sha256,
      bytes,
      mime,
      metadata: { storedPath: `browser://${record.run.id}/${filePath}` },
      createdAt: now,
    };
    if (existingIdx >= 0) record.artifacts[existingIdx] = artifact;
    else record.artifacts.push(artifact);
    return { ok: true, output: { ok: true, path: filePath, sha256, bytes, mime } };
  }

  if (node.tool === 'text.render') {
    const filePath = String(node.input.path ?? '');
    let rendered = String(node.input.template ?? '');
    const sources = Array.isArray(node.input.sources) ? (node.input.sources as string[]) : [];
    for (const source of sources) {
      if (!(source in record.workspaceFiles)) {
        return { ok: false, output: { ok: false }, error: `render source ${source} does not exist` };
      }
      rendered = rendered.split(`{{source:${source}}}`).join(record.workspaceFiles[source]);
    }
    record.workspaceFiles[filePath] = rendered;
    const sha256 = sha256LikeHex(rendered);
    const bytes = utf8Bytes(rendered);
    record.artifacts.push({
      id: `art_${uuidv7().slice(0, 8)}`,
      runId: record.run.id,
      nodeId: node.id,
      path: filePath,
      sha256,
      bytes,
      mime: filePath.endsWith('.json') ? 'application/json' : 'text/plain',
      metadata: { storedPath: `browser://${record.run.id}/${filePath}` },
      createdAt: now,
    });
    return { ok: true, output: { ok: true, path: filePath, sha256, bytes } };
  }

  if (node.tool === 'fs.read') {
    const filePath = String(node.input.path ?? '');
    const content = record.workspaceFiles[filePath];
    if (content === undefined) {
      return { ok: false, output: { ok: false }, error: `file ${filePath} does not exist` };
    }
    return { ok: true, output: { ok: true, path: filePath, content: content.slice(0, 8000) } };
  }

  if (node.tool === 'fs.list') {
    return { ok: true, output: { ok: true, files: Object.keys(record.workspaceFiles) } };
  }

  return { ok: true, output: { ok: true } };
}

function verifyCriteria(
  record: StoredBrowserRun,
  nodeOutputs: Map<string, Record<string, unknown>>,
  executionComplete: boolean,
  now: number,
): VerificationReport {
  const registry = new VerifierRegistry();
  const qualification = getQualifiedVerifiers(registry);
  const artifactViews = record.artifacts.map((a) => ({
    path: a.path,
    sha256: a.sha256,
    bytes: a.bytes,
    mime: a.mime,
  }));

  for (const criterion of record.run.intent.acceptanceCriteria) {
    if (!criterion.check) continue;
    const verifier = registry.forCheck(criterion.check);
    if (!verifier) continue;
    const ownerNode = record.graph.nodes.find((n) => n.kind !== 'verification' && n.acceptance.includes(criterion.id));
    const ctx: VerificationContext = {
      runId: record.run.id,
      nodeId: ownerNode?.id ?? null,
      criterion,
      output: ownerNode ? (nodeOutputs.get(ownerNode.id) ?? null) : null,
      artifacts: artifactViews,
      readArtifact: (targetPath) => record.workspaceFiles[targetPath] ?? null,
    };
    const drafts = verifier.verify(ctx);
    for (const draft of drafts) {
      const nodeId = ownerNode?.id ?? null;
      const duplicate = record.evidence.some(
        (existing) =>
          existing.criterionId === criterion.id
          && existing.nodeId === nodeId
          && existing.verifierId === verifier.id
          && existing.verifierVersion === verifier.version
          && existing.method === draft.method
          && existing.result === draft.result
          && existing.observed === draft.observed,
      );
      if (duplicate) continue;
      record.evidence.push({
        id: `ev_${uuidv7().slice(0, 8)}`,
        runId: record.run.id,
        nodeId,
        criterionId: criterion.id,
        requirementId: null,
        source: draft.source,
        observationType: draft.observationType,
        expected: draft.expected,
        observed: draft.observed,
        method: draft.method,
        verifierId: verifier.id,
        verifierVersion: verifier.version,
        result: draft.result,
        confidence: draft.confidence,
        artifactRef: draft.artifactRef ?? null,
        observedAt: now,
        // Produced by a deterministic verifier running in this runtime, not by
        // model prose, so it carries no derived-from lineage.
        provenance: { trust: 'trusted' as const, derivedFrom: [] },
      });
    }
  }

  return evaluateCompletion({
    runId: record.run.id,
    revisionId: record.revision.id,
    spec: record.run.spec,
    criteria: record.run.intent.acceptanceCriteria,
    evidence: record.evidence,
    executionComplete,
    graph: record.graph,
    qualifiedVerifiers: qualification.qualified,
    now,
  });
}

function pumpRun(record: StoredBrowserRun): void {
  if (isRunTerminal(record.run.status) || record.run.status === 'SUSPENDED') {
    return;
  }

  const now = Date.now();
  moveRun(record, 'RUNNING', now);

  const nodeOutputs = new Map<string, Record<string, unknown>>();
  for (const attempt of record.attempts) {
    if (attempt.result.state === 'committed' && attempt.result.output && typeof attempt.result.output === 'object') {
      nodeOutputs.set(attempt.nodeId, attempt.result.output as Record<string, unknown>);
    }
  }

  const ordered = topologicalOrder(record.graph.nodes);
  const completedSet = new Set<string>(
    Object.entries(record.nodeStates)
      .filter(([, status]) => status === 'SUCCEEDED' || status === 'SKIPPED')
      .map(([id]) => id),
  );

  for (const node of ordered) {
    const currentStatus = record.nodeStates[node.id];
    if (currentStatus === 'SUCCEEDED' || currentStatus === 'FAILED' || currentStatus === 'CANCELLED' || currentStatus === 'SKIPPED') {
      continue;
    }

    const depsReady = node.dependencies.every((depId) => completedSet.has(depId));
    if (!depsReady) {
      record.nodeStates[node.id] = 'BLOCKED';
      continue;
    }

    if (node.requiresApproval) {
      const existingApproval = record.approvals.find((a) => a.nodeId === node.id);
      if (!existingApproval) {
        const approvalId = `apr_${uuidv7().slice(0, 8)}`;
        const target = String(node.input.path ?? node.title);
        record.approvals.push({
          id: approvalId,
          runId: record.run.id,
          nodeId: node.id,
          attemptId: null,
          principal: record.run.userId,
          toolId: node.tool ?? 'tool',
          operation: node.id,
          target,
          paramsHash: hashContent(node.input),
          scope: `envelope:${record.run.id}`,
          policyVersion: 'browser-runtime/1',
          expiresAt: now + APPROVAL_TTL_MS,
          consumedAt: null,
          decision: null,
          decidedBy: null,
          createdAt: now,
        });
        record.nodeStates[node.id] = 'WAITING_APPROVAL';
        moveRun(record, 'WAITING', now);
        appendJournal(record, 'approval_requested', node.id, null, {
          approvalId,
          toolId: node.tool ?? 'tool',
          target,
        }, now);
        return;
      }
      if (existingApproval.decision === null) {
        record.nodeStates[node.id] = 'WAITING_APPROVAL';
        moveRun(record, 'WAITING', now);
        return;
      }
      if (existingApproval.decision === 'denied') {
        record.nodeStates[node.id] = 'FAILED';
        moveRun(record, 'FAILED', now);
        record.run.error = `Approval denied for ${existingApproval.toolId} (${existingApproval.target}).`;
        appendJournal(record, 'node_failed', node.id, null, { reason: 'approval_denied' }, now);
        return;
      }
    }

    if (node.kind === 'verification') {
      const report = verifyCriteria(record, nodeOutputs, true, now);
      record.run.verdictReport = report;
      record.run.verdict = report.verdict;
      record.nodeStates[node.id] = 'SUCCEEDED';
      completedSet.add(node.id);
      record.spans.push({
        spanId: `span_${uuidv7().slice(0, 6)}`,
        kind: 'verification',
        name: node.title,
        status: 'ok',
      });
      appendJournal(record, 'verification_completed', node.id, null, {
        verdict: report.verdict,
      }, now);
      continue;
    }

    const attemptId = `att_${uuidv7().slice(0, 8)}`;
    const outcome = executeNodeTools(record, node, now);
    const attempt: ExecutionAttempt = {
      id: attemptId,
      nodeId: node.id,
      toolId: node.tool ?? 'runtime',
      status: outcome.ok ? 'SUCCEEDED' : 'FAILED',
      iteration: 1,
      effect: { kind: node.effect.kind },
      dispatch: { state: 'dispatched', at: now, externalRef: null },
      result: { state: outcome.ok ? 'committed' : 'failed', output: outcome.output },
      failure: outcome.ok ? null : { class: 'tool_error', message: outcome.error ?? 'Tool execution failed' },
      preparedAt: now,
      updatedAt: now,
    };
    record.attempts.push(attempt);

    if (!outcome.ok) {
      record.nodeStates[node.id] = 'FAILED';
      moveRun(record, 'FAILED', now);
      record.run.error = outcome.error ?? 'Tool execution failed';
      record.spans.push({
        spanId: `span_${uuidv7().slice(0, 6)}`,
        kind: 'node',
        name: node.title,
        status: 'error',
      });
      appendJournal(record, 'node_failed', node.id, attemptId, { error: record.run.error }, now);
      return;
    }

    nodeOutputs.set(node.id, outcome.output);
    record.nodeStates[node.id] = 'SUCCEEDED';
    completedSet.add(node.id);
    record.spans.push({
      spanId: `span_${uuidv7().slice(0, 6)}`,
      kind: 'node',
      name: node.title,
      status: 'ok',
    });
    appendJournal(record, 'node_succeeded', node.id, attemptId, {
      toolId: node.tool ?? 'runtime',
      path: node.input.path ?? null,
    }, now);
  }

  if (!record.run.verdictReport) {
    const report = verifyCriteria(record, nodeOutputs, true, now);
    record.run.verdictReport = report;
    record.run.verdict = report.verdict;
  }

  moveRun(record, 'SUCCEEDED', Date.now());
  appendJournal(record, 'run_completed', null, null, {
    status: 'SUCCEEDED',
    verdict: record.run.verdict,
  });
}

function getRunOrThrow(userId: string, runId: string): { runs: StoredBrowserRun[]; record: StoredBrowserRun; index: number } {
  const runs = readRuns(userId);
  const index = runs.findIndex((entry) => entry.run.id === runId);
  if (index === -1) {
    throw new Error('run not found');
  }
  return { runs, record: runs[index], index };
}

export const browserExecutionRuntime = {
  listRuns(userId: string, limit = 50): ExecutionRunSummary[] {
    return readRuns(userId)
      .sort((a, b) => b.run.updatedAt - a.run.updatedAt)
      .slice(0, limit)
      .map((entry) => ({
        id: entry.run.id,
        status: entry.run.status,
        verdict: entry.run.verdict,
        createdAt: entry.run.createdAt,
        updatedAt: entry.run.updatedAt,
        objective: entry.run.intent.normalizedObjective,
        parentRunId: entry.run.parentRunId,
        error: entry.run.error,
      }));
  },

  getSnapshot(userId: string, runId: string): ExecutionSnapshot {
    const { record } = getRunOrThrow(userId, runId);
    return toSnapshot(record);
  },

  getTrace(userId: string, runId: string): ExecutionTrace {
    const { record } = getRunOrThrow(userId, runId);
    const timeline = record.journal.map((entry, idx) => ({
      runSeq: entry.runSeq,
      ts: entry.ts,
      kind: entry.kind,
      nodeId: entry.nodeId,
      attemptId: entry.attemptId,
      parentRunSeq: idx > 0 ? record.journal[idx - 1].runSeq : null,
      payload: entry.payload,
    }));
    const text = timeline
      .map((t) => `#${t.runSeq} [${new Date(t.ts).toISOString()}] ${t.kind}${t.nodeId ? ` (${t.nodeId})` : ''}`)
      .join('\n');
    return {
      compatibility: {
        status: 'compatible',
        reasons: [],
        runtimeVersion: EXECUTION_RUNTIME_VERSION,
        appliedMigrations: [],
      },
      timeline,
      spans: record.spans.map((s) => ({ ...s })),
      text,
    };
  },

  createRun(
    userId: string,
    input: CreateExecutionRunInput,
  ): {
    runId?: string;
    snapshot?: ExecutionSnapshot;
    status?: string;
    questions?: string[];
    warnings?: string[];
  } {
    const now = Date.now();
    const compiled = compileTask({
      userId,
      request: {
        request: input.request,
        deliverables: input.deliverables,
        approvalsRequired: input.approvalsRequired,
        riskClass: input.riskClass,
      },
      tools: BROWSER_TOOLS,
      capabilities: new CapabilityRegistry(),
      now,
    });

    if (compiled.status === 'needs_clarification') {
      return {
        status: compiled.status,
        questions: compiled.problems,
        warnings: compiled.warnings,
      };
    }

    if (compiled.status === 'infeasible' || !compiled.graph || !compiled.spec || !compiled.revision) {
      throw new Error(compiled.problems.join(' ') || 'The compiler could not produce a runnable plan.');
    }

    const runId = `run_${uuidv7()}`;
    const nodeStates = Object.fromEntries(deriveNodeStatuses(compiled.graph, new Map())) as Record<string, NodeStatus>;
    const record: StoredBrowserRun = {
      run: {
        id: runId,
        userId,
        status: 'READY',
        intent: compiled.intent,
        spec: compiled.spec,
        verdict: null,
        verdictReport: null,
        error: null,
        createdAt: now,
        updatedAt: now,
        parentRunId: null,
        parentNodeId: null,
      },
      revision: compiled.revision,
      graph: compiled.graph,
      nodeStates,
      attempts: [],
      journal: [],
      evidence: [],
      artifacts: [],
      approvals: [],
      spans: [],
      workspaceFiles: {},
      runSeq: 0,
    };

    appendJournal(record, 'run_created', null, null, {
      objective: compiled.intent.normalizedObjective,
      mode: 'browser-runtime',
    }, now);
    appendJournal(record, 'plan_compiled', null, null, {
      revision: compiled.revision.revision,
      nodes: compiled.graph.nodes.length,
      graphHash: computeGraphHash(compiled.graph),
    }, now);

    pumpRun(record);

    const runs = readRuns(userId);
    runs.unshift(record);
    writeRuns(userId, runs);

    const snapshot = toSnapshot(record);
    return {
      runId,
      status: snapshot.run.status,
      snapshot,
      warnings: compiled.warnings,
    };
  },

  action(
    userId: string,
    runId: string,
    action: 'advance' | 'pause' | 'resume' | 'cancel' | 'reconcile',
  ): { ok: boolean; snapshot: ExecutionSnapshot } {
    const { runs, record } = getRunOrThrow(userId, runId);
    const now = Date.now();
    let ok = true;

    if (action === 'pause') {
      if (ACTIVE_STATUSES.has(record.run.status) && moveRun(record, 'SUSPENDED', now)) {
        appendJournal(record, 'run_paused', null, null, {}, now);
      } else {
        ok = false;
      }
    } else if (action === 'resume') {
      if (record.run.status === 'SUSPENDED' && moveRun(record, 'READY', now)) {
        appendJournal(record, 'run_resumed', null, null, {}, now);
        pumpRun(record);
      } else {
        ok = false;
      }
    } else if (action === 'cancel') {
      if (!isRunTerminal(record.run.status) && moveRun(record, 'CANCELLED', now)) {
        appendJournal(record, 'run_cancelled', null, null, {}, now);
      } else {
        ok = false;
      }
    } else if (action === 'advance' || action === 'reconcile') {
      pumpRun(record);
    }

    writeRuns(userId, runs);
    return { ok, snapshot: toSnapshot(record) };
  },

  decideApproval(
    userId: string,
    runId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
  ): { ok: boolean; reason: string | null; snapshot: ExecutionSnapshot | null } {
    const { runs, record } = getRunOrThrow(userId, runId);
    const approval = record.approvals.find((a) => a.id === approvalId);
    if (!approval) {
      return { ok: false, reason: 'approval not found', snapshot: toSnapshot(record) };
    }
    if (approval.consumedAt !== null || approval.decision !== null) {
      return { ok: false, reason: 'approval was already decided', snapshot: toSnapshot(record) };
    }

    const now = Date.now();
    approval.decision = decision;
    approval.consumedAt = now;
    approval.decidedBy = userId;
    appendJournal(record, 'approval_decided', approval.nodeId, null, {
      approvalId,
      decision,
    }, now);

    if (decision === 'approved') {
      record.nodeStates[approval.nodeId] = 'READY';
      moveRun(record, 'READY', now);
      pumpRun(record);
    } else {
      record.nodeStates[approval.nodeId] = 'FAILED';
      moveRun(record, 'FAILED', now);
      record.run.error = `Approval denied for ${approval.toolId} (${approval.target}).`;
    }

    writeRuns(userId, runs);
    return { ok: true, reason: null, snapshot: toSnapshot(record) };
  },

  simulate(userId: string, runId: string): ExecutionSimulation {
    const { record } = getRunOrThrow(userId, runId);
    const qualification = getQualifiedVerifiers();
    const report = evaluateCompletion({
      runId: record.run.id,
      revisionId: record.revision.id,
      spec: record.run.spec,
      criteria: record.run.intent.acceptanceCriteria,
      evidence: record.evidence,
      executionComplete: record.run.status === 'SUCCEEDED',
      graph: record.graph,
      qualifiedVerifiers: qualification.qualified,
      now: Date.now(),
    });
    const missing = record.graph.nodes
      .filter((n) => n.kind !== 'verification' && record.nodeStates[n.id] !== 'SUCCEEDED')
      .map((n) => n.id);
    return {
      runId: record.run.id,
      compatible: true,
      verdict: report.verdict,
      missing,
      reasons: report.reasons,
      executedToolCalls: 0,
      nodes: record.graph.nodes.map((n) => ({
        nodeId: n.id,
        source: 'recorded',
        status: record.nodeStates[n.id] ?? 'PENDING',
      })),
    };
  },

  fork(userId: string, runId: string, reason: string): { fork: { runId: string }; snapshot: ExecutionSnapshot } {
    const { runs, record } = getRunOrThrow(userId, runId);
    const now = Date.now();
    const forkId = `run_${uuidv7()}`;
    const clonedGraph: ExecutionGraph = JSON.parse(JSON.stringify(record.graph)) as ExecutionGraph;
    const clonedIntent: IntentContract = JSON.parse(JSON.stringify(record.run.intent)) as IntentContract;
    const clonedSpec: TaskSpec = JSON.parse(JSON.stringify(record.run.spec)) as TaskSpec;

    const forked: StoredBrowserRun = {
      run: {
        id: forkId,
        userId,
        status: 'READY',
        intent: clonedIntent,
        spec: clonedSpec,
        verdict: null,
        verdictReport: null,
        error: null,
        createdAt: now,
        updatedAt: now,
        parentRunId: record.run.id,
        parentNodeId: null,
      },
      revision: {
        ...record.revision,
        id: `rev_${uuidv7().slice(0, 8)}`,
        revision: record.revision.revision + 1,
        reason: reason || `forked from ${record.run.id}`,
        createdAt: now,
      },
      graph: clonedGraph,
      nodeStates: Object.fromEntries(deriveNodeStatuses(clonedGraph, new Map())) as Record<string, NodeStatus>,
      attempts: [],
      journal: [],
      evidence: [],
      artifacts: [],
      approvals: [],
      spans: [],
      workspaceFiles: {},
      runSeq: 0,
    };

    appendJournal(forked, 'run_forked', null, null, {
      parentRunId: record.run.id,
      reason,
    }, now);

    pumpRun(forked);

    runs.unshift(forked);
    writeRuns(userId, runs);
    return {
      fork: { runId: forkId },
      snapshot: toSnapshot(forked),
    };
  },
};
