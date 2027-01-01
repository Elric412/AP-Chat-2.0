/**
 * Intelligence OS — durable domain contracts.
 *
 * Nine pillars share one vocabulary instead of nine parallel ones: a mission
 * owns objectives, objectives produce actions, actions produce evidence,
 * evidence feeds memory, and every one of them consumes a single budget.
 *
 * Nothing here imports React, Node, a provider SDK or the execution kernel at
 * runtime. `EffectKind`/`RiskClass` are type-only imports so this package does
 * not create a second effect taxonomy.
 */

import type { EffectKind, RiskClass } from '../execution/types';

export type { EffectKind, RiskClass };

export const INTELLIGENCE_OS_VERSION = 'intelligence-os/1';
export const STORE_SCHEMA_VERSION = 1;

export type EpochMs = number;

export type MissionId = string;
export type ObjectiveId = string;
export type ActionId = string;
export type EvidenceId = string;
export type EnvironmentId = string;
export type CapabilityId = string;
export type ProcedureId = string;
export type StewardId = string;
export type FindingId = string;
export type HypothesisId = string;
export type CandidateId = string;
export type EpisodeId = string;

// ── Provenance ───────────────────────────────────────────────────────────

/**
 * How a fact became known. Promotion runs one way only: observed -> derived.
 * A `hypothesis` never becomes `observed` without a new observation record.
 */
export type FactClass = 'observed' | 'derived' | 'hypothesis' | 'historical';

export interface Provenance {
  readonly fact: FactClass;
  readonly method: string;
  /** 0..1. An untrusted model statement is capped well below 1. */
  readonly confidence: number;
  readonly observedAt: EpochMs;
  readonly sourceRevision: string | null;
  readonly contentHash: string | null;
}

export function observed(
  method: string,
  at: EpochMs,
  extra: { sourceRevision?: string | null; contentHash?: string | null; confidence?: number } = {},
): Provenance {
  return {
    fact: 'observed',
    method,
    confidence: extra.confidence ?? 1,
    observedAt: at,
    sourceRevision: extra.sourceRevision ?? null,
    contentHash: extra.contentHash ?? null,
  };
}

export function derived(
  method: string,
  at: EpochMs,
  from: { sourceRevision?: string | null; confidence?: number } = {},
): Provenance {
  return {
    fact: 'derived',
    method,
    confidence: from.confidence ?? 0.95,
    observedAt: at,
    sourceRevision: from.sourceRevision ?? null,
    contentHash: null,
  };
}

export function hypothesis(method: string, at: EpochMs, confidence = 0.4): Provenance {
  return {
    fact: 'hypothesis',
    method,
    confidence: Math.min(0.6, Math.max(0, confidence)),
    observedAt: at,
    sourceRevision: null,
    contentHash: null,
  };
}

// ── Budgets ──────────────────────────────────────────────────────────────

export type BudgetDimension =
  | 'tokens'
  | 'provider_requests'
  | 'tool_calls'
  | 'agent_slots'
  | 'wall_ms'
  | 'cost_micros';

export const BUDGET_DIMENSIONS: readonly BudgetDimension[] = [
  'tokens',
  'provider_requests',
  'tool_calls',
  'agent_slots',
  'wall_ms',
  'cost_micros',
];

export type BudgetLimits = Readonly<Record<BudgetDimension, number>>;

export const ZERO_BUDGET: BudgetLimits = Object.freeze({
  tokens: 0,
  provider_requests: 0,
  tool_calls: 0,
  agent_slots: 0,
  wall_ms: 0,
  cost_micros: 0,
});

export function budget(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  return Object.freeze({ ...ZERO_BUDGET, ...overrides });
}

export interface BudgetReservation {
  readonly id: string;
  readonly scopeId: string;
  readonly limits: BudgetLimits;
  readonly createdAt: EpochMs;
}

export interface BudgetConsumption {
  readonly scopeId: string;
  readonly limits: BudgetLimits;
}

// ── Pillar 1: Mission Engine ─────────────────────────────────────────────

export type MissionStatus =
  | 'draft'
  | 'awaiting_approval'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'waiting_external'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'requires_reconciliation';

export const MISSION_TERMINAL: readonly MissionStatus[] = ['completed', 'failed', 'cancelled'];

