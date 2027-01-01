/**
 * AP-Neuroplastic Intelligence X — domain contracts.
 *
 * APNI-X is an adaptation layer, not a second memory engine and not a second
 * orchestrator. Each record here answers one question:
 *
 *   PreferenceBelief      what does this user appear to want in this context?
 *   CompetenceRecord      what has AP-Chat actually done well, and how sure are we?
 *   SynapticRelationship  which combinations of user/task/capability worked?
 *   InteractionEpisode    what happened, under which policy, with which result?
 *   FeedbackEvent         how strong is the evidence, and of which kind?
 *   AdaptationProposal    what change is proposed, on what evidence, and is it live?
 *   BehaviourPolicySnapshot  what will this turn actually do?
 *   CapabilityRecipe      which validated composition of existing capabilities?
 *   FrictionEvent         what keeps going wrong, and why?
 *   ProactiveSuggestion   what should we say, and is saying it allowed?
 *
 * Ownership: Palimpsest stays the memory foundation and APX stays the
 * capability fabric. Nothing in this folder stores transcripts or grants
 * authority. Every adaptive output narrows or describes behaviour; it can
 * never widen permissions, consent or tool access.
 */

import type { AdaptiveCategory } from '../profiles/adaptive/types';

export const APNI_SCHEMA_VERSION = 1 as const;

/** RLM strategy vocabulary shared with the recursive-inference integration. */
export const RLM_STRATEGIES = [
  'direct',
  'targeted_inspection',
  'hierarchical',
  'map_reduce',
  'recursive_delegation',
  'iterative_refinement',
  'evidence_aggregation',
  'contradiction_discovery',
  'cross_source_synthesis',
] as const;

export type RlmStrategy = (typeof RLM_STRATEGIES)[number];

/** Planning workflows APNI may select for actual runtime scaffolding. */
export const PLAN_STRATEGIES = [
  'direct_execution',
  'structured_decomposition',
  'detailed_planning',
  'plan_and_execute',
  'test_first_implementation',
  'investigation_first_debugging',
  'research_first_solving',
  'incremental_implementation',
  'independent_review',
  'replanning_after_evidence',
] as const;

export type PlanStrategy = (typeof PLAN_STRATEGIES)[number];

export const DELEGATION_RECOMMENDATIONS = ['sequential', 'parallel_when_independent', 'parallel_broad'] as const;
export type DelegationRecommendation = (typeof DELEGATION_RECOMMENDATIONS)[number];

/** Context source categories APNI learns retrieval utility for. */
export const APNI_CONTEXT_SOURCES = [
  'memory',
  'semantic',
  'procedural',
  'project_brain',
  'working_set',
  'history',
  'skill',
  'design_system',
  'research_evidence',
  'tool_result',
] as const;

export type ApniContextSourceKind = (typeof APNI_CONTEXT_SOURCES)[number];

export type EpochMs = number;

// ── Context ──────────────────────────────────────────────────────────────

/** Where an interaction runs. Both transports use the same value set. */
export type InteractionSurface = 'chat' | 'agent' | 'research' | 'swarm' | 'job' | 'mission';

export type ExecutionStage = 'direct' | 'explore' | 'plan' | 'build' | 'verify' | 'report';

export type ApniTaskType = AdaptiveCategory | 'general';

/** A preference is only ever applied inside the context it was learned in. */
export interface BeliefScope {
  readonly taskType: ApniTaskType | null;
  readonly projectId: string | null;
  readonly interactionMode: InteractionSurface | null;
  readonly executionStage: ExecutionStage | null;
}

export const GLOBAL_SCOPE: BeliefScope = Object.freeze({
  taskType: null,
  projectId: null,
  interactionMode: null,
  executionStage: null,
});

/** The turn's context. Everything the compiler and the learners need to scope. */
export interface TurnContext {
  readonly userId: string;
  readonly tenantId: string;
  readonly conversationId: string | null;
  readonly projectId: string | null;
  readonly missionId: string | null;
  readonly surface: InteractionSurface;
  readonly stage: ExecutionStage;
  readonly taskType: ApniTaskType;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly prompt: string;
  readonly modelId: string | null;
  readonly providerId: string | null;
  readonly profileId: string | null;
  readonly at: EpochMs;
}

// ── Consent and controls ─────────────────────────────────────────────────

/**
 * Consent is per purpose, not one switch. Enabling memory must never silently
 * authorise personalization, and disabling a purpose must retract the beliefs
 * that purpose produced on the next turn boundary.
 */
export interface ApniConsent {
  /** Observe and learn operational preferences. */
  readonly preferenceLearning: boolean;
  /** Learn which execution strategies and models work for this user. */
  readonly executionLearning: boolean;
  /** Learn product-usage signals (navigation, features, presentation). */
  readonly productAdaptation: boolean;
  /** Carry learning across conversations. Off means session-only. */
  readonly crossSession: boolean;
  /** Consolidate episodes into durable preference beliefs in the background. */
  readonly consolidation: boolean;
  /** Emit proactive suggestions. */
  readonly proactive: boolean;
}

