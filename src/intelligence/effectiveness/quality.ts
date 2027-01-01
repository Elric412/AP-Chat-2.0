/**
 * Task-aware outcome quality.
 *
 * Completion is not quality. Each task category has its own verifiable
 * dimensions, and every evidence source is kept in its own channel:
 * deterministic checks, an independent verifier, user acceptance, a model
 * judge, and unverified completion. Nothing here produces a single blended
 * "success score".
 */

import type { TaskCategory } from '../types';
import type {
  AcceptanceCriterion,
  OutcomeQualityAssessment,
  QualityChannel,
  QualityChannelKind,
  QualityDimension,
  QualityDimensionStatus,
  ResourceConsumption,
} from './types';

export type EvaluationCategory = OutcomeQualityAssessment['evaluationCategory'];

export interface QualityCheckInput {
  readonly name: string;
  readonly status: 'passed' | 'failed' | 'unknown' | 'not_run';
  readonly kind?: 'deterministic' | 'agent_generated' | 'human';
  readonly evidence?: readonly string[];
  readonly note?: string;
}

export interface QualityEvidenceInput {
  readonly category: TaskCategory | EvaluationCategory | string;
  /** Pre-registered criteria; defaults are derived from the category. */
  readonly criteria?: readonly AcceptanceCriterion[];
  readonly checks?: readonly QualityCheckInput[];
  readonly independentVerification?: {
    readonly performed: boolean;
    readonly passed: boolean | null;
    readonly method: string;
    readonly evidence?: readonly string[];
  };
  readonly userFeedback?: {
    readonly accepted: boolean | null;
    readonly corrected: boolean;
    readonly rating?: number | null;
    readonly note?: string | null;
  };
  readonly modelJudge?: {
    readonly performed: boolean;
    readonly score: number | null;
    readonly rubric?: string;
    readonly evidence?: readonly string[];
  };
  readonly completion: { readonly completed: boolean; readonly verified: boolean; readonly lifecycle?: string | null };
  readonly resource?: Partial<ResourceConsumption>;
  /** Optional requirement assessment, when a caller has a verified answer. */
  readonly requirementsSatisfied?: boolean | null;
  readonly claimCoverage?: number | null;
  readonly citationVerified?: boolean | null;
  readonly contradictionsResolved?: boolean | null;
  readonly recoveryAttempted?: boolean | null;
  readonly recoverySucceeded?: boolean | null;
  readonly delegationOverheadMs?: number | null;
}

export function evaluationCategoryFor(category: TaskCategory | EvaluationCategory | string): EvaluationCategory {
  switch (category) {
    case 'coding':
    case 'ops':
    case 'data':
      return 'coding';
    case 'research':
      return 'research';
    case 'agent':
      return 'agent';
    case 'swarm':
      return 'swarm';
    case 'analysis':
    case 'writing':
    case 'conversation':
    default:
      return 'general';
  }
}

interface DimensionSpec {
  readonly id: string;
  readonly description: string;
  readonly check: string | null;
}

