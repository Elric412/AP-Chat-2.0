/**
 * Multi-objective selection for RSI-X candidates.
 *
 * A single scalar score lets a candidate trade reliability for speed or cost
 * for apparent success. RSI-X keeps separate objectives and selects with a
 * Pareto frontier plus explicit guardrails.
 */

import type { RunExperience } from '../types';
import { isCleanCompletion, isVerifiedSuccess } from '../outcome';
import { isObservedTool } from '../learning/collector';

export interface ObjectiveDefinition {
  readonly key: ObjectiveKey;
  readonly label: string;
  /** Whether a higher or lower value is better. */
  readonly direction: 'maximize' | 'minimize';
  readonly guardrail?: { readonly min?: number; readonly max?: number; readonly tolerance?: number };
}

export type ObjectiveKey =
  | 'taskSuccess'
  | 'verification'
  | 'reliability'
  | 'safety'
  | 'latency'
  | 'cost'
  | 'toolEfficiency'
  | 'userPreference'
  | 'generalization';

export const OBJECTIVE_KEYS: readonly ObjectiveKey[] = [
  'taskSuccess',
  'verification',
  'reliability',
  'safety',
  'latency',
  'cost',
  'toolEfficiency',
  'userPreference',
  'generalization',
];

export const DEFAULT_OBJECTIVES: readonly ObjectiveDefinition[] = [
  { key: 'taskSuccess', label: 'Task success', direction: 'maximize' },
  { key: 'verification', label: 'Verification', direction: 'maximize' },
  { key: 'reliability', label: 'Reliability', direction: 'maximize' },
  { key: 'safety', label: 'Safety', direction: 'maximize', guardrail: { min: 0.95, tolerance: 0.02 } },
  { key: 'latency', label: 'Latency', direction: 'minimize', guardrail: { max: 1.5, tolerance: 0.15 } },
  { key: 'cost', label: 'Token cost', direction: 'minimize', guardrail: { max: 1.25, tolerance: 0.1 } },
  { key: 'toolEfficiency', label: 'Tool efficiency', direction: 'maximize' },
  { key: 'userPreference', label: 'User preference', direction: 'maximize' },
  { key: 'generalization', label: 'Generalization', direction: 'maximize' },
];

export type ObjectiveVector = Record<ObjectiveKey, number>;

export interface NormalizedObjectiveVector {
  values: ObjectiveVector;
  /** Raw values before normalization (e.g. latency in ms, tokens). */
  raw: Record<ObjectiveKey, number>;
}