export const DEFAULT_CONSENT: ApniConsent = Object.freeze({
  preferenceLearning: true,
  executionLearning: true,
  productAdaptation: false,
  crossSession: true,
  consolidation: true,
  proactive: true,
});

export type ConsentPurpose = keyof ApniConsent;

/** Rollout mode. Shadow learns but never changes a run; advisory explains only. */
export type ApniMode = 'off' | 'shadow' | 'advisory' | 'adaptive';

export interface ApniControlState {
  readonly mode: ApniMode;
  readonly consent: ApniConsent;
  /** User-visible off switch for a whole preference category. */
  readonly disabledDimensions: readonly PreferenceDimension[];
  /** Dismissed proactive suggestions, so a suggestion cannot nag. */
  readonly dismissedSuggestionIds: readonly string[];
  readonly lastProactiveAt: EpochMs | null;
  readonly updatedAt: EpochMs;
}

// ── E.1 Preference beliefs ───────────────────────────────────────────────

/**
 * Operational preference dimensions. Deliberately about how work is done —
 * never religion, health, politics, ethnicity, orientation or any other
 * sensitive personal characteristic.
 */
export const PREFERENCE_DIMENSIONS = [
  'detail_level',
  'conciseness',
  'explanation_style',
  'technical_depth',
  'tone',
  'output_structure',
  'clarification_frequency',
  'progress_updates',
  'explore_alternatives',
  'transparency',
  'collaboration',
  'planning_preference',
  'independent_execution',
  'delegation',
  'verification_expectations',
  'checkpoints',
  'delivery_style',
  'coding_approach',
  'research_methodology',
  'debugging_preference',
  'design_preference',
  'tool_preference',
  'model_preference',
  'navigation_preference',
  'feature_usage',
  'presentation_mode',
  'proactive_assistance',
  'project_convention',
  'task_instruction',
] as const;

export type PreferenceDimension = (typeof PREFERENCE_DIMENSIONS)[number];

/** Canonical values for the dimensions that a runtime lever is derived from. */
export const PREFERENCE_VALUES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  detail_level: ['minimal', 'concise', 'balanced', 'detailed', 'exhaustive'],
  conciseness: ['terse', 'concise', 'balanced', 'verbose'],
  explanation_style: ['direct', 'step_by_step', 'conceptual', 'examples_first'],
  technical_depth: ['surface', 'working', 'deep', 'expert'],
  tone: ['neutral', 'friendly', 'formal', 'casual'],
  output_structure: ['prose', 'bullets', 'headings', 'tables'],
  clarification_frequency: ['never', 'when_blocking', 'when_uncertain', 'often'],
  progress_updates: ['none', 'milestones', 'frequent'],
  explore_alternatives: ['never', 'when_asked', 'always'],
  transparency: ['low', 'medium', 'high'],
  collaboration: ['independent', 'collaborative'],
  planning_preference: ['no_plan', 'brief_plan', 'detailed_plan'],
  independent_execution: ['ask_first', 'execute_within_scope', 'execute_and_report'],
  delegation: ['none', 'when_parallel', 'aggressive'],
  verification_expectations: ['none', 'changed_only', 'always'],
  checkpoints: ['none', 'risky_steps', 'every_stage'],
  delivery_style: ['chat', 'artifact', 'files', 'summary_first'],
  coding_approach: ['minimal_diff', 'refactor_first', 'test_first'],
  research_methodology: ['primary_sources', 'broad_survey', 'implementation_first'],
  debugging_preference: ['reproduce_first', 'inspect_first', 'fix_and_explain'],
  design_preference: ['minimal', 'expressive', 'systematic'],
  tool_preference: ['automatic', 'explicit'],
  model_preference: ['inherit', 'quality', 'speed', 'cost'],
  navigation_preference: ['chat_first', 'workspace_first'],
  feature_usage: ['auto'],
  presentation_mode: ['compact', 'comfortable'],
  proactive_assistance: ['silent', 'important_only', 'active'],
  project_convention: ['auto'],
  task_instruction: ['auto'],
});

/** Dimensions whose value is free text (the user's own words or a project rule). */
export const FREE_TEXT_DIMENSIONS: ReadonlySet<PreferenceDimension> = new Set([
  'project_convention',
  'task_instruction',
]);

export type PreferenceOrigin = 'explicit' | 'observed' | 'derived';

export type PreferenceStatus = 'candidate' | 'active' | 'disputed' | 'superseded' | 'retracted';

/** One version of a belief, so a change is auditable and reversible. */
export interface BeliefRevision {
  readonly at: EpochMs;
  readonly value: string;
  readonly confidence: number;
  readonly reason: string;
  readonly evidenceIds: readonly string[];
  readonly policyVersion: number;
}

export interface PreferenceBelief {
  readonly id: string;
  readonly ownerId: string;
  readonly dimension: PreferenceDimension;
  readonly value: string;
  readonly scope: BeliefScope;
  readonly origin: PreferenceOrigin;
  readonly evidenceIds: readonly string[];
  /** Beta posterior over "this belief predicts the user's next choice". */
  readonly alpha: number;
  readonly beta: number;
  readonly confidence: number;
  readonly sampleCount: number;
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
  readonly lastValidatedAt: EpochMs | null;
  readonly expiresAt: EpochMs | null;
  readonly status: PreferenceStatus;
  /** Set when an explicit instruction replaces this belief at the same scope. */
  readonly supersededBy: string | null;
  /** Conflicting observations are kept, not averaged away silently. */
  readonly disputedBy: readonly string[];
  readonly revision: number;
  readonly history: readonly BeliefRevision[];
}

