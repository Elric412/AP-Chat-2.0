/**
 * Context intelligence adapter.
 *
 * Context Intelligence owns what enters the model request. APNI learns which
 * source categories are worth retrieving for a task and feeds that back as an
 * advisory priority order, a bounded budget narrowing and per-candidate
 * relevance weights. It never compiles context, never overrides trust or
 * provenance and never raises a budget.
 */

import type {
  ApniContextSourceKind,
  ApniMode,
  ApniTaskType,
  ContextFeedbackRecord,
  InteractionSurface,
  TurnContext,
} from './types';
import { APNI_CONTEXT_SOURCES } from './types';
import { clamp01, contentId, round, wilsonLower } from './util';

export function contextSourceKindOf(sourceType: string): ApniContextSourceKind | null {
  switch (sourceType) {
    case 'memory':
    case 'personalization':
    case 'summary':
      return 'memory';
    case 'project-brain':
    case 'environment-twin':
      return 'project_brain';
    case 'working-set':
    case 'mission-state':
    case 'execution-contract':
      return 'working_set';
    case 'conversation-history':
      return 'history';
    case 'skill':
      return 'skill';
    case 'design-system':
      return 'design_system';
    case 'research-evidence':
      return 'research_evidence';
    case 'tool-result':
    case 'file':
    case 'structured-data':
      return 'tool_result';
    default:
      return null;
  }
}

export interface ContextFeedbackInput {
  readonly ownerId: string;
  readonly policyId: string | null;
  readonly runId: string | null;
  readonly surface: InteractionSurface;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly sourceKind: ApniContextSourceKind;
  readonly tokens: number;
  readonly outcomeKind: ContextFeedbackRecord['outcomeKind'];
  readonly at: number;
  readonly evidenceIds: readonly string[];
}

/**
 * A source's usefulness is credited only by verified outcomes. An unverified
 * completion leaves it unknown instead of counting as evidence that it helped.
 */
export function recordContextFeedback(input: ContextFeedbackInput): ContextFeedbackRecord {
  const verifiedOutcome = input.outcomeKind === 'verified_success';
  const useful = input.outcomeKind === 'verified_success'
    ? true
    : input.outcomeKind === 'failure' || input.outcomeKind === 'aborted'
      ? false
      : null;
  return {
    id: contentId('ctxfb', input.ownerId, input.runId ?? input.policyId ?? 'none', input.sourceKind),
    ownerId: input.ownerId,
    policyId: input.policyId,
    surface: input.surface,
    taskType: input.taskType,
    projectId: input.projectId,
    sourceKind: input.sourceKind,
    tokens: Math.max(0, Math.round(input.tokens)),
    useful,
    verifiedOutcome,
    outcomeKind: input.outcomeKind,
    at: input.at,
    evidenceIds: [...input.evidenceIds],
  };
}

export interface ContextUtilitySummary {
  readonly sourceKind: ApniContextSourceKind;
  readonly samples: number;
  readonly judged: number;
  readonly usefulCount: number;
  readonly utility: number | null;
  readonly lowerBound: number | null;
  readonly meanTokens: number | null;
  readonly tokenEfficiency?: number | null;
}

export function contextUtilitySummary(
  records: readonly ContextFeedbackRecord[],
  filter: { readonly taskType?: ApniTaskType; readonly projectId?: string | null; readonly now?: number; readonly halfLifeDays?: number } = {},
): ContextUtilitySummary[] {
  const halfLifeMs = (filter.halfLifeDays ?? 90) * 86_400_000;
  const out: ContextUtilitySummary[] = [];
  for (const sourceKind of APNI_CONTEXT_SOURCES) {
    const matching = records.filter((record) =>
      record.sourceKind === sourceKind
      && (filter.taskType === undefined || record.taskType === filter.taskType)
      && (filter.projectId === undefined || record.projectId === filter.projectId),
    );
    if (matching.length === 0) continue;
    const judged = matching.filter((record) => record.useful !== null);
    const usefulCount = judged.filter((record) => record.useful === true).length;
    let effectiveUseful = usefulCount;
    let effectiveJudged = judged.length;
    if (filter.now !== undefined && judged.length > 0) {
      effectiveUseful = 0;
      effectiveJudged = 0;
      for (const record of judged) {
        const w = 0.5 ** (Math.max(0, filter.now - record.at) / halfLifeMs);
        effectiveJudged += w;
        if (record.useful === true) effectiveUseful += w;
      }
    }
    const meanTokens = Math.round(matching.reduce((total, record) => total + record.tokens, 0) / matching.length);
    const utility = judged.length === 0 ? null : round(effectiveUseful / Math.max(0.0001, effectiveJudged));
    out.push({
      sourceKind,
      samples: matching.length,
      judged: judged.length,
      usefulCount,
      utility,
      lowerBound: judged.length === 0 ? null : round(wilsonLower(effectiveUseful, effectiveJudged)),
      meanTokens,
      tokenEfficiency: utility === null || meanTokens <= 0 ? null : round((utility * 1000) / meanTokens, 4),
    });
  }
  return out;
}

