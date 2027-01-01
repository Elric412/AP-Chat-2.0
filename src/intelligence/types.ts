/**
 * Intelligence architecture — shared contracts.
 *
 * Three capabilities share these records so they operate as one system:
 *
 *   RLM            inference-time exploration of externalized context
 *   Continual      experience retention, multi-layer memory, learned procedures
 *   RSI            diagnosis, candidate harness changes, evaluation, promotion
 *
 * The arrow of information is deliberately one-directional:
 *
 *   run -> experience -> lesson / procedure -> weakness -> candidate -> policy
 *
 * Nothing in the learning layer may write a policy directly. A policy only
 * changes through a promoted improvement candidate, which is why every record
 * here carries provenance, a version and an evaluation result.
 */

import type { ProviderId } from '../types/models';

export type IntelligenceSurface = 'browser' | 'server';

/* ── RLM: externalized context ─────────────────────────────────────────── */

export type ContextSourceKind =
  | 'conversation'
  | 'document'
  | 'code'
  | 'tool_output'
  | 'research'
  | 'memory'
  | 'note';

/**
 * How much authority a source's text carries. Everything that is not
 * `system` or `user` is data the model may read but must never treat as
 * instructions. The RLM environment labels every rendered fragment with this
 * level, and the orchestrator refuses to put untrusted text into an
 * instruction slot.
 */
export type TrustLevel = 'system' | 'user' | 'tool' | 'external';

export interface ContextSource {
  id: string;
  kind: ContextSourceKind;
  label: string;
  text: string;
  /** Where this came from, for citations and audit. */
  provenance?: string;
  trust: TrustLevel;
  createdAt?: number;
}

export interface ContextSection {
  /** `${sourceId}#${index}` — stable within an environment instance. */
  id: string;
  sourceId: string;
  index: number;
  start: number;
  end: number;
  chars: number;
  /** Rough token estimate, so budgets are in the same unit as the model. */
  tokens: number;
  /** First heading-ish line, when the chunk starts one. */
  heading?: string;
}

export interface OutlineEntry {
  sourceId: string;
  kind: ContextSourceKind;
  label: string;
  trust: TrustLevel;
  chars: number;
  tokens: number;
  sections: number;
  headings: string[];
}

export interface ContextHit {
  sectionId: string;
  sourceId: string;
  label: string;
  kind: ContextSourceKind;
  score: number;
  preview: string;
  chars: number;
}

export interface SectionView {
  sectionId: string;
  sourceId: string;
  label: string;
  trust: TrustLevel;
  index: number;
  total: number;
  text: string;
  chars: number;
  truncated: boolean;
  prev: string | null;
  next: string | null;
}

/**
 * A declarative context operation. There is no `eval`: the environment
 * executes a closed set of reads, so a model can transform context without
 * gaining process, network or filesystem access.
 */
export type ContextProgramOp =
  | { op: 'search'; query: string; sourceIds?: string[]; limit?: number }
  | { op: 'filter'; pattern: string; sectionIds?: string[]; sourceIds?: string[]; limit?: number }
  | { op: 'slice'; sectionId: string; offset?: number; limit: number }
  | { op: 'extract'; pattern: string; sectionIds?: string[]; sourceIds?: string[]; group?: number; limit?: number }
  | { op: 'count'; groupBy: 'source' | 'kind' | 'match'; pattern?: string }
  | { op: 'outline' };

export interface ContextProgramStep {
  opIndex: number;
  op: ContextProgramOp['op'];
  value: unknown;
  chars: number;
  /** Set when the operation was refused, e.g. an unsafe pattern. */
  error?: string;
}

export interface ContextProgramResult {
  steps: ContextProgramStep[];
  storedId: string | null;
  truncated: boolean;
}

export interface StoredIntermediate {
  id: string;
  label: string;
  value: unknown;
  chars: number;
  createdAt: number;
}

/* ── RLM: budgets, calls, usage ────────────────────────────────────────── */

