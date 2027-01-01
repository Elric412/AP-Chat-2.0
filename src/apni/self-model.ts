/**
 * Agent self-model: empirical competence, not capability copy.
 *
 * What a provider says a model can do is a claim. This module records what
 * actually happened — verified success, failure, cost, latency, verification
 * quality — and reports it with a sample size and an interval. Small samples
 * stay visibly unknown instead of turning into a precise-looking score.
 *
 * Estimates are hierarchical: a (component, task, project) cell shrinks toward
 * the component's own cross-project prior. That is how a single lucky run in
 * one project does not outrank a component with hundreds of representative
 * observations, and how a brand-new capability still gets a usable starting
 * point.
 */

import type {
  ApniTaskType,
  CompetenceComponentKind,
  CompetenceConditions,
  CompetenceEstimate,
  CompetenceRecord,
  ReliabilityBand,
  VerificationQuality,
} from './types';
import { contentId, round, wilsonLower, wilsonUpper } from './util';

export const EVALUATION_VERSION = 'apni-competence/1';

/** Shrinkage strength: this many observations are needed to half-trust the cell. */
const PRIOR_WEIGHT = 4;

export function competenceKey(
  ownerId: string,
  kind: CompetenceComponentKind,
  componentId: string,
  conditions: CompetenceConditions,
): string {
  return contentId(
    'competence',
    ownerId,
    kind,
    componentId,
    conditions.taskType,
    conditions.projectId ?? '-',
    conditions.environment ?? '-',
    conditions.modelId ?? '-',
  );
}

export interface OutcomeObservation {
  readonly at: number;
  readonly completed: boolean;
  readonly verified: boolean;
  readonly verificationMethod: string;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly evidenceId: string;
  /** Was the run judged correct after review? null = not checked. */
  readonly correctness: boolean | null;
}

export function newCompetenceRecord(
  ownerId: string,
  kind: CompetenceComponentKind,
  componentId: string,
  componentVersion: string | null,
  conditions: CompetenceConditions,
  observation: OutcomeObservation,
): CompetenceRecord {
  return {
    id: competenceKey(ownerId, kind, componentId, conditions),
    ownerId,
    componentKind: kind,
    componentId,
    componentVersion,
    conditions,
    observations: 1,
    verifiedSuccesses: observation.verified && observation.completed ? 1 : 0,
    failures: observation.correctness === false || !observation.completed ? 1 : 0,
    unverifiedRuns: observation.verified ? 0 : 1,
    totalCostUsd: observation.costUsd,
    totalLatencyMs: observation.latencyMs,
    verification: {
      checked: observation.verificationMethod === 'none' ? 0 : 1,
      falseAcceptances: observation.correctness === false && observation.verified ? 1 : 0,
      falseRejections: 0,
    },
    evidenceIds: [observation.evidenceId],
    evaluationVersion: EVALUATION_VERSION,
    updatedAt: observation.at,
  };
}

export function recordCompetenceOutcome(
  existing: CompetenceRecord | null,
  ownerId: string,
  kind: CompetenceComponentKind,
  componentId: string,
  componentVersion: string | null,
  conditions: CompetenceConditions,
  observation: OutcomeObservation,
): CompetenceRecord {
  if (existing === null) {
    return newCompetenceRecord(ownerId, kind, componentId, componentVersion, conditions, observation);
  }
  const success = observation.verified && observation.completed;
  const failed = observation.correctness === false || !observation.completed;
  const checked = observation.verificationMethod !== 'none';
  return {
    ...existing,
    componentVersion: componentVersion ?? existing.componentVersion,
    observations: existing.observations + 1,
    verifiedSuccesses: existing.verifiedSuccesses + (success ? 1 : 0),
    failures: existing.failures + (failed ? 1 : 0),
    unverifiedRuns: existing.unverifiedRuns + (observation.verified ? 0 : 1),
    totalCostUsd: round(existing.totalCostUsd + observation.costUsd, 6),
    totalLatencyMs: existing.totalLatencyMs + observation.latencyMs,
    verification: {
      checked: existing.verification.checked + (checked ? 1 : 0),
      falseAcceptances: existing.verification.falseAcceptances + (checked && observation.verified && observation.correctness === false ? 1 : 0),
      falseRejections: existing.verification.falseRejections + (checked && !observation.verified && observation.correctness === true ? 1 : 0),
    },
    evidenceIds: [...existing.evidenceIds, observation.evidenceId].slice(-50),
    updatedAt: observation.at,
  };
}