export const MISSION_TRANSITIONS: Readonly<Record<MissionStatus, readonly MissionStatus[]>> = {
  draft: ['awaiting_approval', 'ready', 'cancelled'],
  awaiting_approval: ['ready', 'draft', 'cancelled'],
  ready: ['running', 'paused', 'blocked', 'cancelled'],
  running: ['blocked', 'waiting_external', 'paused', 'completed', 'failed', 'requires_reconciliation', 'cancelled'],
  blocked: ['ready', 'running', 'failed', 'cancelled'],
  waiting_external: ['ready', 'running', 'failed', 'requires_reconciliation', 'cancelled'],
  paused: ['ready', 'running', 'cancelled'],
  requires_reconciliation: ['running', 'ready', 'failed', 'cancelled'],
  completed: [],
  failed: ['ready'],
  cancelled: [],
};

export type ObjectiveState =
  | 'pending'
  | 'ready'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'blocked';

export const OBJECTIVE_TRANSITIONS: Readonly<Record<ObjectiveState, readonly ObjectiveState[]>> = {
  pending: ['ready', 'blocked', 'skipped'],
  ready: ['running', 'blocked', 'skipped', 'pending'],
  running: ['succeeded', 'failed', 'blocked', 'ready'],
  succeeded: [],
  failed: ['ready', 'skipped'],
  skipped: ['ready'],
  blocked: ['ready', 'pending', 'skipped'],
};

export type SuccessConditionKind = 'artifact' | 'check' | 'observation' | 'human_confirm';

export interface SuccessCondition {
  readonly id: string;
  readonly description: string;
  readonly kind: SuccessConditionKind;
  /** Evidence of at least this class is required. */
  readonly minimumEvidence: EvidenceStrength;
  readonly mandatory: boolean;
}

export type EvidenceStrength = 'observed' | 'deterministic' | 'independent' | 'human';

const EVIDENCE_RANK: Readonly<Record<EvidenceStrength, number>> = {
  observed: 0,
  deterministic: 1,
  independent: 2,
  human: 3,
};

export function evidenceMeets(actual: EvidenceStrength, required: EvidenceStrength): boolean {
  return EVIDENCE_RANK[actual] >= EVIDENCE_RANK[required];
}

export interface OutcomeContract {
  readonly desiredOutcome: string;
  readonly initialState: string;
  readonly successConditions: readonly SuccessCondition[];
  readonly deliverables: readonly string[];
  readonly constraints: readonly string[];
  readonly invariants: readonly string[];
  readonly risks: readonly string[];
  readonly authorization: {
    readonly requiredApprovals: readonly string[];
    readonly maxEffect: EffectKind;
  };
  readonly verification: { readonly minimumEvidence: EvidenceStrength };
  readonly limits: BudgetLimits;
}

export interface Objective {
  readonly id: ObjectiveId;
  readonly title: string;
  readonly description: string;
  readonly dependsOn: readonly ObjectiveId[];
  readonly preconditions: readonly string[];
  readonly expectedEffects: readonly string[];
  readonly acceptance: readonly string[];
  /** Verification strength this objective must reach before it may succeed. */
  readonly minimumEvidence: EvidenceStrength;
  readonly state: ObjectiveState;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly budget: BudgetLimits;
  readonly acceptanceConditionIds: readonly string[];
}

export type MissionDecisionKind =
  | 'compiled'
  | 'replanned'
  | 'approved'
  | 'topology'
  | 'rehearsal'
  | 'capability'
  | 'recovery'
  | 'promotion'
  | 'note';

export interface MissionDecision {
  readonly id: string;
  readonly at: EpochMs;
  readonly kind: MissionDecisionKind;
  readonly summary: string;
  readonly detail: string;
  readonly evidenceIds: readonly EvidenceId[];
}

export interface Mission {
  readonly id: MissionId;
  readonly schemaVersion: number;
  /** Owner and tenant are mandatory; cross-tenant reads are refused later. */
  readonly ownerId: string;
  readonly tenantId: string;
  readonly title: string;
  readonly planVersion: number;
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
  readonly status: MissionStatus;
  readonly outcome: OutcomeContract;
  readonly objectives: readonly Objective[];
  readonly decisions: readonly MissionDecision[];
  readonly runIds: readonly string[];
  readonly evidenceIds: readonly EvidenceId[];
  readonly artifacts: readonly string[];
  readonly parentMissionId: MissionId | null;
  readonly pendingApprovals: readonly string[];
}

