/**
 * Intelligence effectiveness contract.
 *
 * One typed model answers whether an intelligence decision changed execution
 * and whether that change helped. The states are deliberately distinct:
 *
 *   PROPOSED → ELIGIBLE → APPLIED → BEHAVIOR_CHANGED → OUTCOME_OBSERVED
 *     → IMPACT_EVALUATED → PROVEN | INCONCLUSIVE | REGRESSED
 *
 * A recommendation that was selected, injected into a prompt or recorded in an
 * episode is not evidence of impact. Only an observed behavioral difference
 * with a matched outcome comparison can produce PROVEN or REGRESSED.
 */

import type { TaskCategory } from '../types';

export const INTERVENTION_SCHEMA_VERSION = 1 as const;

export const INTERVENTION_STATES = [
  'PROPOSED',
  'ELIGIBLE',
  'APPLIED',
  'BEHAVIOR_CHANGED',
  'OUTCOME_OBSERVED',
  'IMPACT_EVALUATED',
  'PROVEN',
  'INCONCLUSIVE',
  'REGRESSED',
] as const;

export type InterventionState = (typeof INTERVENTION_STATES)[number];

const STATE_ORDER: Readonly<Record<InterventionState, number>> = Object.freeze({
  PROPOSED: 0,
  ELIGIBLE: 1,
  APPLIED: 2,
  BEHAVIOR_CHANGED: 3,
  OUTCOME_OBSERVED: 4,
  IMPACT_EVALUATED: 5,
  PROVEN: 6,
  INCONCLUSIVE: 6,
  REGRESSED: 6,
});

/** Legal forward transitions. Evaluation verdicts may be revised with new data. */
const NEXT_STATES: Readonly<Record<InterventionState, readonly InterventionState[]>> = Object.freeze({
  PROPOSED: ['ELIGIBLE'],
  ELIGIBLE: ['APPLIED'],
  APPLIED: ['BEHAVIOR_CHANGED'],
  BEHAVIOR_CHANGED: ['OUTCOME_OBSERVED'],
  OUTCOME_OBSERVED: ['IMPACT_EVALUATED'],
  IMPACT_EVALUATED: ['PROVEN', 'INCONCLUSIVE', 'REGRESSED', 'OUTCOME_OBSERVED'],
  PROVEN: ['REGRESSED', 'INCONCLUSIVE', 'OUTCOME_OBSERVED'],
  INCONCLUSIVE: ['OUTCOME_OBSERVED', 'PROVEN', 'REGRESSED'],
  REGRESSED: ['OUTCOME_OBSERVED', 'INCONCLUSIVE'],
});

export type EffectivenessSource = 'apni' | 'rsi' | 'rlm' | 'continual_learning' | 'harness' | 'context' | 'routing' | 'research' | 'swarm';

export type EffectivenessSurface = 'chat' | 'agent' | 'research' | 'swarm' | 'job' | 'mission';

export type EffectivenessLever =
  | 'planning'
  | 'tool_ordering'
  | 'tool_withholding'
  | 'delegation'
  | 'verification'
  | 'context_retrieval'
  | 'memory_budget'
  | 'rlm_strategy'
  | 'rlm_activation'
  | 'procedure'
  | 'lesson'
  | 'harness_knob'
  | 'artifact'
  | 'model_route'
  | 'skills'
  | 'directive'
  | 'research_strategy'
  | 'swarm_recipe';

export type EvaluationStatus = 'not_evaluated' | 'evaluating' | 'inconclusive' | 'proven' | 'regressed';

/**
 * Where the record came from. The observatory labels every metric by this
 * class so a deterministic test is never presented as a real-provider result.
 */
export type EvidenceClass =
  | 'runtime'
  | 'real_provider'
  | 'deterministic_integration'
  | 'simulated'
  | 'synthetic'
  | 'human_reviewed';

export type InterventionArm = 'treated' | 'control' | 'unassigned';

export interface DecisionProvenance {
  readonly policyId: string | null;
  readonly policyFingerprint: string | null;
  readonly version: string | number | null;
  readonly why: string;
  readonly evidenceIds: readonly string[];
}

export interface ResourceConsumption {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly latencyMs: number;
  readonly costUsd: number;
  readonly toolCalls: number;
  readonly retries: number;
  readonly recursiveOps: number;
  readonly agentOverheadMs: number;
}

