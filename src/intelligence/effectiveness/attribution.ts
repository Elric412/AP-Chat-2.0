/**
 * Impact evaluation and credit assignment.
 *
 * Impact is decided from matched treated/control observations with a
 * confidence interval, never from "the intervention was applied and the run
 * succeeded". Credit assignment distinguishes:
 *
 *   matched_comparison  — a matched control arm supports the component's effect
 *   sequence_matched    — the component's action sequence was actually observed
 *   association_only    — the component merely co-occurred with a successful run
 *
 * Association-only credit never grows a component's confidence on its own.
 */

import { differenceInterval } from '../rsi/statistics';
import type {
  ImpactEvaluation,
  InterventionRecord,
  OutcomeQualityAssessment,
  QualityChannelKind,
  ResourceConsumption,
} from './types';
import { compareQualityBasis } from './quality';

export interface ImpactEvaluationOptions {
  readonly now?: number;
  readonly minArmSamples?: number;
  readonly minimumLift?: number;
  readonly regressionThreshold?: number;
  /** Token inflation above this ratio needs a larger lift to count as an improvement. */
  readonly overheadRatioCeiling?: number;
  readonly overheadLiftFloor?: number;
}

export const DEFAULT_IMPACT_OPTIONS: Required<ImpactEvaluationOptions> = Object.freeze({
  now: 0,
  minArmSamples: 3,
  minimumLift: 0.1,
  regressionThreshold: -0.1,
  overheadRatioCeiling: 1.4,
  overheadLiftFloor: 0.15,
});

function median(values: readonly number[]): number | null {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const middle = Math.floor(clean.length / 2);
  return clean.length % 2 === 0 ? (clean[middle - 1] + clean[middle]) / 2 : clean[middle];
}

function ratio(treated: number[], control: number[]): number | null {
  const treatedMedian = median(treated);
  const controlMedian = median(control);
  if (treatedMedian === null || controlMedian === null || controlMedian <= 0) return null;
  return Number((treatedMedian / controlMedian).toFixed(3));
}

function resourcesOf(records: readonly InterventionRecord[]): ResourceConsumption[] {
  return records
    .map((record) => record.resourceConsumption ?? record.outcomeQuality?.resource ?? null)
    .filter((resource): resource is ResourceConsumption => resource !== null);
}

export interface ImpactArmPair {
  readonly comparisonKey: string;
  readonly treated: readonly InterventionRecord[];
  readonly control: readonly InterventionRecord[];
}

/**
 * Evaluate one intervention key. Treats configured as control are excluded
 * from the treated arm; unverified outcomes never contribute a pass.
 */