export interface PreferenceQuery {
  readonly dimension: PreferenceDimension;
  readonly scope: BeliefScope;
  readonly at: EpochMs;
}

/** A resolved preference plus the precedence tier that won. */
export interface ResolvedPreference {
  readonly dimension: PreferenceDimension;
  readonly value: string;
  readonly tier: PreferenceTier;
  readonly confidence: number;
  readonly beliefId: string | null;
  readonly beliefRevision: number;
  readonly scopeMatch: 'exact' | 'partial' | 'global';
  readonly why: string;
}

/**
 * Precedence, highest first. Security and authorization are not in this list
 * because they are not preferences: the compiler reports them as constraints,
 * and no tier below can weaken them.
 */
export const PREFERENCE_TIERS = [
  'explicit_instruction',
  'project_constraint',
  'explicit_preference',
  'validated_learned',
  'default',
  'weak_inferred',
] as const;

export type PreferenceTier = (typeof PREFERENCE_TIERS)[number];

export const PREFERENCE_TIER_RANK: Readonly<Record<PreferenceTier, number>> = Object.freeze({
  explicit_instruction: 0,
  project_constraint: 1,
  explicit_preference: 2,
  validated_learned: 3,
  default: 4,
  weak_inferred: 5,
});

// ── E.2 Competence ───────────────────────────────────────────────────────

export type CompetenceComponentKind =
  | 'model'
  | 'provider'
  | 'profile'
  | 'skill'
  | 'tool'
  | 'strategy'
  | 'verification';

export const COMPETENCE_COMPONENT_KINDS: readonly CompetenceComponentKind[] = [
  'model',
  'provider',
  'profile',
  'skill',
  'tool',
  'strategy',
  'verification',
];

export interface CompetenceConditions {
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly environment: string | null;
  readonly modelId: string | null;
}

export interface VerificationQuality {
  readonly checked: number;
  readonly falseAcceptances: number;
  readonly falseRejections: number;
}

/**
 * Empirical, conditional competence. One record is one (component, taskType,
 * project) cell; there is no global leaderboard anywhere in this model.
 */
export interface CompetenceRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly componentKind: CompetenceComponentKind;
  readonly componentId: string;
  readonly componentVersion: string | null;
  readonly conditions: CompetenceConditions;
  readonly observations: number;
  readonly verifiedSuccesses: number;
  readonly failures: number;
  readonly unverifiedRuns: number;
  readonly totalCostUsd: number;
  readonly totalLatencyMs: number;
  readonly verification: VerificationQuality;
  readonly evidenceIds: readonly string[];
  readonly evaluationVersion: string;
  readonly updatedAt: EpochMs;
}

export type ReliabilityBand = 'unknown' | 'low' | 'emerging' | 'established';

export interface CompetenceEstimate {
  readonly componentKind: CompetenceComponentKind;
  readonly componentId: string;
  readonly conditions: CompetenceConditions;
  readonly samples: number;
  readonly point: number;
  readonly lower: number;
  readonly upper: number;
  readonly band: ReliabilityBand;
  readonly shrunken: number;
  readonly prior: number;
  readonly costUsdPerRun: number | null;
  readonly latencyMsPerRun: number | null;
  readonly verificationChecked: number;
  readonly note: string;
}

// ── E.4 Relationships ────────────────────────────────────────────────────

export const SYNAPTIC_RELATION_TYPES = [
  'PREFERS_IN_CONTEXT',
  'EFFECTIVE_FOR',
  'REQUIRES',
  'COMPLEMENTS',
  'REDUCES_FAILURE_FOR',
  'CORRELATED_WITH',
  'VERIFIED_EFFECTIVE_FOR',
  'SUPERSEDES',
  'INVALIDATED_BY',
] as const;

export type SynapticRelationType = (typeof SYNAPTIC_RELATION_TYPES)[number];

/** Non-structural relations are learning output; structural ones are declared facts. */
export const ASSOCIATIONAL_RELATIONS: ReadonlySet<SynapticRelationType> = new Set([
  'CORRELATED_WITH',
  'EFFECTIVE_FOR',
  'REDUCES_FAILURE_FOR',
  'PREFERS_IN_CONTEXT',
]);

export type SynapticNodeKind =
  | 'user'
  | 'task'
  | 'project'
  | 'model'
  | 'profile'
  | 'skill'
  | 'tool'
  | 'strategy'
  | 'verification'
  | 'outcome'
  | 'preference'
  | 'recipe';

export interface SynapticNodeRef {
  readonly kind: SynapticNodeKind;
  readonly id: string;
  readonly label: string;
}

/** How much causal credit the evidence actually supports. */
export type CausalGrade = 'association' | 'controlled' | 'verified';

