/**
 * When recursive context exploration is worth invoking.
 *
 * RLM is not free: a delegate is a second model call with its own latency and
 * cost. Simple questions must therefore never activate it. This module makes
 * the decision explicit and testable instead of leaving it to a prompt.
 *
 * Inputs are measurements the runtime already has (history size, source size,
 * model window), never guesses about "complexity".
 */

import type { RlmBudget, TaskCategory } from '../types';

export type RlmMode = 'off' | 'available' | 'recommended';

export interface RlmDecisionInput {
  goal: string;
  category: TaskCategory;
  /** Tokens of conversation history that would otherwise be injected. */
  historyTokens: number;
  /** Characters of material that can be externalized (tool output, files, docs). */
  externalChars: number;
  /** Largest single external source. */
  largestSourceChars: number;
  /** The model's context window in tokens. */
  contextWindowTokens: number;
  /** Is a real recursive completion available for this run? */
  subcallAvailable: boolean;
  mode: 'chat' | 'agent';
  /** User preference from settings. */
  requested: 'auto' | 'off' | 'always';
  /**
   * Context-pressure point at which exploration is recommended. Comes from the
   * effective harness policy (and, when measured, from this category's own
   * results), so the `rlm.threshold` knob changes behaviour instead of only
   * being recorded.
   */
  pressureThreshold?: number;
}

export interface RlmDecision {
  mode: RlmMode;
  /** Estimated share of the usable window the turn would otherwise consume. */
  pressure: number;
  reason: string;
}

/** Usable share of the window before the runtime must change strategy. */
const PRESSURE_LIMIT = 0.85;
const PRESSURE_HINT = 0.5;
/** Absolute source size that makes selective inspection pay for itself. */
const LARGE_CORPUS_CHARS = 48_000;
const NOTICEABLE_CORPUS_CHARS = 16_000;

const DEEP_CATEGORIES: ReadonlySet<TaskCategory> = new Set(['coding', 'research', 'analysis']);

export function decideRlm(input: RlmDecisionInput): RlmDecision {
  if (!input.subcallAvailable) {
    return { mode: 'off', pressure: 0, reason: 'No recursive completion is configured for this run.' };
  }
  if (input.requested === 'off') {
    return { mode: 'off', pressure: 0, reason: 'Recursive exploration is disabled in settings.' };
  }
  if (input.externalChars <= 0) {
    return { mode: 'off', pressure: 0, reason: 'No external sources are available to explore recursively.' };
  }

  const window = Math.max(4_096, input.contextWindowTokens);
  const usable = window * 0.7;
  const externalTokens = Math.ceil(input.externalChars / 4);
  const pressure = Number(((input.historyTokens + externalTokens) / usable).toFixed(3));

  if (input.requested === 'always') {
    return {
      mode: 'recommended',
      pressure,
      reason: 'Recursive exploration is forced on in settings.',
    };
  }

  const threshold = Number.isFinite(input.pressureThreshold)
    ? Math.min(1.2, Math.max(0.5, input.pressureThreshold as number))
    : PRESSURE_LIMIT;
  const longHistory = pressure >= threshold;
  const largeCorpus = input.externalChars >= LARGE_CORPUS_CHARS;
  const multiSource = input.largestSourceChars < input.externalChars * 0.7 && input.externalChars >= NOTICEABLE_CORPUS_CHARS;
  const deepTask = DEEP_CATEGORIES.has(input.category) || input.mode === 'agent';
  const shortRequest = input.goal.trim().split(/\s+/).length < 12;

  if (longHistory) {
    return {
      mode: 'recommended',
      pressure,
      reason: `The turn would use about ${Math.round(pressure * 100)}% of the model window; externalizing it preserves the full material instead of compressing it away.`,
    };
  }
  if (largeCorpus) {
    return {
      mode: 'recommended',
      pressure,
      reason: `${input.externalChars.toLocaleString()} characters of material are available; selective recursive inspection is cheaper than truncation.`,
    };
  }
  if (multiSource && deepTask && !shortRequest) {
    return {
      mode: 'recommended',
      pressure,
      reason: 'The task spans several independent sources that can be analyzed separately.',
    };
  }
  // The "available" hint tracks the configured threshold rather than a fixed
  // constant, so a raised threshold does not still surface exploration at the
  // old pressure point.
  if (input.externalChars >= NOTICEABLE_CORPUS_CHARS || pressure >= threshold * (PRESSURE_HINT / PRESSURE_LIMIT)) {
    return {
      mode: 'available',
      pressure,
      reason: 'Context is large enough that selective exploration is available if the task needs it.',
    };
  }
  return {
    mode: 'off',
    pressure,
    reason: 'The request fits comfortably in the model window; direct context is sufficient.',
  };
}