export interface PlanValidation {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export interface MissionDraft {
  readonly title: string;
  readonly desiredOutcome: string;
  readonly initialState?: string;
  readonly successConditions: readonly Omit<SuccessCondition, 'id'>[];
  readonly objectives: readonly ObjectiveDraft[];
  readonly constraints?: readonly string[];
  readonly invariants?: readonly string[];
  readonly risks?: readonly string[];
  readonly requiredApprovals?: readonly string[];
  readonly maxEffect?: EffectKind;
  readonly minimumEvidence?: EvidenceStrength;
  readonly limits?: Partial<BudgetLimits>;
  readonly parentMissionId?: MissionId | null;
}

export interface ObjectiveDraft {
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly dependsOn?: readonly string[];
  readonly preconditions?: readonly string[];
  readonly expectedEffects?: readonly string[];
  readonly acceptance?: readonly string[];
  readonly acceptanceConditionIds?: readonly string[];
  readonly minimumEvidence?: EvidenceStrength;
  readonly maxAttempts?: number;
  readonly budget?: Partial<BudgetLimits>;
}

// ── Pillar 2: Environment Twin ───────────────────────────────────────────

export type EnvironmentNodeKind =
  | 'project'
  | 'workspace'
  | 'directory'
  | 'file'
  | 'symbol'
  | 'module'
  | 'api_contract'
  | 'dependency'
  | 'test'
  | 'build_target'
  | 'configuration'
  | 'runtime_service'
  | 'deployment_resource'
  | 'issue'
  | 'objective'
  | 'artifact'
  | 'observation';

export type EnvironmentEdgeKind =
  | 'contains'
  | 'imports'
  | 'calls'
  | 'implements'
  | 'tests'
  | 'depends_on'
  | 'configures'
  | 'deploys'
  | 'affects'
  | 'verified_by'
  | 'owned_by';

export interface EnvironmentNode {
  readonly id: string;
  readonly kind: EnvironmentNodeKind;
  /** Canonical, stable key within the environment (path, symbol id, ...). */
  readonly key: string;
  readonly label: string;
  readonly path: string | null;
  readonly provenance: Provenance;
  /** Revision of the source this node was observed at. */
  readonly revision: string;
  readonly data: Readonly<Record<string, string | number | boolean | null>>;
}

export interface EnvironmentEdge {
  readonly id: string;
  readonly kind: EnvironmentEdgeKind;
  readonly from: string;
  readonly to: string;
  readonly provenance: Provenance;
}

export interface FileFingerprint {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export interface EnvironmentGraph {
  readonly id: EnvironmentId;
  readonly projectId: string;
  readonly tenantId: string;
  readonly revision: string;
  readonly createdAt: EpochMs;
  readonly files: readonly FileFingerprint[];
  readonly nodes: readonly EnvironmentNode[];
  readonly edges: readonly EnvironmentEdge[];
}

export interface EnvironmentScanInput {
  readonly projectId: string;
  readonly tenantId: string;
  readonly revision: string;
  readonly files: readonly FileFingerprint[];
  readonly nodes: readonly EnvironmentNode[];
  readonly edges: readonly EnvironmentEdge[];
  readonly now: EpochMs;
}

export type Freshness = 'fresh' | 'stale' | 'unknown';

export interface ChangeImpact {
  readonly changed: readonly string[];
  readonly affected: readonly string[];
  readonly testsToRun: readonly string[];
  readonly staleFacts: readonly string[];
  readonly reasons: readonly string[];
}

// ── Pillar 3: Proof-Carrying Execution ───────────────────────────────────

export type ActionRisk = RiskClass;

export type PreconditionCheck =
  | { readonly kind: 'resource_exists'; readonly ref: string }
  | { readonly kind: 'hash_matches'; readonly ref: string; readonly sha256: string }
  | { readonly kind: 'authorized'; readonly scope: string }
  | { readonly kind: 'approval_bound'; readonly approvalId: string }
  | { readonly kind: 'budget_at_least'; readonly dimension: BudgetDimension; readonly amount: number }
  | { readonly kind: 'revision_matches'; readonly ref: string; readonly revision: string };

export interface Precondition {
  readonly id: string;
  readonly description: string;
  readonly check: PreconditionCheck;
}

export type PostconditionCheck =
  | { readonly kind: 'resource_exists'; readonly ref: string }
  | { readonly kind: 'hash_equals'; readonly ref: string; readonly sha256: string }
  | { readonly kind: 'contains'; readonly ref: string; readonly text: string }
  | { readonly kind: 'json_has_keys'; readonly ref: string; readonly keys: readonly string[] }
  | { readonly kind: 'test_passed'; readonly ref: string }
  | { readonly kind: 'external_ref_recorded'; readonly ref: string }
  | { readonly kind: 'observation_matches'; readonly key: string; readonly expected: string };

export interface Postcondition {
  readonly id: string;
  readonly description: string;
  readonly check: PostconditionCheck;
  readonly required: boolean;
}

export type VerificationMethod =
  | 'deterministic'
  | 'independent'
  | 'observed'
  | 'human'
  | 'unverifiable';

export interface ActionContract {
  readonly id: ActionId;
  readonly missionId: MissionId | null;
  readonly objectiveId: ObjectiveId | null;
  readonly intent: string;
  readonly target: string;
  readonly expectedEffect: string;
  readonly preconditions: readonly Precondition[];
  readonly postconditions: readonly Postcondition[];
  readonly authorization: {
    readonly approved: boolean;
    readonly scope: string;
    readonly approvalId: string | null;
  };
  readonly risk: ActionRisk;
  readonly effect: EffectKind;
  readonly idempotencyKey: string | null;
  readonly timeoutMs: number;
  readonly verification: VerificationMethod;
  readonly compensation: string | null;
  readonly createdAt: EpochMs;
}

export interface PreconditionResult {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

export type ActionOutcomeStatus =
  | 'verified_success'
  | 'partial_success'
  | 'verification_failed'
  | 'unknown_outcome'
  | 'failed'
  | 'reconciliation_required';

export interface ActionOutcome {
  readonly actionId: ActionId;
  readonly status: ActionOutcomeStatus;
  readonly preconditions: readonly PreconditionResult[];
  readonly evidenceIds: readonly EvidenceId[];
  readonly reasons: readonly string[];
  readonly at: EpochMs;
}

export type EvidenceKind =
  | 'observation'
  | 'tool_call'
  | 'verification'
  | 'artifact'
  | 'claim'
  | 'source';

export interface EvidenceRecord {
  readonly id: EvidenceId;
  readonly missionId: MissionId | null;
  readonly objectiveId: ObjectiveId | null;
  readonly actionId: ActionId | null;
  readonly kind: EvidenceKind;
  readonly trust: 'trusted' | 'untrusted';
  readonly method: string;
  readonly expected: string;
  readonly observed: string;
  readonly result: 'pass' | 'fail' | 'unknown';
  readonly strength: EvidenceStrength;
  /** Success conditions this record supports. Empty for unrelated evidence. */
  readonly conditionIds: readonly string[];
  readonly at: EpochMs;
  /** Lineage. A claim can point at evidence; it can never replace it. */
  readonly derivedFrom: readonly EvidenceId[];
}

/** The world as the verifier sees it: resource contents and observations. */
export interface ObservationSet {
  readonly resources: Readonly<Record<string, string>>;
  readonly passedTests: readonly string[];
  readonly observations: Readonly<Record<string, string>>;
  readonly externalRefs: readonly string[];
}

// ── Pillar 4: Counterfactual Execution ───────────────────────────────────

export type IsolationVerdict =
  | { readonly isolated: true; readonly mechanism: string; readonly detail: string }
  | { readonly isolated: false; readonly detail: string };

export interface CandidateSpec {
  readonly id: CandidateId;
  readonly label: string;
  readonly strategy: string;
  readonly changes: readonly string[];
  readonly estimatedCost: number;
}

export interface EvaluationCriterion {
  readonly key: string;
  readonly weight: number;
  /** Higher-is-better by default; cost and complexity are reversed. */
  readonly direction: 'higher' | 'lower';
  readonly floor: number;
}

export interface RehearsalSpec {
  readonly id: string;
  readonly missionId: MissionId;
  readonly objectiveId: ObjectiveId;
  readonly baseRevision: string;
  readonly goal: string;
  readonly criteria: readonly EvaluationCriterion[];
  readonly candidates: readonly CandidateSpec[];
  readonly isolation: IsolationVerdict;
  readonly allowedEffects: readonly EffectKind[];
  readonly budget: BudgetLimits;
}

export interface CandidateEvaluation {
  readonly candidateId: CandidateId;
  readonly metrics: Readonly<Record<string, number>>;
  /** Deterministic checks the candidate failed. */
  readonly failures: readonly string[];
  readonly ran: boolean;
  readonly ranBy: string;
}

export interface RehearsalSelection {
  readonly method: 'weighted' | 'pareto';
  readonly winnerId: CandidateId | null;
  readonly scores: Readonly<Record<CandidateId, number>>;
  readonly rejected: readonly { readonly candidateId: CandidateId; readonly reason: string }[];
  readonly reasons: readonly string[];
}

export interface RehearsalResult {
  readonly specId: string;
  readonly evaluations: readonly CandidateEvaluation[];
  readonly selection: RehearsalSelection;
  readonly promoted: boolean;
  readonly at: EpochMs;
}

// ── Pillar 5: Cognitive Architecture Compiler ────────────────────────────

export type TopologyKind =
  | 'direct'
  | 'sequential'
  | 'plan_execute'
  | 'hierarchical'
  | 'parallel_investigation'
  | 'generate_critique'
  | 'research_synthesize'
  | 'counterfactual_rehearsal'
  | 'specialist_delegation'
  | 'human_checkpoint';

export interface TopologyDefinition {
  readonly kind: TopologyKind;
  readonly label: string;
  readonly description: string;
  /** Minimum task complexity at which this topology earns its overhead. */
  readonly minComplexity: number;
  readonly needsVerification: boolean;
  readonly parallel: boolean;
  readonly maxStages: number;
}

export interface TaskSignals {
  readonly complexity: number;
  readonly uncertainty: number;
  readonly risk: number;
  readonly reversibility: number;
  readonly dependencyDensity: number;
  readonly evidenceCoverage: number;
  readonly capabilityCoverage: number;
  readonly novelty: number;
  readonly budgetPressure: number;
  readonly verificationDemand: number;
}

export interface CognitiveStage {
  readonly id: string;
  readonly role: string;
  readonly topology: TopologyKind;
  readonly parallel: boolean;
  readonly verification: 'none' | 'deterministic' | 'independent' | 'human';
}

export interface CognitivePlan {
  readonly id: string;
  readonly topology: TopologyKind;
  readonly stages: readonly CognitiveStage[];
  readonly verification: 'none' | 'deterministic' | 'independent' | 'human';
  readonly budgetRequest: BudgetLimits;
  readonly stopping: {
    readonly maxAttempts: number;
    readonly stopOnVerified: boolean;
    readonly diminishBelow: number;
  };
  readonly reasons: readonly string[];
  readonly confidence: number;
  readonly signals: TaskSignals;
  readonly createdAt: EpochMs;
}

// ── Pillar 6: Capability Forge ───────────────────────────────────────────

export type CapabilityState =
  | 'proposed'
  | 'generating'
  | 'testing'
  | 'validated'
  | 'task_local'
  | 'reusable'
  | 'deprecated'
  | 'rejected';

export const CAPABILITY_TRANSITIONS: Readonly<Record<CapabilityState, readonly CapabilityState[]>> = {
  proposed: ['generating', 'rejected'],
  generating: ['testing', 'rejected'],
  testing: ['validated', 'rejected'],
  validated: ['task_local', 'reusable', 'rejected'],
  task_local: ['reusable', 'deprecated'],
  reusable: ['deprecated', 'rejected'],
  deprecated: [],
  rejected: [],
};

export interface CapabilityTest {
  readonly name: string;
  readonly input: Readonly<Record<string, string | number | boolean>>;
  readonly expected: 'succeeds' | 'rejects';
  readonly heldOut: boolean;
}

export interface CapabilitySpec {
  readonly id: CapabilityId;
  readonly name: string;
  readonly version: string;
  readonly purpose: string;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly allowedResources: readonly string[];
  readonly permissions: readonly string[];
  readonly effect: EffectKind;
  readonly dependencies: readonly string[];
  readonly runtime: 'sandbox';
  readonly timeoutMs: number;
  readonly limits: BudgetLimits;
  readonly tests: readonly CapabilityTest[];
  readonly provenance: {
    readonly discoveredFrom: string;
    readonly gap: string;
  };
  readonly origin: 'generated' | 'composed' | 'existing';
}

export interface CapabilityValidation {
  readonly schemaOk: boolean;
  readonly staticOk: boolean;
  readonly forbiddenOperations: readonly string[];
  readonly testsRun: number;
  readonly testsPassed: number;
  readonly heldOutRun: number;
  readonly heldOutPassed: number;
  readonly isolation: IsolationVerdict;
  readonly checkedAt: EpochMs;
}

export interface CapabilityRecord {
  readonly spec: CapabilitySpec;
  readonly state: CapabilityState;
  readonly tenantId: string;
  readonly missionId: MissionId | null;
  readonly createdAt: EpochMs;
  readonly expiresAt: EpochMs | null;
  readonly validation: CapabilityValidation | null;
  readonly reliability: {
    readonly invocations: number;
    readonly successes: number;
    readonly failures: number;
    readonly totalLatencyMs: number;
    readonly lastUsedAt: EpochMs | null;
  };
  readonly promotedBy: string | null;
}

// ── Pillar 7: Causal & Procedural Memory ─────────────────────────────────

export interface Episode {
  readonly id: EpisodeId;
  readonly missionId: MissionId;
  readonly goal: string;
  readonly environment: { readonly projectId: string; readonly revision: string };
  readonly preconditions: readonly string[];
  readonly capabilities: readonly string[];
  readonly strategy: string;
  readonly actions: readonly string[];
  readonly verifications: readonly string[];
  readonly failures: readonly string[];
  readonly outcome: 'success' | 'failure' | 'partial' | 'unknown';
  readonly cost: BudgetLimits;
  readonly evidenceIds: readonly EvidenceId[];
  readonly consent: {
    readonly recorded: boolean;
    readonly scope: 'user' | 'tenant' | 'none';
    readonly policy: string;
  };
  readonly createdAt: EpochMs;
}

export interface ProcedureStep {
  readonly order: number;
  readonly action: string;
  readonly capability: string | null;
  readonly verification: string | null;
}

export interface Procedure {
  readonly id: ProcedureId;
  readonly name: string;
  readonly version: number;
  readonly goalPattern: string;
  readonly preconditions: readonly string[];
  readonly applicability: readonly string[];
  readonly steps: readonly ProcedureStep[];
  readonly requiredCapabilities: readonly string[];
  readonly expectedEffects: readonly string[];
  readonly verification: readonly string[];
  readonly failureModes: readonly string[];
  readonly evidenceIds: readonly EvidenceId[];
  readonly confidence: number;
  readonly createdAt: EpochMs;
  readonly lastValidatedAt: EpochMs;
  readonly evaluations: readonly {
    readonly task: string;
    readonly environmentRevision: string;
    readonly success: boolean;
  }[];
  readonly status: 'candidate' | 'validated' | 'retired';
}

export interface CausalHypothesis {
  readonly id: string;
  readonly statement: string;
  readonly kind: 'association' | 'causal';
  readonly intervention: string | null;
  readonly outcome: string;
  readonly evidenceIds: readonly EvidenceId[];
  readonly strength: number;
  readonly createdAt: EpochMs;
}

// ── Pillar 8: Persistent Project Stewards ────────────────────────────────

export type StewardTrigger =
  | 'repository_change'
  | 'build_result'
  | 'dependency_update'
  | 'mission_completed'
  | 'issue_opened'
  | 'scheduled_check';

export type StewardResponsibility =
  | 'architecture_health'
  | 'regression_awareness'
  | 'dependency_health'
  | 'technical_debt'
  | 'documentation_health'
  | 'project_readiness';

export interface StewardConfig {
  readonly id: StewardId;
  readonly projectId: string;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly responsibilities: readonly StewardResponsibility[];
  readonly permittedObservations: readonly string[];
  readonly triggers: readonly StewardTrigger[];
  readonly allowedCapabilities: readonly string[];
  readonly budgets: BudgetLimits;
  readonly alertPolicy: {
    readonly minimumSeverity: FindingSeverity;
    readonly cooldownMs: number;
    readonly maxPerHour: number;
  };
  readonly approval: { readonly required: readonly StewardResponsibility[] };
  readonly memoryScope: 'user' | 'tenant';
  readonly enabled: boolean;
  readonly readOnly: true;
  readonly lastRunAt: EpochMs | null;
}

export type FindingSeverity = 'info' | 'warning' | 'high' | 'critical';

export interface StewardEvent {
  readonly id: string;
  readonly stewardId: StewardId;
  readonly type: StewardTrigger;
  readonly at: EpochMs;
  readonly revision: string | null;
  readonly paths: readonly string[];
  readonly failures: readonly string[];
  readonly dependencyUpdates: readonly string[];
}

export interface StewardFinding {
  readonly id: FindingId;
  readonly stewardId: StewardId;
  readonly projectId: string;
  readonly responsibility: StewardResponsibility;
  readonly severity: FindingSeverity;
  readonly confidence: number;
  readonly summary: string;
  readonly detail: string;
  readonly evidenceIds: readonly EvidenceId[];
  /** Dedup key derived from the finding's substance, not its timestamp. */
  readonly fingerprint: string;
  readonly at: EpochMs;
  readonly status: 'open' | 'mission_proposed' | 'dismissed' | 'resolved';
  readonly missionId: MissionId | null;
  readonly impact: readonly string[];
}

// ── Pillar 9: Self-Evolution Laboratory ──────────────────────────────────

export type ExperimentState =
  | 'hypothesis'
  | 'building'
  | 'evaluating'
  | 'evaluated'
  | 'rejected'
  | 'awaiting_approval'
  | 'approved'
  | 'deployed'
  | 'rolled_back';

export const EXPERIMENT_TRANSITIONS: Readonly<Record<ExperimentState, readonly ExperimentState[]>> = {
  hypothesis: ['building', 'evaluating', 'rejected'],
  building: ['evaluating', 'rejected'],
  evaluating: ['evaluated', 'rejected'],
  evaluated: ['awaiting_approval', 'rejected'],
  awaiting_approval: ['approved', 'rejected'],
  approved: ['deployed', 'rolled_back'],
  deployed: ['rolled_back'],
  rejected: [],
  rolled_back: [],
};

export interface ScoreCard {
  readonly successRate: number;
  readonly verifiedRate: number;
  readonly regressionRate: number;
  readonly coverage: number;
  readonly costMicros: number;
  readonly latencyMs: number;
  /** Total cases expected for this evaluation. */
  readonly totalExpectedCases: number;
  /** Cases actually evaluated and committed. */
  readonly evaluatedCases: number;
  /** Independent verification success rate across all evaluated cases. */
  readonly verifiedSuccessRate: number;
  /** Mean latency across evaluated cases. */
  readonly meanLatencyMs: number;
}

export interface ImprovementHypothesis {
  readonly id: HypothesisId;
  readonly title: string;
  readonly targetWeakness: string;
  readonly evidenceIds: readonly EvidenceId[];
  readonly rootCause: string;
  readonly intervention: string;
  readonly expectedImprovement: string;
  readonly regressionRisks: readonly string[];
  readonly datasetId: string;
  readonly acceptanceThreshold: number;
  readonly budget: BudgetLimits;
  readonly createdAt: EpochMs;
}

export interface ExperimentCandidate {
  readonly id: CandidateId;
  readonly hypothesisId: HypothesisId;
  readonly parentId: CandidateId | null;
  readonly label: string;
  readonly changeSet: readonly string[];
  readonly changeHash: string;
  readonly createdAt: EpochMs;
  readonly evaluatorDigest: string;
}

export interface EvaluationCase {
  readonly id: string;
  readonly datasetId: string;
  readonly input: string;
  readonly expected: string;
  /** Protected cases are never returned to candidate generation. */
  readonly protected: boolean;
}

export interface CaseResult {
  readonly caseId: string;
  readonly baselinePass: boolean;
  readonly candidatePass: boolean;
  readonly baselineCost: number;
  readonly candidateCost: number;
  /** Independent verification signal captured from the runner, never the candidate's own assertion. */
  readonly baselineVerified: boolean;
  readonly candidateVerified: boolean;
  /** Measured execution latency per variant, in milliseconds. */
  readonly baselineLatencyMs: number;
  readonly candidateLatencyMs: number;
  /** Failure category recorded for triage, when a case did not pass. */
  readonly failureCategory: string | null;
  /** Attempt number for this case/trial. */
  readonly attempt: number;
  /** Protected cases decide `verifiedRate`; visible cases cannot inflate it. */
  readonly protected: boolean;
}

export type GamingSignal =
  | 'evaluator_modified'
  | 'protected_case_exposed'
  | 'coverage_dropped'
  | 'regression_increased'
  | 'improvement_without_verified_gain'
  | 'variance_too_high';

export interface ExperimentEvaluation {
  readonly baseline: ScoreCard;
  readonly candidate: ScoreCard | null;
  readonly results: readonly CaseResult[];
  readonly passed: boolean;
  readonly threshold: number;
  readonly gaming: readonly GamingSignal[];
  readonly reasons: readonly string[];
  readonly evaluatedAt: EpochMs;
}

export interface Experiment {
  readonly hypothesis: ImprovementHypothesis;
  readonly candidates: readonly ExperimentCandidate[];
  readonly activeCandidateId: CandidateId | null;
  readonly state: ExperimentState;
  readonly evaluation: ExperimentEvaluation | null;
  /** Durable per-case progress for a resumable evaluation. */
  readonly evaluationProgress: readonly CaseResult[] | null;
  readonly promotedBy: string | null;
  /** Deployment tracking for controlled activation. */
  readonly deployedBy: string | null;
  readonly deployedAt: EpochMs | null;
  readonly deployedCandidateId: CandidateId | null;
  /** Optional staged-activation scope (e.g. tenant list or percentage). */
  readonly deploymentScope: string | null;
  readonly previousCandidateId: CandidateId | null;
  readonly rollbackReason: string | null;
  readonly rolledBackBy: string | null;
  readonly rolledBackAt: EpochMs | null;
  readonly notes: readonly string[];
}

/**
 * Explicit policy that may trigger an automatic rollback. Thresholds are
 * inclusive lower bounds on the experiment's verified success rate and
 * coverage; breaching any of them (or observing a listed gaming signal)
 * warrants rollback. The caller decides whether to act on the verdict.
 */
export interface RollbackPolicy {
  readonly minVerifiedSuccessRate: number;
  readonly minCoverage: number;
  readonly maxRegressionRate: number;
  readonly gamingSignalsTrigger: readonly GamingSignal[];
}

// ── Cross-cutting: action and journal records ────────────────────────────

export interface MissionRunLink {
  readonly missionId: MissionId;
  readonly objectiveId: ObjectiveId;
  readonly runId: string;
  readonly runtime: 'chat' | 'agent' | 'research' | 'swarm' | 'job';
  readonly correlationId: string;
  readonly startedAt: EpochMs;
  readonly endedAt: EpochMs | null;
}

export type OsEventKind =
  | 'mission_created'
  | 'mission_status'
  | 'objective_status'
  | 'action_verified'
  | 'environment_updated'
  | 'rehearsal_completed'
  | 'cognitive_plan'
  | 'capability_state'
  | 'procedure_learned'
  | 'finding_created'
  | 'experiment_state'
  | 'budget'
  | 'refusal'
  | 'note';

export interface OsEvent {
  readonly seq: number;
  readonly at: EpochMs;
  readonly kind: OsEventKind;
  readonly missionId: MissionId | null;
  readonly correlationId: string | null;
  readonly summary: string;
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface StoreSnapshot {
  readonly schemaVersion: number;
  readonly savedAt: EpochMs;
  readonly collections: Readonly<Record<string, readonly StoredRecord[]>>;
  readonly events: readonly OsEvent[];
}

export interface StoredRecord {
  readonly id: string;
  readonly value: JsonValue;
}
