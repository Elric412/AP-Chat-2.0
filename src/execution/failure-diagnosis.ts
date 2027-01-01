/**
 * Failure Intelligence: evidence-backed causal diagnosis.
 *
 * Diagnosis reads recorded facts — journal, attempts, spans, evidence,
 * provider classifications, context manifests and change sets — and emits
 * ranked hypotheses with explicit confidence. It never mutates execution
 * state, never authorizes a retry, and never presents a correlation as
 * causation. When the telemetry cannot support a conclusion, the diagnosis
 * says so and lists what is missing.
 */

import {
  predictFailure,
  stepsFromJournal,
  type FailurePrediction,
} from './failure-prediction';
import type {
  AttemptRecord,
  CompletionVerdict,
  EvidenceRecord,
  ExecutionGraph,
  JournalEntry,
  NodeStatus,
  RunStatus,
  TraceSpan,
} from './types';
import type { ContextRequestManifest, ManifestCandidate } from '../context-intelligence/observatory';
import { compareManifests } from '../context-intelligence/observatory';
import type { ChangeSetState, WorkspaceChangeSet, ChangeSetEntry } from './workspace-changes';
import { evidenceRef, PROVENANCE_SCHEMA_VERSION, type EvidenceReference } from './provenance';
import type { OperationalStore, StoredContextRequest } from './operational-store';
import type { ExecutionStore, RunRow } from './store';

export const FAILURE_TAXONOMY_VERSION = 'failure-taxonomy/1';
export const DIAGNOSIS_SCHEMA_VERSION = 1;

export type FailureDomain =
  | 'intent'
  | 'context'
  | 'model_provider'
  | 'tool'
  | 'orchestration'
  | 'workspace'
  | 'verification'
  | 'persistence';

export interface FailureCategoryDefinition {
  readonly id: string;
  readonly domain: FailureDomain;
  readonly label: string;
  readonly description: string;
}

export const FAILURE_CATEGORIES: readonly FailureCategoryDefinition[] = [
  // Intent and planning
  { id: 'intent.misunderstood_objective', domain: 'intent', label: 'Misunderstood objective', description: 'The execution pursued a different goal than the user asked for.' },
  { id: 'intent.missing_requirement', domain: 'intent', label: 'Missing requirement', description: 'A stated requirement was never captured in the plan.' },
  { id: 'intent.incorrect_decomposition', domain: 'intent', label: 'Incorrect decomposition', description: 'The task was split into steps that do not produce the deliverable.' },
  { id: 'intent.invalid_dependency_graph', domain: 'intent', label: 'Invalid dependency graph', description: 'Node dependencies are missing, cyclic or wrong.' },
  { id: 'intent.incomplete_task_plan', domain: 'intent', label: 'Incomplete task plan', description: 'The plan omits necessary work.' },
  { id: 'intent.incorrect_execution_strategy', domain: 'intent', label: 'Incorrect execution strategy', description: 'A valid plan was executed with the wrong strategy.' },
  // Context and memory
  { id: 'context.missing_required_context', domain: 'context', label: 'Missing required context', description: 'Information needed for the step was not in the request.' },
  { id: 'context.incorrect_retrieval', domain: 'context', label: 'Incorrect retrieval', description: 'Retrieval returned the wrong material.' },
  { id: 'context.irrelevant_retrieval', domain: 'context', label: 'Irrelevant retrieval', description: 'Retrieved material did not relate to the task.' },
  { id: 'context.stale_information', domain: 'context', label: 'Stale information', description: 'The model used an outdated revision of a source.' },
  { id: 'context.truncation', domain: 'context', label: 'Context truncation', description: 'Required content was cut before dispatch.' },
  { id: 'context.compression_loss', domain: 'context', label: 'Compression loss', description: 'Compressed context may have lost detail; not provable from metadata alone.' },
  { id: 'context.budget_exhausted', domain: 'context', label: 'Context budget exhausted', description: 'The request or window budget was exhausted.' },
  { id: 'context.conflicting_instructions', domain: 'context', label: 'Conflicting instructions', description: 'Two admitted instructions disagree.' },
  { id: 'context.missing_project_knowledge', domain: 'context', label: 'Missing project knowledge', description: 'Project Brain or workspace facts were not admitted.' },
  // Model and provider
  { id: 'model.provider_timeout', domain: 'model_provider', label: 'Provider timeout', description: 'The model provider did not answer in time.' },
  { id: 'model.authentication_failure', domain: 'model_provider', label: 'Authentication failure', description: 'The provider rejected the credential.' },
  { id: 'model.rate_limit', domain: 'model_provider', label: 'Rate limit', description: 'An account, free-tier or per-minute limit blocked the request.' },
  { id: 'model.insufficient_credits', domain: 'model_provider', label: 'Insufficient credits', description: 'The account has no budget for the request.' },
  { id: 'model.unsupported_model', domain: 'model_provider', label: 'Unsupported model', description: 'The selected model is unavailable or unknown to the provider.' },
  { id: 'model.malformed_structured_output', domain: 'model_provider', label: 'Malformed structured output', description: 'The model returned output that did not parse.' },
  { id: 'model.invalid_tool_call', domain: 'model_provider', label: 'Invalid tool call', description: 'The model emitted an invalid or unsupported tool call.' },
  { id: 'model.tool_call_protocol_mismatch', domain: 'model_provider', label: 'Tool-call protocol mismatch', description: 'Tool schemas or protocol versions disagreed between compile and dispatch.' },
  { id: 'model.capability_mismatch', domain: 'model_provider', label: 'Model capability mismatch', description: 'The model lacks a capability the execution requires.' },
  { id: 'model.provider_refusal', domain: 'model_provider', label: 'Provider refusal', description: 'The provider refused the request for policy or safety reasons.' },
  { id: 'model.transport_failure', domain: 'model_provider', label: 'Transport failure', description: 'The request failed in transport with an unknown or uncertain outcome.' },
  // Tool and capability
  { id: 'tool.invalid_arguments', domain: 'tool', label: 'Invalid arguments', description: 'A tool call carried arguments that failed validation.' },
  { id: 'tool.unavailable', domain: 'tool', label: 'Tool unavailable', description: 'The tool was not registered or not available.' },
  { id: 'tool.contract_mismatch', domain: 'tool', label: 'Tool contract mismatch', description: 'The tool input or output did not match its declared contract.' },
  { id: 'tool.permission_denied', domain: 'tool', label: 'Permission denied', description: 'Policy or the permission envelope refused the tool.' },
  { id: 'tool.approval_denied', domain: 'tool', label: 'Approval denied', description: 'A required exact-action approval was denied or expired.' },
  { id: 'tool.execution_failure', domain: 'tool', label: 'Tool execution failure', description: 'The tool ran and failed.' },
  { id: 'tool.retry_exhausted', domain: 'tool', label: 'Retry exhausted', description: 'A tool kept failing until its attempt budget ran out.' },
  { id: 'tool.result_parsing_failure', domain: 'tool', label: 'Tool result parsing failure', description: 'The tool result could not be parsed or interpreted.' },
  // Orchestration
  { id: 'orchestration.premature_stop', domain: 'orchestration', label: 'Execution stopped prematurely', description: 'The loop ended while work remained.' },
  { id: 'orchestration.repeated_actions', domain: 'orchestration', label: 'Repeated actions', description: 'The same action repeated without progress.' },
  { id: 'orchestration.deadlock', domain: 'orchestration', label: 'Deadlock or stalled dependency', description: 'A dependency never became ready.' },
  { id: 'orchestration.child_agent_failure', domain: 'orchestration', label: 'Child-agent failure', description: 'A delegated child run failed.' },
  { id: 'orchestration.swarm_coordination_failure', domain: 'orchestration', label: 'Swarm coordination failure', description: 'Agents in the swarm did not coordinate.' },
  { id: 'orchestration.result_aggregation_error', domain: 'orchestration', label: 'Result aggregation error', description: 'Child results were merged incorrectly.' },
  { id: 'orchestration.budget_exhausted', domain: 'orchestration', label: 'Execution budget exhausted', description: 'The run hit its tool, node, time or token budget.' },
  { id: 'orchestration.cancellation_propagation_defect', domain: 'orchestration', label: 'Cancellation not propagated', description: 'A cancelled run left work dispatched or unresolved.' },
  // Workspace and mutations
  { id: 'workspace.file_conflict', domain: 'workspace', label: 'File conflict', description: 'A file changed between capture and promotion.' },
  { id: 'workspace.stale_revision', domain: 'workspace', label: 'Stale workspace revision', description: 'A mutation targeted an outdated revision.' },
  { id: 'workspace.invalid_path', domain: 'workspace', label: 'Invalid path', description: 'A mutation path escaped the workspace or was malformed.' },
  { id: 'workspace.partial_mutation', domain: 'workspace', label: 'Partial mutation', description: 'Some files changed and some did not.' },
  { id: 'workspace.missing_preimage', domain: 'workspace', label: 'Missing preimage', description: 'The file content before the mutation was not preserved.' },
  { id: 'workspace.artifact_persistence_failure', domain: 'workspace', label: 'Artifact persistence failure', description: 'A deliverable could not be stored.' },
  { id: 'workspace.promotion_failure', domain: 'workspace', label: 'Promotion failure', description: 'Promotion to the base workspace failed or stalled.' },
  { id: 'workspace.concurrent_modification', domain: 'workspace', label: 'Concurrent modification', description: 'Another writer changed the file during the operation.' },
  { id: 'workspace.rollback_conflict', domain: 'workspace', label: 'Rollback conflict', description: 'Rollback was blocked to protect newer file state.' },
  // Verification
  { id: 'verification.criterion_not_met', domain: 'verification', label: 'Acceptance criterion not met', description: 'A mandatory criterion failed its check.' },
  { id: 'verification.test_failure', domain: 'verification', label: 'Test failure', description: 'A test or build check failed.' },
  { id: 'verification.missing_evidence', domain: 'verification', label: 'Missing evidence', description: 'A mandatory criterion has no supporting observation.' },
  { id: 'verification.inconclusive', domain: 'verification', label: 'Inconclusive verification', description: 'The verification mechanism could not decide.' },
  { id: 'verification.false_completion_claim', domain: 'verification', label: 'False completion claim', description: 'The run reported success without verified evidence.' },
  { id: 'verification.incorrect_evidence_association', domain: 'verification', label: 'Incorrect evidence association', description: 'Evidence was attached to the wrong criterion or node.' },
  // Persistence and recovery
  { id: 'persistence.lost_event', domain: 'persistence', label: 'Lost event', description: 'A journal or operational record is missing.' },
  { id: 'persistence.duplicate_dispatch', domain: 'persistence', label: 'Duplicate dispatch', description: 'An attempt was dispatched more than once.' },
  { id: 'persistence.inconsistent_state', domain: 'persistence', label: 'Inconsistent state', description: 'Durable records disagree with the filesystem or each other.' },
  { id: 'persistence.failed_recovery', domain: 'persistence', label: 'Failed recovery', description: 'Startup or run recovery could not reconcile state.' },
  { id: 'persistence.unknown_external_outcome', domain: 'persistence', label: 'Unknown external outcome', description: 'A dispatched attempt may have had an effect whose outcome is unresolved.' },
  { id: 'persistence.lease_conflict', domain: 'persistence', label: 'Lease or fencing conflict', description: 'A stale worker was rejected by the host fence.' },
  { id: 'persistence.outbox_failure', domain: 'persistence', label: 'Outbox processing failure', description: 'Queued work could not be advanced.' },
];

