/**
 * RLM intelligence.
 *
 * Recursive inference is expensive, so APNI does not invoke it directly. It
 * supplies a typed recommendation to the existing RLM policy: when recursion is
 * likely to pay for itself, which recursive strategy fits the context shape,
 * and a bounded threshold nudge learned from verified outcomes. Simple tasks
 * stay on direct execution, and no learned signal can enable recursion when
 * the runtime has no recursive completion or the user switched it off.
 */

import { decideRlm, type RlmDecision } from '../intelligence/rlm/policy';
import type { TaskCategory } from '../intelligence/types';
import type {
  ApniMode,
  ApniTaskType,
  CompetenceRecord,
  InteractionSurface,
  RlmPolicyRecommendation,
  RlmStrategy,
  RlmStrategyOutcome,
} from './types';
import { RLM_STRATEGIES } from './types';
import { clamp01, round, wilsonLower } from './util';

export interface RlmActivationInput {
  readonly goal: string;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly surface: InteractionSurface;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly historyTokens: number;
  readonly contextWindowTokens: number;
  readonly externalChars: number;
  readonly largestSourceChars: number;
  readonly sourceCount: number;
  readonly independentRegions: number;
  readonly subcallAvailable: boolean;
  readonly requested: 'auto' | 'off' | 'always';
  readonly mode: 'chat' | 'agent';
  readonly baseThreshold?: number;
  readonly apniMode: ApniMode;
  readonly executionLearningConsent: boolean;
  readonly outcomes: readonly RlmStrategyOutcome[];
  readonly competence?: readonly CompetenceRecord[];
}

export interface RlmActivationRecommendation {
  readonly mode: RlmDecision['mode'];
  readonly strategy: RlmStrategy;
  readonly thresholdOffset: number;
  readonly pressure: number;
  readonly reason: string;
  readonly expectedQualityGain: number | null;
  readonly expectedCostUsd: number | null;
  readonly learned: boolean;
  readonly baseDecision: RlmDecision;
}

export interface RlmStrategyStats {
  readonly strategy: RlmStrategy;
  readonly samples: number;
  readonly verified: number;
  readonly completed: number;
  readonly failed: number;
  readonly successRate: number;
  readonly lowerBound: number;
  readonly meanOutputQuality: number;
  readonly meanEvidenceCoverage: number;
  readonly meanRecursiveOps: number;
  readonly meanCostUsd: number;
  readonly meanLatencyMs: number;
}

/** Map the adaptive task vocabulary onto the learning layer's coarser categories. */
export function taskCategoryFor(taskType: ApniTaskType): TaskCategory {
  switch (taskType) {
    case 'implement':
    case 'debug':
    case 'test':
    case 'performance':
    case 'security':
    case 'architect':
      return 'coding';
    case 'research':
    case 'explore':
      return 'research';
    case 'docs':
    case 'ui':
      return 'writing';
    case 'plan':
    case 'review':
    case 'verify':
    case 'orchestrate':
      return 'analysis';
    case 'qa':
    case 'general':
      return 'conversation';
    default:
      return 'conversation';
  }
}

/** Aggregate measured outcomes per strategy, without any global leaderboard. */
export function rlmStrategyStats(
  outcomes: readonly RlmStrategyOutcome[],
  filter: { readonly taskType?: ApniTaskType; readonly projectId?: string | null } = {},
): RlmStrategyStats[] {
  const rows: RlmStrategyStats[] = [];
  for (const strategy of RLM_STRATEGIES) {
    const matching = outcomes.filter((outcome) =>
      outcome.strategy === strategy
      && (filter.taskType === undefined || outcome.taskType === filter.taskType)
      && (filter.projectId === undefined || outcome.projectId === filter.projectId),
    );
    if (matching.length === 0) continue;
    const verified = matching.filter((outcome) => outcome.verified && outcome.completion === 'completed').length;
    const completed = matching.filter((outcome) => outcome.completion === 'completed').length;
    const failed = matching.filter((outcome) => outcome.completion !== 'completed').length;
    const mean = (pick: (outcome: RlmStrategyOutcome) => number): number =>
      round(matching.reduce((total, outcome) => total + pick(outcome), 0) / matching.length);
    rows.push({
      strategy,
      samples: matching.length,
      verified,
      completed,
      failed,
      successRate: round(verified / matching.length),
      lowerBound: round(wilsonLower(verified, matching.length)),
      meanOutputQuality: mean((outcome) => outcome.outputQuality),
      meanEvidenceCoverage: mean((outcome) => outcome.evidenceCoverage),
      meanRecursiveOps: mean((outcome) => outcome.recursiveOps),
      meanCostUsd: round(mean((outcome) => outcome.costUsd), 6),
      meanLatencyMs: Math.round(mean((outcome) => outcome.latencyMs)),
    });
  }
  return rows;
}