/* ── Applicability, strategy selection and execution planning ──────────── */

export const RLM_EXECUTION_STRATEGIES = [
  'direct',
  'targeted_inspection',
  'map_reduce',
  'hierarchical',
  'recursive_delegation',
  'iterative_refinement',
  'evidence_aggregation',
  'contradiction_discovery',
  'cross_source_synthesis',
] as const;

export type RlmExecutionStrategy = (typeof RLM_EXECUTION_STRATEGIES)[number];

export interface RlmStrategyPerformance {
  readonly samples: number;
  readonly successRate: number;
  /** Verified outcomes only; clean completions are reported separately. */
  readonly verifiedSamples?: number;
  readonly verifiedSuccessRate?: number;
  readonly meanCostUsd?: number;
  readonly meanRecursiveOps?: number;
}

export interface RlmApplicabilityInput extends RlmDecisionInput {
  /** Number of files/documents supplied; not a count of independent origins. */
  readonly sourceCount?: number;
  /** Independent inspectable regions, only when the caller established them. */
  readonly independentRegions?: number;
  /**
   * Explicit provenance metadata: one independence-group id per source. Sources
   * with the same group (same origin, same project, mirrors) are dependent.
   * When omitted, source independence is unknown and is not inferred from
   * `sourceCount`.
   */
  readonly sourceIndependenceGroups?: readonly string[];
  /** Dependencies between regions; high values need synthesis, not parallel isolation. */
  readonly crossRegionDependencies?: number;
  /** Known gaps that need an explicit follow-up query. */
  readonly missingEvidence?: boolean;
  /** 0..1 uncertainty in what direct context already establishes. */
  readonly uncertainty?: number;
  readonly complexity?: 'low' | 'medium' | 'high';
  /** Measured outcomes per strategy for this task shape. */
  readonly priorStrategyPerformance?: Readonly<Partial<Record<RlmExecutionStrategy, RlmStrategyPerformance>>>;
}

export interface RlmApplicability {
  /** 0..1 expected value of recursive exploration over direct execution. */
  readonly score: number;
  readonly pressure: number;
  readonly corpusFactor: number;
  readonly regionFactor: number;
  readonly uncertaintyFactor: number;
  readonly complexityFactor: number;
  readonly priorAdjustment: number;
  readonly reasons: readonly string[];
}