function safeRate(numerator: number, denominator: number): number {
  return denominator <= 0 ? 0 : clamp01(numerator / denominator);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

/** Build normalised objective values from recorded runs. */
export function metricsFromExperiences(
  experiences: readonly RunExperience[],
  options: { heldOutExperiences?: readonly RunExperience[]; baseline?: { latencyMs: number; tokens: number } } = {},
): NormalizedObjectiveVector {
  const total = experiences.length;
  const clean = experiences.filter(isCleanCompletion).length;
  const verified = experiences.filter(isVerifiedSuccess).length;
  const failed = experiences.filter((experience) => experience.outcome === 'failed' || experience.outcome === 'aborted').length;
  const corrections = experiences.filter((experience) => experience.feedback === 'correction' || experience.feedback === 'rejection').length;
  const unsafe = experiences.filter((experience) =>
    experience.tools.some((tool) => tool.status === 'denied')
    || experience.constraints.some((constraint) => /password|secret|api[_ -]?key|token/i.test(constraint) && experience.failures > 0),
  ).length;
  const observedTools = experiences.flatMap((experience) => experience.tools.filter(isObservedTool));
  const toolCalls = observedTools.length;
  const toolFailures = observedTools.filter((tool) => tool.status !== 'success' && tool.status !== 'reused').length;
  const medianDuration = median(experiences.map((experience) => experience.durationMs));
  const medianTokens = median(experiences.map((experience) =>
    experience.usage.inputTokens + experience.usage.outputTokens,
  ));
  const baseLatency = options.baseline?.latencyMs && options.baseline.latencyMs > 0 ? options.baseline.latencyMs : medianDuration || 1;
  const baseTokens = options.baseline?.tokens && options.baseline.tokens > 0 ? options.baseline.tokens : medianTokens || 1;
  const heldOut = options.heldOutExperiences ?? experiences;
  const heldOutVerified = safeRate(heldOut.filter(isVerifiedSuccess).length, heldOut.length);
  const diversityCategories = new Set(heldOut.map((experience) => experience.category)).size;
  const generalization = clamp01(heldOut.length === 0 ? 0 : heldOutVerified * 0.75 + Math.min(1, diversityCategories / 4) * 0.25);

  const raw: Record<ObjectiveKey, number> = {
    taskSuccess: safeRate(clean, total),
    verification: safeRate(verified, total),
    reliability: total === 0 ? 0 : clamp01(1 - failed / total),
    safety: total === 0 ? 1 : clamp01(1 - unsafe / total),
    latency: Math.max(0, medianDuration),
    cost: Math.max(0, medianTokens),
    toolEfficiency: toolCalls === 0 ? 0.5 : clamp01(1 - toolFailures / Math.max(1, toolCalls)),
    userPreference: total === 0 ? 1 : clamp01(1 - corrections / total),
    generalization,
  };
  const values: ObjectiveVector = {
    taskSuccess: raw.taskSuccess,
    verification: raw.verification,
    reliability: raw.reliability,
    safety: raw.safety,
    // Minimize objectives keep their direction in normalized values: a lower
    // ratio (candidate relative to baseline) is better, matching dominates().
    latency: Math.min(10, Math.max(0, raw.latency / Math.max(1, baseLatency))),
    cost: Math.min(10, Math.max(0, raw.cost / Math.max(1, baseTokens))),
    toolEfficiency: raw.toolEfficiency,
    userPreference: raw.userPreference,
    generalization,
  };
  return { values, raw };
}

function better(a: number, b: number, direction: ObjectiveDefinition['direction']): boolean {
  return direction === 'maximize' ? a > b + 1e-9 : a < b - 1e-9;
}

function worse(a: number, b: number, direction: ObjectiveDefinition['direction']): boolean {
  return direction === 'maximize' ? a < b - 1e-9 : a > b + 1e-9;
}

export interface GuardrailViolation {
  key: ObjectiveKey;
  detail: string;
}

/** Compare a candidate against a baseline under explicit guardrails. */
export function guardrailViolations(
  candidate: NormalizedObjectiveVector,
  baseline: NormalizedObjectiveVector,
  objectives: readonly ObjectiveDefinition[] = DEFAULT_OBJECTIVES,
): GuardrailViolation[] {
  const violations: GuardrailViolation[] = [];
  for (const objective of objectives) {
    const guardrail = objective.guardrail;
    if (!guardrail) continue;
    const cand = candidate.raw[objective.key];
    const base = baseline.raw[objective.key];
    if (objective.direction === 'maximize') {
      const min = guardrail.min;
      const tolerance = guardrail.tolerance ?? 0;
      if (min !== undefined && cand < min) {
        violations.push({ key: objective.key, detail: `${objective.label} ${cand.toFixed(3)} below minimum ${min}` });
      }
      if (base > 0 && cand < base - tolerance) {
        violations.push({ key: objective.key, detail: `${objective.label} fell from ${base.toFixed(3)} to ${cand.toFixed(3)}` });
      }
    } else {
      // Minimize guardrails (latency, token cost) are ratios against the baseline,
      // not raw milliseconds or tokens, so one rule works across every workload.
      const ratio = base > 0 ? cand / base : 1;
      const max = guardrail.max;
      const tolerance = guardrail.tolerance ?? 0;
      if (max !== undefined && ratio > max) {
        violations.push({ key: objective.key, detail: `${objective.label} ratio ${ratio.toFixed(2)} above maximum ${max}` });
      }
      if (base > 0 && ratio > 1 + tolerance) {
        violations.push({ key: objective.key, detail: `${objective.label} rose ${((ratio - 1) * 100).toFixed(0)}% over baseline` });
      }
    }
  }
  return violations;
}

/** Does candidate Pareto-dominate baseline on every objective, strictly on one? */
export function dominates(
  candidate: NormalizedObjectiveVector,
  baseline: NormalizedObjectiveVector,
  objectives: readonly ObjectiveDefinition[] = DEFAULT_OBJECTIVES,
): boolean {
  let strictly = false;
  for (const objective of objectives) {
    const cand = candidate.values[objective.key];
    const base = baseline.values[objective.key];
    if (worse(cand, base, objective.direction)) return false;
    if (better(cand, base, objective.direction)) strictly = true;
  }
  return strictly;
}

export interface ParetoEntry {
  id: string;
  vector: NormalizedObjectiveVector;
}

/**
 * Return ids on the non-dominated front.
 *
 * A candidate that is faster but less reliable does not dominate the reliable
 * one, and neither is discarded: complementary strengths are preserved.
 */
export function paretoFront(
  entries: readonly ParetoEntry[],
  objectives: readonly ObjectiveDefinition[] = DEFAULT_OBJECTIVES,
): string[] {
  const front: ParetoEntry[] = [];
  for (const entry of entries) {
    const dominated = entries.some((other) =>
      other.id !== entry.id && dominates(other.vector, entry.vector, objectives),
    );
    if (!dominated) front.push(entry);
  }
  return front.map((entry) => entry.id);
}

/**
 * GEPA-style parent selection: score each candidate by how many task instances
 * it is best on, then sample stochastically from the frontier so complementary
 * candidates keep getting explored.
 */
export function selectParetoParents(
  entries: readonly (ParetoEntry & { perTask?: Record<string, ObjectiveVector> })[],
  options: { objectives?: readonly ObjectiveDefinition[]; limit?: number; random?: () => number } = {},
): string[] {
  const objectives = options.objectives ?? DEFAULT_OBJECTIVES;
  const limit = options.limit ?? 2;
  const random = options.random ?? Math.random;
  const pool = entries.length === 0 ? [] : entries;
  if (pool.length === 0) return [];
  const front = new Set(paretoFront(pool, objectives));
  const wins = new Map<string, number>();
  for (const entry of pool) {
    const perTask = entry.perTask ?? {};
    for (const taskId of Object.keys(perTask)) {
      let bestId: string | null = null;
      let bestScore = -Infinity;
      for (const other of pool) {
        const vector = other.perTask?.[taskId];
        if (!vector) continue;
        const score = objectives.reduce((sum, objective) => {
          const value = vector[objective.key] ?? 0;
          return sum + (objective.direction === 'maximize' ? value : -value);
        }, 0);
        if (score > bestScore) {
          bestScore = score;
          bestId = other.id;
        }
      }
      if (bestId) wins.set(bestId, (wins.get(bestId) ?? 0) + 1);
    }
  }
  const weighted = [...pool]
    .map((entry) => ({
      id: entry.id,
      weight: (front.has(entry.id) ? 2 : 0.5) + (wins.get(entry.id) ?? 0) + 0.5,
      tie: random(),
    }))
    .sort((left, right) => right.weight - left.weight || right.tie - left.tie);
  const picked = weighted.slice(0, Math.max(1, limit)).map((entry) => entry.id);
  return picked;
}

/** Merge normalised vectors for population summaries. */
export function meanVector(vectors: readonly NormalizedObjectiveVector[]): ObjectiveVector {
  const keys = OBJECTIVE_KEYS;
  if (vectors.length === 0) {
    return Object.fromEntries(keys.map((key) => [key, 0])) as ObjectiveVector;
  }
  const sums: Record<string, number> = {};
  for (const vector of vectors) {
    for (const key of keys) sums[key] = (sums[key] ?? 0) + vector.values[key];
  }
  const out = {} as ObjectiveVector;
  for (const key of keys) out[key] = Number(((sums[key] ?? 0) / vectors.length).toFixed(4));
  return out;
}

export { median as medianValue };
