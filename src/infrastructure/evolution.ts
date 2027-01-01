/**
 * Trace-driven improvement contracts.
 *
 * An improvement starts from evidence in the canonical event history, becomes a
 * testable hypothesis, then a versioned candidate in isolated storage, then an
 * experiment that compares baseline and candidate on the same dataset. A
 * candidate is only "promote_candidate" (eligible for canary/approval) when the
 * measured gain clears the plan's threshold and no safety or cross-category
 * regression is detected. Unsuccessful experiments stay in the ledger.
 */

import { z } from 'zod';

export const riskClassSchema = z.enum(['low', 'medium', 'high']);
export type RiskClass = z.infer<typeof riskClassSchema>;

export const candidateKindSchema = z.enum([
  'prompt',
  'profile',
  'tool',
  'skill',
  'routing',
  'runtime_policy',
  'source_code',
  'integration',
]);
export type CandidateKind = z.infer<typeof candidateKindSchema>;

const boundedText = (max: number) => z.string().trim().min(1).max(max);

export const evaluationPlanSchema = z
  .object({
    datasetVersion: boundedText(120),
    metrics: z.array(boundedText(80)).min(1).max(12),
    minSamples: z.number().int().min(1).max(10_000),
    minImprovementPoints: z.number().min(0).max(100),
    maxRegressionPoints: z.number().min(0).max(100),
    maxCostMultiplier: z.number().positive().max(20).optional(),
    maxLatencyMultiplier: z.number().positive().max(50).optional(),
  })
  .strict();
export type EvaluationPlan = z.infer<typeof evaluationPlanSchema>;

/**
 * A hypothesis must cite at least one trace event. "The agent feels slow" is not
 * a hypothesis; "tool X fails with class Y in these events" is.
 */
export const improvementHypothesisSchema = z
  .object({
    tenantId: boundedText(200),
    weakness: boundedText(4_000),
    traceEventIds: z.array(boundedText(200)).min(1).max(100),
    affectedComponent: boundedText(200),
    taskCategory: boundedText(200),
    rootCause: boundedText(4_000),
    proposedChange: boundedText(4_000),
    expectedBenefit: boundedText(2_000),
    potentialRegressions: z.array(boundedText(1_000)).max(30),
    risk: riskClassSchema,
    evaluationPlan: evaluationPlanSchema,
    rollbackPlan: boundedText(4_000),
  })
  .strict();
export type ImprovementHypothesisInput = z.infer<typeof improvementHypothesisSchema>;

export const improvementCandidateSchema = z
  .object({
    tenantId: boundedText(200),
    hypothesisId: boundedText(200),
    kind: candidateKindSchema,
    /** Repository revision the candidate branched from; never the live tree. */
    baseRevision: boundedText(120),
    /** Isolated worktree, branch or artifact reference holding the change. */
    isolatedRef: boundedText(500),
    description: boundedText(2_000),
    artifactRevisionId: boundedText(200).optional(),
    workspaceId: boundedText(200).optional(),
    diffSummary: boundedText(8_000).optional(),
    /** Required to retry an already-rejected identical change. */
    newEvidence: boundedText(2_000).optional(),
  })
  .strict();
export type ImprovementCandidateInput = z.infer<typeof improvementCandidateSchema>;

export interface EvaluationMetrics {
  /** Share of evaluated tasks that passed, 0-100. */
  readonly successRate: number;
  readonly avgCostUsd: number;
  readonly avgLatencyMs: number;
  readonly sampleSize: number;
  /** Regressions observed outside the target task category. */
  readonly otherCategoryRegressions: number;
  readonly safetyRegressions: number;
}

export const evaluationMetricsSchema = z
  .object({
    successRate: z.number().min(0).max(100),
    avgCostUsd: z.number().min(0),
    avgLatencyMs: z.number().min(0),
    sampleSize: z.number().int().min(0),
    otherCategoryRegressions: z.number().int().min(0),
    safetyRegressions: z.number().int().min(0),
  })
  .strict();

export type CandidateDecision = 'promote_candidate' | 'reject' | 'inconclusive';

export interface CandidateEvaluation {
  readonly decision: CandidateDecision;
  readonly improvementPoints: number;
  readonly regressionDetected: boolean;
  readonly reasons: readonly string[];
}

/**
 * Compare a candidate against its baseline using the plan's criteria.
 *
 * The evaluation is deterministic and independent of any model judgment. A
 * small or uncertain gain is never labelled a verified improvement.
 */