/** Pure, deterministic applicability assessment. No model call, no guesses stored. */
export function assessRlmApplicability(input: RlmApplicabilityInput): RlmApplicability {
  const window = Math.max(4_096, input.contextWindowTokens);
  const usable = window * 0.7;
  const pressure = Number(((input.historyTokens + Math.ceil(input.externalChars / 4)) / usable).toFixed(3));
  const corpusFactor = Math.min(1, Math.max(0, input.externalChars / LARGE_CORPUS_CHARS));
  const sourceCount = Math.max(0, input.sourceCount ?? 0);
  const knownRegionCount = independentRegionCount(input);
  const regionFactor = Math.min(1, knownRegionCount >= 3 ? 1 : knownRegionCount === 2 ? 0.75 : knownRegionCount === 1 ? 0.3 : 0);
  const uncertaintyFactor = Math.min(1, Math.max(0, input.uncertainty ?? (input.missingEvidence ? 0.7 : 0)));
  const complexityFactor = input.complexity === 'high' ? 1 : input.complexity === 'medium' ? 0.55 : 0.2;
  const deepTask = DEEP_CATEGORIES.has(input.category) || input.mode === 'agent';
  const pressureFactor = Math.min(1, Math.max(0, pressure / Math.max(0.5, input.pressureThreshold ?? PRESSURE_LIMIT)));

  const prior = input.priorStrategyPerformance ?? {};
  let priorAdjustment = 0;
  const reasons: string[] = [];
  const recursiveEntries = Object.entries(prior)
    .filter(([strategy, row]) => strategy !== 'direct' && row && row.samples >= MIN_STRATEGY_SAMPLES) as Array<[string, RlmStrategyPerformance]>;
  const directPrior = prior.direct && prior.direct.samples >= MIN_STRATEGY_SAMPLES ? prior.direct : null;
  if (directPrior) {
    const recursiveSamples = recursiveEntries.reduce((sum, [, row]) => sum + row.samples, 0);
    const recursiveSuccess = recursiveEntries.reduce((sum, [, row]) => sum + row.successRate * row.samples, 0);
    if (recursiveSamples > 0) {
      const lift = recursiveSuccess / recursiveSamples - directPrior.successRate;
      // Small samples are shrunk toward zero and the adjustment is bounded, so
      // a lucky handful of runs cannot move selection on its own.
      const evidence = Math.min(1, recursiveSamples / (MIN_STRATEGY_SAMPLES * 3));
      priorAdjustment = Math.max(-0.2, Math.min(0.2, lift * 1.5 * evidence));
      reasons.push(`measured prior lift for recursive strategies: ${lift.toFixed(2)} (n=${recursiveSamples})`);
    }
  }

  const score = Number(Math.min(1, Math.max(0, (
    pressureFactor * 0.3
    + corpusFactor * 0.2
    + regionFactor * 0.2
    + uncertaintyFactor * 0.15
    + (deepTask ? complexityFactor * 0.15 : 0.05)
    + priorAdjustment
  ))).toFixed(3));
  if (input.externalChars >= LARGE_CORPUS_CHARS) reasons.push('large external corpus benefits from selective inspection');
  if (knownRegionCount >= 2) reasons.push(`${knownRegionCount} independent region(s) can be inspected separately`);
  if (knownRegionCount === 0 && sourceCount >= 2) {
    reasons.push('source independence was not established; independent regions treated as unknown');
  }
  if (pressure >= (input.pressureThreshold ?? PRESSURE_LIMIT)) reasons.push('context pressure reaches the configured threshold');
  if (input.missingEvidence) reasons.push('missing evidence requires explicit follow-up');

  return { score, pressure, corpusFactor, regionFactor, uncertaintyFactor, complexityFactor, priorAdjustment, reasons };
}

/** Minimum samples before a measured strategy prior may influence a decision. */
const MIN_STRATEGY_SAMPLES = 5;

/**
 * Genuine independent regions, only when the caller supplied provenance.
 * Source count is never substituted for independence: two files in one project
 * or two pages from one site are not two independent origins. Missing metadata
 * stays unknown (zero known regions), never a guessed number.
 */
export function independentRegionCount(input: Pick<RlmApplicabilityInput, 'sourceIndependenceGroups' | 'independentRegions'>): number {
  if (input.sourceIndependenceGroups && input.sourceIndependenceGroups.length > 0) {
    return new Set(input.sourceIndependenceGroups.filter((group) => typeof group === 'string' && group.length > 0)).size;
  }
  if (typeof input.independentRegions === 'number' && Number.isFinite(input.independentRegions) && input.independentRegions > 0) {
    return Math.floor(input.independentRegions);
  }
  return 0;
}