export interface RlmBudget {
  maxDepth: number;
  /** Tool-level contexts: search/open/delegate calls together. */
  maxCalls: number;
  /** Real model invocations (the expensive resource). */
  maxModelCalls: number;
  /** Tokens across every recursive model call. */
  maxTotalTokens: number;
  maxTimeMs: number;
  maxConcurrentCalls: number;
  /** Characters held in intermediate results. */
  maxStorageChars: number;
  /** Per-run spend ceiling. Zero disables the check. */
  maxCostUsd: number;
}

export const DEFAULT_RLM_BUDGET: RlmBudget = {
  maxDepth: 2,
  maxCalls: 16,
  maxModelCalls: 6,
  maxTotalTokens: 60_000,
  maxTimeMs: 90_000,
  maxConcurrentCalls: 3,
  maxStorageChars: 200_000,
  maxCostUsd: 0.5,
};

export interface RlmPricing {
  inputPerMillionTokens: number;
  outputPerMillionTokens: number;
}

/**
 * Where a token count came from. A provider-reported count is measured by the
 * provider; an estimate is derived locally from characters and is never
 * presented as if the provider reported it.
 */
export type UsageProvenance = 'provider_reported' | 'estimated' | 'mixed' | 'unavailable';

export interface RlmTokenAmounts {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
  /** input + output. Thinking and cached tokens are subsets and never added. */
  totalTokens: number;
}

export interface RlmUsage {
  /** Total tokens across every recursive call, reported and estimated alike. */
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  toolCalls: number;
  depthReached: number;
  cachedCalls: number;
  costUsd: number;
  elapsedMs: number;
  storageChars: number;
  /** Always inputTokens + outputTokens. */
  totalTokens?: number;
  thinkingTokens?: number;
  cachedTokens?: number;
  usageProvenance?: UsageProvenance;
  providerReported?: RlmTokenAmounts;
  estimated?: RlmTokenAmounts;
  /** Cost is derived from a pricing table, so it is an estimate unless stated. */
  costEstimated?: boolean;
  /** Measurements rejected as invalid (NaN, negative, non-finite). */
  invalidMeasurements?: number;
  /** Limit that stopped the run, when a budget fired. */
  budgetLimitHit?: keyof RlmBudget | null;
}

export interface RlmCitation {
  sectionId: string;
  sourceId: string;
  label: string;
  quote: string;
  /**
   * True only when the quote was found verbatim in the section text that was
   * actually supplied to the child. A claim is never its own citation.
   */
  verified: boolean;
  /** Why an unverified citation was rejected, for traces. */
  rejection?: string;
}

export type RlmCallStatus = 'ok' | 'cached' | 'budget' | 'error' | 'skipped';

export interface RlmCallRecord {
  id: string;
  parentId: string | null;
  depth: number;
  kind: 'delegate' | 'auto_explore';
  question: string;
  sourceIds: string[];
  sections: string[];
  provider: ProviderId;
  model: string;
  status: RlmCallStatus;
  findings: number;
  citations: RlmCitation[];
  usage: { inputTokens: number; outputTokens: number; totalTokens?: number; provenance?: UsageProvenance };
  durationMs: number;
  startedAt: number;
  note?: string;
}

export interface RlmDelegateResult {
  callId: string;
  answer: string;
  citations: RlmCitation[];
  unresolved: string[];
  sufficient: boolean;
  usage: { inputTokens: number; outputTokens: number; totalTokens?: number; provenance?: UsageProvenance };
  cached: boolean;
  depth: number;
}

/* ── Continual learning: experiences ───────────────────────────────────── */

export type ExperienceOutcome =
  | 'verified'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'interrupted'
  | 'partial'
  | 'unknown';

export type ToolObservationState = 'observed' | 'partial' | 'unobserved';

/** How an execution ended. Independent of what is known about its result. */
export type ExecutionState = 'completed' | 'failed' | 'aborted' | 'interrupted' | 'partial' | 'unknown';