export interface RelationshipRevision {
  readonly at: EpochMs;
  readonly observationDelta: number;
  readonly strengthDelta: number;
  readonly confidenceDelta: number;
  readonly reason: string;
  readonly evidenceIds: readonly string[];
}

export interface SynapticRelationship {
  readonly id: string;
  readonly ownerId: string;
  readonly type: SynapticRelationType;
  readonly from: SynapticNodeRef;
  readonly to: SynapticNodeRef;
  readonly scope: BeliefScope;
  readonly evidenceIds: readonly string[];
  readonly observations: number;
  readonly successes: number;
  readonly failures: number;
  readonly strength: number;
  readonly confidence: number;
  readonly causal: CausalGrade;
  readonly status: 'candidate' | 'active' | 'disputed' | 'retracted' | 'superseded';
  readonly validFrom: EpochMs;
  readonly validUntil: EpochMs | null;
  readonly lastEvaluatedAt: EpochMs;
  readonly history: readonly RelationshipRevision[];
}

/**
 * Sparse factorized model: a cell score is a shared component effect, a
 * context effect and a bounded pair interaction. This is deliberately smaller
 * than a full tensor over every combination.
 */
export interface FactorizedScore {
  readonly componentEffect: number;
  readonly contextEffect: number;
  readonly interaction: number;
  readonly total: number;
  readonly samples: number;
  readonly note: string;
}

// ── E.8 Episodes, feedback, credit ───────────────────────────────────────

export type FeedbackKind =
  | 'explicit_instruction'
  | 'explicit_correction'
  | 'explicit_rating'
  | 'workflow_override'
  | 'verified_outcome'
  | 'observed_pattern'
  | 'usage_signal'
  | 'model_evaluation';

/** Evidence authority. Never inverted: a model evaluation cannot outrank a user. */
export const FEEDBACK_AUTHORITY: Readonly<Record<FeedbackKind, number>> = Object.freeze({
  explicit_instruction: 1,
  explicit_correction: 0.95,
  explicit_rating: 0.85,
  workflow_override: 0.8,
  verified_outcome: 0.7,
  observed_pattern: 0.45,
  usage_signal: 0.3,
  model_evaluation: 0.2,
});

/** Correctness and preference alignment are separate dimensions on purpose. */
export type FeedbackDimension = 'task_correctness' | 'preference_alignment' | 'experience';

export interface FeedbackPayload {
  readonly preferenceDimension: PreferenceDimension | null;
  readonly preferenceValue: string | null;
  readonly rating: number | null;
  readonly note: string | null;
}

export interface FeedbackEvent {
  readonly id: string;
  readonly ownerId: string;
  readonly episodeId: string | null;
  readonly at: EpochMs;
  readonly kind: FeedbackKind;
  readonly dimension: FeedbackDimension;
  readonly authority: number;
  readonly payload: FeedbackPayload;
  readonly targetIds: readonly string[];
  readonly note: string;
}

export type VerificationMethod = 'none' | 'changed_only' | 'tests' | 'independent_review' | 'human' | 'source_backed';

export type FrictionKind =
  | 'preference_mismatch'
  | 'task_understanding'
  | 'context_failure'
  | 'model_limitation'
  | 'tool_failure'
  | 'skill_mismatch'
  | 'strategy_problem'
  | 'ui_discoverability'
  | 'verification_weakness';

export type EpisodeToolStatus = 'success' | 'error' | 'denied' | 'timeout' | 'cancelled' | 'unobserved';

/** One tool invocation's own observed result, independent of the task outcome. */
export interface EpisodeToolOutcome {
  readonly invocationId?: string;
  readonly toolName: string;
  readonly status: EpisodeToolStatus;
  readonly observed: boolean;
  readonly errorCategory?: string;
  readonly durationMs?: number;
  readonly attempts?: number;
}

export interface EpisodeOutcome {
  readonly completed: boolean;
  readonly verified: boolean;
  readonly verificationMethod: VerificationMethod;
  readonly failureKinds: readonly FrictionKind[];
  readonly userCorrected: boolean;
  /** null means "no explicit signal". Silence is never treated as success. */
  readonly userAccepted: boolean | null;
  readonly tokens: number;
  readonly latencyMs: number;
  readonly costUsd: number;
  /** Terminal lifecycle when the caller distinguishes abort/interrupt/partial/failure. */
  readonly lifecycle?: 'completed' | 'failed' | 'aborted' | 'interrupted' | 'partial' | 'unknown';
  /** Per-invocation tool observations. Absent means tool results were not observed. */
  readonly toolOutcomes?: readonly EpisodeToolOutcome[];
}

export interface EpisodeComponents {
  readonly modelId: string | null;
  readonly providerId: string | null;
  readonly profileId: string | null;
  readonly skills: readonly string[];
  readonly tools: readonly string[];
  readonly strategy: string;
  readonly recipeId: string | null;
  readonly agentRole?: string | null;
}

/** What actually ran. Consequential enough to keep; never the full transcript. */
export interface EpisodeResearchEvidence {
  readonly searchStrategy: string;
  readonly sources: number;
  readonly citationsVerified: number;
  readonly sourceKinds: readonly string[];
  readonly failedSearchPaths: number;
  readonly evidenceQuality: number;
}