/**
 * Bounded threshold offset. Recursion is recommended earlier where it produces
 * verified successes and later where it only adds calls; never outside ±0.15.
 */
export function learnedRlmOffset(
  outcomes: readonly RlmStrategyOutcome[],
  taskType: ApniTaskType,
  options: { readonly projectId?: string | null; readonly externalChars?: number } = {},
): number {
  const MIN = 5;
  const taskRelevant = outcomes.filter((outcome) => outcome.taskType === taskType);
  const projectRelevant = options.projectId !== undefined
    ? taskRelevant.filter((outcome) => outcome.projectId === options.projectId)
    : [];
  const scaleBand = (chars: number): string => (chars >= 48_000 ? 'large' : chars >= 12_000 ? 'medium' : 'small');
  const scaleMatched = options.externalChars !== undefined
    ? taskRelevant.filter((outcome) => outcome.contextSizeChars === 0 || scaleBand(outcome.contextSizeChars) === scaleBand(options.externalChars!))
    : taskRelevant;

  const choose = (pool: readonly RlmStrategyOutcome[]): number | null => {
    const recursive = pool.filter((outcome) => outcome.strategy !== 'direct');
    const direct = pool.filter((outcome) => outcome.strategy === 'direct');
    if (recursive.length < MIN || direct.length < MIN) return null;
    const recursiveVerified = recursive.filter((outcome) => outcome.verified && outcome.completion === 'completed').length;
    const directVerified = direct.filter((outcome) => outcome.verified && outcome.completion === 'completed').length;
    const lift = recursiveVerified / recursive.length - directVerified / direct.length;
    if (lift >= 0.12 && wilsonLower(recursiveVerified, recursive.length) > directVerified / direct.length * 0.6) return -0.1;
    if (lift <= -0.12) return 0.15;
    return 0;
  };

  return choose(projectRelevant) ?? choose(scaleMatched) ?? choose(taskRelevant) ?? 0;
}

/** Structural strategy choice from the context shape. Pure and deterministic. */
export function structuralRlmStrategy(input: Pick<RlmActivationInput, 'complexity' | 'externalChars' | 'sourceCount' | 'independentRegions'>): RlmStrategy {
  if (input.independentRegions >= 3 || (input.sourceCount >= 3 && input.externalChars >= 24_000)) return 'map_reduce';
  if (input.externalChars >= 80_000) return 'hierarchical';
  if (input.complexity === 'high' && input.externalChars >= 48_000) return 'recursive_delegation';
  return 'targeted_inspection';
}

function pickLearnedStrategy(
  outcomes: readonly RlmStrategyOutcome[],
  taskType: ApniTaskType,
  fallback: RlmStrategy,
  minSamples: number,
  projectId?: string | null,
): { strategy: RlmStrategy; learned: boolean } {
  const rank = (subset: readonly RlmStrategyOutcome[]): RlmStrategyStats[] => rlmStrategyStats(subset)
    .filter((row) => row.strategy !== 'direct' && row.samples >= minSamples && row.completed > row.failed)
    .sort((left, right) => {
      if (Math.abs(right.lowerBound - left.lowerBound) > 0.03) return right.lowerBound - left.lowerBound;
      if (right.meanOutputQuality !== left.meanOutputQuality) return right.meanOutputQuality - left.meanOutputQuality;
      if (left.meanCostUsd !== right.meanCostUsd) return left.meanCostUsd - right.meanCostUsd;
      return left.meanRecursiveOps - right.meanRecursiveOps;
    });

  const taskPool = outcomes.filter((outcome) => outcome.taskType === taskType);
  const projectPool = projectId !== undefined ? taskPool.filter((outcome) => outcome.projectId === projectId) : [];
  const projectStats = rank(projectPool);
  const stats = projectStats.length > 0 ? projectStats : rank(taskPool);
  if (stats.length === 0) return { strategy: fallback, learned: false };
  const best = stats[0];
  const fallbackStats = stats.find((row) => row.strategy === fallback);
  if (fallbackStats && best.strategy !== fallback && best.lowerBound < fallbackStats.lowerBound + 0.1) {
    return { strategy: fallback, learned: false };
  }
  return { strategy: best.strategy, learned: best.strategy !== fallback };
}

