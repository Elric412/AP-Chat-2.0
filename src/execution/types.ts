/**
 * Autonomous execution contracts.
 *
 * These types are the single shared vocabulary for the execution kernel,
 * task compiler, verification engine, capability factory, replay, and the
 * server API. They are storage- and browser-agnostic: nothing here imports
 * Node, React, or a provider SDK.
 *
 * The governing rule from `docs/execution-kernel.md`: a model may propose, but
 * only deterministic runtime code establishes state, authorization, dispatch,
 * verification and completion.
 */

/** Bump when a persisted shape changes in a way old rows cannot satisfy. */
export const EXECUTION_SCHEMA_VERSION = 1;
export const EXECUTION_RUNTIME_VERSION = 'execution-kernel/1.0.0';
export const POLICY_VERSION = 'execution-policy/1';

// ─── Lifecycles ────────────────────────────────────────────────────────

/**
 * Run lifecycle. Verification is deliberately absent: whether the deliverable
 * satisfies the user is a separate dimension (`CompletionVerdict`).
 */
export type RunStatus =
  | 'CREATED'
  | 'READY'
  | 'RUNNING'
  | 'WAITING'
  | 'SUSPENDED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'NEEDS_ATTENTION';

export const RUN_TERMINAL: readonly RunStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'] as const;

/**
 * Run lifecycle transitions. `SUSPENDED` is paused, not finished: it can be
 * resumed to `READY`, while terminal statuses never move again. The browser
 * runtime and the server kernel both read this table, so the two execution
 * paths cannot disagree about what a run is allowed to do.
 */