export type QualityChannelKind =
  | 'deterministic_check'
  | 'independent_verifier'
  | 'user_acceptance'
  | 'model_judge'
  | 'unverified';

export type QualityChannelStatus = 'passed' | 'failed' | 'unknown' | 'not_run';

export interface QualityChannel {
  readonly kind: QualityChannelKind;
  readonly status: QualityChannelStatus;
  /** Meaningful only inside one channel; never averaged into a global score. */
  readonly score: number | null;
  readonly evidence: readonly string[];
  readonly evaluator: string | null;
  readonly note: string;
}

export interface AcceptanceCriterion {
  readonly id: string;
  readonly description: string;
  readonly verifiable: boolean;
  readonly check: string | null;
}

export type QualityDimensionStatus = 'passed' | 'failed' | 'unknown' | 'not_assessed';

export interface QualityDimension {
  readonly id: string;
  readonly description: string;
  readonly status: QualityDimensionStatus;
  readonly evidence: readonly string[];
  readonly note: string;
}

/**
 * Task-aware outcome quality. Channels are kept separate on purpose: a
 * passing generated test, an independent verifier, a user's acceptance and a
 * model judge are different kinds of evidence and must not be collapsed into a
 * misleading single score.
 */
export interface OutcomeQualityAssessment {
  readonly category: TaskCategory;
  readonly evaluationCategory: 'coding' | 'research' | 'general' | 'agent' | 'swarm';
  readonly criteria: readonly AcceptanceCriterion[];
  readonly dimensions: readonly QualityDimension[];
  readonly channels: readonly QualityChannel[];
  readonly resource: ResourceConsumption;
  readonly completion: {
    readonly completed: boolean;
    readonly verified: boolean;
    readonly lifecycle: string | null;
  };
}

export interface IndependentVerificationRecord {
  readonly performed: boolean;
  readonly passed: boolean | null;
  readonly method: string;
  readonly evidence: readonly string[];
}

export interface UserFeedbackRecord {
  readonly accepted: boolean | null;
  readonly corrected: boolean;
  readonly rating: number | null;
  readonly note: string | null;
}

export interface ImpactEvaluation {
  readonly status: 'proven' | 'inconclusive' | 'regressed';
  readonly comparisonKey: string;
  readonly metric: 'quality_channel_pass_rate';
  readonly basis: QualityChannelKind | 'none';
  readonly treated: { readonly samples: number; readonly passes: number };
  readonly control: { readonly samples: number; readonly passes: number };
  readonly lift: number | null;
  readonly interval: [number, number] | null;
  readonly tokenRatio: number | null;
  readonly latencyRatio: number | null;
  readonly costRatio: number | null;
  readonly minArmSamples: number;
  readonly reason: string;
  readonly evaluatedAt: number;
}

export interface InterventionTransition {
  readonly state: InterventionState;
  readonly at: number;
  readonly note: string;
}