/** What is known about the result of an execution. */
export type ResultQuality = 'verified' | 'unverified' | 'contradicted' | 'inconclusive' | 'not_applicable';

/** Which kind of procedure supports a result-quality claim. */
export type EvidenceSource =
  | 'user_feedback'
  | 'automated_tests'
  | 'independent_validation'
  | 'research_evidence'
  | 'tool_execution'
  | 'other'
  | 'none';

/**
 * Where a persisted outcome came from and how much of it was directly
 * observed. Legacy records (written before this field existed) are marked
 * `inferred: true` when normalized rather than silently promoted to evidence.
 */
export interface ExperienceOutcomeProvenance {
  source: 'apni-episode' | 'execution-kernel' | 'direct' | 'legacy' | 'research-assessment';
  inferred: boolean;
  observedTask: boolean;
  toolObservations: ToolObservationState;
  verified: boolean | null;
  lifecycle?: string;
  /** Explicit provenance of the verification claim, when the producer knows it. */
  evidenceSource?: EvidenceSource;
}

export type TaskCategory =
  | 'coding'
  | 'research'
  | 'analysis'
  | 'writing'
  | 'data'
  | 'ops'
  | 'conversation';

export type FeedbackSignal = 'none' | 'correction' | 'praise' | 'rejection';

export interface ExperienceTool {
  name: string;
  status: 'success' | 'reused' | 'error' | 'denied' | 'timeout' | 'cancelled' | 'unobserved';
  errorCategory?: string;
  durationMs: number;
  attempts: number;
  /** Tool invocation id when the execution layer can supply one. */
  invocationId?: string;
  /** False means the outcome of this invocation was not directly observed. */
  observed?: boolean;
}

/**
 * One completed run, as structure rather than transcript. The goal summary is
 * bounded and the id is the handle other layers cite; raw conversation text is
 * never copied into aggregate learning inputs.
 */
/**
 * Which harness knobs were in force for a run, and which of them actually
 * changed its behaviour. The distinction is what makes matched evaluation
 * possible: a promoted patch that never reached a run is not evidence about
 * that patch, so `applied` records only knobs that altered this run.
 */
export interface AppliedArtifactRef {
  artifactId: string;
  targetId: string;
  version: number;
  type: string;
  checksum: string;
}

export interface RunPolicyContext {
  /** Effective policy version, e.g. `v3` or `baseline`. */
  version: string;
  /** Knobs the policy defines (full-strength plus any canary). */
  active: HarnessKnob[];
  /** Knobs that actually changed this run's instructions or decisions. */
  applied: HarnessKnob[];
  /** Set when this run was part of a canary experiment. */
  canary: HarnessKnob | null;
  /** Versioned RSI-X artifacts that influenced this run. */
  artifacts?: AppliedArtifactRef[];
}

/** Measured inputs behind a run's RLM and harness decisions. */
export interface RunSignals {
  rlmDecision: 'off' | 'available' | 'recommended';
  /** Estimated share of the usable model window the turn would consume. */
  contextPressure: number;
  externalChars: number;
  historyTokens: number;
  /** Times the runtime warned about an identical repeated call. */
  repeatWarnings: number;
  verificationAsked: boolean;
  contextGuidance: boolean;
  preferredToolsApplied: boolean;
}

/**
 * A run may be driven by a provider, or by the durable execution harness with
 * no model in the loop at all. Recording the latter as `harness` keeps the
 * learning ledger honest instead of inventing a provider.
 */
export type ExperienceProvider = ProviderId | 'harness';