const CATEGORY_BY_ID = new Map(FAILURE_CATEGORIES.map((category) => [category.id, category]));

export function failureCategory(id: string): FailureCategoryDefinition | null {
  return CATEGORY_BY_ID.get(id) ?? null;
}

export type DiagnosisConfidence = 'confirmed' | 'strongly_supported' | 'likely' | 'hypothesis' | 'unknown';

const CONFIDENCE_RANK: Record<DiagnosisConfidence, number> = {
  confirmed: 4,
  strongly_supported: 3,
  likely: 2,
  hypothesis: 1,
  unknown: 0,
};

export const CONFIDENCE_LABELS: Record<DiagnosisConfidence, string> = {
  confirmed: 'Confirmed',
  strongly_supported: 'Strongly supported',
  likely: 'Likely',
  hypothesis: 'Hypothesis',
  unknown: 'Unknown',
};

export type RemediationClass = 'safe_diagnostic' | 'existing_recovery' | 'requires_approval' | 'manual';

export interface RemediationStep {
  readonly id: string;
  readonly class: RemediationClass;
  readonly action: string;
  readonly rationale: string;
  readonly target?: string;
}

export interface DiagnosisEvidence {
  readonly ref: EvidenceReference;
  readonly observation: string;
}

export interface DiagnosisHypothesis {
  readonly id: string;
  readonly categoryId: string;
  readonly domain: FailureDomain | 'explicit';
  readonly label: string;
  readonly statement: string;
  readonly confidence: DiagnosisConfidence;
  readonly affectedComponent: string;
  readonly impact: string;
  readonly evidence: readonly DiagnosisEvidence[];
  readonly contributingFactors: readonly string[];
  readonly remediation: readonly RemediationStep[];
}

export interface TrajectoryStep {
  readonly index: number;
  readonly at: number;
  readonly kind: string;
  readonly summary: string;
  readonly refs: readonly EvidenceReference[];
  readonly expected: string | null;
  readonly observed: string | null;
}

export interface TrajectoryCoverage {
  readonly level: 'full' | 'partial' | 'minimal';
  readonly missing: readonly string[];
}

export interface TrajectoryReconstruction {
  readonly runId: string;
  readonly complete: boolean;
  readonly coverage: TrajectoryCoverage;
  readonly steps: readonly TrajectoryStep[];
  readonly likelyFailureBoundary: string | null;
}

export interface ProviderFailureObservation {
  readonly id: string;
  readonly kind: string;
  readonly domain: string;
  readonly providerId: string | null;
  readonly modelId: string | null;
  readonly message: string | null;
  readonly at: number;
  readonly requestId: string | null;
}

export interface ChangeSetObservation {
  readonly changeSet: WorkspaceChangeSet;
  readonly entries: readonly ChangeSetEntry[];
}

export interface DiagnosisInput {
  readonly run: RunRow;
  readonly graph: ExecutionGraph | null;
  readonly nodeStates: Readonly<Record<string, NodeStatus>>;
  readonly attempts: readonly AttemptRecord[];
  readonly journal: readonly JournalEntry[];
  readonly evidence: readonly EvidenceRecord[];
  readonly artifacts: readonly { readonly path: string; readonly sha256: string }[];
  readonly spans: readonly TraceSpan[];
  readonly childRuns: readonly { readonly id: string; readonly status: RunStatus; readonly verdict: string | null; readonly error: string | null }[];
  readonly providerFailures: readonly ProviderFailureObservation[];
  readonly contextRequests: readonly StoredContextRequest[];
  readonly changeSets: readonly ChangeSetObservation[];
  readonly explicitSignals?: readonly {
    readonly categoryId: string;
    readonly confidence: DiagnosisConfidence;
    readonly statement: string;
    readonly evidence?: readonly DiagnosisEvidence[];
    readonly affectedComponent?: string;
  }[];
  readonly now?: number;
}

export interface FailureDiagnosis {
  readonly schemaVersion: number;
  readonly id: string;
  readonly runId: string;
  readonly taxonomyVersion: string;
  readonly generatedAt: number;
  readonly outcomeKind: 'failure' | 'verified_success' | 'uncertain';
  readonly outcome: {
    readonly status: RunStatus;
    readonly verdict: CompletionVerdict | string | null;
    readonly executionComplete: boolean;
    readonly error: string | null;
  };
  readonly observedFailure: string;
  readonly primaryCause: DiagnosisHypothesis | null;
  readonly hypotheses: readonly DiagnosisHypothesis[];
  readonly contributingFactors: readonly DiagnosisHypothesis[];
  readonly affectedComponents: readonly string[];
  readonly impact: string;
  readonly confidence: DiagnosisConfidence;
  readonly evidenceCoverage: TrajectoryCoverage;
  readonly recommendedActions: readonly RemediationStep[];
  readonly trajectory: TrajectoryReconstruction;
  readonly boundaryLinks: {
    readonly providerRequestIds: readonly string[];
    readonly contextSnapshotIds: readonly string[];
    readonly changeSetIds: readonly string[];
    readonly workspaceRevisionIds: readonly string[];
  };
  readonly insufficientEvidence: boolean;
  readonly missingTelemetry: readonly string[];
  readonly policy: { readonly advisoryOnly: true; readonly automaticActions: readonly string[] };
}

// ─── Evidence helpers ──────────────────────────────────────────────────

function journalText(entry: JournalEntry): string {
  const payload = entry.payload;
  const error = typeof payload.error === 'string' ? payload.error : '';
  const message = typeof payload.message === 'string' ? payload.message : '';
  return error || message;
}

function providerCategoryForKind(kind: string): { categoryId: string; label: string } {
  switch (kind) {
    case 'auth':
      return { categoryId: 'model.authentication_failure', label: 'Authentication failure' };
    case 'account_rate_limit':
    case 'free_tier_rate_limit':
    case 'rate_limit':
      return { categoryId: 'model.rate_limit', label: 'Rate limit' };
    case 'insufficient_credits':
    case 'request_budget':
      return { categoryId: 'model.insufficient_credits', label: 'Insufficient credits' };
    case 'model_unavailable':
      return { categoryId: 'model.unsupported_model', label: 'Unsupported model' };
    case 'context_length':
      return { categoryId: 'context.budget_exhausted', label: 'Context window exceeded' };
    case 'transient_server':
    case 'upstream_capacity':
      return { categoryId: 'model.provider_timeout', label: 'Provider upstream failure' };
    case 'aborted':
      return { categoryId: 'model.transport_failure', label: 'Transport failure' };
    case 'safety':
      return { categoryId: 'model.provider_refusal', label: 'Provider refusal' };
    case 'bad_request':
      return { categoryId: 'model.capability_mismatch', label: 'Provider rejected the request' };
    default:
      return { categoryId: 'model.transport_failure', label: 'Provider request failure' };
  }
}