export interface EpisodeSwarmEvidence {
  readonly specialists: number;
  readonly children: number;
  readonly synthesisVerified: boolean;
  readonly delegationPattern: string;
  readonly coordinationOverheadMs: number;
}

export interface InteractionEpisode {
  readonly id: string;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly conversationId: string | null;
  readonly projectId: string | null;
  readonly missionId: string | null;
  readonly surface: InteractionSurface;
  readonly surfaceIdentity?: string;
  readonly taskType: ApniTaskType;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly promptDigest: string;
  readonly components: EpisodeComponents;
  readonly policyId: string;
  readonly policyVersion: number;
  readonly outcome: EpisodeOutcome;
  readonly evidenceIds: readonly string[];
  readonly startedAt: EpochMs;
  readonly endedAt: EpochMs;
  /** Stable run identity for exactly-once learning across retries and resumes. */
  readonly runId?: string;
  readonly logicalRunId?: string;
  readonly parentExecutionId?: string | null;
  readonly parentEpisodeId?: string | null;
  readonly contextSnapshotId?: string | null;
  readonly verificationIndependent?: boolean;
  readonly agentRole?: string | null;
  readonly research?: EpisodeResearchEvidence;
  readonly swarm?: EpisodeSwarmEvidence;
  /** Per-invocation tool observations, kept separate from the task outcome. */
  readonly toolOutcomes?: readonly EpisodeToolOutcome[];
}

// ── E.5 Adaptation proposals and policy history ──────────────────────────

export type ProposalKind =
  | 'preference_belief'
  | 'relationship'
  | 'recipe'
  | 'interaction_policy'
  | 'execution_policy'
  | 'verification_policy'
  | 'ux_policy'
  | 'capability_gap';

export type ProposalStatus =
  | 'candidate'
  | 'evaluating'
  | 'validated'
  | 'promoted'
  | 'rejected'
  | 'rolled_back'
  | 'expired';

export interface ProposalEvaluation {
  readonly at: EpochMs;
  readonly method: 'replay' | 'paired_comparison' | 'holdout' | 'rule_check' | 'human';
  readonly baselineScore: number;
  readonly candidateScore: number;
  readonly samples: number;
  readonly passed: boolean;
  readonly note: string;
}

export interface AdaptationProposal {
  readonly id: string;
  readonly ownerId: string;
  readonly kind: ProposalKind;
  readonly status: ProposalStatus;
  readonly title: string;
  readonly hypothesis: string;
  readonly intervention: string;
  readonly rootCause: FrictionKind | null;
  readonly target: {
    readonly beliefId: string | null;
    readonly relationshipId: string | null;
    readonly recipeId: string | null;
    readonly dimension: PreferenceDimension | null;
    readonly value: string | null;
  };
  readonly scope: BeliefScope;
  readonly evidenceIds: readonly string[];
  readonly sampleCount: number;
  readonly confidence: number;
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
  readonly evaluations: readonly ProposalEvaluation[];
  readonly decidedAt: EpochMs | null;
  readonly decisionNote: string | null;
  readonly appliedPolicyId: string | null;
}

/** What the compile step decided, per lever, with its precedence tier. */
export interface PolicyDecision {
  readonly lever: string;
  readonly value: string;
  readonly tier: PreferenceTier | 'constraint';
  readonly source: string;
  readonly why: string;
}

export type VerificationIntensity = 'none' | 'changed_only' | 'always' | 'independent';

export interface InteractionPolicy {
  readonly detailLevel: string;
  readonly conciseness: string;
  readonly explanationStyle: string;
  readonly technicalDepth: string;
  readonly tone: string;
  readonly structure: string;
  readonly clarifyWhen: string;
  readonly progressUpdates: string;
  readonly offerAlternatives: boolean;
  readonly transparency: string;
  /** Directive text for the runtime's prompt compiler. Empty when nothing applies. */
  readonly directives: readonly string[];
}

export interface ExecutionPolicy {
  readonly planning: string;
  readonly autonomy: string;
  readonly delegation: string;
  readonly checkpoints: string;
  readonly delivery: string;
  /** Advisory ordering of tools the turn already has. Never a grant. */
  readonly toolOrder: readonly string[];
  /** Tools withheld by a validated negative finding. Never a grant. */
  readonly withheldTools: readonly string[];
  readonly deniedToolReasons: readonly { readonly name: string; readonly reason: string }[];
  /** Concrete planning workflow when adaptive evidence supports one. */
  readonly planStrategy?: PlanStrategy;
}

export interface RlmPolicyRecommendation {
  readonly mode: 'off' | 'available' | 'recommended';
  readonly strategy: RlmStrategy;
  readonly reason: string;
  /** Bounded threshold nudge handed to the existing RLM decision policy. */
  readonly thresholdOffset: number;
}