function band(samples: number, lower: number, upper: number, activationSamples: number): ReliabilityBand {
  if (samples < 3) return 'unknown';
  if (lower < 0.35) return 'low';
  if (samples < activationSamples || upper - lower > 0.4) return 'emerging';
  return 'established';
}

export interface EstimateOptions {
  readonly activationSamples: number;
  /** Cross-project prior for this component. Defaults to a neutral 0.5. */
  readonly prior?: number;
  readonly priorSamples?: number;
}

/**
 * Estimate a cell with a Beta-binomial posterior shrunk toward its prior.
 *
 * The interval is a Wilson interval on the shrunk pseudo-counts. It is an
 * approximation of a Beta credible interval, documented here so no caller
 * treats it as exact.
 */
export function estimateCompetence(record: CompetenceRecord, options: EstimateOptions): CompetenceEstimate {
  const prior = options.prior ?? 0.5;
  const priorSamples = options.priorSamples ?? PRIOR_WEIGHT;
  const successes = record.verifiedSuccesses + prior * priorSamples;
  const total = record.observations + priorSamples;
  const shrunken = total <= 0 ? prior : successes / total;
  const lower = wilsonLower(successes, total);
  const upper = wilsonUpper(successes, total);
  const checked = record.verification.checked;
  return {
    componentKind: record.componentKind,
    componentId: record.componentId,
    conditions: record.conditions,
    samples: record.observations,
    point: round(record.observations === 0 ? prior : record.verifiedSuccesses / record.observations),
    lower: round(lower),
    upper: round(upper),
    band: band(record.observations, lower, upper, options.activationSamples),
    shrunken: round(shrunken),
    prior: round(prior),
    costUsdPerRun: record.observations === 0 ? null : round(record.totalCostUsd / record.observations, 6),
    latencyMsPerRun: record.observations === 0 ? null : Math.round(record.totalLatencyMs / record.observations),
    verificationChecked: checked,
    note: record.observations === 0
      ? 'No observations. Competence is unknown, not average.'
      : `${record.verifiedSuccesses}/${record.observations} verified successes; shrunk toward prior ${round(prior)} with ${priorSamples} pseudo-observations.`,
  };
}

/** The component-level prior: its pooled record across all conditions. */
export function componentPrior(
  records: readonly CompetenceRecord[],
  kind: CompetenceComponentKind,
  componentId: string,
): { rate: number; samples: number } {
  const matching = records.filter((record) => record.componentKind === kind && record.componentId === componentId);
  const successes = matching.reduce((total, record) => total + record.verifiedSuccesses, 0);
  const samples = matching.reduce((total, record) => total + record.observations, 0);
  return { rate: samples === 0 ? 0.5 : successes / samples, samples };
}

export interface CompetenceQuery {
  readonly kind: CompetenceComponentKind;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly modelId?: string | null;
}

/**
 * Rank candidate components for a task using the lower confidence bound, then
 * cost and latency as tie-breaks. Components with no history keep their prior
 * and are labelled, so the caller can choose to explore them explicitly.
 */
export interface RankedComponent {
  readonly componentId: string;
  readonly estimate: CompetenceEstimate;
  readonly score: number;
  readonly reason: string;
}