export interface ContextRetrievalRecommendation {
  readonly sourcePriority: readonly ApniContextSourceKind[];
  /** Per-source weight in [0.6, 1]. Never above 1: APNI only narrows. */
  readonly sourceWeights: Readonly<Partial<Record<ApniContextSourceKind, number>>>;
  readonly memoryBudgetMultiplier: number;
  readonly depthCap: 'shallow' | 'standard' | 'deep';
  readonly memoryUtility: number | null;
  readonly learned: boolean;
  readonly note: string;
}

export const DEFAULT_CONTEXT_PRIORITY: readonly ApniContextSourceKind[] = Object.freeze([
  'memory', 'semantic', 'procedural', 'project_brain', 'working_set', 'research_evidence', 'skill', 'design_system', 'history', 'tool_result',
]);

/** Neutral advice used when APNI is disabled or failed open. */
export const NEUTRAL_CONTEXT_ADVICE: ContextRetrievalRecommendation = Object.freeze({
  sourcePriority: DEFAULT_CONTEXT_PRIORITY,
  sourceWeights: {},
  memoryBudgetMultiplier: 1,
  depthCap: 'deep',
  memoryUtility: null,
  learned: false,
  note: 'No APNI context advice; static context behaviour applies.',
});

/**
 * Turn measured source utility into a bounded recommendation.
 *
 * A category with fewer than three judged outcomes keeps the neutral weight 1
 * unless a task-level prior across projects has sufficient evidence (at least
 * 5 judged outcomes). Nothing here can lift a weight above the baseline, and
 * the memory budget can only stay equal or shrink.
 */
