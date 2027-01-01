/**
 * Model observations — the measured half of a Model Passport.
 *
 * A `ModelObservation` is one real provider invocation, reduced to the minimum
 * needed for reliable aggregation. There is deliberately no field for a prompt,
 * a completion, a conversation id, a credential or a raw provider body: the only
 * way to leak one through this layer is to add a field for it, which the tests
 * and the reviewers can see.
 *
 * Scope: every observation belongs to one user. Observed provider reliability is
 * both privacy-sensitive and credential-specific, so it is never pooled across
 * users (see `src/models/observation-store.ts`).
 *
 * Statistics are intentionally conservative:
 * - success is reported with a Wilson lower bound, so three lucky calls cannot
 *   present as 100% reliability;
 * - a single latency sample is not a median, it is a sample;
 * - confidence grows with `n` but never reaches 1, and a model with no samples
 *   reports `insufficient` rather than a default score.
 */

import type { ModelPricing, ProviderId } from '../types/models';

export type ModelTaskCategory =
  | 'conversation'
  | 'reasoning'
  | 'coding'
  | 'long_context'
  | 'structured_output'
  | 'tool_agent'
  | 'research'
  | 'vision'
  | 'unknown';

export const MODEL_TASK_CATEGORIES: readonly ModelTaskCategory[] = [
  'conversation',
  'reasoning',
  'coding',
  'long_context',
  'structured_output',
  'tool_agent',
  'research',
  'vision',
  'unknown',
];

export type ModelOperation = 'chat' | 'agent_turn' | 'research' | 'swarm' | 'comparison' | 'synthesis';

export type ModelInvocationStatus = 'ok' | 'error' | 'rate_limited' | 'timeout' | 'aborted' | 'unknown';

export interface ModelObservation {
  id: string;
  userId: string;
  providerId: ProviderId;
  /** Canonical registry id when known, else the id the caller passed. */
  modelId: string;
  /** What the provider was actually sent. */
  wireModelId: string;
  /** Provider × wire id × endpoint scope: what the measurement is about. */
  routeKey: string;
  taskCategory: ModelTaskCategory;
  operation: ModelOperation;
  status: ModelInvocationStatus;
  errorCategory: string | null;
  startedAt: number;
  endedAt: number;
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
  estimatedCostUsd: number;
  httpStatus: number | null;
  routeDecisionId: string | null;
  invocationId: string;
  /** Deterministic outcome signals, when the caller could observe one. */
  toolCallOk: boolean | null;
  structuredOutputValid: boolean | null;
  verificationPassed: boolean | null;
}

/**
 * The unit observed data is keyed by.
 *
 * The same weights served by two providers have different latency, limits and
 * pricing; collapsing them into one record would make every routing decision
 * slightly wrong. An API key is never part of the key — the credential scope is
 * a hash managed by the provider governor.
 */
export function routeKeyFor(providerId: ProviderId | string, wireModelId: string, scope = 'default'): string {
  return `${providerId}::${wireModelId}::${scope}`;
}

// ─── Cost ─────────────────────────────────────────────────────────────────

export interface ObservationUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
}

/**
 * Estimate what an invocation cost from registry pricing.
 *
 * An estimate is labelled as one everywhere it surfaces: providers do not
 * guarantee that registry pricing matches an invoice, and presenting an estimate
 * as a provider-reported fact is the kind of fake precision this feature exists
 * to avoid.
 */
export function estimateInvocationCostUsd(pricing: ModelPricing | null, usage: ObservationUsage): number {
  if (!pricing) return 0;
  const perMillion = (count: number, rate: number | undefined) =>
    rate === undefined || rate <= 0 ? 0 : (count / 1_000_000) * rate;
  const input = Math.max(0, usage.inputTokens);
  const cached = Math.min(Math.max(0, usage.cachedTokens), input);
  // Cached input is billed separately when the model declares a cached rate;
  // charging it at the full input rate would overstate the cost of a cached run.
  const billableInput = input - cached;
  return (
    perMillion(billableInput, pricing.inputPerMillionTokens)
    + perMillion(cached, pricing.cachedInputPerMillionTokens ?? pricing.inputPerMillionTokens)
    + perMillion(Math.max(0, usage.outputTokens), pricing.outputPerMillionTokens)
    + perMillion(Math.max(0, usage.thinkingTokens), pricing.thinkingPerMillionTokens ?? pricing.outputPerMillionTokens)
  );
}