function remediationFor(categoryId: string, target?: string): RemediationStep[] {
  const steps: RemediationStep[] = [];
  const add = (klass: RemediationClass, id: string, action: string, rationale: string, stepTarget?: string): void => {
    steps.push({ id: `${id}${stepTarget ? `:${stepTarget}` : ''}`, class: klass, action, rationale, ...(stepTarget ? { target: stepTarget } : {}) });
  };
  if (categoryId.startsWith('context.')) {
    add('safe_diagnostic', 'inspect-context-manifest', 'Inspect the context manifest for the failed request.', 'Included and omitted candidates with reasons show whether the information was available.', target);
    add('safe_diagnostic', 'compare-context-requests', 'Compare this request with the previous request in the run.', 'Shows what changed between the failed call and the last good one.', target);
    add('existing_recovery', 'gather-context-via-policy', 'Gather the missing context through the existing context policy.', 'Retrieval must still respect budget, trust and permission policy.');
    add('requires_approval', 'raise-context-budget', 'Raise the context budget or choose a larger-window route.', 'A budget or route change alters the execution contract and needs approval.');
  } else if (categoryId.startsWith('model.')) {
    add('safe_diagnostic', 'inspect-provider-classification', 'Inspect the provider failure classification and request manifest.', 'The classified kind determines whether waiting, switching route or fixing credentials is appropriate.');
    add('requires_approval', 'switch-provider-route', 'Switch the provider route through existing routing policy.', 'Provider selection and credentials are user-owned settings.');
    add('manual', 'fix-provider-credentials', 'Verify the provider credential and account limits.', 'Credential and billing problems cannot be repaired by execution retries.');
    add('existing_recovery', 'reconcile-uncertain-transport', 'Reconcile an uncertain transport outcome before any retry.', 'A failed request may still have reached the provider.');
  } else if (categoryId.startsWith('tool.')) {
    add('safe_diagnostic', 'inspect-tool-attempts', 'Inspect the failed tool attempts, their inputs hash and outputs.', 'The attempt record carries the exact input hash and failure class.', target);
    add('existing_recovery', 'retry-through-policy', 'Retry only within the existing retry policy and effect semantics.', 'Retries stay bounded by the attempt budget and idempotency rules.');
    add('requires_approval', 'resolve-permission-or-approval', 'Ask the user to grant the required permission or approval.', 'Authorization changes require the user.');
  } else if (categoryId.startsWith('workspace.')) {
    add('safe_diagnostic', 'inspect-workspace-changes', 'Inspect the workspace change set, preimages and current file hashes.', 'The change set shows exactly which files changed and whether newer edits conflict.', target);
    add('requires_approval', 'rollback-change-set', 'Request a conflict-aware rollback of the affected change set.', 'Rollback changes workspace files and must preserve newer user work.', target);
    add('manual', 'resolve-workspace-conflict', 'Resolve the file conflict manually or through a three-way merge.', 'Automatic resolution is unsafe when both sides changed the same region.');
  } else if (categoryId.startsWith('verification.')) {
    add('existing_recovery', 'rerun-verification', 'Re-run the affected verification with the existing verifiers.', 'A failed check may be a verification-mechanism fault rather than a wrong deliverable.', target);
    add('safe_diagnostic', 'inspect-evidence', 'Inspect the recorded evidence for each mandatory criterion.', 'Shows which criteria passed, failed or have no evidence.', target);
    add('manual', 'address-failing-criterion', 'Address the failing criterion or produce the missing evidence.', 'Completion requires trusted evidence; a model claim is not evidence.');
  } else if (categoryId.startsWith('orchestration.')) {
    add('safe_diagnostic', 'inspect-execution-trace', 'Inspect the reconstructed execution trajectory and the failing transition.', 'The journal shows the last recorded transition and the gap after it.', target);
    add('existing_recovery', 'resume-through-kernel', 'Resume, reconcile or advance the run through the execution kernel.', 'Kernel recovery keeps budgets, fencing and verification intact.');
    add('requires_approval', 'replan-or-adjust-budget', 'Replan the objective or adjust the execution budget.', 'Plan and budget changes alter the authorized execution.');
  } else if (categoryId.startsWith('persistence.')) {
    add('existing_recovery', 'reconcile-run', 'Run kernel reconciliation and inspect unresolved attempts.', 'Unknown external effects must be reconciled, never blindly retried.');
    add('safe_diagnostic', 'inspect-recovery-records', 'Inspect recovery and reconciliation journal entries.', 'Shows whether fencing, recovery or outbox processing failed.');
    add('manual', 'quarantine-unknown-effect', 'Inspect the external system before retrying any operation with an unknown effect.', 'A filesystem or state rollback does not compensate an external side effect.');
  } else {
    add('safe_diagnostic', 'inspect-execution-trace', 'Inspect the reconstructed execution trajectory.', 'Start from recorded events, not from assumptions.');
    add('manual', 'review-objective-and-plan', 'Review the original objective, requirements and plan revision.', 'Intent and planning causes usually need a human decision.');
  }
  return steps;
}

function evidenceEntry(kind: EvidenceReference['kind'], id: string, runId: string, observation: string): DiagnosisEvidence {
  return { ref: evidenceRef(kind, id, { runId }), observation };
}

interface HypothesisDraft {
  categoryId: string;
  statement: string;
  confidence: DiagnosisConfidence;
  affectedComponent: string;
  impact: string;
  evidence: DiagnosisEvidence[];
  contributingFactors?: string[];
  remediation?: RemediationStep[];
  domain?: FailureDomain | 'explicit';
  label?: string;
}

function finalizeHypothesis(draft: HypothesisDraft, index: number): DiagnosisHypothesis {
  const category = CATEGORY_BY_ID.get(draft.categoryId);
  return {
    id: `hyp_${index}_${draft.categoryId}`,
    categoryId: draft.categoryId,
    domain: draft.domain ?? category?.domain ?? 'orchestration',
    label: draft.label ?? category?.label ?? draft.categoryId,
    statement: draft.statement,
    confidence: draft.confidence,
    affectedComponent: draft.affectedComponent,
    impact: draft.impact,
    evidence: draft.evidence,
    contributingFactors: draft.contributingFactors ?? [],
    remediation: draft.remediation ?? remediationFor(draft.categoryId),
  };
}

// ─── Trajectory reconstruction ─────────────────────────────────────────