export interface IntelligencePolicy {
  readonly modelPreference: string;
  readonly recommendedModelId: string | null;
  readonly reasoningEffort: 'low' | 'medium' | 'high' | 'max' | null;
  readonly preferredProfileId: string | null;
  readonly preferredSkills: readonly string[];
  /** Skills with verified competence for this task; guidance only, never auto-loaded. */
  readonly recommendedSkills?: readonly string[];
  readonly recommendedTools: readonly string[];
  readonly rlm: RlmPolicyRecommendation;
  readonly recipeId: string | null;
  /** Delegation guidance when the user has an explicit preference for it. */
  readonly delegationRecommendation?: DelegationRecommendation;
}

export interface ContextPolicy {
  readonly retrievalDepth: 'shallow' | 'standard' | 'deep';
  readonly memoryBudgetChars: number;
  readonly compressHistory: boolean;
  /** Learned source preference order; advisory only and never overrides trust. */
  readonly sourcePriority: readonly ApniContextSourceKind[];
  /** Measured retrieval utility in [0,1], or null when no evidence exists. */
  readonly memoryUtility: number | null;
  readonly note: string;
}

export interface VerificationPolicyLevers {
  readonly intensity: VerificationIntensity;
  readonly requireIndependentReview: boolean;
  readonly confidenceThreshold: number;
  /** Verification method matched to the task shape; never lowers contract policy. */
  readonly preferredMethod?: VerificationMethod;
}

export interface ExperiencePolicy {
  readonly warnings: readonly string[];
  readonly procedures: readonly string[];
  /** Prevention guidance extracted from earlier verified successes and failures. */
  readonly lessons: readonly string[];
  /** Ids of active lessons injected into this policy, for closed-loop outcome feedback. */
  readonly lessonIds?: readonly string[];
  readonly recommendedCapabilities: readonly string[];
  readonly label: string;
}

export interface UxPolicy {
  readonly suggestions: readonly string[];
  readonly preferredPresentation: string | null;
  readonly shortcuts: readonly string[];
}

/** Immutable, versioned snapshot. A running turn never sees it mutate. */
export interface BehaviourPolicySnapshot {
  readonly id: string;
  readonly schemaVersion: 1;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly projectId: string | null;
  readonly conversationId: string | null;
  readonly missionId: string | null;
  readonly surface: InteractionSurface;
  readonly taskType: ApniTaskType;
  readonly mode: ApniMode;
  readonly version: number;
  readonly parentPolicyId: string | null;
  readonly createdAt: EpochMs;
  readonly expiresAt: EpochMs;
  readonly sourceBeliefVersions: readonly { readonly beliefId: string; readonly revision: number; readonly confidence: number }[];
  readonly relationshipIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly constraints: {
    readonly authorizationCeiling: string;
    readonly memoryConsent: boolean;
    readonly explicitInstructionCount: number;
    readonly adaptiveLeversEnabled: boolean;
  };
  readonly interaction: InteractionPolicy;
  readonly execution: ExecutionPolicy;
  readonly intelligence: IntelligencePolicy;
  readonly context: ContextPolicy;
  readonly verification: VerificationPolicyLevers;
  readonly experience: ExperiencePolicy;
  readonly ux: UxPolicy;
  readonly decisions: readonly PolicyDecision[];
  /** Meta-controller action chosen when this snapshot was compiled. */
  readonly metaAction?: CognitiveAction;
  readonly fingerprint: string;
  readonly retractedAt: EpochMs | null;
}

export interface PolicyHistoryEntry {
  readonly id: string;
  readonly ownerId: string;
  readonly at: EpochMs;
  readonly kind:
    | 'compiled'
    | 'belief_updated'
    | 'belief_retracted'
    | 'relationship_updated'
    | 'proposal_created'
    | 'proposal_promoted'
    | 'proposal_rejected'
    | 'rolled_back'
    | 'consent_changed'
    | 'episode_recorded'
    | 'correction_learned'
    | 'friction_detected';
  readonly summary: string;
  readonly detail: string;
  readonly evidenceIds: readonly string[];
  readonly policyId: string | null;
}

// ── E.7 Recipes ──────────────────────────────────────────────────────────

export type RecipeStatus =
  | 'candidate'
  | 'evaluated'
  | 'validated'
  | 'active'
  | 'deprecated'
  | 'rejected';

export interface CapabilityRecipe {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;
  readonly taskType: ApniTaskType;
  readonly preconditions: readonly string[];
  readonly components: {
    readonly modelId: string | null;
    readonly profileId: string | null;
    readonly skills: readonly string[];
    readonly tools: readonly string[];
    readonly designSystem: string | null;
    readonly verification: VerificationMethod;
    readonly topology: string;
  };
  readonly workflow: readonly string[];
  readonly expectedBehaviour: string;
  readonly resourceNotes: string;
  readonly status: RecipeStatus;
  readonly successes: number;
  readonly failures: number;
  readonly confidence: number;
  readonly evidenceIds: readonly string[];
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
  readonly compatibilityNote: string;
}

// ── Friction ─────────────────────────────────────────────────────────────

export interface FrictionEvent {
  readonly id: string;
  readonly ownerId: string;
  readonly at: EpochMs;
  readonly kind: FrictionKind;
  readonly episodeId: string;
  readonly policyId: string;
  readonly modelId: string | null;
  readonly profileId: string | null;
  readonly skills: readonly string[];
  readonly tools: readonly string[];
  readonly strategy: string;
  readonly detail: string;
  readonly severity: number;
  readonly rootCauseHypothesis: string;
}