function mergeCompetenceCells(cells: readonly CompetenceRecord[]): CompetenceRecord {
  const first = cells[0];
  if (cells.length === 1) return first;
  const totalCost = cells.reduce((sum, cell) => sum + cell.totalCostUsd, 0);
  const totalLatency = cells.reduce((sum, cell) => sum + cell.totalLatencyMs, 0);
  const updatedAt = cells.reduce((max, cell) => Math.max(max, cell.updatedAt), first.updatedAt);
  return {
    ...first,
    observations: cells.reduce((sum, cell) => sum + cell.observations, 0),
    verifiedSuccesses: cells.reduce((sum, cell) => sum + cell.verifiedSuccesses, 0),
    failures: cells.reduce((sum, cell) => sum + cell.failures, 0),
    unverifiedRuns: cells.reduce((sum, cell) => sum + cell.unverifiedRuns, 0),
    totalCostUsd: round(totalCost, 6),
    totalLatencyMs: totalLatency,
    verification: {
      checked: cells.reduce((sum, cell) => sum + cell.verification.checked, 0),
      falseAcceptances: cells.reduce((sum, cell) => sum + cell.verification.falseAcceptances, 0),
      falseRejections: cells.reduce((sum, cell) => sum + cell.verification.falseRejections, 0),
    },
    evidenceIds: [...new Set(cells.flatMap((cell) => cell.evidenceIds))].slice(-50),
    updatedAt,
  };
}

export function rankComponents(
  records: readonly CompetenceRecord[],
  query: CompetenceQuery,
  candidates: readonly string[],
  options: EstimateOptions & {
    readonly costWeight?: number;
    readonly latencyWeight?: number;
    readonly now?: number;
    readonly halfLifeDays?: number;
  },
): RankedComponent[] {
  const costWeight = options.costWeight ?? 0.1;
  const latencyWeight = options.latencyWeight ?? 0.05;
  const halfLifeDays = options.halfLifeDays ?? 90;
  const ranked: RankedComponent[] = [];
  for (const componentId of candidates) {
    const prior = componentPrior(records, query.kind, componentId);
    const matching = records.filter((record) => record.componentKind === query.kind
      && record.componentId === componentId
      && record.conditions.taskType === query.taskType
      && record.conditions.projectId === query.projectId);
    const exactModel = query.modelId
      ? matching.filter((record) => record.conditions.modelId === query.modelId)
      : [];
    const pooled = exactModel.length > 0
      ? mergeCompetenceCells(exactModel)
      : matching.length > 0
        ? mergeCompetenceCells(matching)
        : null;
    const estimate = pooled
      ? estimateCompetence(pooled, { activationSamples: options.activationSamples, prior: prior.rate, priorSamples: Math.max(1, Math.min(20, prior.samples)) })
      : emptyEstimate(query, componentId, prior.rate);
    const costPenalty = (estimate.costUsdPerRun ?? 0) * costWeight;
    const latencyPenalty = ((estimate.latencyMsPerRun ?? 0) / 60_000) * latencyWeight;
    const reliability = pooled ? verificationReliability(pooled.verification) : null;
    const falseAcceptancePenalty = reliability && reliability.band === 'low' && reliability.falseAcceptanceRate !== null
      ? reliability.falseAcceptanceRate * 0.25
      : 0;
    const freshness = pooled && options.now !== undefined
      ? 0.5 ** (Math.max(0, options.now - pooled.updatedAt) / (halfLifeDays * 86_400_000))
      : 1;
    const baseLower = estimate.lower * (0.75 + 0.25 * freshness);
    ranked.push({
      componentId,
      estimate,
      score: round(baseLower - costPenalty - latencyPenalty - falseAcceptancePenalty),
      reason: pooled
        ? `${estimate.band} reliability from ${estimate.samples} observations across ${exactModel.length > 0 ? exactModel.length : matching.length} cell(s) (lower bound ${estimate.lower}${falseAcceptancePenalty > 0 ? ', false-acceptance penalty applied' : ''})`
        : `no history for this task/project; using component prior ${round(prior.rate)} from ${prior.samples} pooled observations`,
    });
  }
  return ranked.sort((a, b) => b.score - a.score || a.componentId.localeCompare(b.componentId));
}