const CATEGORY_CRITERIA: Readonly<Record<EvaluationCategory, readonly DimensionSpec[]>> = Object.freeze({
  coding: [
    { id: 'requirements_satisfied', description: 'The stated requirements are satisfied.', check: 'requirements review' },
    { id: 'functional_correctness', description: 'The implementation behaves correctly.', check: 'unit tests' },
    { id: 'regression_safety', description: 'Existing behaviour did not regress.', check: 'regression tests' },
    { id: 'build_and_test_success', description: 'Build, typecheck and tests pass after the last change.', check: 'build + typecheck' },
    { id: 'maintainability', description: 'The change is readable and scoped.', check: 'code review' },
    { id: 'repository_consistency', description: 'The change follows repository conventions.', check: 'lint / convention check' },
  ],
  research: [
    { id: 'factual_accuracy', description: 'Claims are factually correct.', check: 'evidence check' },
    { id: 'source_quality', description: 'Sources are relevant and credible.', check: 'source review' },
    { id: 'coverage', description: 'The question is covered without material gaps.', check: 'coverage check' },
    { id: 'claim_to_source_validity', description: 'Each claim maps to a source that supports it.', check: 'citation verification' },
    { id: 'contradictory_evidence', description: 'Contradictory evidence is handled explicitly.', check: 'contradiction review' },
    { id: 'completeness', description: 'The response answers the full objective.', check: 'requirements review' },
  ],
  general: [
    { id: 'factual_correctness', description: 'The response is factually correct.', check: 'evidence check' },
    { id: 'relevance', description: 'The response addresses the actual request.', check: 'requirements review' },
    { id: 'instruction_adherence', description: 'Explicit instructions and constraints are respected.', check: 'instruction check' },
    { id: 'completeness', description: 'All parts of the request are answered.', check: 'requirements review' },
    { id: 'clarity', description: 'The response is clear and well organised.', check: 'review' },
    { id: 'appropriate_detail', description: 'The level of detail fits the request.', check: 'review' },
  ],
  agent: [
    { id: 'objective_completion', description: 'The objective was completed.', check: 'objective check' },
    { id: 'tool_selection_quality', description: 'Tools selected fit the task and succeeded.', check: 'tool outcome review' },
    { id: 'planning_accuracy', description: 'The plan matched the work actually needed.', check: 'plan review' },
    { id: 'successful_recovery', description: 'Failures were recovered without repeating the same call.', check: 'recovery check' },
    { id: 'verification_quality', description: 'Completion was verified with an independent check.', check: 'verification evidence' },
    { id: 'deliverable_acceptance', description: 'The delivered result is accepted by the user.', check: 'user acceptance' },
  ],
  swarm: [
    { id: 'useful_delegation', description: 'Delegated work contributed to the result.', check: 'child outcome review' },
    { id: 'parallelism_efficiency', description: 'Parallelism reduced time without waste.', check: 'timing review' },
    { id: 'duplicate_work', description: 'Children did not repeat the same work.', check: 'child overlap review' },
    { id: 'child_result_correctness', description: 'Child results are correct.', check: 'child verification' },
    { id: 'synthesis_quality', description: 'The parent synthesis is complete and grounded.', check: 'synthesis check' },
    { id: 'coordination_overhead', description: 'Coordination cost stayed proportionate.', check: 'overhead review' },
  ],
});

/** Pre-register verifiable acceptance criteria for a task category. */
export function acceptanceCriteriaFor(
  category: TaskCategory | EvaluationCategory | string,
): AcceptanceCriterion[] {
  const evaluationCategory = evaluationCategoryFor(category);
  return CATEGORY_CRITERIA[evaluationCategory].map((spec) => ({
    id: spec.id,
    description: spec.description,
    verifiable: spec.check !== null,
    check: spec.check,
  }));
}