export interface InterventionRecord {
  readonly id: string;
  readonly schemaVersion: typeof INTERVENTION_SCHEMA_VERSION;
  readonly scope: string;
  readonly idempotencyKey: string;
  /** Stable decision identity, e.g. `apni:<policyId>:tool_ordering`. */
  readonly interventionId: string;
  readonly comparisonKey: string;
  readonly state: InterventionState;
  readonly arm: InterventionArm;
  readonly source: EffectivenessSource;
  readonly lever: EffectivenessLever;
  readonly policyArtifactId: string | null;
  readonly policyVersion: number | string | null;
  readonly decisionProvenance: DecisionProvenance;
  readonly evidenceClass: EvidenceClass;
  readonly surface: EffectivenessSurface;
  readonly surfaceIdentity: string | null;
  readonly taskCategory: TaskCategory;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly runId: string | null;
  readonly logicalRunId: string | null;
  readonly baselineBehavior: string;
  readonly appliedBehavior: string | null;
  readonly runtimeConsumer: string | null;
  readonly behavioralDifference: string | null;
  readonly outcomeQuality: OutcomeQualityAssessment | null;
  readonly independentVerification: IndependentVerificationRecord;
  readonly userFeedback: UserFeedbackRecord;
  readonly resourceConsumption: ResourceConsumption | null;
  readonly attributionConfidence: number;
  readonly evaluationStatus: EvaluationStatus;
  readonly impact: ImpactEvaluation | null;
  readonly history: readonly InterventionTransition[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface InterventionDraftInput {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly interventionId: string;
  readonly comparisonKey?: string;
  readonly state: InterventionState;
  readonly arm?: InterventionArm;
  readonly source: EffectivenessSource;
  readonly lever: EffectivenessLever;
  readonly policyArtifactId?: string | null;
  readonly policyVersion?: number | string | null;
  readonly decisionProvenance: DecisionProvenance;
  readonly evidenceClass?: EvidenceClass;
  readonly surface: EffectivenessSurface;
  readonly surfaceIdentity?: string | null;
  readonly taskCategory: TaskCategory;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly runId?: string | null;
  readonly logicalRunId?: string | null;
  readonly baselineBehavior: string;
  readonly appliedBehavior?: string | null;
  readonly runtimeConsumer?: string | null;
  readonly behavioralDifference?: string | null;
  readonly attributionConfidence?: number;
  readonly note?: string;
  readonly at: number;
}

export function stateOrder(state: InterventionState): number {
  return STATE_ORDER[state];
}

export function isAtLeast(record: Pick<InterventionRecord, 'state'>, state: InterventionState): boolean {
  return STATE_ORDER[record.state] >= STATE_ORDER[state];
}

export function canTransition(from: InterventionState, to: InterventionState): boolean {
  return from === to || NEXT_STATES[from].includes(to);
}

export function evaluationStatusForState(state: InterventionState): EvaluationStatus {
  switch (state) {
    case 'PROVEN':
      return 'proven';
    case 'REGRESSED':
      return 'regressed';
    case 'INCONCLUSIVE':
    case 'IMPACT_EVALUATED':
      return 'inconclusive';
    case 'OUTCOME_OBSERVED':
      return 'evaluating';
    default:
      return 'not_evaluated';
  }
}

/** The ordered path from PROPOSED to a given state, for building history. */
export function statePathTo(state: InterventionState): InterventionState[] {
  const path: InterventionState[] = ['PROPOSED'];
  if (state === 'PROPOSED') return path;
  path.push('ELIGIBLE');
  if (state === 'ELIGIBLE') return path;
  path.push('APPLIED');
  if (state === 'APPLIED') return path;
  path.push('BEHAVIOR_CHANGED');
  if (state === 'BEHAVIOR_CHANGED') return path;
  path.push('OUTCOME_OBSERVED');
  if (state === 'OUTCOME_OBSERVED') return path;
  path.push('IMPACT_EVALUATED');
  if (state === 'IMPACT_EVALUATED') return path;
  path.push(state);
  return path;
}

export function defaultComparisonKey(input: {
  readonly source: EffectivenessSource;
  readonly lever: EffectivenessLever;
  readonly surface: EffectivenessSurface;
  readonly taskCategory: TaskCategory;
}): string {
  return `${input.source}:${input.lever}:${input.surface}:${input.taskCategory}`;
}

export type CreateInterventionInput = InterventionDraftInput;

export function createInterventionRecord(input: CreateInterventionInput): InterventionRecord {
  const path = statePathTo(input.state);
  const history: InterventionTransition[] = path.map((state, index) => ({
    state,
    at: input.at,
    note: index === path.length - 1 ? (input.note ?? '') : `reached ${state.toLowerCase()} as part of the ${input.state} record`,
  }));
  return Object.freeze({
    id: deterministicInterventionId(input.scope, input.idempotencyKey),
    schemaVersion: INTERVENTION_SCHEMA_VERSION,
    scope: input.scope,
    idempotencyKey: input.idempotencyKey,
    interventionId: input.interventionId,
    comparisonKey: input.comparisonKey ?? defaultComparisonKey(input),
    state: input.state,
    arm: input.arm ?? (input.state === 'PROPOSED' || input.state === 'ELIGIBLE' ? 'control' : input.state === 'APPLIED' ? 'treated' : 'treated'),
    source: input.source,
    lever: input.lever,
    policyArtifactId: input.policyArtifactId ?? null,
    policyVersion: input.policyVersion ?? null,
    decisionProvenance: Object.freeze({ ...input.decisionProvenance, evidenceIds: [...input.decisionProvenance.evidenceIds] }),
    evidenceClass: input.evidenceClass ?? 'runtime',
    surface: input.surface,
    surfaceIdentity: input.surfaceIdentity ?? null,
    taskCategory: input.taskCategory,
    complexity: input.complexity,
    runId: input.runId ?? null,
    logicalRunId: input.logicalRunId ?? null,
    baselineBehavior: input.baselineBehavior,
    appliedBehavior: input.appliedBehavior ?? null,
    runtimeConsumer: input.runtimeConsumer ?? null,
    behavioralDifference: input.behavioralDifference ?? null,
    outcomeQuality: null,
    independentVerification: { performed: false, passed: null, method: 'none', evidence: [] },
    userFeedback: { accepted: null, corrected: false, rating: null, note: null },
    resourceConsumption: null,
    attributionConfidence: clamp01(input.attributionConfidence ?? (input.state === 'APPLIED' ? 0.4 : input.state === 'PROPOSED' ? 0.1 : 0.2)),
    evaluationStatus: evaluationStatusForState(input.state),
    impact: null,
    history,
    createdAt: input.at,
    updatedAt: input.at,
  });
}

export interface InterventionPatch {
  readonly note?: string;
  readonly arm?: InterventionArm;
  readonly appliedBehavior?: string | null;
  readonly runtimeConsumer?: string | null;
  readonly behavioralDifference?: string | null;
  readonly outcomeQuality?: OutcomeQualityAssessment | null;
  readonly independentVerification?: IndependentVerificationRecord;
  readonly userFeedback?: UserFeedbackRecord;
  readonly resourceConsumption?: ResourceConsumption | null;
  readonly attributionConfidence?: number;
  readonly impact?: ImpactEvaluation | null;
  readonly evaluationStatus?: EvaluationStatus;
  readonly history?: readonly InterventionTransition[];
}

/**
 * Advance a record one or more legal steps. A jump that skips a state is
 * rejected instead of silently overwritten: an unapplied intervention cannot
 * become "proven" because a run happened to succeed.
 */
export function advanceIntervention(
  record: InterventionRecord,
  nextState: InterventionState,
  note: string,
  at: number,
  patch: InterventionPatch = {},
): InterventionRecord {
  if (!canTransition(record.state, nextState)) {
    throw new Error(`Invalid intervention transition ${record.state} → ${nextState} for ${record.idempotencyKey}.`);
  }
  const stateChanged = record.state !== nextState;
  const history = stateChanged
    ? [...record.history, { state: nextState, at, note }]
    : [...record.history];
  return Object.freeze({
    ...record,
    ...(patch.arm !== undefined ? { arm: patch.arm } : {}),
    ...(patch.appliedBehavior !== undefined ? { appliedBehavior: patch.appliedBehavior } : {}),
    ...(patch.runtimeConsumer !== undefined ? { runtimeConsumer: patch.runtimeConsumer } : {}),
    ...(patch.behavioralDifference !== undefined ? { behavioralDifference: patch.behavioralDifference } : {}),
    ...(patch.outcomeQuality !== undefined ? { outcomeQuality: patch.outcomeQuality } : {}),
    ...(patch.independentVerification !== undefined ? { independentVerification: patch.independentVerification } : {}),
    ...(patch.userFeedback !== undefined ? { userFeedback: patch.userFeedback } : {}),
    ...(patch.resourceConsumption !== undefined ? { resourceConsumption: patch.resourceConsumption } : {}),
    ...(patch.attributionConfidence !== undefined ? { attributionConfidence: clamp01(patch.attributionConfidence) } : {}),
    ...(patch.impact !== undefined ? { impact: patch.impact } : {}),
    ...(patch.history !== undefined ? { history: patch.history } : {}),
    state: nextState,
    evaluationStatus: patch.evaluationStatus ?? evaluationStatusForState(nextState),
    history,
    updatedAt: at,
  });
}

/** True only when an independent matched evaluation marked the intervention effective. */
export function isProvenEffective(record: Pick<InterventionRecord, 'state' | 'evaluationStatus' | 'impact'>): boolean {
  return record.state === 'PROVEN'
    && record.evaluationStatus === 'proven'
    && record.impact !== null
    && record.impact.status === 'proven';
}

export function deterministicInterventionId(scope: string, key: string): string {
  let hash = 0x811c9dc5;
  const input = `${scope}\u0000${key}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `iv_${hash.toString(16).padStart(8, '0')}`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.min(1, Math.max(0, value)).toFixed(3));
}
