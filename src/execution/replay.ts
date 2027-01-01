/**
 * Replay and observability.
 *
 * Three distinct operations, deliberately not one:
 *   reconstruct  — read the durable history and explain what happened;
 *   simulate     — re-run deterministic orchestration over recorded results,
 *                  never calling a tool;
 *   fork         — start a new run from a historical plan, with every external
 *                  action new and subject to current approvals.
 *
 * Old histories are never silently reinterpreted: an unrecognised node kind or
 * a missing graph makes compatibility explicit.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { uuidv7 } from '../lib/uuid';
import { computeFingerprints, computeGraphHash } from './graph';
import { VerifierRegistry, evaluateCompletion, getQualifiedVerifiers, type VerificationContext } from './verification';
import { deriveVerificationPlan } from './verification-plan';
import type { ExecutionKernel } from './kernel';
import type { ExecutionStore, RunRow } from './store';
import type {
  AttemptRecord,
  CompletionVerdict,
  ExecutionGraph,
  GraphNode,
  JournalEntry,
  PlanRevision,
  TraceSpan,
} from './types';
import { EXECUTION_RUNTIME_VERSION, NODE_TERMINAL } from './types';
import { replayMigrationRegistry, type ReplayMigrationRegistry } from './migrations';

const KNOWN_NODE_KINDS = new Set(['tool', 'render', 'delegate', 'approval', 'verification', 'note']);

export interface TimelineEntry {
  runSeq: number;
  ts: number;
  kind: JournalEntry['kind'];
  nodeId: string | null;
  attemptId: string | null;
  /** Journal sequence this entry causally follows, when it can be derived. */
  parentRunSeq: number | null;
  causationId: string | null;
  summary: string;
}

export interface ReplayCompatibility {
  status: 'compatible' | 'requires_migration' | 'incompatible';
  runtimeVersion: string | null;
  reasons: string[];
  /** Explicit versioned migrations applied to this history, in order. */
  appliedMigrations?: string[];
}

export interface ReconstructOptions {
  migrations?: ReplayMigrationRegistry;
}

export interface Reconstruction {
  run: RunRow;
  revisions: Array<{ revision: PlanRevision; graph: ExecutionGraph }>;
  timeline: TimelineEntry[];
  attempts: AttemptRecord[];
  spans: TraceSpan[];
  compatibility: ReplayCompatibility;
}

function summarize(entry: JournalEntry): string {
  const payload = entry.payload;
  switch (entry.kind) {
    case 'run_created':
      return `run created for "${String(payload.originalRequest ?? '').slice(0, 80)}"`;
    case 'plan_revision':
      return `plan revision ${String(payload.revision)} — ${String(payload.reason ?? '')}`;
    case 'run_status':
      return `run ${String(payload.from ?? '')}${payload.from ? ' -> ' : ''}${String(payload.to ?? '')}${payload.reason ? ` (${String(payload.reason)})` : ''}`;
    case 'attempt_prepared':
      return `${String(payload.toolId)} prepared (attempt ${String(payload.iteration)})`;
    case 'attempt_dispatched':
      return `${String(payload.toolId)} dispatched with fence ${String(payload.fencingToken)}`;
    case 'attempt_result':
      return `${String(payload.nodeId)} result committed`;
    case 'attempt_unknown':
      return `${String(payload.nodeId)} outcome unknown: ${String(payload.error ?? payload.reason ?? '')}`;
    case 'attempt_reconciled':
      return `${String(payload.nodeId)} reconciled as ${String(payload.state)}`;
    case 'attempt_aborted':
      return `${String(payload.nodeId)} attempt closed: ${String((payload.failure as { message?: string } | undefined)?.message ?? '')}`;
    case 'approval_requested':
      return `approval requested for ${String(payload.nodeId)}`;
    case 'approval_resolved':
      return `approval ${String(payload.approvalId)} ${String(payload.decision)}`;
    case 'verdict':
      return `verdict ${String(payload.verdict)}`;
    case 'verification':
      return `verification ${String(payload.verdict ?? '')}`;
    case 'evidence':
      return `evidence ${String(payload.source)} ${String(payload.result)}${payload.criterionId ? ` for ${String(payload.criterionId)}` : ''}`;
    case 'artifact':
      return `artifact ${String(payload.path)}`;
    case 'node_status':
      return `node ${String(payload.nodeId)} ${String(payload.status)}`;
    case 'recovery':
      return `recovery: ${String(payload.event)}`;
    case 'reconciliation':
      return `reconciliation: ${String(payload.event)}`;
    case 'budget':
      return `budget: ${String(payload.reason)}`;
    case 'error':
      return `error: ${String(payload.error ?? payload.reason ?? '')}`;
    default:
      return entry.kind;
  }
}