export function defaultResourceConsumption(input: Partial<ResourceConsumption> = {}): ResourceConsumption {
  const inputTokens = Math.max(0, Math.round(input.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(input.outputTokens ?? 0));
  return {
    inputTokens,
    outputTokens,
    totalTokens: Math.max(0, Math.round(input.totalTokens ?? inputTokens + outputTokens)),
    latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
    costUsd: Math.max(0, Number((input.costUsd ?? 0).toFixed(6))),
    toolCalls: Math.max(0, Math.round(input.toolCalls ?? 0)),
    retries: Math.max(0, Math.round(input.retries ?? 0)),
    recursiveOps: Math.max(0, Math.round(input.recursiveOps ?? 0)),
    agentOverheadMs: Math.max(0, Math.round(input.agentOverheadMs ?? 0)),
  };
}

function statusFromBoolean(value: boolean | null | undefined): QualityDimensionStatus {
  if (value === true) return 'passed';
  if (value === false) return 'failed';
  return 'unknown';
}

function checkFor(checks: readonly QualityCheckInput[], pattern: RegExp): QualityCheckInput | null {
  return checks.find((check) => pattern.test(check.name)) ?? null;
}

function dimensionFromChecks(
  spec: DimensionSpec,
  checks: readonly QualityCheckInput[],
  input: QualityEvidenceInput,
): QualityDimension {
  const check = (names: string): QualityCheckInput | null => {
    const pattern = new RegExp(names, 'i');
    return checkFor(checks, pattern);
  };
  const fromCheck = (found: QualityCheckInput | null): QualityDimension | null => found === null ? null : {
    id: spec.id,
    description: spec.description,
    status: found.status === 'not_run' ? 'not_assessed' : found.status,
    evidence: [...(found.evidence ?? [])],
    note: found.note ?? `${found.name}: ${found.status}`,
  };

  const direct: Record<string, () => QualityDimension | null> = {
    requirements_satisfied: () => statusDimension(spec, input.requirementsSatisfied, 'requirements assessment'),
    functional_correctness: () => fromCheck(check('unit.?test|functional|correctness|test')),
    regression_safety: () => fromCheck(check('regression')) ?? fromCheck(check('unit.?test')),
    build_and_test_success: () => {
      const typecheck = check('typecheck|build|compile');
      const tests = check('unit.?test|test');
      const relevant = [typecheck, tests].filter((item): item is QualityCheckInput => item !== null);
      if (relevant.length === 0) return null;
      const failed = relevant.find((item) => item.status === 'failed');
      const passed = relevant.every((item) => item.status === 'passed');
      return {
        id: spec.id,
        description: spec.description,
        status: failed ? 'failed' : passed ? 'passed' : 'unknown',
        evidence: relevant.flatMap((item) => [...(item.evidence ?? [])]),
        note: relevant.map((item) => `${item.name}: ${item.status}`).join('; '),
      };
    },
    maintainability: () => fromCheck(check('maintain|lint|review|convention')),
    repository_consistency: () => fromCheck(check('lint|convention|repo')),
    factual_accuracy: () => fromCheck(check('fact|citation|evidence|source')),
    source_quality: () => fromCheck(check('source|citation')),
    coverage: () => statusDimension(spec, typeof input.claimCoverage === 'number' ? input.claimCoverage >= 0.8 : null, `claim coverage ${input.claimCoverage ?? 'unknown'}`),
    claim_to_source_validity: () => statusDimension(spec, input.citationVerified, 'citation verification'),
    contradictory_evidence: () => statusDimension(spec, input.contradictionsResolved, 'contradiction handling'),
    completeness: () => fromCheck(check('complete|requirements|objective')) ?? statusDimension(spec, input.requirementsSatisfied, 'completion review'),
    factual_correctness: () => fromCheck(check('fact|correctness')) ?? dimensionFromVerification(spec, input),
    relevance: () => statusDimension(spec, input.requirementsSatisfied, 'requirements assessment'),
    instruction_adherence: () => fromCheck(check('instruction|constraint')),
    clarity: () => fromCheck(check('clarity|review')),
    appropriate_detail: () => fromCheck(check('detail|review')),
    objective_completion: () => statusDimension(spec, input.completion.completed, input.completion.verified ? 'objective completed with verification' : 'objective completed without verification'),
    tool_selection_quality: () => fromCheck(check('tool')),
    planning_accuracy: () => fromCheck(check('plan')),
    successful_recovery: () => statusDimension(spec, input.recoverySucceeded ?? null, input.recoveryAttempted ? 'recovery attempted' : 'no recovery attempt'),
    verification_quality: () => fromCheck(check('verif')) ?? dimensionFromVerification(spec, input),
    deliverable_acceptance: () => statusDimension(spec, input.userFeedback?.accepted ?? null, 'user acceptance'),
    useful_delegation: () => fromCheck(check('delegat|child')),
    parallelism_efficiency: () => fromCheck(check('parallel|timing')),
    duplicate_work: () => fromCheck(check('duplicate|overlap')),
    child_result_correctness: () => fromCheck(check('child|verif')),
    synthesis_quality: () => fromCheck(check('synthesis')),
    coordination_overhead: () => fromCheck(check('overhead|timing')),
  };

  const builder = direct[spec.id];
  if (builder) {
    const built = builder();
    if (built) return built;
  }
  // Last resort: if the dimension name appears in a check name, use it.
  const fuzzy = check(spec.id.replace(/_/g, '\\s*'));
  if (fuzzy) {
    return {
      id: spec.id,
      description: spec.description,
      status: fuzzy.status === 'not_run' ? 'not_assessed' : fuzzy.status,
      evidence: [...(fuzzy.evidence ?? [])],
      note: fuzzy.note ?? `${fuzzy.name}: ${fuzzy.status}`,
    };
  }
  return {
    id: spec.id,
    description: spec.description,
    status: 'not_assessed',
    evidence: [],
    note: `No evidence recorded for ${spec.id}.`,
  };
}

function statusDimension(spec: DimensionSpec, value: boolean | null | undefined, note: string): QualityDimension | null {
  if (value === undefined) return null;
  if (value === null) {
    return { id: spec.id, description: spec.description, status: 'unknown', evidence: [], note };
  }
  return {
    id: spec.id,
    description: spec.description,
    status: statusFromBoolean(value),
    evidence: [],
    note,
  };
}

function dimensionFromVerification(spec: DimensionSpec, input: QualityEvidenceInput): QualityDimension | null {
  const independent = input.independentVerification;
  if (independent?.performed) {
    return {
      id: spec.id,
      description: spec.description,
      status: independent.passed === true ? 'passed' : independent.passed === false ? 'failed' : 'unknown',
      evidence: [...(independent.evidence ?? [])],
      note: `independent verification (${independent.method})`,
    };
  }
  if (input.completion.verified) {
    return {
      id: spec.id,
      description: spec.description,
      status: 'passed',
      evidence: ['runtime verification result'],
      note: 'runtime reported a passing verification',
    };
  }
  return null;
}

function buildChannels(input: QualityEvidenceInput): QualityChannel[] {
  const checks = input.checks ?? [];
  const deterministicChecks = checks.filter((check) => (check.kind ?? (check.name.startsWith('agent:') ? 'agent_generated' : 'deterministic')) === 'deterministic');

  const deterministic = deterministicChannel(deterministicChecks);
  const independent = input.independentVerification;
  const independentChannel: QualityChannel = independent?.performed
    ? {
      kind: 'independent_verifier',
      status: independent.passed === true ? 'passed' : independent.passed === false ? 'failed' : 'unknown',
      score: independent.passed === true ? 1 : independent.passed === false ? 0 : null,
      evidence: [...(independent.evidence ?? [])],
      evaluator: independent.method,
      note: `independent verification via ${independent.method}`,
    }
    : {
      kind: 'independent_verifier',
      status: 'not_run',
      score: null,
      evidence: [],
      evaluator: null,
      note: 'No independent verifier ran.',
    };
  const feedback = input.userFeedback;
  const userChannel: QualityChannel = feedback && (feedback.accepted !== null || feedback.corrected)
    ? {
      kind: 'user_acceptance',
      status: feedback.corrected ? 'failed' : feedback.accepted === true ? 'passed' : feedback.accepted === false ? 'failed' : 'unknown',
      score: feedback.corrected ? 0 : feedback.accepted === true ? 1 : feedback.accepted === false ? 0 : null,
      evidence: feedback.note ? [feedback.note] : [],
      evaluator: 'user',
      note: feedback.corrected ? 'user corrected the result' : feedback.accepted === true ? 'user accepted the result' : 'no explicit user acceptance signal',
    }
    : {
      kind: 'user_acceptance',
      status: 'not_run',
      score: null,
      evidence: [],
      evaluator: null,
      note: 'No explicit user acceptance signal; silence is not acceptance.',
    };
  const judge = input.modelJudge;
  const judgeChannel: QualityChannel = judge?.performed
    ? {
      kind: 'model_judge',
      status: judge.score === null ? 'unknown' : judge.score >= 0.6 ? 'passed' : 'failed',
      score: judge.score,
      evidence: [...(judge.evidence ?? [])],
      evaluator: judge.rubric ?? 'model_judge',
      note: 'Model judgment is the weakest evidence class and never substitutes for a check.',
    }
    : {
      kind: 'model_judge',
      status: 'not_run',
      score: null,
      evidence: [],
      evaluator: null,
      note: 'No model-as-judge assessment was requested.',
    };
  const hasAnyVerification = deterministic.status !== 'not_run'
    || independentChannel.status !== 'not_run'
    || userChannel.status !== 'not_run'
    || judgeChannel.status !== 'not_run';

  const unverifiedChannel: QualityChannel = input.completion.verified
    ? {
      kind: 'unverified',
      status: 'unknown',
      score: null,
      evidence: [`lifecycle:${input.completion.lifecycle ?? 'completed'}`],
      evaluator: null,
      note: 'The run reported verification; unverified channel carries no extra claim.',
    }
    : {
      kind: 'unverified',
      status: input.completion.completed ? 'unknown' : 'failed',
      score: null,
      evidence: [`lifecycle:${input.completion.lifecycle ?? (input.completion.completed ? 'completed' : 'failed')}`],
      evaluator: null,
      note: hasAnyVerification
        ? 'Completion without a passing verification is not success evidence.'
        : 'Unverified completion. This is not evidence that the task succeeded.',
    };

  return [deterministic, independentChannel, userChannel, judgeChannel, unverifiedChannel];
}

function deterministicChannel(checks: readonly QualityCheckInput[]): QualityChannel {
  const ran = checks.filter((check) => check.status !== 'not_run');
  if (ran.length === 0) {
    return {
      kind: 'deterministic_check',
      status: 'not_run',
      score: null,
      evidence: [],
      evaluator: null,
      note: 'No deterministic check ran.',
    };
  }
  const failed = ran.filter((check) => check.status === 'failed');
  const passed = ran.filter((check) => check.status === 'passed');
  const status = failed.length > 0 ? 'failed' : passed.length === ran.length ? 'passed' : 'unknown';
  return {
    kind: 'deterministic_check',
    status,
    score: ran.length > 0 ? Number((passed.length / ran.length).toFixed(3)) : null,
    evidence: ran.flatMap((check) => [...(check.evidence ?? [])]),
    evaluator: 'deterministic',
    note: ran.map((check) => `${check.name}: ${check.status}`).join('; '),
  };
}

/** Build the full quality assessment. No aggregated "success" field exists by design. */
export function assessOutcomeQuality(input: QualityEvidenceInput): OutcomeQualityAssessment {
  const evaluationCategory = evaluationCategoryFor(input.category);
  const normalizedCategory = normalizeTaskCategory(input.category, evaluationCategory);
  const specs = CATEGORY_CRITERIA[evaluationCategory];
  const criteria = [...(input.criteria ?? acceptanceCriteriaFor(evaluationCategory))];
  const checks = input.checks ?? [];
  const dimensions = specs.map((spec) => dimensionFromChecks(spec, checks, input));
  return {
    category: normalizedCategory,
    evaluationCategory,
    criteria,
    dimensions,
    channels: buildChannels(input),
    resource: defaultResourceConsumption(input.resource),
    completion: {
      completed: input.completion.completed,
      verified: input.completion.verified,
      lifecycle: input.completion.lifecycle ?? null,
    },
  };
}

function normalizeTaskCategory(category: TaskCategory | EvaluationCategory | string, evaluationCategory: EvaluationCategory): TaskCategory {
  if (
    category === 'coding'
    || category === 'research'
    || category === 'analysis'
    || category === 'writing'
    || category === 'data'
    || category === 'ops'
    || category === 'conversation'
  ) {
    return category;
  }
  if (evaluationCategory === 'research') return 'research';
  if (evaluationCategory === 'coding') return 'coding';
  if (evaluationCategory === 'general') return 'conversation';
  return 'ops';
}

export interface ComparableQualityIndicator {
  readonly basis: QualityChannelKind | 'none';
  readonly value: 0 | 1 | null;
}

const CHANNEL_PRIORITY: readonly QualityChannelKind[] = [
  'deterministic_check',
  'independent_verifier',
  'user_acceptance',
  'model_judge',
];

export function channelOf(assessment: OutcomeQualityAssessment, kind: QualityChannelKind): QualityChannel | null {
  return assessment.channels.find((channel) => channel.kind === kind) ?? null;
}

/**
 * The strongest verdict this assessment supports. Unverified completion never
 * returns 1: it returns null. Callers comparing two arms must use the same
 * basis in both arms; `compareQualityBasis` enforces that.
 */
export function qualityIndicator(assessment: OutcomeQualityAssessment): ComparableQualityIndicator {
  for (const kind of CHANNEL_PRIORITY) {
    const channel = channelOf(assessment, kind);
    if (!channel || (channel.status !== 'passed' && channel.status !== 'failed')) continue;
    return { basis: kind, value: channel.status === 'passed' ? 1 : 0 };
  }
  return { basis: 'none', value: null };
}

/**
 * Pick a single evidence basis present in both arms. Mixing a deterministic
 * pass on one side with a model judgment on the other would manufacture lift.
 */
export function compareQualityBasis(
  treated: readonly OutcomeQualityAssessment[],
  control: readonly OutcomeQualityAssessment[],
): { basis: QualityChannelKind | 'none'; treatedValues: number[]; controlValues: number[] } {
  for (const basis of CHANNEL_PRIORITY) {
    const valueOf = (assessment: OutcomeQualityAssessment): number | null => {
      const channel = channelOf(assessment, basis);
      if (!channel || (channel.status !== 'passed' && channel.status !== 'failed')) return null;
      return channel.status === 'passed' ? 1 : 0;
    };
    const treatedValues = treated.map(valueOf).filter((value): value is number => value !== null);
    const controlValues = control.map(valueOf).filter((value): value is number => value !== null);
    if (treatedValues.length > 0 && controlValues.length > 0) {
      return { basis, treatedValues, controlValues };
    }
  }
  return { basis: 'none', treatedValues: [], controlValues: [] };
}
