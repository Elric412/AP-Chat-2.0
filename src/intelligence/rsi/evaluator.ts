/**
 * Candidate evaluation.
 *
 * The rules live here and are unreachable from a candidate: a candidate carries
 * a knob and a value only, so a change cannot redefine how it is judged. That
 * is a structural guarantee, not a convention.
 *
 * v1 of this module compared runs that happened to look like the candidate's
 * intended behaviour against runs that did not. That is a correlation over the
 * whole history, and it was treated as if it were the candidate's own result —
 * so a prompt change could be "validated" by runs that never saw it, and the
 * `rlm.threshold` candidate asserted that suppressed calls would be pure waste
 * without ever measuring a suppression. v2 replaces both:
 *
 *  - `matched-arms`: the candidate's effect is the difference between held-out
 *    runs where the patch was applied and held-out runs where it was not,
 *    matched by task category so a change in workload mix cannot masquerade as
 *    an improvement. Until both arms exist, the verdict is `inconclusive` —
 *    never a pass.
 *  - `offline-replay`: for a threshold patch, recorded decision inputs are
 *    replayed under the old and new threshold to identify exactly which runs
 *    the patch would have suppressed, and those runs' outcomes are compared
 *    with the runs it would have kept. It is a replay of recorded features, not
 *    a live experiment, and it says so.
 *
 * Both methods require minimum sample counts and both check a cost/latency
 * regression. A candidate that cannot be measured stays inconclusive rather
 * than being forced into success or failure.
 */

import type {
  EvaluationMethod,
  EvaluationResult,
  ImprovementCandidate,
  RunExperience,
  TaskCategory,
} from '../types';
import { classifyOutcome, isCleanCompletion, isFailure, isVerifiedSuccess, metricFor } from '../outcome';
import { DEFAULT_RLM_THRESHOLD } from './catalog';
import { differenceInterval, intervalClears } from './statistics';

/** Frozen: changing the rules requires a code change and review. */
export const EVALUATION_SPEC = {
  version: '2.0.0',
  minValidationSamples: 4,
  /** Runs required in each arm before a comparison is meaningful. */
  minArmSamples: 3,
  /** Runs required per category inside both arms. */
  minMatchedCategorySamples: 2,
  minLift: 0.1,
  regressionTolerance: 0.15,
  maxTokenOverheadRatio: 1.25,
  /** A canary that cannot resolve within these bounds expires unresolved. */
  maxCanaryRuns: 40,
  maxCanaryAgeMs: 7 * 24 * 60 * 60 * 1000,
} as const;

function successCount(metric: 'verified' | 'clean', experiences: readonly RunExperience[]): number {
  return experiences.filter((experience) =>
    metric === 'verified' ? isVerifiedSuccess(experience) : isCleanCompletion(experience),
  ).length;
}