export function reconstructTrajectory(input: {
  readonly run: RunRow;
  readonly journal: readonly JournalEntry[];
  readonly attempts: readonly AttemptRecord[];
  readonly spans: readonly TraceSpan[];
  readonly contextRequests: readonly StoredContextRequest[];
  readonly changeSets: readonly ChangeSetObservation[];
}): TrajectoryReconstruction {
  const runId = input.run.id;
  const steps: Array<{
    index: number;
    at: number;
    kind: string;
    summary: string;
    refs: EvidenceReference[];
    expected: string | null;
    observed: string | null;
    sortSeq: number;
  }> = [];
  const missing: string[] = [];
  let index = 0;
  const push = (at: number, kind: string, summary: string, refs: EvidenceReference[], expected: string | null = null, observed: string | null = null, sortSeq?: number): void => {
    steps.push({ index: index++, at, kind, summary, refs, expected, observed, sortSeq: sortSeq ?? at });
  };

  if (input.journal.length === 0) missing.push('execution journal');
  for (const entry of input.journal) {
    const payload = entry.payload;
    const refs = [evidenceRef('journal', `${runId}:${entry.runSeq}`, { runId })];
    const attemptId = typeof payload.attemptId === 'string' ? payload.attemptId : null;
    if (attemptId) refs.push(evidenceRef('attempt', attemptId, { runId }));
    switch (entry.kind) {
      case 'run_created':
        push(entry.ts, 'run_created', `Run created: ${typeof payload.objective === 'string' ? payload.objective.slice(0, 120) : runId}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'plan_revision':
        push(entry.ts, 'plan_revision', `Plan revision persisted (revision ${String(payload.revision ?? '?')})`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'node_status':
        push(entry.ts, 'node_status', `Node ${String(payload.nodeId ?? '?')} → ${String(payload.status ?? '?')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'attempt_prepared':
        push(entry.ts, 'attempt_prepared', `Attempt prepared for ${String(payload.toolId ?? payload.tool ?? 'tool')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'attempt_dispatched':
        push(entry.ts, 'attempt_dispatched', `Dispatched ${String(payload.toolId ?? 'tool')} (attempt ${attemptId ?? '?'})`, refs, 'attempt result or failure', 'dispatched', entry.ts * 1000 + entry.runSeq);
        break;
      case 'attempt_result':
        push(
          entry.ts,
          'attempt_result',
          `${String(payload.toolId ?? 'tool')} returned; execution state updated${payload.changeSetId ? `; change set ${String(payload.changeSetId)}` : ''}`,
          payload.changeSetId && typeof payload.changeSetId === 'string'
            ? [...refs, evidenceRef('change_set', payload.changeSetId, { runId })]
            : refs,
          null,
          null,
          entry.ts * 1000 + entry.runSeq,
        );
        break;
      case 'attempt_aborted':
        push(entry.ts, 'attempt_aborted', `Attempt aborted: ${journalText(entry) || 'tool failure'}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'attempt_unknown':
        push(entry.ts, 'attempt_unknown', `Attempt outcome unknown: ${journalText(entry) || 'no result recorded'}`, refs, 'confirmed outcome', 'unknown', entry.ts * 1000 + entry.runSeq);
        break;
      case 'attempt_reconciled':
        push(entry.ts, 'attempt_reconciled', `Attempt reconciled: ${String(payload.outcome ?? payload.state ?? 'recorded')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'verdict':
        push(entry.ts, 'verdict', `Run verdict: ${String(payload.verdict ?? 'UNKNOWN')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'verification':
        push(entry.ts, 'verification', `Verification recorded: ${String(payload.verdict ?? payload.status ?? 'recorded')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'error':
        push(entry.ts, 'error', `Error recorded: ${journalText(entry).slice(0, 200)}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'recovery':
      case 'reconciliation':
        push(entry.ts, entry.kind, `${entry.kind === 'recovery' ? 'Recovery' : 'Reconciliation'} entry: ${String(payload.action ?? payload.note ?? 'recorded')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'budget':
        push(entry.ts, 'budget', `Budget event: ${String(payload.reason ?? 'limit reached')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'note':
        if (payload.type === 'workspace_change') {
          push(
            entry.ts,
            'workspace_change',
            `Workspace change set ${String(payload.changeSetId ?? '?')} recorded (${String(payload.entryCount ?? '?')} files)`,
            payload.changeSetId && typeof payload.changeSetId === 'string'
              ? [...refs, evidenceRef('change_set', payload.changeSetId, { runId })]
              : refs,
            null,
            null,
            entry.ts * 1000 + entry.runSeq,
          );
        } else {
          push(entry.ts, 'note', `Note: ${String(payload.message ?? payload.note ?? 'recorded').slice(0, 160)}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        }
        break;
      case 'artifact':
        push(entry.ts, 'artifact', `Artifact ${String(payload.path ?? '?')} persisted`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'run_status':
        push(entry.ts, 'run_status', `Run status ${String(payload.from ?? '?')} → ${String(payload.to ?? '?')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'approval_requested':
      case 'approval_resolved':
        push(entry.ts, entry.kind, `${entry.kind === 'approval_requested' ? 'Approval requested' : 'Approval resolved'}: ${String(payload.toolId ?? payload.decision ?? 'recorded')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      case 'evidence':
        push(entry.ts, 'evidence', `Evidence recorded: ${String(payload.observationType ?? 'observation')}`, refs, null, null, entry.ts * 1000 + entry.runSeq);
        break;
      default:
        break;
    }
  }

  // Provider request lifecycle, derived from persisted manifests.
  if (input.contextRequests.length === 0) missing.push('provider request context manifests (older run or non-instrumented surface)');
  input.contextRequests.forEach((request, order) => {
    const manifest = request.manifest;
    const refs = [
      evidenceRef('context_request', request.requestId, { runId }),
      evidenceRef('context_request', request.snapshotId, { runId, detail: 'context snapshot' }),
    ];
    const label = `Request #${order + 1}: ${request.providerId}/${request.modelId} — ${request.status}`;
    push(
      request.createdAt,
      'provider_request',
      `${label} (snapshot ${request.snapshotId}, context ${manifest.measurement.estimatedInputTokens} tokens ${manifest.measurement.label})`,
      refs,
      request.status === 'compiled' ? 'dispatch and provider response' : null,
      request.status === 'compiled' || request.status === 'not_dispatched' || request.status === 'delivery_uncertain' ? request.status : null,
      request.createdAt * 1000 + order,
    );
  });

  for (const observed of input.changeSets) {
    push(
      observed.changeSet.createdAt,
      'change_set',
      `Change set ${observed.changeSet.id}: ${observed.entries.length} file(s), state ${observed.changeSet.state}`,
      [evidenceRef('change_set', observed.changeSet.id, { runId })],
      null,
      null,
      observed.changeSet.createdAt * 1000 + 500,
    );
  }

  for (const attempt of input.attempts) {
    if (attempt.status === 'DISPATCHED' && !input.journal.some((entry) => entry.kind === 'attempt_result' && entry.payload.attemptId === attempt.id)) {
      const lastDispatched = steps.find((step) => step.kind === 'attempt_dispatched' && step.refs.some((ref) => ref.id === attempt.id));
      if (lastDispatched) {
        lastDispatched.observed = 'no subsequent tool result, failure or reconciliation was recorded';
      }
    }
  }

  steps.sort((a, b) => a.at - b.at || a.sortSeq - b.sortSeq);
  const ordered = steps.map((step, position) => ({ ...step, index: position + 1 }));

  const coverageLevel: TrajectoryCoverage['level'] =
    input.journal.length === 0 ? 'minimal' : missing.length === 0 ? 'full' : 'partial';

  let likelyFailureBoundary: string | null = null;
  if (input.journal.length > 0) {
    const last = input.journal[input.journal.length - 1]!;
    if (last.kind === 'plan_revision' && input.attempts.length === 0) {
      likelyFailureBoundary = 'Plan persisted but no execution attempt followed; the run stopped at the planning-to-execution boundary.';
    } else if (last.kind === 'run_status' && ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(String(last.payload.to))) {
      const dispatchedUnclosed = input.attempts.find((attempt) => attempt.status === 'DISPATCHED' || attempt.status === 'OUTCOME_UNKNOWN');
      const plannedWithoutDispatch =
        input.attempts.length === 0 &&
        input.journal.some((entry) => entry.kind === 'plan_revision');
      likelyFailureBoundary = dispatchedUnclosed
        ? `Attempt ${dispatchedUnclosed.id} on node ${dispatchedUnclosed.nodeId} has no confirmed outcome.`
        : plannedWithoutDispatch
          ? 'Plan persisted but no execution attempt followed; the run stopped at the planning-to-execution boundary.'
          : `Run finalized (${String(last.payload.to)}); inspect the last recorded transition above.`;
    }
  }

  return {
    runId,
    complete: coverageLevel === 'full',
    coverage: { level: coverageLevel, missing },
    steps: ordered,
    likelyFailureBoundary,
  };
}

// ─── Hypothesis derivation ─────────────────────────────────────────────

function deriveHypotheses(input: DiagnosisInput, trajectory: TrajectoryReconstruction): DiagnosisHypothesis[] {
  const drafts: HypothesisDraft[] = [];
  const run = input.run;
  const runId = run.id;
  const failedOrUnverified =
    run.status === 'FAILED' ||
    run.status === 'CANCELLED' ||
    (run.status === 'SUCCEEDED' && run.verdict !== 'VERIFIED');
  const terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status);
  const journal = input.journal;
  const attempts = input.attempts;

  // Explicit signals (planning/intent/other owners) enter the same ranking.
  for (const signal of input.explicitSignals ?? []) {
    drafts.push({
      categoryId: signal.categoryId,
      statement: signal.statement,
      confidence: signal.confidence,
      affectedComponent: signal.affectedComponent ?? 'planning',
      impact: 'Reported by an explicit assessment; inspect its evidence.',
      evidence: [...(signal.evidence ?? [])],
      domain: 'explicit',
    });
  }

  // Provider failures (classified upstream, never by generic HTTP matching here).
  const providerFailureEvidence = new Map<string, DiagnosisEvidence[]>();
  for (const failure of input.providerFailures) {
    const mapped = providerCategoryForKind(failure.kind);
    const list = providerFailureEvidence.get(mapped.categoryId) ?? [];
    list.push(
      evidenceEntry(
        'provider_failure',
        failure.id,
        runId,
        `${failure.providerId ?? 'provider'}/${failure.modelId ?? 'model'} reported ${failure.kind}${failure.message ? `: ${failure.message.slice(0, 160)}` : ''}`,
      ),
    );
    if (failure.requestId) {
      list.push(evidenceEntry('context_request', failure.requestId, runId, `provider failure is linked to context request ${failure.requestId}`));
    }
    providerFailureEvidence.set(mapped.categoryId, list);
  }
  for (const [categoryId, evidence] of providerFailureEvidence) {
    const label = providerCategoryForKind(input.providerFailures.find((f) => providerCategoryForKind(f.kind).categoryId === categoryId)?.kind ?? '').label;
    drafts.push({
      categoryId,
      label,
      statement: `A provider failure classified as ${label} was recorded.`,
      confidence: failedOrUnverified ? 'strongly_supported' : 'likely',
      affectedComponent: 'model provider boundary',
      impact: failedOrUnverified ? 'The model request could not complete; dependent nodes did not run or finished unverified.' : 'The provider failure contributed to latency or retries.',
      evidence,
    });
  }

  // Context requests: not dispatched, delivery uncertain, budget pressure, stale/compressed candidates.
  const requests = input.contextRequests;
  for (const request of requests) {
    const manifest = request.manifest;
    const requestEvidence = evidenceEntry('context_request', request.requestId, runId, `${request.providerId}/${request.modelId} request status: ${request.status}`);
    if (request.status === 'not_dispatched' || request.status === 'delivery_uncertain' || request.status === 'failed') {
      const kind = manifest.failure?.kind ?? '';
      const categoryId =
        request.status === 'delivery_uncertain'
          ? 'model.transport_failure'
          : kind === 'context_length'
            ? 'context.budget_exhausted'
            : 'model.transport_failure';
      drafts.push({
        categoryId,
        statement:
          request.status === 'not_dispatched'
            ? 'A compiled model request was not dispatched.'
            : request.status === 'delivery_uncertain'
              ? 'The transport result for a model request is uncertain; delivery is not confirmed.'
              : `The model request failed: ${manifest.failure?.message ?? manifest.failure?.kind ?? 'unknown'}.`,
        confidence: request.status === 'not_dispatched' ? 'confirmed' : 'strongly_supported',
        affectedComponent: 'provider request boundary',
        impact: 'The request either never reached the provider or its outcome is unknown; do not retry blindly.',
        evidence: [requestEvidence],
      });
    }
    if (manifest.budget.pressure >= 0.9 || manifest.measurement.providerInputTokens !== null && manifest.measurement.providerInputTokens > manifest.budget.modelContextLimit) {
      drafts.push({
        categoryId: 'context.budget_exhausted',
        statement: `Context pressure reached ${Math.round(manifest.budget.pressure * 100)}% of the usable window${manifest.boundary ? '; the provider-bound request was recorded' : ''}.`,
        confidence: providerFailureEvidence.has('context.budget_exhausted') ? 'strongly_supported' : 'hypothesis',
        affectedComponent: 'context compiler and budget allocator',
        impact: 'Request content may exceed or crowd the provider window.',
        evidence: [requestEvidence, evidenceEntry('context_request', request.snapshotId, runId, `usable input ${manifest.budget.usableInputTokens}, allocated ${manifest.budget.allocatedTokens}`)],
      });
    }
    if (manifest.boundary?.differsFromCompiled === true) {
      drafts.push({
        categoryId: 'model.tool_call_protocol_mismatch',
        statement: 'The provider-bound request tool schema fingerprint differs from the compiled snapshot.',
        confidence: 'strongly_supported',
        affectedComponent: 'provider adapter boundary',
        impact: 'The model may have received different tool definitions than the execution contract expected.',
        evidence: [requestEvidence],
      });
    }
    const budgetOmitted = manifest.omitted.filter((entry) => entry.omissionReason === 'budget_pressure' || entry.omissionReason === 'category_cap');
    const staleIncluded = manifest.included.filter((entry) => entry.freshness === 'stale');
    if (budgetOmitted.length > 0 && failedOrUnverified) {
      const missingHint = failedAttemptsMentionMissing(input, budgetOmitted);
      drafts.push({
        categoryId: missingHint ? 'context.missing_required_context' : 'context.missing_required_context',
        statement: missingHint
          ? `${budgetOmitted.length} candidate(s) were omitted by budget allocation, and a failed attempt referenced missing material matching ${missingHint}.`
          : `${budgetOmitted.length} optional candidate(s) were omitted by budget allocation before the request.`,
        confidence: missingHint ? 'strongly_supported' : 'hypothesis',
        affectedComponent: 'context budget allocator',
        impact: missingHint
          ? 'Required information may have been available but excluded by the allocator.'
          : 'An omitted candidate may have been relevant; metadata alone cannot prove it changed the outcome.',
        evidence: [
          requestEvidence,
          evidenceEntry('context_request', `${request.requestId}:omitted:${budgetOmitted[0]!.id}`, runId, `omitted: ${budgetOmitted.slice(0, 5).map((entry) => `${entry.id} (${entry.omissionReason})`).join(', ')}`),
        ],
      });
    }
    if (staleIncluded.length > 0) {
      drafts.push({
        categoryId: 'context.stale_information',
        statement: `${staleIncluded.length} admitted context candidate(s) were marked stale.`,
        confidence: 'hypothesis',
        affectedComponent: 'context freshness tracking',
        impact: 'The model may have acted on an older revision.',
        evidence: [requestEvidence],
      });
    }
    const failedCompression = manifest.transformations.compression.filter((entry) => !entry.integrityOk);
    if (failedCompression.length > 0 && failedOrUnverified) {
      drafts.push({
        categoryId: 'context.compression_loss',
        statement: `${failedCompression.length} compression decision(s) failed their integrity check; the compiler restored the original candidate. Loss of meaning cannot be confirmed from metadata alone.`,
        confidence: 'hypothesis',
        affectedComponent: 'context compressor',
        impact: 'Compression integrity failed for at least one candidate.',
        evidence: [requestEvidence],
      });
    }
    const retrievalOmitted = manifest.omitted.filter((entry) => entry.omissionReason === 'retrieval_failure' || entry.omissionReason === 'missing_dependency');
    if (retrievalOmitted.length > 0) {
      drafts.push({
        categoryId: 'context.incorrect_retrieval',
        statement: `${retrievalOmitted.length} candidate(s) were omitted because retrieval or a dependency failed.`,
        confidence: 'hypothesis',
        affectedComponent: 'retrieval pipeline',
        impact: 'Expected material was not admitted.',
        evidence: [requestEvidence],
      });
    }
  }

  // Compare consecutive requests within the run for a context-change hypothesis.
  if (requests.length >= 2 && failedOrUnverified) {
    const previous = requests[requests.length - 2]!;
    const current = requests[requests.length - 1]!;
    const diff = compareManifests(previous.manifest, current.manifest);
    if (diff.removedSources.length > 0) {
      drafts.push({
        categoryId: 'context.missing_required_context',
        statement: `Between request #${requests.length - 1} and request #${requests.length}, ${diff.removedSources.length} source(s) left the context: ${diff.removedSources.slice(0, 6).join(', ')}.`,
        confidence: 'hypothesis',
        affectedComponent: 'context compilation between requests',
        impact: 'The later request had less context than the earlier one.',
        evidence: [
          evidenceEntry('context_request', previous.requestId, runId, 'previous request in the run'),
          evidenceEntry('context_request', current.requestId, runId, 'later request in the run'),
        ],
      });
    }
  }

  // Workspace change-set evidence.
  for (const observed of input.changeSets) {
    const cs = observed.changeSet;
    const csEvidence = evidenceEntry('change_set', cs.id, runId, `change set state ${cs.state}: ${observed.entries.length} file(s)`);
    if (cs.state === 'CONFLICTED') {
      const rollbackBlocked = Boolean(cs.rollbackOfChangeSetId) || cs.metadata.rollback !== undefined;
      const categoryId = rollbackBlocked ? 'workspace.rollback_conflict' : 'workspace.file_conflict';
      drafts.push({
        categoryId,
        statement: rollbackBlocked
          ? 'Rollback was blocked because the file changed after the change set (newer work preserved).'
          : 'Promotion or capture detected a conflicting workspace change.',
        confidence: cs.conflictDetail ? 'confirmed' : 'strongly_supported',
        affectedComponent: 'workspace transaction boundary',
        impact: 'The workspace was left unchanged for conflicting paths; manual inspection or merge is needed.',
        evidence: [csEvidence],
        remediation: remediationFor(categoryId, cs.id),
      });
    }
    if (cs.state === 'NEEDS_RECONCILIATION') {
      drafts.push({
        categoryId: cs.rollbackOfChangeSetId ? 'workspace.rollback_conflict' : 'workspace.promotion_failure',
        statement: cs.conflictDetail ?? 'A multi-file operation was interrupted and needs reconciliation.',
        confidence: 'confirmed',
        affectedComponent: 'workspace transaction recovery',
        impact: 'Files may be partially updated; inspect before retrying.',
        evidence: [csEvidence],
      });
    }
    const missingPreimages = observed.entries.filter((entry) => (entry.operation === 'modify' || entry.operation === 'binary_replace' || entry.operation === 'delete' || entry.operation === 'rename' || entry.operation === 'move') && entry.beforeHash !== null && entry.beforeRef === null);
    if (missingPreimages.length > 0) {
      drafts.push({
        categoryId: 'workspace.missing_preimage',
        statement: `${missingPreimages.length} mutated file(s) have no preserved preimage in object storage.`,
        confidence: 'strongly_supported',
        affectedComponent: 'workspace snapshot store',
        impact: 'These files cannot be safely restored by rollback.',
        evidence: [csEvidence],
      });
    }
    if (cs.verification.build === 'failed' || cs.verification.tests === 'failed') {
      drafts.push({
        categoryId: 'verification.test_failure',
        statement: `Verification of change set ${cs.id} failed (${cs.verification.build === 'failed' ? 'build failed' : 'tests failed'}).`,
        confidence: 'strongly_supported',
        affectedComponent: 'change-set verification',
        impact: 'The change set is not ready to promote.',
        evidence: [csEvidence],
      });
    }
  }

  // Tool attempt failures.
  const aborted = attempts.filter((attempt) => attempt.status === 'ABORTED');
  const byTool = new Map<string, AttemptRecord[]>();
  for (const attempt of aborted) {
    const list = byTool.get(attempt.toolId) ?? [];
    list.push(attempt);
    byTool.set(attempt.toolId, list);
  }
  for (const [toolId, list] of byTool) {
    const last = list[list.length - 1]!;
    const failureClass = last.failure?.class ?? 'unknown';
    const message = last.failure?.message ?? '';
    const maxAttempts = input.graph?.nodes.find((node) => node.id === last.nodeId)?.policy.maxAttempts ?? Math.max(1, list.length);
    const evidence: DiagnosisEvidence[] = list.slice(-3).map((attempt) =>
      evidenceEntry('attempt', attempt.id, runId, `${toolId} failed (${attempt.failure?.class ?? 'unknown'}): ${(attempt.failure?.message ?? '').slice(0, 140)}`),
    );
    let categoryId: string;
    let label: string | undefined;
    if (failureClass === 'approval_denied') categoryId = 'tool.approval_denied';
    else if (failureClass === 'policy_denied') categoryId = 'tool.permission_denied';
    else if (failureClass === 'budget_exhausted') categoryId = 'orchestration.budget_exhausted';
    else if (failureClass === 'verification_failed') categoryId = 'verification.criterion_not_met';
    else if (/invalid argument|schema|required|missing.*param|validation/i.test(message)) categoryId = 'tool.invalid_arguments';
    else if (/not registered|unknown tool|unavailable|no such tool/i.test(message)) categoryId = 'tool.unavailable';
    else if (/parse|json|unexpected token/i.test(message)) categoryId = 'tool.result_parsing_failure';
    else if (/contract|interface|output shape/i.test(message)) categoryId = 'tool.contract_mismatch';
    else categoryId = 'tool.execution_failure';
    const retryExhausted = list.length >= Math.max(2, maxAttempts);
    drafts.push({
      categoryId: retryExhausted && categoryId === 'tool.execution_failure' ? 'tool.retry_exhausted' : categoryId,
      ...(label ? { label } : {}),
      statement: retryExhausted
        ? `${toolId} failed ${list.length} times (last: ${failureClass}).`
        : `${toolId} failed with ${failureClass}${message ? `: ${message.slice(0, 140)}` : ''}.`,
      confidence: failedOrUnverified || list.length >= 2 ? 'strongly_supported' : 'likely',
      affectedComponent: `tool: ${toolId}`,
      impact: `Node ${last.nodeId} could not complete through ${toolId}.`,
      evidence,
      remediation: remediationFor(categoryId, toolId),
    });
  }

  // Unknown external outcomes / persistence.
  const unknowns = attempts.filter((attempt) => attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING');
  if (unknowns.length > 0) {
    drafts.push({
      categoryId: 'persistence.unknown_external_outcome',
      statement: `${unknowns.length} dispatched attempt(s) may have caused an external effect whose outcome is unresolved.`,
      confidence: 'confirmed',
      affectedComponent: 'attempt dispatch and reconciliation',
      impact: 'The external effect is unknown; retrying blindly could duplicate it.',
      evidence: unknowns.slice(0, 3).map((attempt) =>
        evidenceEntry('attempt', attempt.id, runId, `${attempt.toolId} is ${attempt.status} after dispatch`),
      ),
    });
  }
  const fencingErrors = journal.filter((entry) => entry.kind === 'error' && /stale worker|fencing|fence/i.test(journalText(entry)));
  if (fencingErrors.length > 0) {
    drafts.push({
      categoryId: 'persistence.lease_conflict',
      statement: 'A stale worker was rejected by the fencing token while trying to commit.',
      confidence: 'strongly_supported',
      affectedComponent: 'host lease and fencing',
      impact: 'A superseded worker may have performed duplicate work.',
      evidence: fencingErrors.slice(-2).map((entry) => evidenceEntry('journal', `${runId}:${entry.runSeq}`, runId, journalText(entry).slice(0, 160))),
    });
  }
  const recoveryEntries = journal.filter((entry) => entry.kind === 'recovery' || entry.kind === 'reconciliation');
  const problems = recoveryEntries.filter((entry) => typeof entry.payload.problem === 'string' || entry.payload.ok === false);
  if (problems.length > 0) {
    drafts.push({
      categoryId: 'persistence.failed_recovery',
      statement: 'A recovery or reconciliation step reported a problem.',
      confidence: 'strongly_supported',
      affectedComponent: 'startup/run recovery',
      impact: 'Durable state may not have been fully reconciled.',
      evidence: problems.slice(-2).map((entry) => evidenceEntry('journal', `${runId}:${entry.runSeq}`, runId, String(entry.payload.problem ?? 'recovery reported failure'))),
    });
  }
  const budgetEvents = journal.filter((entry) => entry.kind === 'budget');
  if (budgetEvents.length > 0) {
    drafts.push({
      categoryId: 'orchestration.budget_exhausted',
      statement: `Execution budget was exhausted: ${String(budgetEvents[budgetEvents.length - 1]!.payload.reason ?? 'limit reached')}.`,
      confidence: 'confirmed',
      affectedComponent: 'execution budget',
      impact: 'Remaining nodes could not run.',
      evidence: budgetEvents.slice(-2).map((entry) => evidenceEntry('journal', `${runId}:${entry.runSeq}`, runId, String(entry.payload.reason ?? 'budget limit'))),
    });
  }

  // Orchestration: trajectory signals from the existing predictor (advisory only).
  const prediction: FailurePrediction = predictFailure(stepsFromJournal(journal));
  if (prediction.signals.some((signal) => signal.id === 'repeated_failure' || signal.id === 'repeated_action')) {
    drafts.push({
      categoryId: 'orchestration.repeated_actions',
      statement: `Trajectory signals indicate repeated action or failure: ${prediction.summary}.`,
      confidence: 'likely',
      affectedComponent: 'execution loop control',
      impact: 'Progress stalled while actions repeated.',
      evidence: [evidenceEntry('journal', `${runId}:prediction`, runId, prediction.summary)],
    });
  }

  // Premature stop: plan persisted, no attempts, terminal run, or run ended without verdict.
  if (terminal && failedOrUnverified && attempts.length === 0 && journal.length > 0) {
    const last = journal[journal.length - 1]!;
    drafts.push({
      categoryId: 'orchestration.premature_stop',
      statement: last.kind === 'plan_revision'
        ? 'The plan revision persisted, no execution attempt followed, and the run finalized unverified.'
        : `The run finalized (${run.status}) with no execution attempt recorded.`,
      confidence: 'strongly_supported',
      affectedComponent: 'planning-to-execution transition (agent loop continuation / kernel dispatch)',
      impact: run.verdict === 'UNVERIFIED' || run.verdict === null
        ? 'No deliverable was produced or verified.'
        : `Completion verdict is ${run.verdict}.`,
      evidence: [
        evidenceEntry('journal', `${runId}:${last.runSeq}`, runId, `last recorded event: ${last.kind}`),
        evidenceEntry('run', runId, runId, `status ${run.status}, verdict ${run.verdict ?? 'none'}`),
      ],
      remediation: remediationFor('orchestration.premature_stop'),
    });
  }
  if (run.status === 'CANCELLED' && attempts.some((attempt) => attempt.status === 'DISPATCHED' || attempt.status === 'OUTCOME_UNKNOWN')) {
    drafts.push({
      categoryId: 'orchestration.cancellation_propagation_defect',
      statement: 'The run is cancelled but an attempt remains dispatched or unresolved.',
      confidence: 'strongly_supported',
      affectedComponent: 'cancellation propagation',
      impact: 'In-flight work may continue after cancellation.',
      evidence: [evidenceEntry('run', runId, runId, `run ${run.status} with ${attempts.filter((a) => a.status === 'DISPATCHED').length} dispatched attempt(s)`)],
    });
  }
  const failedChildren = input.childRuns.filter((child) => child.status === 'FAILED' || (child.status === 'SUCCEEDED' && child.verdict !== 'VERIFIED'));
  if (failedChildren.length > 0) {
    drafts.push({
      categoryId: 'orchestration.child_agent_failure',
      statement: `${failedChildren.length} delegated child run(s) failed or finished unverified.`,
      confidence: 'strongly_supported',
      affectedComponent: 'delegation boundary',
      impact: 'Parent results may be incomplete or aggregated from failed children.',
      evidence: failedChildren.slice(0, 3).map((child) => evidenceEntry('run', child.id, child.id, `child status ${child.status}, verdict ${child.verdict ?? 'none'}`)),
    });
  }
  const waitingNodes = Object.entries(input.nodeStates).filter(([, status]) => status === 'BLOCKED' || status === 'READY');
  if (terminal && failedOrUnverified && attempts.length > 0 && waitingNodes.length > 0 && !journal.some((entry) => entry.kind === 'budget')) {
    drafts.push({
      categoryId: 'orchestration.deadlock',
      statement: `${waitingNodes.length} node(s) remained ${[...new Set(waitingNodes.map(([, status]) => status))].join('/')} when the run finalized.`,
      confidence: 'hypothesis',
      affectedComponent: 'dependency scheduler',
      impact: 'Work remained blocked at termination; a dependency or loop exit may be faulty.',
      evidence: [evidenceEntry('run', runId, runId, `unfinished nodes: ${waitingNodes.slice(0, 6).map(([id, status]) => `${id}(${status})`).join(', ')}`)],
    });
  }

  // Verification evidence.
  const failedEvidence = input.evidence.filter((row) => row.result === 'fail');
  if (failedEvidence.length > 0) {
    const testLike = failedEvidence.filter((row) => /test|build|lint|compile/i.test(`${row.method} ${row.observationType} ${row.expected}`));
    drafts.push({
      categoryId: testLike.length > 0 ? 'verification.test_failure' : 'verification.criterion_not_met',
      statement: `${failedEvidence.length} evidence record(s) reported failure${testLike.length > 0 ? ` (${testLike.length} test/build related)` : ''}.`,
      confidence: 'confirmed',
      affectedComponent: 'verification or deliverable',
      impact: 'At least one criterion failed its check; the deliverable may be wrong or the check itself may be faulty.',
      evidence: failedEvidence.slice(0, 4).map((row) =>
        evidenceEntry('evidence', row.id, runId, `${row.method} on ${row.artifactRef ?? row.criterionId ?? 'criterion'}: ${row.observed.slice(0, 140)}`),
      ),
    });
  }
  if (run.status === 'SUCCEEDED' && run.verdict !== 'VERIFIED') {
    const verdict = run.verdict;
    drafts.push({
      categoryId: verdict === 'FAILED' ? 'verification.false_completion_claim' : verdict === 'INCONCLUSIVE' ? 'verification.inconclusive' : 'verification.missing_evidence',
      statement: `The run succeeded at the execution layer but its completion verdict is ${verdict ?? 'missing'}.`,
      confidence: run.verdict === 'FAILED' ? 'strongly_supported' : 'confirmed',
      affectedComponent: 'completion gating',
      impact: 'Completion is not established by trusted evidence; do not treat the run as accepted.',
      evidence: [evidenceEntry('run', runId, runId, `status SUCCEEDED, verdict ${verdict ?? 'none'}`)],
    });
  }
  if (run.verdict === 'INCONCLUSIVE') {
    const unqualified = (run.verdictReport as { verifierQualification?: { unqualified?: string[] } } | null)?.verifierQualification?.unqualified ?? [];
    if (unqualified.length > 0) {
      drafts.push({
        categoryId: 'verification.inconclusive',
        statement: `Verification was inconclusive and ${unqualified.length} verifier(s) were unqualified.`,
        confidence: 'strongly_supported',
        affectedComponent: 'verifier registry',
        impact: 'The verification mechanism itself could not establish the verdict.',
        evidence: [evidenceEntry('verification', `${runId}:verifiers`, runId, `unqualified verifiers: ${unqualified.slice(0, 4).join(', ')}`)],
      });
    }
  }
  const modelOnlyPasses = input.evidence.filter((row) => row.source === 'model_judgment' && row.result === 'pass');
  if (modelOnlyPasses.length > 0) {
    drafts.push({
      categoryId: 'verification.inconclusive',
      statement: `${modelOnlyPasses.length} criterion pass(es) rely only on model judgment.`,
      confidence: 'strongly_supported',
      affectedComponent: 'evidence provenance',
      impact: 'Model judgment cannot establish completion alone.',
      evidence: modelOnlyPasses.slice(0, 3).map((row) => evidenceEntry('evidence', row.id, runId, `${row.method} asserted a pass without trusted evidence`)),
    });
  }

  // Insufficient telemetry → no invented cause.
  const missingTelemetry = trajectory.coverage.missing;
  if (drafts.length === 0 && failedOrUnverified) {
    if (journal.length === 0 && input.evidence.length === 0 && attempts.length === 0) {
      drafts.push({
        categoryId: 'persistence.lost_event',
        statement: 'No execution telemetry is recorded for this run; the failure cause is unknown.',
        confidence: 'unknown',
        affectedComponent: 'telemetry coverage',
        impact: 'Cannot attribute a cause from recorded evidence.',
        evidence: [evidenceEntry('run', runId, runId, `run ${run.status} has no journal, attempts or evidence`)],
        remediation: [
          { id: 'inspect-run-record', class: 'safe_diagnostic', action: 'Inspect durable run records and confirm telemetry was enabled for this surface.', rationale: 'Missing telemetry is a coverage gap, not proof of any mechanism.' },
          { id: 'manual-review', class: 'manual', action: 'Review the execution manually before taking corrective action.', rationale: 'Without evidence, any cause would be a guess.' },
        ],
      });
    } else {
      drafts.push({
        categoryId: 'orchestration.premature_stop',
        statement: `The run ended ${run.status === 'SUCCEEDED' ? `with verdict ${run.verdict ?? 'missing'}` : run.status} and no specific mechanism had supporting evidence.`,
        confidence: 'unknown',
        affectedComponent: 'unidentified boundary',
        impact: 'Cause uninferred; inspect the trajectory.',
        evidence: [evidenceEntry('run', runId, runId, `telemetry coverage: ${trajectory.coverage.level}; missing: ${missingTelemetry.join(', ') || 'none'}`)],
      });
    }
  }

  return drafts
    .map((draft, index) => finalizeHypothesis(draft, index))
    .sort((a, b) => CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] || b.evidence.length - a.evidence.length || a.categoryId.localeCompare(b.categoryId));
}

function failedAttemptsMentionMissing(input: DiagnosisInput, omitted: readonly ManifestCandidate[]): string | null {
  if (omitted.length === 0) return null;
  const text = [
    ...input.attempts.map((attempt) => attempt.failure?.message ?? ''),
    ...input.journal.map((entry) => journalText(entry)),
  ]
    .join('\n')
    .toLowerCase();
  if (!/not found|enoent|missing|unknown file|no such file|not in context/.test(text)) return null;
  for (const candidate of omitted) {
    const id = candidate.id.toLowerCase();
    const tokens = id.split(/[^a-z0-9_.-]+/).filter((token) => token.length >= 4);
    if (tokens.some((token) => text.includes(token))) return candidate.id;
    if (candidate.reference && text.includes(candidate.reference.toLowerCase())) return candidate.reference;
  }
  return null;
}

/** Pure diagnosis from already-gathered evidence. */
export function diagnoseExecution(input: DiagnosisInput): FailureDiagnosis {
  const now = input.now ?? Date.now();
  const run = input.run;
  const trajectory = reconstructTrajectory({
    run,
    journal: input.journal,
    attempts: input.attempts,
    spans: input.spans,
    contextRequests: input.contextRequests,
    changeSets: input.changeSets,
  });
  const hypotheses = deriveHypotheses(input, trajectory);
  const verifiedSuccess = run.status === 'SUCCEEDED' && run.verdict === 'VERIFIED' && !input.attempts.some((attempt) => attempt.status === 'OUTCOME_UNKNOWN');
  const primaryCause = verifiedSuccess ? null : hypotheses[0] ?? null;
  const contributingFactors = verifiedSuccess ? hypotheses.slice(0, 4) : hypotheses.slice(1, 5);
  const evidenceBacked = hypotheses.some((hypothesis) => CONFIDENCE_RANK[hypothesis.confidence] >= CONFIDENCE_RANK.likely);
  const insufficientEvidence =
    verifiedSuccess
      ? false
      : hypotheses.length === 0
        ? run.status !== 'SUCCEEDED' || run.verdict !== 'VERIFIED'
        : hypotheses.every((hypothesis) => hypothesis.confidence === 'unknown' || hypothesis.confidence === 'hypothesis');

  const outcomeKind: FailureDiagnosis['outcomeKind'] = verifiedSuccess
    ? 'verified_success'
    : insufficientEvidence
      ? 'uncertain'
      : 'failure';

  let observedFailure: string;
  if (verifiedSuccess) {
    observedFailure = hypotheses.length === 0
      ? 'Execution completed and was verified by trusted evidence; no failure was observed.'
      : `Execution completed and was verified by trusted evidence; ${hypotheses.length} advisory finding(s) were recorded without changing the verified outcome.`;
  } else if (run.status === 'FAILED') {
    observedFailure = run.error ? `Execution failed: ${run.error}` : `Execution failed with verdict ${run.verdict ?? 'unverified'}.`;
  } else if (run.status === 'CANCELLED') {
    observedFailure = 'Execution was cancelled before verified completion.';
  } else if (run.status === 'SUCCEEDED' && run.verdict !== 'VERIFIED') {
    observedFailure = `Execution finished without verified completion (verdict: ${run.verdict ?? 'none'}).`;
  } else if (run.status === 'NEEDS_ATTENTION') {
    observedFailure = 'Execution requires attention before it can continue.';
  } else if (insufficientEvidence) {
    observedFailure = `Execution ended in state ${run.status} with insufficient evidence to attribute a cause.`;
  } else {
    observedFailure = `Execution recorded ${hypotheses.length} finding(s) while in state ${run.status}.`;
  }

  const missingTelemetry = [...trajectory.coverage.missing];
  if (input.providerFailures.length === 0 && input.contextRequests.length === 0) {
    // Already covered by context manifest gap, but keep provider failure gap explicit.
    if (!missingTelemetry.includes('provider failure classifications')) missingTelemetry.push('provider failure classifications');
  }

  const affectedComponents = [...new Set(hypotheses.map((hypothesis) => hypothesis.affectedComponent))];
  const impact = primaryCause
    ? primaryCause.impact
    : verifiedSuccess
      ? 'No work was lost.'
      : 'Impact cannot be determined from recorded evidence.';

  const recommendedActions = dedupeActions(hypotheses.flatMap((hypothesis) => hypothesis.remediation));
  if (recommendedActions.length === 0) {
    recommendedActions.push({
      id: 'inspect-trajectory',
      class: 'safe_diagnostic',
      action: 'Inspect the execution trajectory for the recorded transitions.',
      rationale: 'No corrective action is implied by the available evidence.',
    });
  }

  return {
    schemaVersion: DIAGNOSIS_SCHEMA_VERSION,
    id: `diag_${run.id}`,
    runId: run.id,
    taxonomyVersion: FAILURE_TAXONOMY_VERSION,
    generatedAt: now,
    outcomeKind,
    outcome: {
      status: run.status,
      verdict: run.verdict,
      executionComplete: run.status === 'SUCCEEDED',
      error: run.error,
    },
    observedFailure,
    primaryCause,
    hypotheses,
    contributingFactors,
    affectedComponents,
    impact,
    confidence: primaryCause?.confidence ?? (evidenceBacked ? 'likely' : 'unknown'),
    evidenceCoverage: trajectory.coverage,
    recommendedActions,
    trajectory,
    boundaryLinks: {
      providerRequestIds: input.contextRequests.map((request) => request.requestId),
      contextSnapshotIds: [...new Set(input.contextRequests.map((request) => request.snapshotId))],
      changeSetIds: input.changeSets.map((observed) => observed.changeSet.id),
      workspaceRevisionIds: input.changeSets
        .flatMap((observed) => [observed.changeSet.baseRevisionId, observed.changeSet.resultRevisionId])
        .filter((id): id is string => Boolean(id)),
    },
    insufficientEvidence,
    missingTelemetry,
    policy: { advisoryOnly: true, automaticActions: [] },
  };
}

function dedupeActions(actions: readonly RemediationStep[]): RemediationStep[] {
  const order: Record<RemediationClass, number> = {
    safe_diagnostic: 0,
    existing_recovery: 1,
    requires_approval: 2,
    manual: 3,
  };
  const seen = new Set<string>();
  const out: RemediationStep[] = [];
  for (const action of [...actions].sort((a, b) => order[a.class] - order[b.class] || a.id.localeCompare(b.id))) {
    if (seen.has(action.id)) continue;
    seen.add(action.id);
    out.push(action);
  }
  return out;
}

// ─── Store-backed orchestration ────────────────────────────────────────

export function gatherDiagnosisInput(
  store: ExecutionStore,
  operational: OperationalStore,
  runId: string,
  options: { now?: number } = {},
): DiagnosisInput | null {
  const run = store.getRun(runId);
  if (!run) return null;
  const revisions = store.listRevisions(runId);
  const latest = revisions.length > 0 ? revisions[revisions.length - 1]! : null;
  const graph = latest?.graph ?? null;
  const nodeStates: Record<string, NodeStatus> = latest ? Object.fromEntries(store.getNodeStates(runId, latest.revision.id)) : {};
  void NodeStatusType;
  const attempts = store.listAttempts(runId);
  const journal = store.listJournal(runId);
  const evidenceRows = store.listEvidence(runId);
  const artifacts = store.listArtifacts(runId).map((artifact) => ({ path: artifact.path, sha256: artifact.sha256 }));
  const spans = store.listSpans(runId);
  const childRuns = store
    .listRuns({ limit: 200 })
    .filter((candidate) => candidate.parentRunId === runId)
    .map((candidate) => ({ id: candidate.id, status: candidate.status, verdict: candidate.verdict, error: candidate.error }));

  const providerFailures: ProviderFailureObservation[] = [];
  for (const entry of journal) {
    if (entry.kind !== 'error' && entry.kind !== 'note') continue;
    const payload = entry.payload;
    const kind = typeof payload.providerFailureKind === 'string'
      ? payload.providerFailureKind
      : typeof payload.failureKind === 'string'
        ? payload.failureKind
        : null;
    if (!kind) continue;
    providerFailures.push({
      id: `pf_${runId}_${entry.runSeq}`,
      kind,
      domain: typeof payload.retryDomain === 'string' ? payload.retryDomain : 'unknown',
      providerId: typeof payload.providerId === 'string' ? payload.providerId : null,
      modelId: typeof payload.modelId === 'string' ? payload.modelId : null,
      message: typeof payload.message === 'string' ? payload.message : journalText(entry),
      at: entry.ts,
      requestId: typeof payload.requestId === 'string' ? payload.requestId : null,
    });
  }

  const contextRequests = operational.listContextRequests(runId);
  for (const request of contextRequests) {
    const failure = request.manifest.failure;
    if (!failure || !failure.kind) continue;
    providerFailures.push({
      id: `pf_req_${request.requestId}`,
      kind: failure.kind,
      domain: 'request',
      providerId: request.providerId,
      modelId: request.modelId,
      message: failure.message,
      at: request.updatedAt,
      requestId: request.requestId,
    });
  }

  const changeSets: ChangeSetObservation[] = operational
    .listChangeSets({ runId, limit: 200 })
    .map((changeSet) => ({ changeSet, entries: operational.getChangeSetEntries(changeSet.id) }));

  return {
    run,
    graph,
    nodeStates,
    attempts,
    journal,
    evidence: evidenceRows,
    artifacts,
    spans,
    childRuns,
    providerFailures,
    contextRequests,
    changeSets,
    ...(options.now !== undefined ? { now: options.now } : {}),
  };
}

/** Diagnose a persisted run and store the result (idempotent while unconfirmed). */
export function diagnoseAndPersistRun(
  store: ExecutionStore,
  operational: OperationalStore,
  runId: string,
  options: { now?: number } = {},
): FailureDiagnosis | null {
  const input = gatherDiagnosisInput(store, operational, runId, options);
  if (!input) return null;
  const diagnosis = diagnoseExecution(input);
  const existing = operational.getDiagnosis<FailureDiagnosis>(diagnosis.id);
  const id = existing?.confirmation ? `${diagnosis.id}_${options.now ?? Date.now()}` : diagnosis.id;
  const persisted: FailureDiagnosis = { ...diagnosis, id };
  operational.insertDiagnosis({
    id,
    runId,
    schemaVersion: DIAGNOSIS_SCHEMA_VERSION,
    primaryCategory: diagnosis.primaryCause?.categoryId ?? null,
    confidence: diagnosis.confidence,
    payload: persisted,
    createdAt: diagnosis.generatedAt,
  });
  return persisted;
}

export interface PatternAnalysis {
  readonly taxonomyVersion: string;
  readonly sampleSize: number;
  readonly categories: readonly {
    readonly categoryId: string;
    readonly domain: FailureDomain | 'explicit';
    readonly label: string;
    readonly runs: number;
    readonly confirmed: number;
    readonly stronglySupported: number;
    readonly likely: number;
    readonly hypothesis: number;
    readonly share: number;
  }[];
  readonly contextAssociations: readonly {
    readonly sourceType: string;
    readonly includedRuns: number;
    readonly verifiedRuns: number;
    readonly unverifiedRuns: number;
  }[];
  readonly compressionAssociations: readonly {
    readonly strategy: string;
    readonly integrityFailures: number;
    readonly runsWithFailures: number;
  }[];
  readonly note: string;
}

/**
 * Aggregate diagnoses across recent terminal runs. Counts and associations
 * only; a correlation here is not evidence of causation.
 */
export function diagnosePatterns(
  store: ExecutionStore,
  operational: OperationalStore,
  options: { limit?: number; now?: number; userId?: string } = {},
): PatternAnalysis {
  const terminalStatuses: RunStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
  const runs = store.listRuns({
    ...(options.userId ? { userId: options.userId } : {}),
    status: terminalStatuses,
    limit: options.limit ?? 100,
  });
  const categoryCounts = new Map<string, { runs: number; confirmed: number; stronglySupported: number; likely: number; hypothesis: number }>();
  const sourceCounts = new Map<string, { includedRuns: number; verifiedRuns: number; unverifiedRuns: number }>();
  const compressionCounts = new Map<string, { integrityFailures: number; runsWithFailures: number }>();

  for (const run of runs) {
    const stored = operational.listDiagnoses<FailureDiagnosis>(run.id, 1)[0];
    const diagnosis = stored?.payload ?? diagnoseExecution(gatherDiagnosisInput(store, operational, run.id, options) ?? {
      run, graph: null, nodeStates: {}, attempts: [], journal: [], evidence: [], artifacts: [], spans: [], childRuns: [], providerFailures: [], contextRequests: [], changeSets: [],
    });
    const seenCategories = new Set<string>();
    for (const hypothesis of diagnosis.hypotheses) {
      if (seenCategories.has(hypothesis.categoryId)) continue;
      seenCategories.add(hypothesis.categoryId);
      const bucket = categoryCounts.get(hypothesis.categoryId) ?? { runs: 0, confirmed: 0, stronglySupported: 0, likely: 0, hypothesis: 0 };
      bucket.runs += 1;
      if (hypothesis.confidence === 'confirmed') bucket.confirmed += 1;
      else if (hypothesis.confidence === 'strongly_supported') bucket.stronglySupported += 1;
      else if (hypothesis.confidence === 'likely') bucket.likely += 1;
      else bucket.hypothesis += 1;
      categoryCounts.set(hypothesis.categoryId, bucket);
    }
    const verified = run.verdict === 'VERIFIED';
    const requests = operational.listContextRequests(run.id);
    const seenSources = new Set<string>();
    const seenCompression = new Set<string>();
    for (const request of requests) {
      for (const entry of request.manifest.included) {
        if (seenSources.has(entry.sourceType)) continue;
        seenSources.add(entry.sourceType);
        const bucket = sourceCounts.get(entry.sourceType) ?? { includedRuns: 0, verifiedRuns: 0, unverifiedRuns: 0 };
        bucket.includedRuns += 1;
        if (verified) bucket.verifiedRuns += 1;
        else bucket.unverifiedRuns += 1;
        sourceCounts.set(entry.sourceType, bucket);
      }
      for (const record of request.manifest.transformations.compression) {
        if (!record.integrityOk) {
          const bucket = compressionCounts.get(record.strategy) ?? { integrityFailures: 0, runsWithFailures: 0 };
          bucket.integrityFailures += 1;
          if (!seenCompression.has(record.strategy)) {
            seenCompression.add(record.strategy);
            bucket.runsWithFailures += 1;
          }
          compressionCounts.set(record.strategy, bucket);
        }
      }
    }
  }

  return {
    taxonomyVersion: FAILURE_TAXONOMY_VERSION,
    sampleSize: runs.length,
    categories: [...categoryCounts.entries()]
      .map(([categoryId, counts]) => {
        const definition = CATEGORY_BY_ID.get(categoryId);
        return {
          categoryId,
          domain: definition?.domain ?? ('explicit' as const),
          label: definition?.label ?? categoryId,
          runs: counts.runs,
          confirmed: counts.confirmed,
          stronglySupported: counts.stronglySupported,
          likely: counts.likely,
          hypothesis: counts.hypothesis,
          share: runs.length === 0 ? 0 : Number((counts.runs / runs.length).toFixed(3)),
        };
      })
      .sort((a, b) => b.runs - a.runs || a.categoryId.localeCompare(b.categoryId)),
    contextAssociations: [...sourceCounts.entries()]
      .map(([sourceType, counts]) => ({ sourceType, ...counts }))
      .sort((a, b) => b.includedRuns - a.includedRuns || a.sourceType.localeCompare(b.sourceType)),
    compressionAssociations: [...compressionCounts.entries()].map(([strategy, counts]) => ({ strategy, ...counts })),
    note: 'Counts and associations only; correlation between context selection, compression and outcomes is not causal proof.',
  };
}

export { PROVENANCE_SCHEMA_VERSION };
const NodeStatusType = null as unknown as NodeStatus;