function expectedGainAndCost(
  outcomes: readonly RlmStrategyOutcome[],
  taskType: ApniTaskType,
  strategy: RlmStrategy,
): { gain: number | null; cost: number | null } {
  const stats = rlmStrategyStats(outcomes, { taskType });
  const chosen = stats.find((row) => row.strategy === strategy);
  const direct = stats.find((row) => row.strategy === 'direct');
  const gain = chosen && direct && chosen.samples >= 3 && direct.samples >= 3
    ? round(chosen.successRate - direct.successRate)
    : null;
  const cost = chosen && chosen.samples >= 3 ? chosen.meanCostUsd : null;
  return { gain, cost };
}

/**
 * Produce APNI's RLM recommendation. The authoritative decision function is
 * the existing `decideRlm`; APNI only nudges its threshold and names the
 * strategy, gated by mode and execution-learning consent.
 */
export function assessRlmActivation(input: RlmActivationInput): RlmActivationRecommendation {
  const learnedAllowed = input.apniMode === 'adaptive' && input.executionLearningConsent;
  const offset = learnedAllowed
    ? learnedRlmOffset(input.outcomes, input.taskType, { projectId: input.projectId, externalChars: input.externalChars })
    : 0;
  const baseThreshold = input.baseThreshold ?? 0.85;
  const baseDecision = decideRlm({
    goal: input.goal,
    category: taskCategoryFor(input.taskType),
    historyTokens: input.historyTokens,
    externalChars: input.externalChars,
    largestSourceChars: input.largestSourceChars,
    contextWindowTokens: input.contextWindowTokens,
    subcallAvailable: input.subcallAvailable,
    mode: input.mode,
    requested: input.requested,
    pressureThreshold: baseThreshold,
  });
  const adjustedThreshold = Math.min(1.2, Math.max(0.5, baseThreshold + offset));
  const decision = offset !== 0
    ? decideRlm({
      goal: input.goal,
      category: taskCategoryFor(input.taskType),
      historyTokens: input.historyTokens,
      externalChars: input.externalChars,
      largestSourceChars: input.largestSourceChars,
      contextWindowTokens: input.contextWindowTokens,
      subcallAvailable: input.subcallAvailable,
      mode: input.mode,
      requested: input.requested,
      pressureThreshold: adjustedThreshold,
    })
    : baseDecision;

  const base = decision.mode === 'off' ? 'direct' : structuralRlmStrategy(input);
  const picked = decision.mode === 'off'
    ? { strategy: 'direct' as RlmStrategy, learned: false }
    : learnedAllowed
      ? pickLearnedStrategy(input.outcomes, input.taskType, base === 'direct' ? 'targeted_inspection' : base, 5, input.projectId)
      : { strategy: base === 'direct' ? 'targeted_inspection' : base, learned: false };
  const { gain, cost } = expectedGainAndCost(input.outcomes, input.taskType, picked.strategy);
  return {
    mode: decision.mode,
    strategy: decision.mode === 'off' ? 'direct' : picked.strategy,
    thresholdOffset: offset,
    pressure: decision.pressure,
    reason: `${decision.reason}${picked.learned ? ` Learned strategy "${picked.strategy}" fits this task category.` : ''}${offset !== 0 ? ` Threshold nudged by ${offset > 0 ? '+' : ''}${offset} from verified outcomes.` : ''}`,
    expectedQualityGain: gain,
    expectedCostUsd: cost,
    learned: picked.learned || offset !== 0,
    baseDecision,
  };
}