export function reconstructRun(
  store: ExecutionStore,
  runId: string,
  options: ReconstructOptions = {},
): Reconstruction | null {
  const run = store.getRun(runId);
  if (!run) return null;
  let revisions = store.listRevisions(runId);
  if (revisions.length === 0) return null;
  const journal = store.listJournal(runId);
  const attempts = store.listAttempts(runId);
  const attemptById = new Map(attempts.map((attempt) => [attempt.id, attempt]));

  const firstSeqByAttempt = new Map<string, number>();
  for (const entry of journal) {
    const attemptId = typeof entry.payload.attemptId === 'string' ? entry.payload.attemptId : null;
    if (attemptId && !firstSeqByAttempt.has(attemptId)) firstSeqByAttempt.set(attemptId, entry.runSeq);
  }

  const runtimeVersion =
    ([...journal].reverse().find((entry) => entry.kind === 'run_created')?.payload.runtimeVersion as
      | string
      | undefined) ?? null;
  const migrations = options.migrations ?? replayMigrationRegistry;
  const appliedMigrations: string[] = [];
  let migrationReason: string | null = null;

  // A recorded version that differs from this runtime is only replayable when
  // an explicit handler exists. Old rows without a version cannot be dated, so
  // they stay on the structural compatibility check below.
  if (runtimeVersion && runtimeVersion !== EXECUTION_RUNTIME_VERSION) {
    if (!migrations.has(runtimeVersion)) {
      migrationReason = `history was recorded by ${runtimeVersion}; current runtime is ${EXECUTION_RUNTIME_VERSION}`;
    } else {
      revisions = revisions.map((entry) => {
        const application = migrations.migrate(
          runtimeVersion,
          entry.graph,
          entry.revision.revision,
          EXECUTION_RUNTIME_VERSION,
        );
        if (!application) {
          migrationReason = `no replay migration from ${runtimeVersion} applied to revision ${entry.revision.revision}`;
          return entry;
        }
        appliedMigrations.push(...application.applied);
        return { ...entry, graph: application.graph };
      });
    }
  }

  const reasons: string[] = [];
  for (const { graph } of revisions) {
    for (const node of graph.nodes) {
      if (!KNOWN_NODE_KINDS.has(node.kind)) reasons.push(`unknown node kind ${node.kind} on ${node.id}`);
    }
  }
  const compatibility: ReplayCompatibility =
    reasons.length > 0
      ? { status: 'incompatible', runtimeVersion, reasons }
      : migrationReason
        ? { status: 'requires_migration', runtimeVersion, reasons: [migrationReason] }
        : {
            status: 'compatible',
            runtimeVersion,
            reasons: [],
            ...(appliedMigrations.length > 0 ? { appliedMigrations: [...new Set(appliedMigrations)] } : {}),
          };

  const timeline: TimelineEntry[] = journal.map((entry) => {
    const attemptId = typeof entry.payload.attemptId === 'string' ? entry.payload.attemptId : null;
    const causation = entry.causationId;
    let parentRunSeq: number | null = null;
    if (causation && attemptById.has(causation)) {
      parentRunSeq = firstSeqByAttempt.get(causation) ?? null;
    } else if (attemptId) {
      parentRunSeq = firstSeqByAttempt.get(attemptId) ?? null;
    }
    return {
      runSeq: entry.runSeq,
      ts: entry.ts,
      kind: entry.kind,
      nodeId: typeof entry.payload.nodeId === 'string' ? entry.payload.nodeId : null,
      attemptId,
      parentRunSeq: parentRunSeq !== null && parentRunSeq >= entry.runSeq ? null : parentRunSeq,
      causationId: causation,
      summary: summarize(entry),
    };
  });

  return {
    run,
    revisions,
    timeline,
    attempts,
    spans: store.listSpans(runId),
    compatibility,
  };
}

// ─── Deterministic simulation ──────────────────────────────────────────

export interface SimulationNode {
  nodeId: string;
  source: 'recorded' | 'missing' | 'non_deterministic';
  attemptId: string | null;
  status: string;
}

export interface SimulationResult {
  runId: string;
  compatible: boolean;
  verdict: CompletionVerdict;
  nodes: SimulationNode[];
  missing: string[];
  reasons: string[];
  /** Always zero: simulation never executes an external operation. */
  executedToolCalls: 0;
  checkedAt: number;
}

/**
 * Re-run orchestration and verification from recorded results.
 *
 * Every node must have a recorded committed result; if one is missing the
 * simulation stops UNVERIFIED instead of executing it. Artifacts are read only
 * from the immutable object store, never from the mutable workspace.
 */