/** Pick the strategy that matches the context shape. */
export function selectRlmStrategy(
  input: RlmApplicabilityInput,
  decision: RlmDecision,
  applicability: RlmApplicability = assessRlmApplicability(input),
): { readonly strategy: RlmExecutionStrategy; readonly reason: string } {
  if (decision.mode === 'off') return { strategy: 'direct', reason: 'RLM is off for this run.' };
  const sources = Math.max(0, input.sourceCount ?? 0);
  const regions = independentRegionCount(input);
  // Unknown dependency structure is treated as potentially dependent: it never
  // enables a parallel-partition strategy by itself.
  const dependencies = typeof input.crossRegionDependencies === 'number' && Number.isFinite(input.crossRegionDependencies)
    ? Math.max(0, input.crossRegionDependencies)
    : 0;
  const uncertainty = input.uncertainty ?? (input.missingEvidence ? 0.7 : 0);
  const prior = input.priorStrategyPerformance ?? {};

  const measured = Object.entries(prior)
    .filter(([strategy, row]) => strategy !== 'direct' && row && row.samples >= MIN_STRATEGY_SAMPLES && row.successRate >= 0.5)
    .sort((left, right) => {
      const leftRow = left[1] as RlmStrategyPerformance;
      const rightRow = right[1] as RlmStrategyPerformance;
      if (rightRow.successRate !== leftRow.successRate) return rightRow.successRate - leftRow.successRate;
      return (leftRow.meanRecursiveOps ?? Number.MAX_SAFE_INTEGER) - (rightRow.meanRecursiveOps ?? Number.MAX_SAFE_INTEGER);
    });
  const structural = (): { strategy: RlmExecutionStrategy; reason: string } => {
    if (regions >= 3) return { strategy: 'map_reduce', reason: `${regions} independent regions can be partitioned and reduced.` };
    if (input.externalChars >= 80_000 && regions <= 1) return { strategy: 'hierarchical', reason: 'The corpus is large and structurally single-region; hierarchical descent avoids reading it all.' };
    if (regions >= 2 && dependencies >= 2 && uncertainty >= 0.4) return { strategy: 'contradiction_discovery', reason: 'Multiple dependent regions with unresolved uncertainty need conflict detection.' };
    if (regions >= 2 && sources >= 2) return { strategy: 'cross_source_synthesis', reason: 'Several sources must be combined into one grounded synthesis.' };
    if (input.complexity === 'high' && input.externalChars >= 48_000) return { strategy: 'recursive_delegation', reason: 'High complexity over a large corpus benefits from scoped child questions.' };
    if ((input.missingEvidence || uncertainty >= 0.6) && input.externalChars >= 12_000) return { strategy: 'iterative_refinement', reason: 'Known evidence gaps call for repeated inspect-then-query passes.' };
    if (regions >= 2) return { strategy: 'evidence_aggregation', reason: 'Independent evidence regions should be gathered and aggregated with citations.' };
    return { strategy: 'targeted_inspection', reason: 'Focused search and open calls over the large corpus are the cheapest useful method.' };
  };

  const chosen = structural();
  const measuredBest = measured[0];
  if (measuredBest) {
    const [strategy, row] = measuredBest as [RlmExecutionStrategy, RlmStrategyPerformance];
    const chosenRow = prior[chosen.strategy];
    if (
      strategy !== chosen.strategy
      && RLM_EXECUTION_STRATEGIES.includes(strategy)
      && row.samples >= MIN_STRATEGY_SAMPLES
      && (!chosenRow || chosenRow.samples < MIN_STRATEGY_SAMPLES || row.successRate > chosenRow.successRate + 0.15)
    ) {
      return { strategy, reason: `Measured outcomes favour ${strategy} (${Math.round(row.successRate * 100)}% success over ${row.samples} runs) for this task shape.` };
    }
  }
  return chosen;
}

export interface RlmExecutionPlan {
  readonly strategy: RlmExecutionStrategy;
  readonly maxCalls: number;
  readonly maxDepth: number;
  readonly maxModelCalls: number;
  readonly guidance: readonly string[];
  readonly reason: string;
}

const STRATEGY_GUIDANCE: Readonly<Record<RlmExecutionStrategy, readonly string[]>> = Object.freeze({
  direct: ['Answer from the direct context; recursive tools are not needed.'],
  targeted_inspection: ['Start with rlm_outline, then rlm_search and rlm_open only the sections that answer the question.'],
  map_reduce: ['Partition the material by source or region, inspect each partition separately, then combine the cited findings.'],
  hierarchical: ['Start at the outline level, descend into the most relevant section, and repeat only as deep as needed.'],
  recursive_delegation: ['Delegate self-contained subquestions with rlm_delegate, then verify the returned citations before using them.'],
  iterative_refinement: ['Inspect, identify what is still missing, then issue a narrower follow-up search or open before concluding.'],
  evidence_aggregation: ['Collect at least one grounded citation for each claim, then aggregate; list unresolved gaps explicitly.'],
  contradiction_discovery: ['Compare overlapping regions, record contradictions with both citations, and do not resolve them by guessing.'],
  cross_source_synthesis: ['Inspect each source separately, synthesize only what the citations support, and keep source boundaries clear.'],
});