export const VALID_RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  CREATED: ['READY', 'RUNNING', 'FAILED', 'CANCELLED'],
  READY: ['RUNNING', 'WAITING', 'SUSPENDED', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
  RUNNING: ['WAITING', 'SUSPENDED', 'NEEDS_ATTENTION', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
  WAITING: ['READY', 'RUNNING', 'SUSPENDED', 'NEEDS_ATTENTION', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
  SUSPENDED: ['READY', 'RUNNING', 'FAILED', 'CANCELLED'],
  NEEDS_ATTENTION: ['RUNNING', 'SUSPENDED', 'FAILED', 'CANCELLED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
};

export function isRunTerminal(status: RunStatus): boolean {
  return RUN_TERMINAL.includes(status);
}

export function canTransitionRunStatus(from: RunStatus, to: RunStatus): boolean {
  if (from === to) return true;
  const allowed = VALID_RUN_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionRunStatus(
  run: Pick<{ status: RunStatus }, 'status'>,
  to: RunStatus,
): boolean {
  if (!canTransitionRunStatus(run.status, to)) return false;
  run.status = to;
  return true;
}

export type NodeStatus =
  | 'BLOCKED'
  | 'READY'
  | 'RUNNING'
  /** The node has work ready but is parked on an approval gate; it is not
   *  terminal, so a resumed run re-enters rather than recording a verdict. */
  | 'WAITING_APPROVAL'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'SKIPPED'
  | 'CANCELLED';

export const NODE_TERMINAL: readonly NodeStatus[] = ['SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED'] as const;

export const VALID_NODE_TRANSITIONS: Readonly<Record<NodeStatus, readonly NodeStatus[]>> = {
  BLOCKED: ['READY', 'SKIPPED', 'CANCELLED'],
  READY: ['RUNNING', 'WAITING_APPROVAL', 'BLOCKED', 'SKIPPED', 'CANCELLED', 'FAILED'],
  RUNNING: ['WAITING_APPROVAL', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'READY'],
  WAITING_APPROVAL: ['READY', 'RUNNING', 'SKIPPED', 'CANCELLED', 'FAILED'],
  SUCCEEDED: [],
  FAILED: ['READY'],
  SKIPPED: [],
  CANCELLED: [],
};

export function canTransitionNodeStatus(from: NodeStatus, to: NodeStatus): boolean {
  if (from === to) return true;
  return VALID_NODE_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Attempt lifecycle. The important states are `DISPATCHED` (we may have caused
 * an external effect and cannot prove the outcome) and `OUTCOME_UNKNOWN`.
 */
export type AttemptStatus =
  | 'PREPARED'
  | 'DISPATCHED'
  | 'OUTCOME_UNKNOWN'
  | 'RESULT_PERSISTED'
  | 'RECONCILING'
  | 'CLOSED'
  | 'ABORTED';

export const VALID_ATTEMPT_TRANSITIONS: Readonly<Record<AttemptStatus, readonly AttemptStatus[]>> = {
  PREPARED: ['DISPATCHED', 'ABORTED'],
  DISPATCHED: ['RESULT_PERSISTED', 'OUTCOME_UNKNOWN', 'RECONCILING', 'CLOSED', 'ABORTED'],
  OUTCOME_UNKNOWN: ['RECONCILING', 'RESULT_PERSISTED', 'CLOSED', 'ABORTED'],
  RECONCILING: ['RESULT_PERSISTED', 'CLOSED', 'OUTCOME_UNKNOWN', 'ABORTED'],
  RESULT_PERSISTED: ['CLOSED'],
  CLOSED: [],
  ABORTED: [],
};

export function canTransitionAttemptStatus(from: AttemptStatus, to: AttemptStatus): boolean {
  if (from === to) return true;
  return VALID_ATTEMPT_TRANSITIONS[from]?.includes(to) ?? false;
}

export type VerificationState =
  | 'NOT_CHECKED'
  | 'PASSED'
  | 'FAILED'
  | 'PARTIAL'
  | 'INCONCLUSIVE'
  | 'UNVERIFIED';

export type CompletionVerdict =
  | 'VERIFIED'
  | 'PARTIALLY_VERIFIED'
  | 'FAILED'
  | 'UNVERIFIED'
  | 'INCONCLUSIVE'
  | 'BLOCKED';

// ─── Canonical identifiers ─────────────────────────────────────────────

export type RunId = string;
export type RevisionId = string;
export type NodeId = string;
export type AttemptId = string;
export type ApprovalId = string;
export type EvidenceId = string;
export type ArtifactId = string;
export type CriterionId = string;
export type RequirementId = string;
export type CapabilityId = string;
export type SpanId = string;

// ─── Intent contract ───────────────────────────────────────────────────

export type ProvenanceSource =
  | 'user_explicit'
  | 'user_implied'
  | 'structured_input'
  | 'repo_context'
  | 'assistant_inference';

export interface Provenance {
  source: ProvenanceSource;
  /** Verbatim span from the original request, when one exists. */
  quote?: string;
  /** 0..1. Inferences are never silently promoted to facts. */
  confidence: number;
}

export type RequirementKind =
  | 'requirement'
  | 'constraint_hard'
  | 'constraint_soft'
  | 'preference';

export interface Requirement {
  id: RequirementId;
  text: string;
  kind: RequirementKind;
  provenance: Provenance;
  /** Only explicit requirements/constraints may gate completion. */
  mandatory: boolean;
}

export interface Assumption {
  id: string;
  text: string;
  provenance: Provenance;
  /** Assumptions stay explicit so a truthless guess is never presented as fact. */
  resolvedBy?: string | null;
}

export type AmbiguityImpact = 'deliverable' | 'authorization' | 'both';

export interface Ambiguity {
  id: string;
  question: string;
  impact: AmbiguityImpact;
  resolved: boolean;
  resolution?: string | null;
}

export type DeliverableKind = 'file' | 'report' | 'answer' | 'dataset' | 'code' | 'external_action';

export interface Deliverable {
  id: string;
  kind: DeliverableKind;
  description: string;
  /** Workspace-relative path for file-like deliverables. */
  path?: string;
}

/**
 * How a criterion can be established. A subjective requirement is never
 * assigned a fake deterministic check.
 */
export type CriterionClass =
  | 'deterministic'
  | 'independent'
  | 'semantic'
  | 'human'
  | 'unverifiable';

export type AcceptanceCheck =
  | { type: 'file_exists'; path: string }
  | { type: 'file_sha256'; path: string; sha256: string }
  | { type: 'file_contains'; path: string; text: string; caseSensitive?: boolean }
  | { type: 'json_shape'; path: string; requiredKeys: string[]; arrayMinLength?: number }
  | { type: 'artifact_exists'; path: string }
  | { type: 'evidence_recorded'; source: EvidenceSource }
  | { type: 'external_operation'; externalRef: string };

export interface AcceptanceCriterion {
  id: CriterionId;
  requirementId: RequirementId;
  description: string;
  criterionClass: CriterionClass;
  mandatory: boolean;
  /** Deterministic checks only; absent for semantic/human criteria. */
  check?: AcceptanceCheck;
  /** Policy for semantic/human criteria: who may establish them. */
  requiresConfirmation?: boolean;
}

export type RiskClass = 'low' | 'moderate' | 'high' | 'critical';

export type VerificationRequirement = 'none' | 'standard' | 'independent' | 'human';

export interface IntentContract {
  id: string;
  version: number;
  createdAt: number;
  userId: string;
  /** Never rewritten. Every later stage reads this, not a paraphrase of it. */
  originalRequest: string;
  normalizedObjective: string;
  requirements: Requirement[];
  assumptions: Assumption[];
  ambiguities: Ambiguity[];
  deliverables: Deliverable[];
  acceptanceCriteria: AcceptanceCriterion[];
  riskClass: RiskClass;
  verificationRequirement: VerificationRequirement;
  supersedes?: string | null;
}

// ─── Effect semantics ──────────────────────────────────────────────────

/**
 * What an action does to the world. A tool whose semantics are unknown may not
 * be registered: the conservative default would be non-idempotent + never
 * retry, and guessing at registration is how duplicate effects happen.
 */
export type EffectKind =
  | 'read_only'
  | 'idempotent_write'
  | 'deduplicated_write'
  | 'non_idempotent_write'
  | 'compensatable';

export type RetryPolicy = 'always' | 'with_same_key' | 'after_reconcile' | 'never';

export interface EffectSemantics {
  kind: EffectKind;
  /** The tool honours an idempotency key supplied by the caller. */
  nativeIdempotencyKey: boolean;
  /** The tool can report whether an earlier logical action took effect. */
  canQueryStatus: boolean;
  canPartiallySucceed: boolean;
  compensationAvailable: boolean;
  safeToRetry: RetryPolicy;
  /** Whether a timeout proves no effect happened, or leaves it unknown. */
  timeoutMeaning: 'no_effect' | 'unknown';
}

export interface ResourceLimits {
  timeoutMs: number;
  maxArtifactBytes: number;
  maxOutputChars: number;
}

export interface ExecutionPolicy {
  timeoutMs: number;
  maxAttempts: number;
  /** Serialises nodes that mutate the same resource. */
  concurrencyKey?: string | null;
  retryOn: Array<'timeout' | 'transient' | 'verification'>;
  limits: ResourceLimits;
}

// ─── Execution graph ───────────────────────────────────────────────────

export type NodeKind =
  | 'tool'
  | 'render'
  | 'delegate'
  | 'approval'
  | 'verification'
  | 'note';

export interface NodeDelegation {
  objective: string;
  role: string;
  /** Child work is compiled from this structured request. */
  request: string;
  maxChildren: number;
  childDepth: number;
}

export interface GraphNode {
  id: NodeId;
  kind: NodeKind;
  title: string;
  dependencies: NodeId[];
  /** Tool id for `tool` nodes; capability reference for `delegate`. */
  tool?: string;
  toolVersion?: string;
  capability?: { id: CapabilityId; version: string };
  /** Static input. References are resolved at dispatch time. */
  input: Record<string, unknown>;
  /** Named inputs resolved from dependency outputs. */
  inputRefs?: Record<string, { nodeId: NodeId; path?: string[]; template?: string }>;
  outputSchema?: { requiredKeys: string[] };
  acceptance: CriterionId[];
  policy: ExecutionPolicy;
  /** Snapshot of the effect contract the compiler validated. */
  effect: EffectSemantics;
  risk: RiskClass;
  /** High-impact nodes always need an exact-action approval. */
  requiresApproval: boolean;
  verification: { required: boolean; verifierIds: string[] };
  delegation?: NodeDelegation;
  /** Bounded loop; the kernel refuses an unbounded one. */
  loop?: { maxIterations: number; untilNodeSucceeded?: boolean };
}

export interface NodeFingerprint {
  inputHash: string;
  dependencyHash: string;
  contentHash: string;
  toolVersion: string;
  policyVersion: string;
}

export interface ExecutionGraph {
  id: string;
  runId: RunId;
  revision: number;
  createdAt: number;
  nodes: GraphNode[];
  /** Nodes that run only when an earlier node fails, for compensatable effects. */
  compensations?: Record<NodeId, NodeId>;
  graphHash: string;
  nodeFingerprints: Record<NodeId, NodeFingerprint>;
}

export type RevisionChange =
  | 'added'
  | 'removed'
  | 'changed'
  | 'preserved'
  | 'invalidated'
  | 'dependency_changed';

export interface PlanRevision {
  id: RevisionId;
  runId: RunId;
  revision: number;
  previousRevision: RevisionId | null;
  reason: string;
  changedNodes: Array<{ nodeId: NodeId; change: RevisionChange; detail?: string }>;
  preservedNodes: NodeId[];
  invalidatedNodes: NodeId[];
  addedNodes: NodeId[];
  removedNodes: NodeId[];
  dependencyChanges: Array<{ nodeId: NodeId; from: NodeId[]; to: NodeId[] }>;
  assumptions: Assumption[];
  approvalRequired: boolean;
  createdAt: number;
  graphHash: string;
}

// ─── Task specification ────────────────────────────────────────────────

export interface PermissionEnvelope {
  /** Maximum effect class rank this run may cause. */
  maxEffect: EffectKind;
  tools: string[];
  /** Workspace path prefixes the run may touch. */
  resources: string[];
  /** Permissions a child agent may never exceed. */
  allowDelegation: boolean;
  maxChildAgents: number;
}

export interface Budget {
  maxToolCalls: number;
  maxRetries: number;
  maxWallClockMs: number;
  maxArtifactBytes: number;
  maxNodes: number;
}

export interface TaskSpec {
  id: string;
  intentId: string;
  originalRequest: string;
  requiredCapabilities: Array<{ id: CapabilityId; version: string }>;
  permissions: PermissionEnvelope;
  budget: Budget;
  riskClass: RiskClass;
  verificationStrategy: 'deterministic_first' | 'independent_review';
  completionPolicy: {
    /** Every mandatory criterion needs passing evidence of this strength. */
    minimumEvidence: 'deterministic' | 'independent' | 'confirmed';
    /** A run whose mandatory criteria are unverifiable is never VERIFIED. */
    allowPartial: boolean;
  };
  createdAt: number;
}

// ─── Durable activity protocol ─────────────────────────────────────────

export type FailureClass =
  | 'timeout'
  | 'transient'
  | 'permanent'
  | 'approval_denied'
  | 'policy_denied'
  | 'budget_exhausted'
  | 'verification_failed'
  | 'unknown_outcome'
  | 'cancelled';

export interface FailureInfo {
  class: FailureClass;
  message: string;
  retryable: boolean;
  at: number;
}

export interface AttemptRecord {
  id: AttemptId;
  runId: RunId;
  revisionId: RevisionId;
  nodeId: NodeId;
  /** Stable across retries: (run, revision, node, iteration). */
  logicalActionId: string;
  workerId: string;
  fencingToken: number;
  toolId: string;
  toolVersion: string;
  /** Distinguishes an attempt from a duplicate delivery of the same one. */
  idempotencyKey: string;
  inputHash: string;
  /** Exact input, kept so recovery can reconcile without re-running the planner. */
  input: Record<string, unknown>;
  envelopeRef: string;
  approvalRef: ApprovalId | null;
  effect: EffectSemantics;
  status: AttemptStatus;
  iteration: number;
  dispatch: {
    state: 'not_dispatched' | 'dispatched' | 'unknown';
    at: number | null;
    externalRef: string | null;
  };
  result: {
    state: 'none' | 'committed';
    ref: string | null;
    outputHash: string | null;
    output: Record<string, unknown> | null;
  };
  verificationRef: string | null;
  failure: FailureInfo | null;
  preparedAt: number;
  updatedAt: number;
  closedAt: number | null;
  leaseExpiresAt: number | null;
}

// ─── Evidence and assurance ────────────────────────────────────────────

export type EvidenceSource =
  | 'execution_result'
  | 'external_receipt'
  | 'artifact_check'
  | 'independent_recheck'
  | 'model_judgment'
  | 'user_confirmation';

export interface EvidenceRecord {
  id: EvidenceId;
  runId: RunId;
  nodeId: NodeId | null;
  criterionId: CriterionId | null;
  requirementId: RequirementId | null;
  source: EvidenceSource;
  observationType: string;
  artifactRef: string | null;
  expected: string;
  observed: string;
  method: string;
  verifierId: string;
  verifierVersion: string;
  observedAt: number;
  result: 'pass' | 'fail' | 'unknown';
  confidence: number;
  /** Evidence lineage: a model assertion can never launder itself. */
  provenance: { trust: 'trusted' | 'untrusted'; derivedFrom: EvidenceId[] };
}

export interface CriterionVerdict {
  criterionId: CriterionId;
  state: VerificationState;
  evidenceIds: EvidenceId[];
  detail: string;
}

export interface VerificationReport {
  runId: RunId;
  revisionId: RevisionId;
  verdict: CompletionVerdict;
  criteria: CriterionVerdict[];
  executionComplete: boolean;
  reasons: string[];
  checkedAt: number;
  verifierQualification: { qualified: string[]; unqualified: string[] };
}

// ─── Approvals ─────────────────────────────────────────────────────────

export interface ApprovalRecord {
  id: ApprovalId;
  runId: RunId;
  nodeId: NodeId;
  attemptId: AttemptId | null;
  principal: string;
  toolId: string;
  operation: string;
  target: string;
  paramsHash: string;
  scope: string;
  policyVersion: string;
  expiresAt: number;
  consumedAt: number | null;
  decision: 'approved' | 'denied' | null;
  decidedBy: string | null;
  createdAt: number;
}

// ─── Artifacts ─────────────────────────────────────────────────────────

export interface ArtifactRecord {
  id: ArtifactId;
  runId: RunId;
  nodeId: NodeId | null;
  path: string;
  sha256: string;
  bytes: number;
  mime: string;
  createdAt: number;
  metadata: Record<string, unknown>;
}

// ─── Journal, trace, health ────────────────────────────────────────────

export type JournalKind =
  | 'run_created'
  | 'run_status'
  | 'plan_revision'
  | 'node_status'
  | 'attempt_prepared'
  | 'attempt_dispatched'
  | 'attempt_result'
  | 'attempt_unknown'
  | 'attempt_reconciled'
  | 'attempt_aborted'
  | 'approval_requested'
  | 'approval_resolved'
  | 'evidence'
  | 'verification'
  | 'verdict'
  | 'recovery'
  | 'reconciliation'
  | 'artifact'
  | 'budget'
  | 'error'
  | 'note'
  /** APX execution snapshot, journaled in the same transaction as run creation. */
  | 'apx_snapshot';

export interface JournalEntry {
  seq: number;
  runSeq: number;
  runId: RunId;
  ts: number;
  kind: JournalKind;
  /** Correlates causally-related entries (parent attempt, approval, span). */
  causationId: string | null;
  correlationId: string | null;
  payload: Record<string, unknown>;
}

export type SpanKind =
  | 'run'
  | 'node'
  | 'attempt'
  | 'tool'
  | 'model'
  | 'approval'
  | 'verification'
  | 'recovery'
  | 'reconciliation'
  | 'artifact'
  | 'delegation';

export interface TraceSpan {
  spanId: SpanId;
  parentSpanId: SpanId | null;
  runId: RunId;
  nodeId: NodeId | null;
  attemptId: AttemptId | null;
  kind: SpanKind;
  name: string;
  startTs: number;
  endTs: number | null;
  status: 'ok' | 'error' | 'unknown' | 'cancelled';
  attributes: Record<string, unknown>;
}

export type HealthLayer = 'infrastructure' | 'harness' | 'tool' | 'planning' | 'model' | 'verification';

export interface HealthFinding {
  id: string;
  severity: 'info' | 'warning' | 'critical';
  layer: HealthLayer;
  message: string;
  runId?: RunId;
  detail?: Record<string, unknown>;
}

export interface HealthReport {
  ok: boolean;
  checkedAt: number;
  findings: HealthFinding[];
  metrics: {
    runsActive: number;
    attemptsUnknown: number;
    staleLeases: number;
    outboxBacklog: number;
    journalLagMs: number;
    verificationRejections: number;
    orphanArtifacts: number;
  };
}

// ─── Capabilities ──────────────────────────────────────────────────────

export type CapabilityStatus =
  | 'PROPOSED'
  | 'GENERATED'
  | 'VALIDATED'
  | 'CONTRACT_TESTED'
  | 'STAGED'
  | 'APPROVED'
  | 'ACTIVE'
  | 'MONITORED'
  | 'REJECTED'
  | 'DISABLED'
  | 'DEPRECATED'
  | 'QUARANTINED'
  | 'ROLLED_BACK';

/** Declarative composition only. Generated code is never executed. */
export interface CapabilityTemplateNode {
  id: string;
  kind: NodeKind;
  title: string;
  dependsOn: string[];
  tool?: string;
  input: Record<string, unknown>;
  acceptance: string[];
}

export interface CapabilityContractTest {
  name: string;
  input: Record<string, unknown>;
  expect: 'succeeds' | 'rejected';
  reason?: string;
}

export interface CapabilityDefinition {
  id: CapabilityId;
  version: string;
  description: string;
  provenance: { createdBy: string; reason: string; discoveredFrom: string[] };
  inputs: { requiredKeys: string[] };
  outputs: { requiredKeys: string[] };
  template: { nodes: CapabilityTemplateNode[] };
  requires: {
    tools: string[];
    capabilities: string[];
    maxEffect: EffectKind;
  };
  effect: EffectSemantics;
  risk: RiskClass;
  limits: ResourceLimits;
  retry: RetryPolicy;
  verification: { verifierIds: string[]; mandatory: boolean };
  tests: CapabilityContractTest[];
  status: CapabilityStatus;
  hash: string;
  createdAt: number;
  activatedAt: number | null;
  stats: { activations: number; successes: number; failures: number; lastUsedAt: number | null };
  quarantineReason?: string | null;
}

// ─── Tools ─────────────────────────────────────────────────────────────

export interface ToolDescriptor {
  id: string;
  version: string;
  description: string;
  effect: EffectSemantics;
  risk: RiskClass;
  /** Workspace-relative path prefixes this tool may touch. */
  resources: string[];
  inputSchema: { requiredKeys: string[]; optionalKeys?: string[] };
  limits: ResourceLimits;
  /** Whether the tool needs an exact-action approval regardless of policy. */
  alwaysRequiresApproval: boolean;
}

export interface ToolInvocationContext {
  runId: RunId;
  nodeId: NodeId;
  attemptId: AttemptId;
  workerId: string;
  /** Stable across retries of one logical action. */
  idempotencyKey: string;
  logicalActionId: string;
  signal: AbortSignal;
  workspaceDir: string;
  artifactDir: string;
  now: () => number;
}

export interface ToolOutcome {
  ok: boolean;
  output: Record<string, unknown>;
  /** External operation reference, when the effect is external. */
  externalRef?: string | null;
  failure?: { class: FailureClass; message: string; retryable: boolean };
  artifacts?: Array<{ path: string; sha256: string; bytes: number; mime: string; storedPath?: string }>;
}

export interface ExecutableTool {
  descriptor: ToolDescriptor;
  execute(input: Record<string, unknown>, ctx: ToolInvocationContext): Promise<ToolOutcome>;
  /** Required for non-idempotent effects that may be retried after reconcile. */
  reconcile?(
    logicalActionId: string,
    input: Record<string, unknown>,
    ctx: ToolInvocationContext,
  ): Promise<{ state: 'succeeded' | 'failed' | 'unknown'; output?: Record<string, unknown>; externalRef?: string | null }>;
  compensate?(input: Record<string, unknown>, ctx: ToolInvocationContext): Promise<void>;
}

// ─── Kernel requests ───────────────────────────────────────────────────

export interface ExecutionRequestInput {
  /** The user's original words, preserved verbatim. */
  request: string;
  /** Explicit structured deliverables; content makes compilation deterministic. */
  deliverables?: Array<{ path: string; content: string; mime?: string; criterion?: string }>;
  /** Extra acceptance criteria over structured deliverables. */
  constraints?: Array<{ text: string; kind?: RequirementKind }>;
  approvalsRequired?: boolean;
  riskClass?: RiskClass;
  /** Child-agent work, bounded by the parent's envelope. */
  parentRunId?: RunId | null;
  parentNodeId?: NodeId | null;
}