export function contextRetrievalRecommendation(
  records: readonly ContextFeedbackRecord[],
  input: {
    readonly context: Pick<TurnContext, 'taskType' | 'projectId'>;
    readonly apniMode: ApniMode;
    readonly consent: boolean;
    readonly now?: number;
  },
): ContextRetrievalRecommendation {
  const learnedAllowed = input.apniMode === 'adaptive' && input.consent;
  if (!learnedAllowed) {
    const summaries = contextUtilitySummary(records, { taskType: input.context.taskType, ...(input.now !== undefined ? { now: input.now } : {}) });
    const memory = summaries.find((entry) => entry.sourceKind === 'memory');
    return {
      sourcePriority: DEFAULT_CONTEXT_PRIORITY,
      sourceWeights: {},
      memoryBudgetMultiplier: 1,
      depthCap: 'deep',
      memoryUtility: memory?.utility ?? null,
      learned: false,
      note: 'APNI context adaptation is not active in this mode; static context behaviour applies.',
    };
  }
  const relevant = contextUtilitySummary(records, {
    taskType: input.context.taskType,
    projectId: input.context.projectId,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  const taskFallback = input.context.projectId !== null
    ? contextUtilitySummary(records, {
      taskType: input.context.taskType,
      ...(input.now !== undefined ? { now: input.now } : {}),
    })
    : [];
  const sourceWeights: Partial<Record<ApniContextSourceKind, number>> = {};
  const scored: { kind: ApniContextSourceKind; score: number }[] = [];
  const considered = new Set<ApniContextSourceKind>();
  for (const summary of relevant) {
    considered.add(summary.sourceKind);
    if (summary.judged >= 3 && summary.lowerBound !== null && summary.utility !== null) {
      const weight = summary.lowerBound < 0.4 ? round(clamp01(0.6 + summary.lowerBound * 0.5)) : 1;
      sourceWeights[summary.sourceKind] = weight;
      scored.push({ kind: summary.sourceKind, score: summary.lowerBound });
      continue;
    }
    const prior = taskFallback.find((entry) => entry.sourceKind === summary.sourceKind);
    if (prior && prior.judged >= 5 && prior.lowerBound !== null) {
      const weight = prior.lowerBound < 0.4 ? round(clamp01(0.7 + prior.lowerBound * 0.4)) : 1;
      sourceWeights[summary.sourceKind] = weight;
      scored.push({ kind: summary.sourceKind, score: round(prior.lowerBound * 0.9) });
    } else {
      scored.push({ kind: summary.sourceKind, score: 0.5 });
    }
  }
  for (const prior of taskFallback) {
    if (considered.has(prior.sourceKind)) continue;
    if (prior.judged >= 5 && prior.lowerBound !== null) {
      const weight = prior.lowerBound < 0.4 ? round(clamp01(0.7 + prior.lowerBound * 0.4)) : 1;
      sourceWeights[prior.sourceKind] = weight;
      scored.push({ kind: prior.sourceKind, score: round(prior.lowerBound * 0.9) });
    }
  }
  const known = new Set(scored.map((entry) => entry.kind));
  const priority = [
    ...scored.sort((left, right) => right.score - left.score).map((entry) => entry.kind),
    ...DEFAULT_CONTEXT_PRIORITY.filter((kind) => !known.has(kind)),
  ];
  const memoryEntries = relevant.filter((entry) => entry.sourceKind === 'memory' || entry.sourceKind === 'semantic' || entry.sourceKind === 'procedural');
  const judged = memoryEntries.reduce((total, entry) => total + entry.judged, 0);
  const memoryUseful = memoryEntries.reduce((total, entry) => total + entry.usefulCount, 0);
  const memoryUtility = judged >= 3 ? round(memoryUseful / judged) : null;
  const memoryBudgetMultiplier = memoryUtility === null
    ? 1
    : round(Math.min(1, Math.max(0.65, 0.65 + memoryUtility * 0.35)));
  const depthCap: ContextRetrievalRecommendation['depthCap'] = memoryUtility !== null && judged >= 4 && memoryUtility < 0.35
    ? 'standard'
    : 'deep';
  return {
    sourcePriority: priority,
    sourceWeights,
    memoryBudgetMultiplier,
    depthCap,
    memoryUtility,
    learned: judged >= 3 || Object.keys(sourceWeights).length > 0,
    note: memoryUtility === null
      ? Object.keys(sourceWeights).length > 0
        ? 'Applied hierarchical task-level context utility prior while project evidence accumulates.'
        : 'Not enough verified retrieval outcomes yet; source priority stays at its default.'
      : `Memory utility ${round(memoryUtility)} over ${judged} judged outcome(s); budget multiplier ${memoryBudgetMultiplier}, never above 1.`,
  };
}

export interface ContextAdaptedCandidate {
  readonly sourceType: string;
  readonly mandatory: boolean;
  readonly trust: string;
  readonly relevance: number;
  readonly value: number;
}

/**
 * Re-weight optional retrieved candidates by learned source utility.
 *
 * Mandatory, system, user and runtime-state candidates are never touched, and
 * trust is never changed: this is relevance shaping, not an authority edit.
 */
export function applyContextAdaptation<T extends ContextAdaptedCandidate>(
  candidates: readonly T[],
  recommendation: ContextRetrievalRecommendation,
): T[] {
  if (!recommendation.learned || Object.keys(recommendation.sourceWeights).length === 0) return [...candidates];
  return candidates.map((candidate) => {
    if (candidate.mandatory) return candidate;
    if (candidate.trust === 'trusted-system' || candidate.trust === 'authorized-user' || candidate.trust === 'runtime-state') return candidate;
    const kind = contextSourceKindOf(candidate.sourceType);
    if (kind === null) return candidate;
    const weight = recommendation.sourceWeights[kind];
    if (weight === undefined || weight >= 1) return candidate;
    return {
      ...candidate,
      relevance: round(clamp01(candidate.relevance * weight)),
      value: round(clamp01(candidate.value * weight)),
    };
  });
}

/** Which source categories were actually present in a compiled context. */
export function contextSourcesFromSnapshot(
  components: readonly { readonly sourceType: string; readonly tokens: number }[],
): { readonly sourceKind: ApniContextSourceKind; readonly tokens: number }[] {
  const totals = new Map<ApniContextSourceKind, number>();
  for (const component of components) {
    const kind = contextSourceKindOf(component.sourceType);
    if (kind === null) continue;
    totals.set(kind, (totals.get(kind) ?? 0) + Math.max(0, component.tokens));
  }
  return [...totals.entries()].map(([sourceKind, tokens]) => ({ sourceKind, tokens }));
}