export function evaluateImpactPair(
  pair: ImpactArmPair,
  options: ImpactEvaluationOptions = {},
): ImpactEvaluation {
  const config = { ...DEFAULT_IMPACT_OPTIONS, ...options };
  const now = options.now ?? Date.now();
  const treated = pair.treated.filter((record) => record.arm !== 'control' && record.outcomeQuality !== null);
  const control = pair.control.filter((record) => record.arm === 'control' && record.outcomeQuality !== null);
  const treatedQuality = treated.map((record) => record.outcomeQuality as OutcomeQualityAssessment);
  const controlQuality = control.map((record) => record.outcomeQuality as OutcomeQualityAssessment);

  if (treated.length < config.minArmSamples || control.length < config.minArmSamples) {
    return {
      status: 'inconclusive',
      comparisonKey: pair.comparisonKey,
      metric: 'quality_channel_pass_rate',
      basis: 'none',
      treated: { samples: treated.length, passes: 0 },
      control: { samples: control.length, passes: 0 },
      lift: null,
      interval: null,
      tokenRatio: null,
      latencyRatio: null,
      costRatio: null,
      minArmSamples: config.minArmSamples,
      reason: `Insufficient matched samples: treated ${treated.length}/${config.minArmSamples}, control ${control.length}/${config.minArmSamples}.`,
      evaluatedAt: now,
    };
  }

  const basis = compareQualityBasis(treatedQuality, controlQuality);
  const treatedResources = resourcesOf(treated);
  const controlResources = resourcesOf(control);
  const tokenRatio = ratio(treatedResources.map((resource) => resource.totalTokens), controlResources.map((resource) => resource.totalTokens));
  const latencyRatio = ratio(treatedResources.map((resource) => resource.latencyMs), controlResources.map((resource) => resource.latencyMs));
  const costRatio = ratio(treatedResources.map((resource) => resource.costUsd), controlResources.map((resource) => resource.costUsd));

  if (basis.basis === 'none') {
    return {
      status: 'inconclusive',
      comparisonKey: pair.comparisonKey,
      metric: 'quality_channel_pass_rate',
      basis: 'none',
      treated: { samples: treated.length, passes: 0 },
      control: { samples: control.length, passes: 0 },
      lift: null,
      interval: null,
      tokenRatio,
      latencyRatio,
      costRatio,
      minArmSamples: config.minArmSamples,
      reason: 'No shared verified quality basis across both arms; unverified completion is not evidence.',
      evaluatedAt: now,
    };
  }

  if (basis.treatedValues.length < config.minArmSamples || basis.controlValues.length < config.minArmSamples) {
    return {
      status: 'inconclusive',
      comparisonKey: pair.comparisonKey,
      metric: 'quality_channel_pass_rate',
      basis: basis.basis,
      treated: { samples: basis.treatedValues.length, passes: basis.treatedValues.reduce((sum, value) => sum + value, 0) },
      control: { samples: basis.controlValues.length, passes: basis.controlValues.reduce((sum, value) => sum + value, 0) },
      lift: null,
      interval: null,
      tokenRatio,
      latencyRatio,
      costRatio,
      minArmSamples: config.minArmSamples,
      reason: `The shared ${basis.basis} channel has insufficient samples in one arm.`,
      evaluatedAt: now,
    };
  }

  const treatedPasses = basis.treatedValues.reduce((sum, value) => sum + value, 0);
  const controlPasses = basis.controlValues.reduce((sum, value) => sum + value, 0);
  const treatedTotal = basis.treatedValues.length;
  const controlTotal = basis.controlValues.length;
  const lift = Number((treatedPasses / treatedTotal - controlPasses / controlTotal).toFixed(4));
  const interval = differenceInterval(treatedPasses, treatedTotal, controlPasses, controlTotal);

  const overheadBlocked = tokenRatio !== null
    && tokenRatio > config.overheadRatioCeiling
    && lift < config.overheadLiftFloor;

  let status: ImpactEvaluation['status'] = 'inconclusive';
  let reason: string;
  if (overheadBlocked) {
    status = 'inconclusive';
    reason = `Quality lift ${lift} is below ${config.overheadLiftFloor} while tokens rose ${tokenRatio}×; overhead is not justified.`;
  } else if (lift <= config.regressionThreshold && interval[1] < 0) {
    status = 'regressed';
    reason = `Quality fell by ${Math.abs(lift)} and the 95% interval ${JSON.stringify(interval)} is entirely below zero.`;
  } else if (lift >= config.minimumLift && interval[0] > 0) {
    status = 'proven';
    reason = `Quality rose by ${lift} on the ${basis.basis} channel and the 95% interval ${JSON.stringify(interval)} clears zero.`;
  } else {
    status = 'inconclusive';
    reason = `Lift ${lift} with interval ${JSON.stringify(interval)} does not clear the effect threshold of ${config.minimumLift}.`;
  }

  return {
    status,
    comparisonKey: pair.comparisonKey,
    metric: 'quality_channel_pass_rate',
    basis: basis.basis,
    treated: { samples: treatedTotal, passes: treatedPasses },
    control: { samples: controlTotal, passes: controlPasses },
    lift,
    interval,
    tokenRatio,
    latencyRatio,
    costRatio,
    minArmSamples: config.minArmSamples,
    reason,
    evaluatedAt: now,
  };
}