// ─── Statistics ───────────────────────────────────────────────────────────

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(((sorted.length - 1) * p))));
  return sorted[index];
}

/**
 * Lower bound of the Wilson score interval for a binomial proportion.
 *
 * Used instead of the raw success rate because routing on `3/3 = 100%` is how a
 * brand-new model wins every decision for a week and then fails a real job.
 */
export function wilsonLowerBound(successes: number, total: number, z = 1.96): number {
  if (total <= 0) return 0;
  const phat = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = phat + (z * z) / (2 * total);
  const margin = z * Math.sqrt((phat * (1 - phat)) / total + (z * z) / (4 * total * total));
  return Math.max(0, Math.min(1, (centre - margin) / denominator));
}

/**
 * How much a sample set should be trusted, in [0, 1).
 *
 * A shrinkage factor, not a confidence interval: `n = 0 → 0`, `n = 10 → 0.5`,
 * `n = 30 → 0.75`. It exists so a router can require evidence rather than
 * pretend a single call is knowledge.
 */
export function confidenceFromSamples(sampleCount: number): number {
  if (sampleCount <= 0) return 0;
  return sampleCount / (sampleCount + 10);
}

export const DEFAULT_STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

export function isObservationStale(
  lastObservedAt: number | null,
  now: number,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
): boolean {
  if (lastObservedAt === null) return false;
  return now - lastObservedAt > staleAfterMs;
}

// ─── Aggregates ───────────────────────────────────────────────────────────

export type EvidenceLevel = 'none' | 'insufficient' | 'thin' | 'moderate' | 'strong';

export interface ObservedPerformance {
  /** Number of invocations that produced a measurable outcome. */
  invocations: number;
  successes: number;
  failures: number;
  rateLimited: number;
  timeouts: number;
  aborted: number;
  /** Raw rate. Reported next to the bound, never on its own. */
  successRate: number;
  /** Conservative rate used for ranking. */
  successRateLowerBound: number;
  medianLatencyMs: number | null;
  p95LatencyMs: number | null;
  medianTtftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
  estimatedCostUsd: number;
  medianCostUsd: number | null;
  /** Null when no observation carried the signal — absence is not a failure. */
  toolCallSuccessRate: number | null;
  structuredOutputValidRate: number | null;
  taskVerificationSuccessRate: number | null;
  lastObservedAt: number | null;
  confidence: number;
  evidence: EvidenceLevel;
  stale: boolean;
}

export const EMPTY_OBSERVED_PERFORMANCE: ObservedPerformance = {
  invocations: 0,
  successes: 0,
  failures: 0,
  rateLimited: 0,
  timeouts: 0,
  aborted: 0,
  successRate: 0,
  successRateLowerBound: 0,
  medianLatencyMs: null,
  p95LatencyMs: null,
  medianTtftMs: null,
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  cachedTokens: 0,
  estimatedCostUsd: 0,
  medianCostUsd: null,
  toolCallSuccessRate: null,
  structuredOutputValidRate: null,
  taskVerificationSuccessRate: null,
  lastObservedAt: null,
  confidence: 0,
  evidence: 'none',
  stale: false,
};

/** Evidence tiers. A router must not treat `none` as a mediocre score. */
export function evidenceLevelFor(sampleCount: number): EvidenceLevel {
  if (sampleCount <= 0) return 'none';
  if (sampleCount < 5) return 'insufficient';
  if (sampleCount < 15) return 'thin';
  if (sampleCount < 40) return 'moderate';
  return 'strong';
}