export interface FrictionTrend {
  readonly kind: FrictionKind;
  readonly count: number;
  readonly recentCount: number;
  readonly trend: 'rising' | 'flat' | 'falling';
  readonly affectedComponents: readonly string[];
  readonly severity: number;
}

// ── Proactive ────────────────────────────────────────────────────────────

export type SuggestionKind =
  | 'resume_mission_context'
  | 'reuse_workflow'
  | 'unresolved_project_issue'
  | 'save_preset'
  | 'unreliable_strategy_warning'
  | 'friction_fix'
  | 'next_step';

export interface ProactiveSuggestion {
  readonly id: string;
  readonly ownerId: string;
  readonly kind: SuggestionKind;
  readonly title: string;
  readonly detail: string;
  readonly relevance: number;
  readonly evidenceQuality: number;
  readonly expectedBenefit: number;
  readonly interruptionCost: number;
  readonly score: number;
  readonly evidenceIds: readonly string[];
  readonly createdAt: EpochMs;
  readonly expiresAt: EpochMs;
  readonly action: string;
}

// ── Meta-learning controller ─────────────────────────────────────────────

export const COGNITIVE_ACTIONS = [
  'DIRECT',
  'RETRIEVE',
  'INVOKE_RLM',
  'CLARIFY',
  'ADAPT',
  'REFLECT',
  'CONSOLIDATE',
  'EVALUATE',
  'EXPLORE',
  'DEFER',
  'PROPOSE',
] as const;

export type CognitiveAction = (typeof COGNITIVE_ACTIONS)[number];

export interface ActionEvaluation {
  readonly action: CognitiveAction;
  readonly feasible: boolean;
  readonly blockedBy: string | null;
  readonly expectedInfoValue: number;
  readonly cost: number;
  readonly risk: number;
  readonly sampledUtility: number;
}

export interface MetaDecision {
  readonly action: CognitiveAction;
  readonly secondary: readonly CognitiveAction[];
  readonly policy: 'deterministic' | 'thompson';
  readonly reason: string;
  readonly candidates: readonly ActionEvaluation[];
  readonly exploration: boolean;
}

// ── Learning policies (versioned) ────────────────────────────────────────

export interface LearningPolicy {
  readonly id: string;
  readonly version: number;
  /** Prior Beta parameters; 1/1 is a weak, honest prior. */
  readonly priorAlpha: number;
  readonly priorBeta: number;
  /** Evidence weight applied to each feedback kind, before authority. */
  readonly rates: Readonly<Record<FeedbackKind, number>>;
  /** Fast-path decay per day for inferred beliefs. */
  readonly beliefHalfLifeDays: number;
  /** Minimum observations a belief needs before it may leave `candidate`. */
  readonly activationSamples: number;
  /** Confidence a learned belief needs before it can reach a runtime lever. */
  readonly runtimeConfidence: number;
  /** Observations required before a relationship may be `active`. */
  readonly relationshipSamples: number;
  /** Relative change that counts as drift, per dimension. */
  readonly driftThreshold: number;
  /** Episodes between slow consolidations. */
  readonly consolidationWindow: number;
  /** Consecutive contradicting observations that dispute a belief. */
  readonly disputeThreshold: number;
  /** Upper bound on automatic exploration. */
  readonly explorationRate: number;
}

export const DEFAULT_LEARNING_POLICY: LearningPolicy = Object.freeze({
  id: 'apni-learning/1',
  version: 1,
  priorAlpha: 1,
  priorBeta: 1,
  rates: Object.freeze({
    explicit_instruction: 8,
    explicit_correction: 4,
    explicit_rating: 3,
    workflow_override: 3,
    verified_outcome: 2,
    observed_pattern: 1,
    usage_signal: 0.5,
    model_evaluation: 0.5,
  }),
  beliefHalfLifeDays: 120,
  activationSamples: 3,
  runtimeConfidence: 0.6,
  relationshipSamples: 4,
  driftThreshold: 0.35,
  consolidationWindow: 6,
  disputeThreshold: 2,
  explorationRate: 0.1,
});

// ── V2: experiential reasoning memory (ReasoningBank / Reflexion shape) ──

export type ExperientialOutcomeKind = 'success' | 'failure' | 'correction' | 'counterfactual';

export type ExperientialStatus = 'candidate' | 'active' | 'retired' | 'superseded';

export interface ExperientialRevision {
  readonly at: EpochMs;
  readonly confidence: number;
  readonly sampleCount: number;
  readonly reason: string;
  readonly evidenceIds: readonly string[];
}

/**
 * A transferable lesson extracted from one verified outcome. It keeps the
 * strategy, applicability and prevention rule — never the transcript. Its
 * confidence is an evidence count, so one odd run cannot become doctrine.
 */