/* ── Credit assignment ─────────────────────────────────────────────────── */

export type CreditMethod = 'matched_comparison' | 'sequence_matched' | 'association_only';

export interface CreditComponent {
  readonly id: string;
  readonly kind: 'apni_policy' | 'harness_entry' | 'skill' | 'procedure' | 'memory' | 'tool' | 'rlm_strategy' | 'delegation' | 'verification';
  readonly eligible: boolean;
  readonly consumed: boolean;
  /** Observed action sequence evidence, when a sequence could be checked. */
  readonly sequenceObserved?: boolean;
  readonly matchedLift?: number | null;
  readonly matchedInterval?: [number, number] | null;
  readonly matchedSamples?: number;
}

export interface CreditAssignment {
  readonly components: readonly {
    readonly id: string;
    readonly kind: CreditComponent['kind'];
    readonly consumed: boolean;
    readonly method: CreditMethod;
    readonly credit: number;
    readonly confidence: number;
    readonly note: string;
  }[];
  readonly note: string;
}

/**
 * Distribute credit without assuming every selected component contributed
 * equally. Only matched evidence grants full credit; a consumed component with
 * observed sequence evidence gets bounded credit; the rest is association only
 * and cannot justify raising confidence.
 */
export function assignCredit(
  components: readonly CreditComponent[],
  options: { readonly minMatchedSamples?: number } = {},
): CreditAssignment {
  const minMatchedSamples = options.minMatchedSamples ?? 3;
  const eligible = components.filter((component) => component.eligible);
  const peers = eligible.filter((component) => component.consumed).length;
  const sharedAssociation = peers > 0 ? Number((1 / peers).toFixed(3)) : 0;

  const rows = components.map((component) => {
    if (!component.eligible || !component.consumed) {
      return {
        id: component.id,
        kind: component.kind,
        consumed: component.consumed,
        method: 'association_only' as const,
        credit: 0,
        confidence: 0,
        note: component.eligible ? 'eligible but not consumed' : 'not eligible for this run',
      };
    }
    const matchedSamples = component.matchedSamples ?? 0;
    const interval = component.matchedInterval ?? null;
    if (
      typeof component.matchedLift === 'number'
      && interval !== null
      && matchedSamples >= minMatchedSamples
      && interval[0] > 0
      && component.matchedLift > 0
    ) {
      const strength = Math.min(1, component.matchedLift * 2) * Math.min(1, matchedSamples / (minMatchedSamples * 2));
      return {
        id: component.id,
        kind: component.kind,
        consumed: true,
        method: 'matched_comparison' as const,
        credit: Number(Math.max(0.1, strength).toFixed(3)),
        confidence: Number(Math.min(0.95, 0.5 + matchedSamples * 0.05).toFixed(3)),
        note: `matched comparison lift ${component.matchedLift} over ${matchedSamples} samples, interval ${JSON.stringify(interval)}`,
      };
    }
    if (component.sequenceObserved === true) {
      return {
        id: component.id,
        kind: component.kind,
        consumed: true,
        method: 'sequence_matched' as const,
        credit: 0.25,
        confidence: 0.35,
        note: 'the component\'s action sequence was observed in this run; no matched control comparison exists',
      };
    }
    return {
      id: component.id,
      kind: component.kind,
      consumed: true,
      method: 'association_only' as const,
      credit: Number(Math.min(0.15, sharedAssociation).toFixed(3)),
      confidence: 0.15,
      note: `co-occurred with ${peers} consumed component(s); association alone does not establish contribution`,
    };
  });

  const proven = rows.filter((row) => row.method === 'matched_comparison').length;
  return {
    components: rows,
    note: proven > 0
      ? `${proven} component(s) have matched comparison evidence; the rest carry association-only credit.`
      : 'No component has matched comparison evidence; do not treat association as contribution.',
  };
}