/** Turn a strategy choice into budget limits and concrete tool guidance. */
export function planRlmExecution(input: {
  readonly strategy: RlmExecutionStrategy;
  readonly budget: RlmBudget;
}): RlmExecutionPlan {
  const budget = input.budget;
  const callsFactor: Record<RlmExecutionStrategy, number> = {
    direct: 0, targeted_inspection: 0.75, map_reduce: 1.5, hierarchical: 1.5, recursive_delegation: 1.5,
    iterative_refinement: 1.25, evidence_aggregation: 1.5, contradiction_discovery: 1.25, cross_source_synthesis: 1.5,
  };
  const modelFactor: Record<RlmExecutionStrategy, number> = {
    direct: 0, targeted_inspection: 0.75, map_reduce: 1.5, hierarchical: 1.25, recursive_delegation: 1.5,
    iterative_refinement: 1.25, evidence_aggregation: 1.25, contradiction_discovery: 1.25, cross_source_synthesis: 1.5,
  };
  const depthCap: Record<RlmExecutionStrategy, number> = {
    direct: 0, targeted_inspection: 1, map_reduce: 2, hierarchical: 2, recursive_delegation: 3,
    iterative_refinement: 1, evidence_aggregation: 2, contradiction_discovery: 2, cross_source_synthesis: 2,
  };
  return {
    strategy: input.strategy,
    // Strategy factors only allocate less of the authorised budget, never more.
    maxCalls: Math.max(1, Math.min(budget.maxCalls, Math.ceil(budget.maxCalls * callsFactor[input.strategy]))),
    maxDepth: Math.max(0, Math.min(budget.maxDepth, depthCap[input.strategy])),
    maxModelCalls: Math.max(1, Math.min(budget.maxModelCalls, Math.ceil(budget.maxModelCalls * modelFactor[input.strategy]))),
    guidance: STRATEGY_GUIDANCE[input.strategy],
    reason: `${input.strategy} budget: calls ${Math.min(budget.maxCalls * 2, Math.ceil(budget.maxCalls * callsFactor[input.strategy]))}, depth ${Math.min(budget.maxDepth, depthCap[input.strategy])}, model calls ${Math.min(budget.maxModelCalls * 2, Math.ceil(budget.maxModelCalls * modelFactor[input.strategy]))}`,
  };
}

export interface RlmDecisionPlan {
  readonly decision: RlmDecision;
  readonly applicability: RlmApplicability;
  readonly strategy: RlmExecutionStrategy;
  readonly strategyReason: string;
  readonly reason: string;
}

/**
 * Full decision used by the runtime: the existing threshold decision, an
 * applicability assessment and a strategy. A recommendation caused only by a
 * weak applicability score is demoted to `available`, because forcing
 * recursive overhead on a task that direct execution solves cheaper is a
 * regression, not an improvement.
 */
export function planRlmDecision(input: RlmApplicabilityInput): RlmDecisionPlan {
  const applicability = assessRlmApplicability(input);
  const base = decideRlm(input);
  let decision = base;
  if (
    base.mode === 'recommended'
    && input.requested !== 'always'
    && input.externalChars < LARGE_CORPUS_CHARS
    && applicability.pressure < (input.pressureThreshold ?? PRESSURE_LIMIT)
    && applicability.score < 0.4
  ) {
    decision = {
      mode: 'available',
      pressure: base.pressure,
      reason: `${base.reason} Applicability is low (${applicability.score}); direct execution is expected to be cheaper, so exploration stays optional.`,
    };
  }
  const selected = selectRlmStrategy(input, decision, applicability);
  return {
    decision,
    applicability,
    strategy: selected.strategy,
    strategyReason: selected.reason,
    reason: `${decision.reason}${decision.mode !== 'off' && selected.strategy !== 'direct' ? ` Strategy: ${selected.strategy} — ${selected.reason}` : ''}`,
  };
}