export interface ExperientialLesson {
  readonly id: string;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly surface: InteractionSurface;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly scope: BeliefScope;
  readonly kind: ExperientialOutcomeKind;
  readonly strategy: string;
  readonly decision: string;
  readonly expectedOutcome: string;
  readonly observedOutcome: string;
  readonly failureMode: FrictionKind | null;
  readonly prevention: string;
  readonly applicability: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly verified: boolean;
  readonly alpha: number;
  readonly beta: number;
  readonly confidence: number;
  readonly sampleCount: number;
  readonly appliedCount: number;
  readonly helpedCount: number;
  readonly hurtCount: number;
  readonly status: ExperientialStatus;
  readonly supersedes: string | null;
  readonly supersededBy: string | null;
  readonly relatedIds: readonly string[];
  readonly counterfactual: { readonly alternative: string; readonly evidence: string } | null;
  readonly createdAt: EpochMs;
  readonly updatedAt: EpochMs;
  readonly retiredAt: EpochMs | null;
  readonly history: readonly ExperientialRevision[];
}

// ── V2: RLM strategy evidence ────────────────────────────────────────────

export interface RlmStrategyOutcome {
  readonly id: string;
  readonly ownerId: string;
  readonly policyId: string | null;
  readonly runId: string | null;
  readonly surface: InteractionSurface;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly modelId: string | null;
  readonly contextSizeChars: number;
  readonly sourceCount: number;
  readonly independentRegions: number;
  readonly strategy: RlmStrategy;
  readonly depth: number;
  readonly recursiveOps: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly evidenceCoverage: number;
  readonly outputQuality: number;
  readonly verified: boolean;
  readonly completion: 'completed' | 'failed' | 'aborted';
  readonly failureMode: string | null;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly tokens: number;
  readonly evidenceIds: readonly string[];
  readonly createdAt: EpochMs;
}

// ── V2: context retrieval feedback ───────────────────────────────────────

export interface ContextFeedbackRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly policyId: string | null;
  readonly surface: InteractionSurface;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly sourceKind: ApniContextSourceKind;
  readonly tokens: number;
  readonly useful: boolean | null;
  readonly verifiedOutcome: boolean;
  readonly outcomeKind: 'verified_success' | 'unverified_success' | 'failure' | 'aborted';
  readonly at: EpochMs;
  readonly evidenceIds: readonly string[];
}

// ── V2: cross-agent / child execution evidence ───────────────────────────

export interface ChildAgentOutcome {
  readonly id: string;
  readonly ownerId: string;
  readonly parentEpisodeId: string | null;
  readonly parentRunId: string | null;
  readonly agentId: string;
  readonly role: string;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly surface: InteractionSurface;
  readonly modelId: string | null;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly contextProjectionTokens: number;
  readonly strategy: string;
  readonly completed: boolean;
  readonly independentlyVerified: boolean;
  readonly parentSynthesisVerified: boolean;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly handoffQuality: number | null;
  readonly evidenceIds: readonly string[];
  readonly at: EpochMs;
}

// ── Store snapshot ───────────────────────────────────────────────────────

/** Beta-Bernoulli counts for the optional learned meta-controller. */
export interface MetaBanditState {
  readonly id: string;
  readonly ownerId: string;
  readonly action: CognitiveAction;
  readonly alpha: number;
  readonly beta: number;
  readonly trials: number;
  readonly updatedAt: EpochMs;
}

export interface ApniCollections {
  readonly beliefs: PreferenceBelief;
  readonly competence: CompetenceRecord;
  readonly relationships: SynapticRelationship;
  readonly episodes: InteractionEpisode;
  readonly feedback: FeedbackEvent;
  readonly proposals: AdaptationProposal;
  readonly policies: BehaviourPolicySnapshot;
  readonly history: PolicyHistoryEntry;
  readonly recipes: CapabilityRecipe;
  readonly friction: FrictionEvent;
  readonly meta: MetaBanditState;
  readonly experiential: ExperientialLesson;
  readonly rlm: RlmStrategyOutcome;
  readonly context: ContextFeedbackRecord;
  readonly children: ChildAgentOutcome;
}

export type ApniCollectionName = keyof ApniCollections;

export const APNI_COLLECTIONS: readonly ApniCollectionName[] = [
  'beliefs',
  'competence',
  'relationships',
  'episodes',
  'feedback',
  'proposals',
  'policies',
  'history',
  'recipes',
  'friction',
  'meta',
  'experiential',
  'rlm',
  'context',
  'children',
];

export interface ApniMutableState {
  readonly schemaVersion: typeof APNI_SCHEMA_VERSION;
  readonly savedAt: EpochMs;
  readonly controls: ApniControlState;
  readonly learningPolicy: LearningPolicy;
  readonly policyVersionCounter: number;
  readonly records: { readonly [K in ApniCollectionName]: Record<string, ApniCollections[K]> };
  readonly journal: readonly PolicyHistoryEntry[];
}

/** Caps keep the workspace bounded on a device with a few megabytes of storage. */
export const STORE_CAPS: Readonly<Record<ApniCollectionName, number>> = Object.freeze({
  beliefs: 500,
  competence: 600,
  relationships: 800,
  episodes: 400,
  feedback: 2_000,
  proposals: 200,
  policies: 120,
  history: 400,
  recipes: 100,
  friction: 600,
  meta: 50,
  experiential: 500,
  rlm: 400,
  context: 1_200,
  children: 400,
});