function emptyEstimate(query: CompetenceQuery, componentId: string, prior: number): CompetenceEstimate {
  return {
    componentKind: query.kind,
    componentId,
    conditions: { taskType: query.taskType, projectId: query.projectId, environment: null, modelId: query.modelId ?? null },
    samples: 0,
    point: round(prior),
    lower: round(wilsonLower(prior * PRIOR_WEIGHT, PRIOR_WEIGHT)),
    upper: round(wilsonUpper(prior * PRIOR_WEIGHT, PRIOR_WEIGHT)),
    band: 'unknown',
    shrunken: round(prior),
    prior: round(prior),
    costUsdPerRun: null,
    latencyMsPerRun: null,
    verificationChecked: 0,
    note: 'No observations for this cell. The estimate is the component prior and is labelled unknown.',
  };
}

export interface VerificationReliability {
  readonly checked: number;
  readonly falseAcceptanceRate: number | null;
  readonly falseRejectionRate: number | null;
  readonly band: ReliabilityBand;
  readonly note: string;
}

/** Verification is itself a component: a verifier that misses failures is not trusted. */
export function verificationReliability(quality: VerificationQuality): VerificationReliability {
  if (quality.checked === 0) {
    return {
      checked: 0,
      falseAcceptanceRate: null,
      falseRejectionRate: null,
      band: 'unknown',
      note: 'Verification never ran on this component, so its own reliability is unknown.',
    };
  }
  const falseAcceptanceRate = quality.falseAcceptances / quality.checked;
  const falseRejectionRate = quality.falseRejections / quality.checked;
  const band: ReliabilityBand = quality.checked < 5
    ? 'unknown'
    : falseAcceptanceRate > 0.2
      ? 'low'
      : quality.checked < 20
        ? 'emerging'
        : 'established';
  return {
    checked: quality.checked,
    falseAcceptanceRate: round(falseAcceptanceRate),
    falseRejectionRate: round(falseRejectionRate),
    band,
    note: `${quality.falseAcceptances} false acceptance(s) and ${quality.falseRejections} false rejection(s) across ${quality.checked} checked run(s).`,
  };
}

/** Aggregate records for the Control Center without inventing a global score. */
export interface ComponentSummary {
  readonly kind: CompetenceComponentKind;
  readonly componentId: string;
  readonly cells: number;
  readonly observations: number;
  readonly verified: number;
  readonly failures: number;
  readonly tasks: readonly ApniTaskType[];
  readonly strongestTask: ApniTaskType | null;
  readonly weakestTask: ApniTaskType | null;
  readonly costUsdPerRun: number | null;
  readonly note: string;
}

export function summariseComponent(records: readonly CompetenceRecord[], kind: CompetenceComponentKind, componentId: string): ComponentSummary {
  const cells = records.filter((record) => record.componentKind === kind && record.componentId === componentId);
  const observations = cells.reduce((total, record) => total + record.observations, 0);
  const verified = cells.reduce((total, record) => total + record.verifiedSuccesses, 0);
  const failures = cells.reduce((total, record) => total + record.failures, 0);
  const relevant = cells.filter((record) => record.observations >= 3);
  const sorted = [...relevant].sort((a, b) => (b.verifiedSuccesses / b.observations) - (a.verifiedSuccesses / a.observations));
  const cost = cells.reduce((total, record) => total + record.totalCostUsd, 0);
  return {
    kind,
    componentId,
    cells: cells.length,
    observations,
    verified,
    failures,
    tasks: [...new Set(cells.map((record) => record.conditions.taskType))],
    strongestTask: sorted[0]?.conditions.taskType ?? null,
    weakestTask: sorted.at(-1)?.conditions.taskType ?? null,
    costUsdPerRun: observations === 0 ? null : round(cost / observations, 6),
    note: observations < 3
      ? 'Too few observations to compare conditions; no ranking is shown.'
      : 'Conditional: each task cell has its own sample count. This is not a global leaderboard.',
  };
}