export function simulateRun(
  store: ExecutionStore,
  runId: string,
  options: { verifiers?: VerifierRegistry; now?: number; migrations?: ReplayMigrationRegistry } = {},
): SimulationResult | null {
  const reconstruction = reconstructRun(store, runId, { migrations: options.migrations });
  if (!reconstruction) return null;
  const now = options.now ?? Date.now();
  const verifiers = options.verifiers ?? new VerifierRegistry();
  const run = reconstruction.run;
  const latest = reconstruction.revisions[reconstruction.revisions.length - 1];
  const graph = latest.graph;
  const attempts = reconstruction.attempts;
  const reasons: string[] = [];
  const nodes: SimulationNode[] = [];
  const missing: string[] = [];

  for (const node of graph.nodes) {
    if (node.kind === 'verification' || node.kind === 'approval' || node.kind === 'note') {
      nodes.push({ nodeId: node.id, source: 'non_deterministic', attemptId: null, status: 'skipped' });
      continue;
    }
    const recorded = [...attempts]
      .reverse()
      .find(
        (attempt) =>
          attempt.nodeId === node.id &&
          attempt.result.state === 'committed' &&
          (attempt.status === 'RESULT_PERSISTED' || attempt.status === 'CLOSED'),
      );
    if (!recorded) {
      missing.push(node.id);
      nodes.push({ nodeId: node.id, source: 'missing', attemptId: null, status: 'missing' });
      continue;
    }
    nodes.push({ nodeId: node.id, source: 'recorded', attemptId: recorded.id, status: recorded.status });
  }

  if (reconstruction.compatibility.status !== 'compatible') {
    return {
      runId,
      compatible: false,
      verdict: 'INCONCLUSIVE',
      nodes,
      missing,
      reasons: reconstruction.compatibility.reasons,
      executedToolCalls: 0,
      checkedAt: now,
    };
  }

  const artifacts = store.listArtifacts(runId);
  const artifactByPath = new Map(artifacts.map((artifact) => [artifact.path, artifact]));
  const artifactViews = artifacts.map((artifact) => ({
    path: artifact.path,
    sha256: artifact.sha256,
    bytes: artifact.bytes,
    mime: artifact.mime,
  }));
  const artifactContentCache = new Map<string, string | null>();
  const readRecordedArtifact = (artifactPath: string): string | null => {
    if (artifactContentCache.has(artifactPath)) return artifactContentCache.get(artifactPath) ?? null;
    const artifact = artifactByPath.get(artifactPath);
    const storedPath = artifact && typeof artifact.metadata.storedPath === 'string' ? artifact.metadata.storedPath : null;
    let value: string | null = null;
    if (artifact && storedPath && fs.existsSync(storedPath)) {
      const content = fs.readFileSync(storedPath, 'utf8');
      const digest = crypto.createHash('sha256').update(content).digest('hex');
      value = digest === artifact.sha256 ? content : null;
    }
    artifactContentCache.set(artifactPath, value);
    return value;
  };

  const nodeRecordById = new Map(nodes.map((candidate) => [candidate.nodeId, candidate]));
  const attemptById = new Map(attempts.map((candidate) => [candidate.id, candidate]));
  const criterionById = new Map(run.intent.acceptanceCriteria.map((candidate) => [candidate.id, candidate]));

  // Re-run deterministic verifiers over the recorded outputs.
  for (const node of graph.nodes) {
    const recorded = nodeRecordById.get(node.id);
    if (!recorded || recorded.source !== 'recorded' || !recorded.attemptId) continue;
    const attempt = attemptById.get(recorded.attemptId);
    if (!attempt) continue;
    for (const criterionId of node.acceptance) {
      const criterion = criterionById.get(criterionId);
      if (!criterion?.check) continue;
      const verifier = verifiers.forCheck(criterion.check);
      if (!verifier) continue;
      const context: VerificationContext = {
        runId,
        nodeId: node.id,
        criterion,
        output: attempt.result.output,
        artifacts: artifactViews,
        readArtifact: readRecordedArtifact,
      };
      verifier.verify(context);
    }
  }

  const unknownAttempt = attempts.find(
    (attempt) => attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING',
  );
  const evidence = store.listEvidence(runId);
  const report = evaluateCompletion({
    runId,
    revisionId: latest.revision.id,
    spec: run.spec,
    criteria: run.intent.acceptanceCriteria,
    evidence,
    executionComplete: missing.length === 0,
    graph,
    qualifiedVerifiers: getQualifiedVerifiers(verifiers).qualified,
    // Missing history is incomplete evidence, not a policy block; an unknown
    // external outcome is genuinely blocked pending reconciliation.
    blockedReason: unknownAttempt ? `attempt ${unknownAttempt.id} has an unresolved outcome` : null,
    now,
  });
  if (missing.length > 0) {
    reasons.push(`simulation cannot continue: ${missing.length} node(s) have no recorded result`);
  }
  reasons.push(...report.reasons);
  return {
    runId,
    compatible: true,
    verdict: report.verdict,
    nodes,
    missing,
    reasons,
    executedToolCalls: 0,
    checkedAt: now,
  };
}

