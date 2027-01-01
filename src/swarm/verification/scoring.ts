/**
 * Mathematical Scoring Engine for LLM-as-a-Verifier
 * 
 * Implements:
 * - Scoring-token probability distribution normalization
 * - Continuous fine-grained reward / expected value estimation:
 *     E[S] = sum_i s_i * P(score = s_i)
 * - Criteria decomposition with weighted aggregation:
 *     S_agg = (sum_c w_c * E[S_c]) / (sum_c w_c)
 * - Repeated evaluation averaging (Monte Carlo variance reduction) and variance calculation
 * - Score calibration across discrete granularity levels
 */

import type { CriterionScore, VerificationCriterion } from '../../types/swarm/verification';
import type { TopLogprob, TokenLogprob } from '../../types/adapters';

export interface ScoreScale {
  readonly min: number;
  readonly max: number;
  readonly levels: readonly number[];
  readonly tokenMap: ReadonlyMap<string, number>;
}

/**
 * Creates a discrete score scale with K levels (e.g. 5, 10, or 20 levels).
 * Default is 10 levels (1 to 10).
 */
export function createScoreScale(granularity: number = 10): ScoreScale {
  const k = Math.max(2, Math.min(100, Math.round(granularity)));
  const levels: number[] = [];
  const tokenMap = new Map<string, number>();

  for (let i = 1; i <= k; i++) {
    levels.push(i);
    tokenMap.set(String(i), i);
    tokenMap.set(` ${i}`, i);
    tokenMap.set(String(i).padStart(2, '0'), i);
  }

  // Also accept letter grades for 5 or 10-level scales (A, B, C, D, F)
  if (k === 5) {
    tokenMap.set('A', 5);
    tokenMap.set('B', 4);
    tokenMap.set('C', 3);
    tokenMap.set('D', 2);
    tokenMap.set('F', 1);
    tokenMap.set(' A', 5);
    tokenMap.set(' B', 4);
    tokenMap.set(' C', 3);
    tokenMap.set(' D', 2);
    tokenMap.set(' F', 1);
  }

  return {
    min: 1,
    max: k,
    levels,
    tokenMap,
  };
}

/**
 * Computes softmax probabilities over logprobs for matching score tokens:
 * P(s_i) = exp(logprob(s_i)) / sum_j exp(logprob(s_j))
 */
export function computeScoreDistributionFromLogprobs(
  topLogprobs: TopLogprob[],
  scale: ScoreScale,
): { distribution: Record<string, number>; rawExpectation: number; normalizedScore: number } | null {
  const matchedTokens: Array<{ token: string; value: number; logprob: number }> = [];

  for (const item of topLogprobs) {
    const trimmed = item.token.trim();
    if (scale.tokenMap.has(trimmed)) {
      const val = scale.tokenMap.get(trimmed)!;
      matchedTokens.push({
        token: trimmed,
        value: val,
        logprob: item.logprob,
      });
    }
  }

  if (matchedTokens.length === 0) {
    return null;
  }

  // Numerical stability: subtract max logprob
  const maxLogprob = Math.max(...matchedTokens.map((t) => t.logprob));
  const expWeights = matchedTokens.map((t) => Math.exp(t.logprob - maxLogprob));
  const sumExp = expWeights.reduce((acc, w) => acc + w, 0);

  const distribution: Record<string, number> = {};
  let rawExpectation = 0;

  for (let i = 0; i < matchedTokens.length; i++) {
    const prob = expWeights[i] / sumExp;
    const item = matchedTokens[i];
    distribution[item.token] = (distribution[item.token] ?? 0) + prob;
    rawExpectation += item.value * prob;
  }

  // Normalize raw expectation to [0, 1] range: (E[S] - min) / (max - min)
  const range = scale.max - scale.min;
  const normalizedScore = range > 0
    ? Math.max(0, Math.min(1, (rawExpectation - scale.min) / range))
    : 1;

  return {
    distribution,
    rawExpectation,
    normalizedScore,
  };
}

/**
 * Extracts score expectation from a token logprob array if available,
 * or parses explicit score value from structured rationale.
 */
