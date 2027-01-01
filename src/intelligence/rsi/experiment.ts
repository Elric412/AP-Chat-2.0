/**
 * Persisted experiment records and re-analysis.
 *
 * A verdict is only as good as the evidence a later reader can inspect. This
 * module turns an `EvaluationResult` into a durable record (arm counts, matched
 * categories, interval, dataset fingerprint) and can recompute the verdict from
 * that record alone. Two consequences:
 *
 *  - A promotion can be audited months later without the original runs.
 *  - If the decision rule improves, the same experiment can be re-judged instead
 *    of being trusted because it once said `passed`.
 *
 * The record never contains conversation text or experience bodies: counts,
 * categories and a fingerprint, nothing more.
 */

import type { EvaluationResult, EvaluationVerdict, ExperimentRecord } from '../types';
import { EVALUATION_SPEC } from './evaluator';
import { differenceInterval } from './statistics';

/** Stable fingerprint over the exact experiences that were evaluated. */
export function datasetFingerprint(experienceIds: readonly string[]): string {
  const joined = [...experienceIds].sort().join('|');
  let hash = 5381;
  for (let index = 0; index < joined.length; index += 1) {
    hash = ((hash << 5) + hash + joined.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
}

export interface ExperimentInput {
  id: string;
  scope: string;
  candidateId: string;
  knob: ExperimentRecord['knob'];
  evaluation: EvaluationResult;
  startedAt: number;
  evaluatedAt: number;
  canaryShare: number;
  baselinePolicyVersion: string;
  datasetFingerprint: string;
  observations: number;
}

/**
 * Build the durable record for an evaluation.
 *
 * A result without counts (an evaluator that could not form arms) still gets a
 * record: "we looked and could not decide" is itself evidence about the
 * experiment and stops the same inconclusive check from being mistaken for a
 * fresh attempt next cycle.
 */
export function experimentFrom(input: ExperimentInput): ExperimentRecord {
  const { evaluation } = input;
  const counts = evaluation.counts ?? {
    treatedSuccess: 0,
    treatedTotal: evaluation.arms?.treated ?? 0,
    controlSuccess: 0,
    controlTotal: evaluation.arms?.control ?? 0,
  };
  return {
    id: input.id,
    scope: input.scope,
    candidateId: input.candidateId,
    knob: input.knob,
    evaluationSpec: EVALUATION_SPEC.version,
    method: evaluation.method ?? 'insufficient-evidence',
    startedAt: input.startedAt,
    evaluatedAt: input.evaluatedAt,
    canaryShare: input.canaryShare,
    baselinePolicyVersion: input.baselinePolicyVersion,
    arms: evaluation.arms ?? { treated: counts.treatedTotal, control: counts.controlTotal },
    counts,
    matched: evaluation.matched ?? [],
    lift: evaluation.lift,
    interval: evaluation.interval ?? [0, 0],
    // The record is re-judged from its own numbers, so a measured token-cost
    // regression has to survive into it. Records written before this field was
    // measured keep 1 ("no evidence of a regression") rather than inventing one.
    tokenRatio: evaluation.tokenRatio ?? 1,
    verdict: evaluation.verdict ?? (evaluation.passed ? 'passed' : 'failed'),
    reason: evaluation.detail,
    datasetFingerprint: input.datasetFingerprint,
    observations: input.observations,
  };
}

/**
 * Recompute a verdict from a stored record using the frozen decision rule.
 *
 * Used by tests and by the audit view: if this disagrees with the stored verdict
 * then either the record is incomplete or the rules changed, and both are worth
 * knowing before trusting a promotion.
 */
export function verdictFromExperiment(record: ExperimentRecord): EvaluationVerdict {
  if (record.method === 'insufficient-evidence') return 'inconclusive';
  const { treatedSuccess, treatedTotal, controlSuccess, controlTotal } = record.counts;
  if (treatedTotal < EVALUATION_SPEC.minArmSamples || controlTotal < EVALUATION_SPEC.minArmSamples) {
    return 'inconclusive';
  }
  if (record.method !== 'offline-replay' && record.matched.length === 0) return 'inconclusive';
  if (record.tokenRatio > EVALUATION_SPEC.maxTokenOverheadRatio) return 'failed';

  const interval = differenceInterval(treatedSuccess, treatedTotal, controlSuccess, controlTotal);
  const regressed = record.matched.some((entry) => {
    if (entry.treatedSuccess === undefined || entry.controlSuccess === undefined) return false;
    const categoryInterval = differenceInterval(
      entry.treatedSuccess,
      entry.treated,
      entry.controlSuccess,
      entry.control,
    );
    return categoryInterval[1] < -EVALUATION_SPEC.regressionTolerance;
  });
  if (regressed || interval[1] <= -EVALUATION_SPEC.minLift) return 'failed';
  if (record.method === 'offline-replay' && interval[1] <= 0) return 'failed';
  const lift = treatedSuccess / treatedTotal - controlSuccess / controlTotal;
  if (lift >= EVALUATION_SPEC.minLift && interval[0] > 0) return 'passed';
  return 'inconclusive';
}