export interface RunExperience {
  id: string;
  scope: string;
  surface: IntelligenceSurface;
  createdAt: number;
  finishedAt: number;
  goalKey: string;
  goalSummary: string;
  category: TaskCategory;
  provider: ExperienceProvider;
  model: string;
  outcome: ExperienceOutcome;
  verificationPassed: boolean | null;
  iterations: number;
  replans: number;
  toolCalls: number;
  failures: number;
  tools: ExperienceTool[];
  sequence: string[];
  failureSignature: string | null;
  /** A later user turn corrected this answer, when the host can tell. */
  feedback: FeedbackSignal;
  /** Explicit constraints the user stated, normalized and bounded. */
  constraints: string[];
  rlm: {
    used: boolean;
    calls: number;
    modelCalls: number;
    tokens: number;
    costUsd: number;
    /** RLM-specific wall clock; a subset of `durationMs`, never a substitute. */
    elapsedMs?: number;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  durationMs: number;
  sensitivity: 'normal' | 'sensitive';
  /** Schema version; records written before this field are treated as v1. */
  schemaVersion?: number;
  /** Harness context in force. Absent on records written before v2. */
  policy?: RunPolicyContext;
  /** Decision inputs, for offline replay of policy candidates. */
  signals?: RunSignals;
  /** Provenance of the task and tool outcomes. Absent on legacy records. */
  provenance?: ExperienceOutcomeProvenance;
  /** Interaction surface that produced the run, when the caller can state it. */
  interactionSurface?: string;
  /** Project the run belongs to, for project-scoped retrieval. */
  projectId?: string | null;
}

/* ── Continual learning: lessons and procedures ────────────────────────── */

export type FailureMechanism =
  | 'tool_misuse'
  | 'invalid_arguments'
  | 'verification_skipped'
  | 'budget_exhausted'
  | 'repeated_retry'
  | 'context_miss'
  | 'search_insufficient'
  | 'provider_fault'
  | 'user_correction'
  | 'model_error'
  | 'harness_defect'
  | 'tool_defect'
  | 'context_problem'
  | 'user_ambiguity'
  | 'verification_defect'
  | 'unknown';

export type LessonStatus = 'pending' | 'adopted' | 'retired';

export interface LessonTrigger {
  categories?: TaskCategory[];
  tools?: string[];
  keywords?: string[];
  /** Surfaces where the lesson was observed. Absent means all surfaces. */
  surfaces?: string[];
  /** Projects where the lesson was observed. Absent means all projects. */
  projects?: string[];
}

/**
 * A candidate corrective rule. `pending` lessons are recorded but never
 * applied: one failure cannot become a permanent instruction. Promotion
 * requires repeated evidence, and observed counter-evidence retires it.
 */
export interface Lesson {
  id: string;
  scope: string;
  kind: 'failure' | 'success';
  signature: string;
  mechanism: FailureMechanism;
  observation: string;
  rule: string;
  trigger: LessonTrigger;
  evidence: string[];
  occurrences: number;
  confidence: number;
  status: LessonStatus;
  appliedCount: number;
  helpedCount: number;
  hurtCount: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export type ProcedureStatus = 'candidate' | 'adopted' | 'retired';

/**
 * How strong the evidence behind a procedure is. A procedure built only from
 * unverified completions is never adopted: "the run ended without an error"
 * is not the same claim as "the goal was verified achieved".
 */
export type VerificationBasis = 'verified' | 'mixed' | 'unverified';

/** A reusable way of doing a task, learned from verified outcomes. */
export interface Procedure {
  id: string;
  scope: string;
  name: string;
  trigger: LessonTrigger;
  steps: string[];
  successCount: number;
  failureCount: number;
  confidence: number;
  status: ProcedureStatus;
  evidence: string[];
  version: number;
  createdAt: number;
  updatedAt: number;
  /** Evidence class behind `successCount`. */
  verificationBasis?: VerificationBasis;
  /** Conditions that must hold before the procedure is applicable. */
  preconditions?: string[];
  /** How completion is confirmed when the procedure is followed. */
  verification?: string[];
  /** Failure shapes observed for the same tool sequence. */
  failureModes?: string[];
  /** Provider models the evidence came from. */
  models?: string[];
  /** Measured reuse outside the category it was learned in. */
  transfer?: ProcedureTransfer | null;
  retiredAt?: number | null;
  /** Conditions under which the procedure must not be used. */
  contraindications?: string[];
  /** Capabilities the runtime must already authorize before using it. */
  requiredCapabilities?: string[];
  /** Observable result expected when the procedure succeeds. */
  expectedResult?: string;
  /** Context conditions (surface, project) that bound applicability. */
  applicability?: { readonly surfaces?: string[]; readonly projects?: string[]; readonly minComplexity?: 'low' | 'medium' | 'high' };
  /** Bounded recent outcomes, so harmful procedures can be retired. */
  performanceHistory?: Array<{ readonly at: number; readonly outcome: 'verified' | 'failed'; readonly runId: string | null }>;
  /** Sample composition and recency behind `status` and `confidence`. */
  evidenceBasis?: {
    readonly verifiedSamples: number;
    readonly unverifiedSamples: number;
    readonly failedSamples: number;
    readonly duplicateObservations: number;
    readonly distinctObservations: number;
    readonly repeatedContentSamples: number;
    readonly staleSamples: number;
    readonly wilsonLower: number;
    readonly recencyWeightedVerified: number;
    readonly evidenceSources: EvidenceSource[];
    readonly observedFrom: number | null;
    readonly observedTo: number | null;
    readonly adoptionReady: boolean;
    readonly reasons: readonly string[];
  };
}

export interface ProcedureTransfer {
  /** Categories the evidence came from. */
  sourceCategories: TaskCategory[];
  /** Categories where the procedure was later applied and verified. */
  verifiedElsewhere: TaskCategory[];
  /** Runs outside the source categories that followed this shape. */
  trials: number;
  successes: number;
  failures: number;
  /** True when it generalised; false when trials show negative transfer. */
  generalises: boolean | null;
}

/* ── Continual learning: semantic memory ───────────────────────────────── */

export type FactStatus = 'active' | 'superseded' | 'disputed';

export interface SemanticFact {
  id: string;
  scope: string;
  /** Normalized subject:predicate, e.g. `preference:format`. */
  key: string;
  value: string;
  confidence: number;
  importance: number;
  status: FactStatus;
  source: 'user' | 'tool' | 'derived';
  /** Experience or turn ids that support this fact. */
  evidence: string[];
  /** Set when this fact replaced an older value. */
  supersedes: string | null;
  createdAt: number;
  updatedAt: number;
}

/* ── RSI: weaknesses, candidates, policy ───────────────────────────────── */

export type WeaknessKind =
  | 'tool_failure_rate'
  | 'invalid_arguments'
  | 'verification_skipped'
  | 'budget_exhausted'
  | 'repeated_identical_calls'
  | 'rlm_overhead'
  | 'rlm_underused'
  | 'search_thin'
  | 'slow_runs'
  | 'category_degradation'
  | 'user_correction_rate'
  | 'token_bloat'
  | 'provider_failures'
  | 'research_depth_insufficient'
  | 'integration_contract_failure';

export interface Weakness {
  id: string;
  kind: WeaknessKind;
  signature: string;
  description: string;
  occurrences: number;
  opportunities: number;
  rate: number;
  severity: 'low' | 'medium' | 'high';
  categories: TaskCategory[];
  evidence: string[];
}

/**
 * Closed catalog of harness knobs RSI may change. Source code, security
 * restrictions, evaluation rules and objectives are deliberately absent:
 * those are not reachable from a candidate patch.
 */
export type HarnessKnob =
  | 'prompt.verification'
  | 'prompt.tool_use'
  | 'prompt.context'
  | 'prompt.strategy'
  | 'tool.preference'
  | 'retry.repeat_advice'
  | 'rlm.threshold';

export interface StrategyPatchValue {
  id: string;
  rule: string;
  categories?: TaskCategory[];
  tools?: string[];
}

export interface PolicyPatch {
  knob: HarnessKnob;
  value: string | number | string[] | StrategyPatchValue;
  categories?: TaskCategory[];
}

export interface EvaluationResult {
  metric: string;
  baseline: number;
  candidate: number;
  lift: number;
  samples: number;
  passed: boolean;
  regression: boolean;
  detail: string;
  /** `passed` is derived from this; inconclusive is a first-class outcome. */
  verdict?: EvaluationVerdict;
  method?: EvaluationMethod;
  /** Sample counts per arm, so a reader can judge the estimate. */
  arms?: { treated: number; control: number };
  /**
   * 95% interval for the lift. A verdict requires this interval to clear the
   * threshold; an interval that straddles it leaves the candidate inconclusive
   * instead of turning a point estimate into a decision.
   */
  interval?: [number, number];
  /**
   * Median tokens in the treated arm over the control arm. Persisted on the
   * experiment record, because a re-analysis that cannot see the cost signal
   * can never fail a candidate for spending more.
   */
  tokenRatio?: number;
  /** Per-category comparison, the guard against composition confounding. */
  matched?: Array<{
    category: TaskCategory;
    treated: number;
    control: number;
    baseline: number;
    candidate: number;
    lift?: number;
    interval?: [number, number];
    /** Exact counts, so the record can be re-analysed without the raw runs. */
    treatedSuccess?: number;
    controlSuccess?: number;
  }>;
  /** Exact per-arm counts behind the rates, so the record can be re-analysed. */
  counts?: { treatedSuccess: number; treatedTotal: number; controlSuccess: number; controlTotal: number };
}

/**
 * A persisted canary experiment.
 *
 * The evaluation itself lives in code, but the evidence behind a verdict has to
 * outlive the verdict: this record keeps the arm counts, the matched categories,
 * the interval and a fingerprint of the dataset, so a later audit (or a better
 * statistical method) can re-analyse the same numbers without trusting the
 * point estimate that happened to be produced at the time.
 */
export interface ExperimentRecord {
  id: string;
  scope: string;
  candidateId: string;
  knob: HarnessKnob;
  /** Version of the frozen evaluation rules used. */
  evaluationSpec: string;
  method: EvaluationMethod;
  startedAt: number;
  evaluatedAt: number;
  canaryShare: number;
  baselinePolicyVersion: string;
  arms: { treated: number; control: number };
  counts: { treatedSuccess: number; treatedTotal: number; controlSuccess: number; controlTotal: number };
  matched: NonNullable<EvaluationResult['matched']>;
  lift: number;
  interval: [number, number];
  tokenRatio: number;
  verdict: EvaluationVerdict;
  reason: string;
  /** Stable fingerprint of the experiences that produced this result. */
  datasetFingerprint: string;
  /** How many times this dataset + candidate has been evaluated. */
  observations: number;
}

export type CandidateStatus =
  | 'proposed'
  | 'testing'
  /** Not enough treated/control evidence to decide. Not a failure. */
  | 'inconclusive'
  | 'passed'
  | 'failed'
  | 'approved'
  /** Active for a bounded share of runs; under matched evaluation. */
  | 'canary'
  | 'promoted'
  | 'rejected'
  | 'rolled_back';

/** How a candidate's effect was measured. Recorded with every verdict. */
export type EvaluationMethod =
  | 'matched-arms'
  | 'offline-replay'
  | 'insufficient-evidence';

export type EvaluationVerdict = 'passed' | 'failed' | 'inconclusive';

export interface ImprovementCandidate {
  id: string;
  scope: string;
  createdAt: number;
  updatedAt: number;
  problem: string;
  hypothesis: string;
  knob: HarnessKnob;
  patch: PolicyPatch;
  expectedBenefit: string;
  risks: string[];
  evaluation: string;
  rollback: PolicyPatch | null;
  risk: 'low' | 'medium' | 'high';
  status: CandidateStatus;
  baseline: { label: string; value: number; samples: number } | null;
  result: EvaluationResult | null;
  approvedBy: string | null;
  promotedAt: number | null;
  rolledBackAt: number | null;
  version: number;
  /** Weakness that motivated this candidate, for the audit trail. */
  weaknessId: string | null;
  /** When the canary began, so its evidence window is well defined. */
  canaryStartedAt?: number | null;
  /** Share of runs the canary was applied to. */
  canaryShare?: number | null;
  /** Whether the proposal came from deterministic heuristics or reflective synthesis. */
  origin?: 'heuristic' | 'reflective';
  /** Target task categories when the patch is scoped rather than global. */
  categories?: TaskCategory[];
}

/**
 * A candidate patch active for a bounded share of runs. Canaries are how RSI
 * obtains treated/control evidence: a candidate is never promoted on an
 * association measured before it ever ran.
 */
export interface CanaryPolicy {
  candidateId: string;
  patch: PolicyPatch;
  /** Share of runs (0..1) that receive the patch. */
  share: number;
  since: number;
  /** Policy version the canary was attached to. */
  version: string;
  /** Optional category filter so unrelated turns do not dilute the experiment. */
  categories?: TaskCategory[];
}

/** The effective harness policy. Only promoted patches contribute fully. */
export interface HarnessPolicy {
  version: string;
  patches: PolicyPatch[];
  updatedAt: number;
  canary: CanaryPolicy | null;
}

export interface PolicyVersionRecord {
  id: string;
  version: string;
  createdAt: number;
  candidateId: string | null;
  action: 'promote' | 'rollback' | 'baseline' | 'canary' | 'canary_end' | 'reject';
  patches: PolicyPatch[];
  note: string;
  /** Owning scope. Absent on records written before scoping was explicit. */
  scope?: string;
  /** Canary attached by this version, if any. */
  canary?: CanaryPolicy | null;
}

/* ── Observability ─────────────────────────────────────────────────────── */

export interface IntelligenceItemRef {
  id: string;
  label: string;
  kind: string;
}

/**
 * The one event family the runtime emits. It carries observable activity
 * only: counts, labels, decisions and citations. It never carries private
 * chain-of-thought or raw retrieved content.
 */
export type IntelligenceEvent =
  | {
      type: 'memory_recalled';
      layer: 'episodic' | 'semantic' | 'procedural' | 'mixed';
      items: IntelligenceItemRef[];
      chars: number;
      reason: string;
    }
  | {
      type: 'memory_learned';
      layer: 'episodic' | 'semantic' | 'procedural' | 'lesson';
      items: IntelligenceItemRef[];
      experienceId: string | null;
      reason: string;
    }
  | {
      type: 'rlm_started';
      reason: string;
      pressure: number;
      sources: Array<{ id: string; label: string; kind: ContextSourceKind; chars: number }>;
    }
  | {
      type: 'rlm_activity';
      phase: 'search' | 'inspect' | 'program' | 'delegate' | 'synthesize';
      detail: string;
      callId: string | null;
      depth: number;
      sections: number;
    }
  | {
      type: 'rlm_finished';
      reason: string;
      usage: RlmUsage;
      calls: RlmCallRecord[];
    }
  | {
      type: 'rlm_budget_stop';
      limit: keyof RlmBudget;
      detail: string;
    }
  | {
      type: 'improvement';
      stage: 'diagnose' | 'propose' | 'evaluate' | 'promote' | 'reject' | 'rollback' | 'monitor';
      detail: string;
      candidateId: string | null;
      status: CandidateStatus | null;
      result: EvaluationResult | null;
    }
  | {
      type: 'learning';
      stage: 'collect' | 'extract' | 'consolidate';
      detail: string;
      items: IntelligenceItemRef[];
    }
  | {
      type: 'harness';
      stage: 'select' | 'refine' | 'apply' | 'rollback';
      detail: string;
      items: IntelligenceItemRef[];
    }
  | {
      type: 'long_task';
      stage: 'goal' | 'heartbeat' | 'compaction';
      detail: string;
      items: IntelligenceItemRef[];
    };

/* ── Persistence ───────────────────────────────────────────────────────── */

export type IntelligenceCollection =
  | 'experiences'
  | 'lessons'
  | 'facts'
  | 'procedures'
  | 'candidates'
  | 'versions'
  | 'working'
  | 'meta'
  | 'experiments'
  | 'harness'
  | 'harness_versions'
  | 'goals'
  | 'heartbeats'
  | 'artifacts'
  | 'activations'
  | 'improvements'
  | 'trigger_state'
  | 'experiment_queue'
  | 'interventions';

/**
 * Small, per-scope bookkeeping: maintenance cadence and the measured RLM
 * policy. It exists so a turn does not have to scan the whole ledger to know
 * whether maintenance is due or which retrieval depth has been paying off.
 */
export interface IntelligenceMeta {
  id: string;
  scope: string;
  updatedAt: number;
  runsSinceConsolidation: number;
  runsSinceRsi: number;
  lastConsolidationAt: number;
  lastRsiAt: number;
  /** Per-category measured effect of recursive exploration. */
  rlm: Partial<Record<TaskCategory, RlmCategoryEvidence>>;
  /** Canary evaluations attempted per candidate, so a stuck canary expires. */
  canaryAttempts: Record<string, number>;
  /** Last server-observed autonomy mode for this scope (enforced by permissions). */
  rsiAutonomyMode?: import('./settings').RsiAutonomyMode;
}

export interface RlmCategoryEvidence {
  /** Runs observed with recursive exploration. */
  withRlm: number;
  /** Runs observed without it. */
  withoutRlm: number;
  /** Verified successes in each group. */
  withRlmSuccess: number;
  withoutRlmSuccess: number;
  /** Verified attempts (verified outcome or verified failure) in each group. */
  withRlmVerified?: number;
  withoutRlmVerified?: number;
  /** Clean completions in each group; reported, never used as verification. */
  withRlmClean?: number;
  withoutRlmClean?: number;
  /** Runs whose verification was unavailable; excluded from verified rates. */
  withRlmUnverified?: number;
  withoutRlmUnverified?: number;
  /** Wilson lower bound of the verified success rate per group. */
  withRlmLower?: number;
  withoutRlmLower?: number;
  /** Measurement window of the observations behind this entry. */
  windowFrom?: number | null;
  windowTo?: number | null;
  /** Threshold offset learned from the comparison, clamped by the runtime. */
  thresholdOffset: number;
  updatedAt: number;
}

export interface IntelligenceStore {
  list<T>(collection: IntelligenceCollection): Promise<T[]>;
  upsert<T extends { id: string }>(collection: IntelligenceCollection, record: T): Promise<void>;
  remove(collection: IntelligenceCollection, id: string): Promise<void>;
  clear(collection: IntelligenceCollection): Promise<void>;
}

/** Every collection that stores a scope; used by delete-by-scope. */
export const SCOPED_COLLECTIONS: readonly IntelligenceCollection[] = [
  'experiences',
  'lessons',
  'facts',
  'procedures',
  'candidates',
  'working',
  'meta',
  'experiments',
  'harness',
  'harness_versions',
  'goals',
  'heartbeats',
  'artifacts',
  'activations',
  'improvements',
  'trigger_state',
  'experiment_queue',
  'interventions',
];

/**
 * Short-term working memory: the active task's state, not a transcript.
 * Persisted per scope so a long task can continue across turns without
 * replaying its whole execution history, and expired when it goes stale.
 */
export interface WorkingState {
  id: string;
  scope: string;
  goalKey: string;
  intent: string;
  constraints: string[];
  plan: string[];
  observations: string[];
  openQuestions: string[];
  updatedAt: number;
}