/** Build a record for one observed RLM run (or direct run) for the store. */
export function draftRlmOutcome(input: {
  readonly ownerId: string;
  readonly policyId: string | null;
  readonly runId: string | null;
  readonly surface: InteractionSurface;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly modelId: string | null;
  readonly contextSizeChars: number;
  readonly sourceCount: number;
  readonly independentRegions: number;
  readonly strategy: RlmStrategy;
  readonly depth: number;
  readonly recursiveOps: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly evidenceCoverage: number;
  readonly outputQuality: number;
  readonly verified: boolean;
  readonly completion: 'completed' | 'failed' | 'aborted';
  readonly failureMode: string | null;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly tokens: number;
  readonly evidenceIds: readonly string[];
  readonly createdAt: number;
}): RlmStrategyOutcome {
  return {
    id: `rlm_${Math.round(input.createdAt).toString(36)}_${input.runId ?? input.policyId ?? 'run'}`,
    ownerId: input.ownerId,
    policyId: input.policyId,
    runId: input.runId,
    surface: input.surface,
    taskType: input.taskType,
    projectId: input.projectId,
    modelId: input.modelId,
    contextSizeChars: Math.max(0, Math.round(input.contextSizeChars)),
    sourceCount: Math.max(0, Math.round(input.sourceCount)),
    independentRegions: Math.max(0, Math.round(input.independentRegions)),
    strategy: input.strategy,
    depth: Math.max(0, Math.round(input.depth)),
    recursiveOps: Math.max(0, Math.round(input.recursiveOps)),
    modelCalls: Math.max(0, Math.round(input.modelCalls)),
    toolCalls: Math.max(0, Math.round(input.toolCalls)),
    evidenceCoverage: round(clamp01(input.evidenceCoverage)),
    outputQuality: round(clamp01(input.outputQuality)),
    verified: input.verified,
    completion: input.completion,
    failureMode: input.failureMode,
    costUsd: round(Math.max(0, input.costUsd), 6),
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    tokens: Math.max(0, Math.round(input.tokens)),
    evidenceIds: [...input.evidenceIds],
    createdAt: input.createdAt,
  };
}

export interface RlmUsageView {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly depthReached: number;
  readonly costUsd: number;
}

export interface RlmCallView {
  readonly status: string;
  readonly findings: number;
}

/**
 * Build the measured RLM outcome record from the runtime's own usage counters
 * and call log. Every field is observed; unavailable measures stay zero.
 */
export function rlmReportFromUsage(input: {
  readonly usage: RlmUsageView | null;
  readonly calls: readonly RlmCallView[];
  readonly advice: RlmPolicyRecommendation;
  readonly contextSizeChars: number;
  readonly sourceCount: number;
  readonly independentRegions: number;
  readonly verified: boolean;
  readonly completed: boolean;
  readonly costUsd: number;
  readonly tokens: number;
}): {
  strategy: RlmStrategy; depth: number; recursiveOps: number; modelCalls: number; toolCalls: number;
  evidenceCoverage: number; outputQuality: number; failureMode: string | null; contextSizeChars: number;
  sourceCount: number; independentRegions: number; costUsd: number; tokens: number;
} {
  const used = input.usage !== null && input.usage.toolCalls > 0;
  const calls = input.calls.length > 0 ? input.calls.length : (input.usage?.toolCalls ?? 0);
  const succeeded = input.calls.filter((call) => call.status === 'completed' || call.status === 'ok').length;
  const failedCall = input.calls.find((call) => call.status !== 'completed' && call.status !== 'ok');
  const rlmTokens = input.usage ? input.usage.inputTokens + input.usage.outputTokens : 0;
  const strategy: RlmStrategy = used
    ? (input.advice.mode === 'off' || input.advice.strategy === 'direct' ? 'targeted_inspection' : input.advice.strategy)
    : 'direct';
  return {
    strategy,
    depth: input.usage?.depthReached ?? 0,
    recursiveOps: input.calls.length,
    modelCalls: input.usage?.modelCalls ?? 0,
    toolCalls: input.usage?.toolCalls ?? 0,
    evidenceCoverage: calls > 0 ? round(Math.min(1, succeeded / calls)) : 0,
    outputQuality: input.completed && input.verified ? 1 : 0,
    failureMode: failedCall ? failedCall.status : null,
    contextSizeChars: Math.max(0, Math.round(input.contextSizeChars)),
    sourceCount: Math.max(0, Math.round(input.sourceCount)),
    independentRegions: Math.max(0, Math.round(input.independentRegions)),
    costUsd: used ? (input.usage?.costUsd ?? input.costUsd) : input.costUsd,
    tokens: used ? rlmTokens : input.tokens,
  };
}

/** Latest outcome per run id is authoritative; older duplicates are not counted. */
export function dedupeRlmOutcomes(outcomes: readonly RlmStrategyOutcome[]): RlmStrategyOutcome[] {
  const byRun = new Map<string, RlmStrategyOutcome>();
  const unkeyed: RlmStrategyOutcome[] = [];
  for (const outcome of outcomes) {
    if (outcome.runId === null) {
      unkeyed.push(outcome);
      continue;
    }
    const key = `${outcome.ownerId}:${outcome.runId}`;
    const existing = byRun.get(key);
    if (existing === undefined || outcome.createdAt >= existing.createdAt) {
      byRun.set(key, outcome);
    }
  }
  return [...unkeyed, ...byRun.values()].sort((a, b) => b.createdAt - a.createdAt);
}