// ─── Forked execution ──────────────────────────────────────────────────

export interface ForkResult {
  originalRunId: string;
  runId: string;
  revisionId: string;
  reason: string;
}

/**
 * Create a new run from a historical plan. The original run's rows are never
 * written: the fork gets fresh ids and its own journal. Completed historical
 * results are intentionally not copied, because every external operation in a
 * fork must be a new operation with its own approval.
 */
export function forkRun(
  store: ExecutionStore,
  kernel: ExecutionKernel,
  runId: string,
  reason = 'forked from history',
): ForkResult {
  const reconstruction = reconstructRun(store, runId);
  if (!reconstruction) throw new Error(`run ${runId} does not exist`);
  const original = reconstruction.run;
  if (reconstruction.compatibility.status !== 'compatible') {
    throw new Error(
      `run ${runId} cannot be forked: ${reconstruction.compatibility.status} (${reconstruction.compatibility.reasons.join('; ')})`,
    );
  }
  const latest = reconstruction.revisions[reconstruction.revisions.length - 1];
  if (!latest) throw new Error(`run ${runId} has no plan revision`);
  const now = Date.now();
  const newRunId = `run_${uuidv7()}`;
  const newIntent = {
    ...structuredClone(original.intent),
    id: `intent_${uuidv7()}`,
    createdAt: now,
    supersedes: original.intent.id,
  };
  const newSpec = {
    ...structuredClone(original.spec),
    id: `spec_${uuidv7()}`,
    intentId: newIntent.id,
    createdAt: now,
  };
  const graphNodes: GraphNode[] = structuredClone(latest.graph.nodes);
  const graph: ExecutionGraph = {
    id: `graph_${uuidv7()}`,
    runId: newRunId,
    revision: 1,
    createdAt: now,
    nodes: graphNodes,
    compensations: latest.graph.compensations,
    graphHash: computeGraphHash({ nodes: graphNodes, compensations: latest.graph.compensations }),
    nodeFingerprints: {},
  };
  graph.nodeFingerprints = computeFingerprints(graph, newIntent.acceptanceCriteria);
  const revision: PlanRevision = {
    id: `rev_${uuidv7()}`,
    runId: newRunId,
    revision: 1,
    previousRevision: null,
    reason: `${reason} (source run ${runId}@${latest.revision.id})`,
    changedNodes: graphNodes.map((node) => ({ nodeId: node.id, change: 'added' as const })),
    preservedNodes: [],
    invalidatedNodes: [],
    addedNodes: graphNodes.map((node) => node.id),
    removedNodes: [],
    dependencyChanges: [],
    assumptions: newIntent.assumptions,
    approvalRequired: graphNodes.some((node) => node.requiresApproval),
    createdAt: now,
    graphHash: graph.graphHash,
  };
  const created = kernel.createRun({
    status: 'compiled',
    intent: newIntent,
    spec: newSpec,
    graph,
    revision,
    problems: [],
    warnings: [`forked from ${runId}`],
    verificationPlan: deriveVerificationPlan(newIntent),
    discovered: [],
  });
  kernel.store.appendJournal({
    runId: newRunId,
    ts: now,
    kind: 'note',
    causationId: null,
    correlationId: runId,
    payload: {
      event: 'fork_created',
      sourceRunId: runId,
      sourceRevisionId: latest.revision.id,
      reason,
    },
  });
  return { originalRunId: runId, runId: created.runId, revisionId: created.revisionId, reason };
}

/** A compact text reconstruction, useful for logs and the studio. */
export function renderTimeline(reconstruction: Reconstruction): string {
  const lines = reconstruction.timeline.map((entry) => {
    const depth = entry.parentRunSeq === null ? 0 : 1;
    return `${'  '.repeat(depth)}[${entry.runSeq}] ${new Date(entry.ts).toISOString()} ${entry.kind}: ${entry.summary}`;
  });
  return [
    `run ${reconstruction.run.id} — ${reconstruction.run.status} (${reconstruction.run.verdict ?? 'no verdict'})`,
    `compatibility: ${reconstruction.compatibility.status}`,
    ...lines,
  ].join('\n');
}

export function terminalNodes(graph: ExecutionGraph, states: ReadonlyMap<string, string>): string[] {
  return graph.nodes.filter((node) => NODE_TERMINAL.includes((states.get(node.id) as never) ?? 'BLOCKED')).map((node) => node.id);
}