export function extractCriterionScore(
  criterion: VerificationCriterion,
  extractedValue: number | null,
  logprobInfo: TokenLogprob | undefined,
  scale: ScoreScale,
  reasoning: string = '',
  confidence: number = 0.9,
): CriterionScore {
  // If logprob with topLogprobs exists, calculate continuous expectation
  if (logprobInfo?.topLogprobs && logprobInfo.topLogprobs.length > 0) {
    const distResult = computeScoreDistributionFromLogprobs(logprobInfo.topLogprobs, scale);
    if (distResult) {
      const isFloorPassed = criterion.minimumScore !== undefined
        ? distResult.normalizedScore >= criterion.minimumScore
        : distResult.normalizedScore >= 0.5;

      return {
        criterionId: criterion.id,
        name: criterion.name,
        score: distResult.normalizedScore,
        rawExpectation: distResult.rawExpectation,
        scoreDistribution: distResult.distribution,
        passed: isFloorPassed,
        reasoning,
        confidence,
      };
    }
  }

  // Fallback: structured discrete extraction with calibration
  const raw = extractedValue !== null ? Math.max(scale.min, Math.min(scale.max, extractedValue)) : (scale.max * 0.7);
  const range = scale.max - scale.min;
  const normalized = range > 0 ? (raw - scale.min) / range : 0.7;

  const isFloorPassed = criterion.minimumScore !== undefined
    ? normalized >= criterion.minimumScore
    : normalized >= 0.5;

  return {
    criterionId: criterion.id,
    name: criterion.name,
    score: normalized,
    rawExpectation: raw,
    passed: isFloorPassed,
    reasoning,
    confidence,
  };
}

/**
 * Aggregates criteria scores using decomposed weights:
 * S_agg = (sum_c w_c * S_c) / (sum_c w_c)
 */
export function aggregateCriteriaScores(
  criteriaScores: CriterionScore[],
  criteriaMap: Map<string, VerificationCriterion>,
): { overallScore: number; anyRequiredFailed: boolean } {
  if (criteriaScores.length === 0) {
    return { overallScore: 1, anyRequiredFailed: false };
  }

  let totalWeightedScore = 0;
  let totalWeight = 0;
  let anyRequiredFailed = false;

  for (const cs of criteriaScores) {
    const crit = criteriaMap.get(cs.criterionId);
    const weight = Math.max(0.1, crit?.weight ?? 1.0);

    totalWeightedScore += cs.score * weight;
    totalWeight += weight;

    if (crit?.required && !cs.passed) {
      anyRequiredFailed = true;
    }
  }

  const overallScore = totalWeight > 0 ? totalWeightedScore / totalWeight : 0;
  return {
    overallScore: Math.max(0, Math.min(1, overallScore)),
    anyRequiredFailed,
  };
}

/**
 * Combines repeated evaluations (Monte Carlo passes) to compute mean and variance.
 * mean = (1/M) * sum S_m
 * variance = (1/(M-1)) * sum (S_m - mean)^2
 */
export function combineRepeatedEvaluations(
  evaluations: Array<{ overallScore: number; criteriaScores: CriterionScore[] }>,
): { meanScore: number; variance: number; meanCriteriaScores: CriterionScore[] } {
  const m = evaluations.length;
  if (m === 0) {
    return { meanScore: 0, variance: 0, meanCriteriaScores: [] };
  }
  if (m === 1) {
    return {
      meanScore: evaluations[0].overallScore,
      variance: 0,
      meanCriteriaScores: evaluations[0].criteriaScores,
    };
  }

  const meanScore = evaluations.reduce((acc, e) => acc + e.overallScore, 0) / m;
  const variance = evaluations.reduce((acc, e) => acc + Math.pow(e.overallScore - meanScore, 2), 0) / (m - 1);

  // Average per-criterion scores
  const critMap = new Map<string, { scores: number[]; rawExpectations: number[]; reasonings: string[]; names: string[] }>();
  for (const ev of evaluations) {
    for (const cs of ev.criteriaScores) {
      if (!critMap.has(cs.criterionId)) {
        critMap.set(cs.criterionId, { scores: [], rawExpectations: [], reasonings: [], names: [] });
      }
      const entry = critMap.get(cs.criterionId)!;
      entry.scores.push(cs.score);
      if (cs.rawExpectation !== undefined) entry.rawExpectations.push(cs.rawExpectation);
      if (cs.reasoning) entry.reasonings.push(cs.reasoning);
      entry.names.push(cs.name);
    }
  }

  const meanCriteriaScores: CriterionScore[] = [];
  for (const [critId, data] of critMap.entries()) {
    const avgScore = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    const avgRaw = data.rawExpectations.length > 0
      ? data.rawExpectations.reduce((a, b) => a + b, 0) / data.rawExpectations.length
      : undefined;

    meanCriteriaScores.push({
      criterionId: critId,
      name: data.names[0] ?? critId,
      score: avgScore,
      rawExpectation: avgRaw,
      passed: avgScore >= 0.5,
      reasoning: data.reasonings.join(' | '),
      confidence: 1 - Math.min(0.5, Math.sqrt(variance)),
    });
  }

  return {
    meanScore,
    variance,
    meanCriteriaScores,
  };
}