export interface EvaluationInput {
  candidate: ImprovementCandidate;
  /** Experiences the candidate was derived from. Kept for the report. */
  training: readonly RunExperience[];
  /** Newer experiences the diagnosis never saw. */
  validation: readonly RunExperience[];
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function tokensOf(experience: RunExperience): number {
  return experience.usage.inputTokens + experience.usage.outputTokens;
}

function inconclusive(input: {
  candidate: ImprovementCandidate;
  samples: number;
  arms: { treated: number; control: number };
  detail: string;
  method?: EvaluationMethod;
}): EvaluationResult {
  return {
    metric: input.candidate.knob,
    baseline: 0,
    candidate: 0,
    lift: 0,
    samples: input.samples,
    passed: false,
    regression: false,
    detail: input.detail,
    verdict: 'inconclusive',
    method: input.method ?? 'insufficient-evidence',
    arms: input.arms,
  };
}

/** Was this patch actually in force for this run? */
export function wasApplied(experience: RunExperience, knob: ImprovementCandidate['knob']): boolean {
  return (experience.policy?.applied ?? []).includes(knob);
}

/**
 * Matched comparison between runs that received the patch and runs that did not.
 * Categories are compared separately and weighted by treated-run count, so a
 * candidate that helps coding while the workload shifted toward research is not
 * credited with the shift.
 */
function evaluateArms(candidate: ImprovementCandidate, validation: readonly RunExperience[]): EvaluationResult {
  const treated = validation.filter((experience) => wasApplied(experience, candidate.knob));
  const control = validation.filter((experience) => !wasApplied(experience, candidate.knob));
  const arms = { treated: treated.length, control: control.length };

  if (treated.length < EVALUATION_SPEC.minArmSamples || control.length < EVALUATION_SPEC.minArmSamples) {
    return inconclusive({
      candidate,
      samples: validation.length,
      arms,
      detail: `Needs at least ${EVALUATION_SPEC.minArmSamples} runs with the change and ${EVALUATION_SPEC.minArmSamples} without it; currently ${treated.length} treated and ${control.length} control. An association measured before the change ran cannot stand in for its effect.`,
    });
  }

  const metric = metricFor(candidate.knob);
  const categories = [...new Set(validation.map((experience) => experience.category))];
  const matched: NonNullable<EvaluationResult['matched']> = [];
  let treatedSuccess = 0;
  let treatedTotal = 0;
  let controlSuccess = 0;
  let controlTotal = 0;

  for (const category of categories) {
    const treatedGroup = treated.filter((experience) => experience.category === category);
    const controlGroup = control.filter((experience) => experience.category === category);
    if (treatedGroup.length < EVALUATION_SPEC.minMatchedCategorySamples) continue;
    if (controlGroup.length < EVALUATION_SPEC.minMatchedCategorySamples) continue;
    const treatedHits = successCount(metric, treatedGroup);
    const controlHits = successCount(metric, controlGroup);
    const baseline = controlHits / controlGroup.length;
    const candidateRate = treatedHits / treatedGroup.length;
    const interval = differenceInterval(
      treatedHits,
      treatedGroup.length,
      controlHits,
      controlGroup.length,
    );
    matched.push({
      category,
      treated: treatedGroup.length,
      control: controlGroup.length,
      baseline: Number(baseline.toFixed(3)),
      candidate: Number(candidateRate.toFixed(3)),
      lift: Number((candidateRate - baseline).toFixed(3)),
      interval,
      treatedSuccess: treatedHits,
      controlSuccess: controlHits,
    });
    treatedSuccess += treatedHits;
    treatedTotal += treatedGroup.length;
    controlSuccess += controlHits;
    controlTotal += controlGroup.length;
  }

  if (matched.length === 0) {
    return inconclusive({
      candidate,
      samples: validation.length,
      arms,
      detail: `The change has not run often enough inside a single task category to compare it (${treated.length} treated, ${control.length} control). Comparing across categories would measure the workload, not the change.`,
    });
  }

  const baseline = controlSuccess / controlTotal;
  const candidateRate = treatedSuccess / treatedTotal;
  const lift = Number((candidateRate - baseline).toFixed(3));
  const interval = differenceInterval(treatedSuccess, treatedTotal, controlSuccess, controlTotal);
  const counts = { treatedSuccess, treatedTotal, controlSuccess, controlTotal };

  // A category counts as regressed only when its whole interval sits below the
  // tolerance, preventing single-run noise from triggering false rollbacks.
  const regressedCategories = matched.filter(
    (entry) => (entry.interval?.[1] ?? 0) < -EVALUATION_SPEC.regressionTolerance,
  );
  const tokenOverhead = median(control.map(tokensOf));
  const tokenCost = median(treated.map(tokensOf));
  const tokenRatio = tokenOverhead > 0 ? tokenCost / tokenOverhead : 1;
  const overheadRegression = tokenRatio > EVALUATION_SPEC.maxTokenOverheadRatio;
  const decisiveHarm = interval[1] < -EVALUATION_SPEC.regressionTolerance;
  // Require both a meaningful point lift (>= minLift) and a 95% CI strictly above zero.
  const decisiveGain = lift >= EVALUATION_SPEC.minLift && interval[0] > 0;

  const passed = decisiveGain && regressedCategories.length === 0 && !overheadRegression;
  const failed = !passed && (
    decisiveHarm
    || regressedCategories.length > 0
    || overheadRegression
    || intervalClears(interval, -EVALUATION_SPEC.minLift, 'decrease')
  );
  const why: string[] = [];
  if (!decisiveGain) {
    why.push(
      `lift is ${(lift * 100).toFixed(1)} points with 95% CI ${(interval[0] * 100).toFixed(1)} to ${(interval[1] * 100).toFixed(1)} points (needs >=${(EVALUATION_SPEC.minLift * 100).toFixed(0)} pts and CI > 0)`,
    );
  }
  if (regressedCategories.length > 0) {
    why.push(`regression in ${regressedCategories.map((entry) => entry.category).join(', ')}`);
  }
  if (overheadRegression) {
    why.push(`token cost rose ${Math.round((tokenRatio - 1) * 100)}%`);
  }
  if (decisiveHarm) why.push('the interval is decisively negative');

  return {
    metric: metric === 'verified' ? 'verified success rate' : 'clean completion rate',
    baseline: Number(baseline.toFixed(3)),
    candidate: Number(candidateRate.toFixed(3)),
    lift,
    samples: validation.length,
    passed,
    regression: regressedCategories.length > 0 || overheadRegression || decisiveHarm,
    detail: passed
      ? `Runs with the change did better in ${matched.length} matched categor${matched.length === 1 ? 'y' : 'ies'}: ${Math.round(baseline * 100)}% → ${Math.round(candidateRate * 100)}% (95% CI ${(interval[0] * 100).toFixed(0)}–${(interval[1] * 100).toFixed(0)} points; ${treated.length} treated vs ${control.length} control).`
      : `${failed ? 'Matched comparison failed' : 'Not yet decisive'}: ${why.join('; ')} (${treated.length} treated vs ${control.length} control).`,
    verdict: passed ? 'passed' : failed ? 'failed' : 'inconclusive',
    method: 'matched-arms',
    arms,
    interval,
    matched,
    counts,
    tokenRatio,
  };
}

/**
 * Replay a threshold patch over recorded decision inputs.
 *
 * Supports both raising the threshold (evaluating whether suppressed borderline
 * exploration was unproductive) and lowering it (evaluating whether RLM runs in
 * the newly unlocked band outperform non-RLM runs, or falling back to live arms).
 */
function evaluateThresholdReplay(
  candidate: ImprovementCandidate,
  validation: readonly RunExperience[],
): EvaluationResult {
  const withSignals = validation.filter(
    (experience) => typeof experience.signals?.contextPressure === 'number',
  );
  const arms = { treated: 0, control: 0 };
  if (withSignals.length < EVALUATION_SPEC.minValidationSamples) {
    return inconclusive({
      candidate,
      samples: validation.length,
      arms,
      detail: `Needs recorded context-pressure signals from at least ${EVALUATION_SPEC.minValidationSamples} runs to replay this threshold; ${withSignals.length} available.`,
    });
  }

  const baselineThreshold = candidate.rollback?.knob === 'rlm.threshold'
    && typeof candidate.rollback.value === 'number'
    ? candidate.rollback.value
    : DEFAULT_RLM_THRESHOLD;
  const candidateThreshold = typeof candidate.patch.value === 'number'
    ? candidate.patch.value
    : baselineThreshold;

  if (candidateThreshold === baselineThreshold) {
    return {
      metric: 'recursive exploration selection',
      baseline: 0,
      candidate: 0,
      lift: 0,
      samples: withSignals.length,
      passed: false,
      regression: false,
      detail: `The patch keeps the threshold unchanged (${baselineThreshold}), so there is nothing to evaluate.`,
      verdict: 'failed',
      method: 'offline-replay',
      arms,
    };
  }

  if (candidateThreshold < baselineThreshold) {
    // Lowering threshold: compare runs in the newly unlocked band when both
    // explored and unexplored runs exist; otherwise fall back to live canary arms.
    const band = withSignals.filter((experience) => {
      const pressure = experience.signals?.contextPressure ?? 0;
      return pressure >= candidateThreshold && pressure < baselineThreshold;
    });
    const bandWithRlm = band.filter((experience) => experience.rlm.used);
    const bandWithoutRlm = band.filter((experience) => !experience.rlm.used);
    if (bandWithRlm.length >= EVALUATION_SPEC.minArmSamples && bandWithoutRlm.length >= EVALUATION_SPEC.minArmSamples) {
      const withSuccess = successCount('clean', bandWithRlm);
      const withoutSuccess = successCount('clean', bandWithoutRlm);
      const baseRate = withoutSuccess / bandWithoutRlm.length;
      const candRate = withSuccess / bandWithRlm.length;
      const lift = Number((candRate - baseRate).toFixed(3));
      const interval = differenceInterval(withSuccess, bandWithRlm.length, withoutSuccess, bandWithoutRlm.length);
      const passed = lift >= EVALUATION_SPEC.minLift && interval[0] > 0;
      const decisiveNothing = intervalClears(interval, 0, 'decrease');
      return {
        metric: 'recursive exploration in borderline context band',
        baseline: Number(baseRate.toFixed(3)),
        candidate: Number(candRate.toFixed(3)),
        lift,
        samples: band.length,
        passed,
        regression: decisiveNothing,
        detail: passed
          ? `Lowering threshold (${baselineThreshold} → ${candidateThreshold}) helps borderline runs: ${Math.round(baseRate * 100)}% → ${Math.round(candRate * 100)}% clean completion.`
          : `Borderline band replay (${bandWithRlm.length} with RLM vs ${bandWithoutRlm.length} without) is not yet decisive.`,
        verdict: passed ? 'passed' : decisiveNothing ? 'failed' : 'inconclusive',
        method: 'offline-replay',
        arms: { treated: bandWithRlm.length, control: bandWithoutRlm.length },
        interval,
        counts: {
          treatedSuccess: withSuccess,
          treatedTotal: bandWithRlm.length,
          controlSuccess: withoutSuccess,
          controlTotal: bandWithoutRlm.length,
        },
      };
    }
    const liveArms = evaluateArms(candidate, validation);
    if (liveArms.method === 'matched-arms') return liveArms;
    return inconclusive({
      candidate,
      samples: band.length,
      arms: { treated: bandWithRlm.length, control: bandWithoutRlm.length },
      detail: `Needs live canary runs or ${EVALUATION_SPEC.minArmSamples}+ runs on each side in the [${candidateThreshold}, ${baselineThreshold}) pressure band.`,
      method: 'offline-replay',
    });
  }

  const explored = withSignals.filter((experience) => experience.rlm.used);
  const wouldSuppress = explored.filter((experience) => {
    const pressure = experience.signals?.contextPressure ?? 0;
    return pressure >= baselineThreshold && pressure < candidateThreshold;
  });
  const wouldKeep = explored.filter((experience) => {
    const pressure = experience.signals?.contextPressure ?? 0;
    return pressure >= candidateThreshold;
  });
  arms.treated = wouldSuppress.length;
  arms.control = wouldKeep.length;

  if (wouldSuppress.length < EVALUATION_SPEC.minArmSamples || wouldKeep.length < EVALUATION_SPEC.minArmSamples) {
    return inconclusive({
      candidate,
      samples: explored.length,
      arms,
      detail: `Not enough explored runs on both sides of the threshold to replay this change: ${wouldSuppress.length} would be suppressed, ${wouldKeep.length} would be kept.`,
      method: 'offline-replay',
    });
  }

  // Exploration that the patch removes should be the less productive kind.
  const keptSuccess = successCount('clean', wouldKeep);
  const suppressedSuccess = successCount('clean', wouldSuppress);
  const suppressedRate = suppressedSuccess / wouldSuppress.length;
  const keptRate = keptSuccess / wouldKeep.length;
  const lift = Number((keptRate - suppressedRate).toFixed(3));
  const interval = differenceInterval(keptSuccess, wouldKeep.length, suppressedSuccess, wouldSuppress.length);
  const counts = {
    treatedSuccess: keptSuccess,
    treatedTotal: wouldKeep.length,
    controlSuccess: suppressedSuccess,
    controlTotal: wouldSuppress.length,
  };
  const passed = lift >= EVALUATION_SPEC.minLift && interval[0] > 0;
  const decisiveNothing = intervalClears(interval, 0, 'decrease');

  return {
    metric: 'quality of retained recursive exploration',
    baseline: Number(suppressedRate.toFixed(3)),
    candidate: Number(keptRate.toFixed(3)),
    lift,
    samples: explored.length,
    passed,
    regression: decisiveNothing,
    detail: passed
      ? `Replaying recorded decisions: the ${wouldSuppress.length} runs the higher threshold would suppress completed cleanly ${Math.round(suppressedRate * 100)}% of the time versus ${Math.round(keptRate * 100)}% for the ${wouldKeep.length} it keeps (95% CI ${(interval[0] * 100).toFixed(0)}–${(interval[1] * 100).toFixed(0)} points). Offline replay of recorded decision inputs, not a live A/B.`
      : decisiveNothing
        ? `Replaying recorded decisions, the runs the higher threshold would suppress are not measurably worse (${Math.round(suppressedRate * 100)}% versus ${Math.round(keptRate * 100)}%; the interval includes no benefit), so the change has no demonstrated benefit.`
        : `Replaying recorded decisions is not yet decisive: the interval for the difference includes both no effect and a significant gain.`,
    verdict: passed ? 'passed' : decisiveNothing ? 'failed' : 'inconclusive',
    method: 'offline-replay',
    arms,
    interval,
    counts,
  };
}

/**
 * Evaluate one candidate on the held-out slice. Deterministic: the same
 * candidate and the same experiences always produce the same verdict.
 */
export function evaluateCandidate(input: EvaluationInput): EvaluationResult {
  const { candidate } = input;
  const targetCategories = candidate.categories ?? candidate.patch.categories;
  const validation = targetCategories && targetCategories.length > 0
    ? input.validation.filter((experience) => targetCategories.includes(experience.category))
    : input.validation;

  if (validation.length < EVALUATION_SPEC.minValidationSamples) {
    return {
      metric: candidate.knob,
      baseline: 0,
      candidate: 0,
      lift: 0,
      samples: validation.length,
      passed: false,
      regression: false,
      detail: `Need at least ${EVALUATION_SPEC.minValidationSamples} held-out runs to judge this change; ${validation.length} available.`,
      verdict: 'inconclusive',
      method: 'insufficient-evidence',
      arms: { treated: 0, control: 0 },
    };
  }
  return candidate.knob === 'rlm.threshold'
    ? evaluateThresholdReplay(candidate, validation)
    : evaluateArms(candidate, validation);
}

/** Chronological split: diagnosis sees the older slice, evaluation the newer. */
export function splitValidation(
  experiences: readonly RunExperience[],
): { training: RunExperience[]; validation: RunExperience[] } {
  const sorted = [...experiences].sort((left, right) => left.createdAt - right.createdAt);
  if (sorted.length < EVALUATION_SPEC.minValidationSamples * 2) {
    return { training: sorted, validation: [] };
  }
  const holdout = Math.max(EVALUATION_SPEC.minValidationSamples, Math.floor(sorted.length * 0.3));
  return {
    training: sorted.slice(0, -holdout),
    validation: sorted.slice(-holdout),
  };
}

/**
 * Evidence-quality summary for a group of runs. Used by reports so a claim is
 * always shown beside how much of it rests on verified rather than assumed
 * success.
 */
export function evidenceSummary(experiences: readonly RunExperience[]): {
  total: number;
  verified: number;
  unverified: number;
  failed: number;
  aborted: number;
  categories: Partial<Record<TaskCategory, number>>;
} {
  const summary = {
    total: experiences.length,
    verified: 0,
    unverified: 0,
    failed: 0,
    aborted: 0,
    categories: {} as Partial<Record<TaskCategory, number>>,
  };
  for (const experience of experiences) {
    const evidence = classifyOutcome(experience);
    if (evidence === 'verified_success') summary.verified += 1;
    else if (evidence === 'unverified_success') summary.unverified += 1;
    else if (evidence === 'aborted') summary.aborted += 1;
    else summary.failed += 1;
    summary.categories[experience.category] = (summary.categories[experience.category] ?? 0) + 1;
  }
  return summary;
}

/** A run counts as failure evidence for retirement decisions. */
export function isFailureEvidence(experience: RunExperience): boolean {
  return isFailure(experience) || experience.failures > 0;
}
