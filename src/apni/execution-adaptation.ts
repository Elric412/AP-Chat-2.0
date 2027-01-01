/**
 * Translate a compiled APNI bridge turn into the execution contract's typed
 * adaptation input. This adapter carries recommendations only; the contract
 * resolver validates and composes them against the baseline policy.
 */

import type { ApniBridgeTurn, ApniTurnInput } from './chat-bridge';
import type { InteractionSurface } from './types';
import type { ApniAdaptationInput, ApniAdaptationMode, ApniContextAdaptationSnapshot, ExecutionSurface } from '../execution/contract';
import { DEFAULT_CONTEXT_PRIORITY, type ContextRetrievalRecommendation } from './context-intel';
import type { ApniContextSourceKind } from './types';

export interface ApniContractAdaptationOptions {
  readonly baselineMemoryBudgetChars?: number | null;
  readonly currentModelId?: string | null;
  readonly allowModelRecommendation?: boolean;
  readonly surface?: ExecutionSurface;
  readonly mode?: ApniAdaptationMode;
  readonly rlmSupported?: boolean;
  readonly memoryBudgetSupported?: boolean;
  readonly contextAdviceSupported?: boolean;
  readonly skillsSupported?: boolean;
}

/** Build the contract adaptation input, or null when APNI produced no policy. */
export function apniAdaptationForContract(
  turn: ApniBridgeTurn,
  options: ApniContractAdaptationOptions = {},
): ApniAdaptationInput | null {
  if (!turn.enabled || turn.policyId === null) return null;
  return {
    enabled: true,
    mode: options.mode ?? turn.mode,
    policyId: turn.policyId,
    policyFingerprint: turn.policyFingerprint,
    surface: options.surface ?? turn.surface,
    surfaceIdentity: turn.surfaceIdentity,
    taskType: turn.taskType,
    complexity: turn.complexity,
    directive: turn.directive,
    withheldTools: [...turn.withheldTools],
    recommendedTools: [...turn.recommendedTools],
    recommendedSkills: [...turn.recommendedSkills],
    memoryBudgetChars: turn.memoryBudgetChars,
    memoryBudgetSupported: options.memoryBudgetSupported !== false,
    contextAdviceSupported: options.contextAdviceSupported !== false,
    skillsSupported: options.skillsSupported !== false,
    recommendedModelId: turn.recommendedModelId,
    contextAdvice: {
      learned: turn.contextAdvice.learned,
      memoryBudgetMultiplier: turn.contextAdvice.memoryBudgetMultiplier,
      sourcePriority: [...turn.contextAdvice.sourcePriority],
      sourceWeights: { ...turn.contextAdvice.sourceWeights },
      memoryUtility: turn.contextAdvice.memoryUtility,
      depthCap: turn.contextAdvice.depthCap,
      note: turn.contextAdvice.note,
    },
    rlmRecommendation: {
      mode: turn.rlmRecommendation.mode,
      strategy: turn.rlmRecommendation.strategy,
      reason: turn.rlmRecommendation.reason,
      thresholdOffset: turn.rlmRecommendation.thresholdOffset,
    },
    planStrategy: turn.planStrategy ?? null,
    verification: turn.verification ?? null,
    delegationRecommendation: turn.delegationRecommendation ?? null,
    allowModelRecommendation: options.allowModelRecommendation === true,
    currentModelId: options.currentModelId ?? null,
    rlmSupported: options.rlmSupported === true,
  };
}

/** Context for APNI failure fallback: the bridge returns DISABLED and the run keeps its baseline contract. */
export function surfaceForApniTurn(input: Pick<ApniTurnInput, 'surface' | 'agentMode'>): InteractionSurface {
  return input.surface ?? (input.agentMode === true ? 'agent' : 'chat');
}

/** Rehydrate the typed context recommendation recorded in a contract snapshot. */
export function contextAdviceFromContract(
  snapshot: ApniContextAdaptationSnapshot | null,
): ContextRetrievalRecommendation | null {
  if (!snapshot) return null;
  const allowed = new Set<string>(DEFAULT_CONTEXT_PRIORITY);
  const sourcePriority = snapshot.sourcePriority.filter((kind): kind is ApniContextSourceKind => allowed.has(kind));
  const sourceWeights: Partial<Record<ApniContextSourceKind, number>> = {};
  for (const [kind, weight] of Object.entries(snapshot.sourceWeights)) {
    if (allowed.has(kind)) sourceWeights[kind as ApniContextSourceKind] = weight;
  }
  return {
    sourcePriority,
    sourceWeights,
    memoryBudgetMultiplier: snapshot.memoryBudgetMultiplier,
    depthCap: snapshot.depthCap,
    memoryUtility: snapshot.memoryUtility,
    learned: snapshot.learned,
    note: snapshot.note,
  };
}