/** Rate over the observations that actually carried the signal. */
function rateOf(rows: readonly ModelObservation[], pick: (row: ModelObservation) => boolean | null): number | null {
  const judged = rows.filter((row) => pick(row) !== null);
  if (judged.length === 0) return null;
  return judged.filter((row) => pick(row) === true).length / judged.length;
}

export function summarizeObservations(
  rows: readonly ModelObservation[],
  options: { now?: number; staleAfterMs?: number } = {},
): ObservedPerformance {
  if (rows.length === 0) return { ...EMPTY_OBSERVED_PERFORMANCE };
  const now = options.now ?? Date.now();
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;

  let successes = 0;
  let failures = 0;
  let rateLimited = 0;
  let timeouts = 0;
  let aborted = 0;
  const latencies: number[] = [];
  const ttfts: number[] = [];
  const costs: number[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let cachedTokens = 0;
  let estimatedCostUsd = 0;
  let lastObservedAt = 0;

  for (const row of rows) {
    if (row.status === 'ok') successes += 1;
    else if (row.status === 'rate_limited') { rateLimited += 1; failures += 1; }
    else if (row.status === 'timeout') { timeouts += 1; failures += 1; }
    else if (row.status === 'aborted') { aborted += 1; }
    else { failures += 1; }

    // An aborted call says nothing about latency; including it would make any
    // model look fast whenever the user cancelled.
    if (row.status !== 'aborted' && Number.isFinite(row.latencyMs) && row.latencyMs >= 0) {
      latencies.push(row.latencyMs);
    }
    if (row.ttftMs !== null && Number.isFinite(row.ttftMs)) ttfts.push(row.ttftMs);
    if (Number.isFinite(row.estimatedCostUsd) && row.estimatedCostUsd > 0) costs.push(row.estimatedCostUsd);

    inputTokens += row.inputTokens;
    outputTokens += row.outputTokens;
    thinkingTokens += row.thinkingTokens;
    cachedTokens += row.cachedTokens;
    estimatedCostUsd += row.estimatedCostUsd;
    lastObservedAt = Math.max(lastObservedAt, row.endedAt);
  }

  const judged = successes + failures;
  return {
    invocations: rows.length,
    successes,
    failures,
    rateLimited,
    timeouts,
    aborted,
    successRate: judged > 0 ? successes / judged : 0,
    successRateLowerBound: wilsonLowerBound(successes, judged),
    medianLatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    medianTtftMs: percentile(ttfts, 0.5),
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedTokens,
    estimatedCostUsd,
    medianCostUsd: percentile(costs, 0.5),
    toolCallSuccessRate: rateOf(rows, (row) => row.toolCallOk),
    structuredOutputValidRate: rateOf(rows, (row) => row.structuredOutputValid),
    taskVerificationSuccessRate: rateOf(rows, (row) => row.verificationPassed),
    lastObservedAt: lastObservedAt > 0 ? lastObservedAt : null,
    confidence: confidenceFromSamples(judged),
    evidence: evidenceLevelFor(judged),
    stale: isObservationStale(lastObservedAt > 0 ? lastObservedAt : null, now, staleAfterMs),
  };
}

/** Aggregate per task category, so "good at coding" is not "good at everything". */
export function summarizeByTaskCategory(
  rows: readonly ModelObservation[],
  options: { now?: number; staleAfterMs?: number } = {},
): Array<{ taskCategory: ModelTaskCategory; performance: ObservedPerformance }> {
  const groups = new Map<ModelTaskCategory, ModelObservation[]>();
  for (const row of rows) {
    const list = groups.get(row.taskCategory) ?? [];
    list.push(row);
    groups.set(row.taskCategory, list);
  }
  return [...groups.entries()]
    .map(([taskCategory, entries]) => ({ taskCategory, performance: summarizeObservations(entries, options) }))
    .sort((a, b) => b.performance.invocations - a.performance.invocations);
}