export function evaluateCandidate(
  plan: EvaluationPlan,
  baseline: EvaluationMetrics,
  candidate: EvaluationMetrics,
): CandidateEvaluation {
  const reasons: string[] = [];
  const improvementPoints = Number((candidate.successRate - baseline.successRate).toFixed(4));

  if (baseline.sampleSize < plan.minSamples || candidate.sampleSize < plan.minSamples) {
    return {
      decision: 'inconclusive',
      improvementPoints,
      regressionDetected: false,
      reasons: [
        `insufficient samples: baseline ${baseline.sampleSize}, candidate ${candidate.sampleSize}, required ${plan.minSamples}`,
      ],
    };
  }
  if (candidate.safetyRegressions > 0) {
    return {
      decision: 'reject',
      improvementPoints,
      regressionDetected: true,
      reasons: [`safety regressions detected: ${candidate.safetyRegressions}`],
    };
  }
  if (candidate.otherCategoryRegressions > baseline.otherCategoryRegressions) {
    return {
      decision: 'reject',
      improvementPoints,
      regressionDetected: true,
      reasons: [
        `cross-category regressions increased from ${baseline.otherCategoryRegressions} to ${candidate.otherCategoryRegressions}`,
      ],
    };
  }
  if (improvementPoints < -plan.maxRegressionPoints) {
    return {
      decision: 'reject',
      improvementPoints,
      regressionDetected: true,
      reasons: [
        `target task success dropped by ${Math.abs(improvementPoints).toFixed(2)} points (limit ${plan.maxRegressionPoints})`,
      ],
    };
  }
  if (improvementPoints < plan.minImprovementPoints) {
    return {
      decision: 'reject',
      improvementPoints,
      regressionDetected: false,
      reasons: [
        `improvement ${improvementPoints.toFixed(2)} points is below the required ${plan.minImprovementPoints}`,
      ],
    };
  }
  if (plan.maxCostMultiplier !== undefined && baseline.avgCostUsd > 0) {
    const ratio = candidate.avgCostUsd / baseline.avgCostUsd;
    if (ratio > plan.maxCostMultiplier) {
      return {
        decision: 'reject',
        improvementPoints,
        regressionDetected: false,
        reasons: [`cost grew ${ratio.toFixed(2)}x, above the ${plan.maxCostMultiplier}x limit`],
      };
    }
  }
  if (plan.maxLatencyMultiplier !== undefined && baseline.avgLatencyMs > 0) {
    const ratio = candidate.avgLatencyMs / baseline.avgLatencyMs;
    if (ratio > plan.maxLatencyMultiplier) {
      return {
        decision: 'reject',
        improvementPoints,
        regressionDetected: false,
        reasons: [`latency grew ${ratio.toFixed(2)}x, above the ${plan.maxLatencyMultiplier}x limit`],
      };
    }
  }

  reasons.push(`improvement of ${improvementPoints.toFixed(2)} points clears the threshold with no regression`);
  return { decision: 'promote_candidate', improvementPoints, regressionDetected: false, reasons };
}

/**
 * What a worker observation looks like when the ledger derives hypotheses from
 * the canonical trace. Counts come from real stored events, not model summaries.
 */
export interface ObservationSignal {
  readonly signal: 'tool_failures' | 'cost_overrun' | 'retry_storm' | 'model_calls' | 'slow_completion';
  readonly metric: number;
  readonly threshold: number;
  readonly traceEventIds: readonly string[];
  readonly detail: string;
}

export function detectObservationSignals(input: {
  readonly eventCounts: Readonly<Record<string, number>>;
  readonly failedToolEventIds: readonly string[];
  readonly retryEventIds: readonly string[];
  readonly traceEventIds: readonly string[];
  readonly totalCostUsd: number;
  readonly modelCallCount: number;
}): ObservationSignal[] {
  const signals: ObservationSignal[] = [];
  const failures = input.eventCounts['tool.failed'] ?? 0;
  if (failures >= 3 && input.failedToolEventIds.length > 0) {
    signals.push({
      signal: 'tool_failures',
      metric: failures,
      threshold: 3,
      traceEventIds: input.failedToolEventIds.slice(0, 20),
      detail: `${failures} tool failures in the observed window`,
    });
  }
  const retries = input.eventCounts['model.retry'] ?? 0;
  if (retries >= 3 && input.retryEventIds.length > 0) {
    signals.push({
      signal: 'retry_storm',
      metric: retries,
      threshold: 3,
      traceEventIds: input.retryEventIds.slice(0, 20),
      detail: `${retries} model retries in the observed window`,
    });
  }
  if (input.totalCostUsd >= 5) {
    signals.push({
      signal: 'cost_overrun',
      metric: input.totalCostUsd,
      threshold: 5,
      traceEventIds: input.traceEventIds.slice(0, 20),
      detail: `observed model cost $${input.totalCostUsd.toFixed(2)}`,
    });
  }
  if (input.modelCallCount >= 20) {
    signals.push({
      signal: 'model_calls',
      metric: input.modelCallCount,
      threshold: 20,
      traceEventIds: input.traceEventIds.slice(0, 20),
      detail: `${input.modelCallCount} model calls in the observed window`,
    });
  }
  return signals;
}
