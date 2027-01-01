/**
 * Chat integration bridge.
 *
 * Both chat transports call this, so the browser and the server share one
 * policy semantics: the same compiler, the same consent rules, the same outcome
 * recorder. The only difference is the store the engine writes to.
 *
 * APNI must never break a turn. Every function here is fail-open: a storage or
 * learning error is reported once as a note and the turn proceeds with its
 * static behaviour. That is a degraded *adaptation*, never a degraded security
 * decision — this bridge cannot grant anything.
 */

import { ApniEngine, type CompleteTurnRlmInput } from './engine';
import { isMemoryLearningEnabled } from '../memory/capability';
import type { ContinualLearningPort } from './continual';
import { MemoryApniStore } from './store';
import { detectCorrection } from './preferences';
import { browserApni, APNI_LOCAL_IDENTITY } from './browser';
import { NEUTRAL_CONTEXT_ADVICE, type ContextRetrievalRecommendation } from './context-intel';
import {
  GLOBAL_SCOPE,
  type ApniContextSourceKind,
  type ApniMode,
  type ApniTaskType,
  type EpisodeOutcome,
  type EpisodeResearchEvidence,
  type EpisodeSwarmEvidence,
  type EpisodeToolOutcome,
  type FrictionKind,
  type InteractionSurface,
  type RlmPolicyRecommendation,
  type VerificationMethod,
} from './types';
import type { CounterfactualInput } from './experiential';
import type { AdaptiveCategory, AdaptiveComplexity, AdaptiveStage } from '../profiles/adaptive/types';

export interface ApniTurnInput {
  readonly userId?: string;
  readonly tenantId?: string;
  readonly conversationId: string | null;
  readonly projectId: string | null;
  readonly missionId: string | null;
  /**
   * Explicit interaction surface: chat, agent, research, swarm, job or mission.
   * Transport target (browser/server) is chosen by beginBrowser/beginServer and
   * is never used as the surface. Falls back to agentMode only for callers that
   * predate explicit surfaces.
   */
  readonly surface?: InteractionSurface;
  /** @deprecated Pass `surface` instead; kept for backward compatibility. */
  readonly agentMode?: boolean;
  readonly category: AdaptiveCategory;
  readonly complexity: AdaptiveComplexity;
  readonly stage: AdaptiveStage;
  readonly prompt: string;
  readonly modelId: string | null;
  readonly providerId: string | null;
  readonly profileId: string | null;
  /** Concrete transport/executor identity, e.g. `server-chat` or `research-executor`. */
  readonly surfaceIdentity?: string;
  readonly availableTools: readonly string[];
  readonly candidateModelIds: readonly string[];
  readonly baseMemoryBudgetChars: number;
  readonly authorizationCeiling: string;
  readonly memoryConsent: boolean;
  /** Measured context shape; optional so existing callers stay valid. */
  readonly externalChars?: number;
  readonly largestSourceChars?: number;
  readonly sourceCount?: number;
  readonly independentRegions?: number;
  readonly historyTokens?: number;
  readonly contextWindowTokens?: number;
  readonly rlmSubcallAvailable?: boolean;
  readonly rlmRequested?: 'auto' | 'off' | 'always';
  readonly rlmBaseThreshold?: number;
}

export interface ApniBridgeTurn {
  /** False when APNI is off, unsupported or failed. Callers then use static behaviour. */
  readonly enabled: boolean;
  readonly policyId: string | null;
  readonly policyFingerprint: string | null;
  readonly mode: ApniMode;
  readonly surface: InteractionSurface;
  readonly surfaceIdentity: string;
  readonly taskType: ApniTaskType;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly directive: string;
  readonly memoryBudgetChars: number | null;
  readonly withheldTools: readonly string[];
  readonly recommendedModelId: string | null;
  readonly recommendedTools: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly contextAdvice: ContextRetrievalRecommendation;
  readonly rlmRecommendation: RlmPolicyRecommendation;
  /** Concrete planning workflow when adaptive evidence selected one. */
  readonly planStrategy?: string | null;
  /** Preferred verification method; the contract may only raise its policy. */
  readonly verification?: {
    readonly intensity: string;
    readonly preferredMethod: string;
    readonly requireIndependentReview: boolean;
  } | null;
  /** Delegation guidance; the contract may only narrow its ceilings. */
  readonly delegationRecommendation?: string | null;
  readonly notes: readonly string[];
  readonly suggestions: readonly { readonly id: string; readonly title: string; readonly detail: string }[];
}

const DISABLED_RLM: RlmPolicyRecommendation = Object.freeze({
  mode: 'off',
  strategy: 'direct',
  reason: 'APNI is disabled or failed open for this turn.',
  thresholdOffset: 0,
});

const DISABLED: ApniBridgeTurn = Object.freeze({
  enabled: false,
  policyId: null,
  policyFingerprint: null,
  mode: 'off',
  surface: 'chat',
  surfaceIdentity: '',
  taskType: 'general',
  complexity: 'medium',
  directive: '',
  memoryBudgetChars: null,
  withheldTools: [],
  recommendedModelId: null,
  recommendedTools: [],
  recommendedSkills: [],
  contextAdvice: NEUTRAL_CONTEXT_ADVICE,
  rlmRecommendation: DISABLED_RLM,
  planStrategy: null,
  verification: null,
  delegationRecommendation: null,
  notes: [],
  suggestions: [],
});

export interface ApniOutcomeInput {
  readonly policyId: string;
  readonly conversationId: string | null;
  readonly projectId: string | null;
  readonly missionId: string | null;
  readonly category: AdaptiveCategory;
  readonly complexity: AdaptiveComplexity;
  readonly prompt: string;
  /** Precomputed prompt digest for recovery paths that do not keep raw prompts. */
  readonly promptDigest?: string;
  readonly components: {
    readonly modelId: string | null;
    readonly providerId: string | null;
    readonly profileId: string | null;
    readonly skills: readonly string[];
    readonly tools: readonly string[];
    readonly strategy: string;
    readonly agentRole?: string | null;
  };
  readonly outcome: {
    readonly completed: boolean;
    readonly verified: boolean;
    readonly verificationMethod: VerificationMethod;
    readonly userCorrected: boolean;
    readonly userAccepted: boolean | null;
    readonly tokens: number;
    readonly latencyMs: number;
    readonly costUsd: number;
    readonly failureKinds?: readonly FrictionKind[];
    readonly lifecycle?: NonNullable<EpisodeOutcome['lifecycle']>;
    readonly toolOutcomes?: readonly EpisodeToolOutcome[];
  };
  readonly toolOutcomes?: readonly EpisodeToolOutcome[];
  readonly startedAt: number;
  readonly evidenceIds: readonly string[];
  readonly surfaceIdentity?: string;
  readonly runId?: string;
  readonly logicalRunId?: string;
  readonly parentExecutionId?: string | null;
  readonly parentEpisodeId?: string | null;
  readonly contextSnapshotId?: string | null;
  readonly verificationIndependent?: boolean;
  readonly rlm?: CompleteTurnRlmInput;
  readonly contextSources?: readonly { readonly sourceKind: ApniContextSourceKind; readonly tokens: number }[];
  readonly research?: EpisodeResearchEvidence;
  readonly swarm?: EpisodeSwarmEvidence;
  readonly counterfactual?: CounterfactualInput;
}

/** Explicit surface resolution; boolean fallback exists only for legacy callers. */
export function resolveApniSurface(input: { readonly surface?: InteractionSurface; readonly agentMode?: boolean }): InteractionSurface {
  if (input.surface !== undefined) return input.surface;
  return input.agentMode === true ? 'agent' : 'chat';
}

function taskTypeFor(category: AdaptiveCategory): ApniTaskType {
  return category;
}

function summarize(
  result: ReturnType<ApniEngine['beginTurn']>,
  surface: InteractionSurface,
  meta: { readonly surfaceIdentity: string; readonly taskType: ApniTaskType; readonly complexity: 'low' | 'medium' | 'high' },
): ApniBridgeTurn {
  const policy = result.policy;
  return {
    enabled: true,
    policyId: policy.id,
    policyFingerprint: policy.fingerprint,
    mode: policy.mode,
    surface: policy.surface ?? surface,
    surfaceIdentity: meta.surfaceIdentity,
    taskType: meta.taskType,
    complexity: meta.complexity,
    directive: result.directive,
    memoryBudgetChars: result.memoryBudgetChars,
    withheldTools: result.withheldTools,
    recommendedModelId: result.recommendedModelId,
    recommendedTools: result.recommendedTools,
    recommendedSkills: policy.intelligence.recommendedSkills ?? [],
    contextAdvice: result.contextAdvice,
    rlmRecommendation: result.rlmRecommendation,
    planStrategy: policy.execution.planStrategy ?? null,
    verification: policy.verification.preferredMethod && policy.verification.intensity !== 'none'
      ? {
        intensity: policy.verification.intensity,
        preferredMethod: policy.verification.preferredMethod,
        requireIndependentReview: policy.verification.requireIndependentReview,
      }
      : null,
    delegationRecommendation: policy.intelligence.delegationRecommendation ?? null,
    notes: result.notes,
    suggestions: result.suggestions.map((suggestion) => ({ id: suggestion.id, title: suggestion.title, detail: suggestion.detail })),
  };
}

function beginWith(engine: ApniEngine, input: ApniTurnInput): ApniBridgeTurn {
  const userId = input.userId ?? APNI_LOCAL_IDENTITY.userId;
  const surface = resolveApniSurface(input);
  return summarize(engine.beginTurn({
    userId,
    tenantId: input.tenantId ?? APNI_LOCAL_IDENTITY.tenantId,
    conversationId: input.conversationId,
    projectId: input.projectId,
    missionId: input.missionId,
    surface,
    stage: input.stage,
    taskType: taskTypeFor(input.category),
    complexity: input.complexity,
    prompt: input.prompt,
    modelId: input.modelId,
    providerId: input.providerId,
    profileId: input.profileId,
    availableTools: input.availableTools,
    candidateModelIds: input.candidateModelIds,
    baseMemoryBudgetChars: input.baseMemoryBudgetChars,
    authorizationCeiling: input.authorizationCeiling,
    memoryConsent: input.memoryConsent,
    ...(input.externalChars !== undefined ? { externalChars: input.externalChars } : {}),
    ...(input.largestSourceChars !== undefined ? { largestSourceChars: input.largestSourceChars } : {}),
    ...(input.sourceCount !== undefined ? { sourceCount: input.sourceCount } : {}),
    ...(input.independentRegions !== undefined ? { independentRegions: input.independentRegions } : {}),
    ...(input.historyTokens !== undefined ? { historyTokens: input.historyTokens } : {}),
    ...(input.contextWindowTokens !== undefined ? { contextWindowTokens: input.contextWindowTokens } : {}),
    ...(input.rlmSubcallAvailable !== undefined ? { rlmSubcallAvailable: input.rlmSubcallAvailable } : {}),
    ...(input.rlmRequested !== undefined ? { rlmRequested: input.rlmRequested } : {}),
    ...(input.rlmBaseThreshold !== undefined ? { rlmBaseThreshold: input.rlmBaseThreshold } : {}),
  }), surface, {
    surfaceIdentity: input.surfaceIdentity ?? '',
    taskType: taskTypeFor(input.category),
    complexity: input.complexity,
  });
}

/** The browser path. Returns a disabled turn instead of throwing. */
export function beginBrowserApniTurn(input: ApniTurnInput): ApniBridgeTurn {
  if (!isMemoryLearningEnabled(input.userId)) return DISABLED;
  try {
    if (typeof window === 'undefined') return DISABLED;
    const { engine } = browserApni();
    if (engine.controls.mode === 'off') return DISABLED;
    return beginWith(engine, input);
  } catch (error) {
    console.warn('[apni] begin failed; the turn runs with static behaviour', error);
    return DISABLED;
  }
}

export function finishBrowserApniTurn(input: ApniOutcomeInput): void {
  if (!isMemoryLearningEnabled()) return;
  try {
    if (typeof window === 'undefined') return;
    const { engine } = browserApni();
    completeWith(engine, input);
  } catch (error) {
    console.warn('[apni] outcome recording failed; the turn stays complete', error);
  }
}

function completeWith(engine: ApniEngine, input: ApniOutcomeInput): void {
  engine.completeTurn({
    policyId: input.policyId,
    conversationId: input.conversationId,
    projectId: input.projectId,
    missionId: input.missionId,
    taskType: taskTypeFor(input.category),
    complexity: input.complexity,
    promptDigest: input.promptDigest ?? hashPrompt(input.prompt),
    components: { ...input.components, recipeId: null },
    outcome: {
      completed: input.outcome.completed,
      verified: input.outcome.verified,
      verificationMethod: input.outcome.verificationMethod,
      failureKinds: [...(input.outcome.failureKinds ?? [])],
      userCorrected: input.outcome.userCorrected,
      userAccepted: input.outcome.userAccepted,
      tokens: input.outcome.tokens,
      latencyMs: input.outcome.latencyMs,
      costUsd: input.outcome.costUsd,
      ...(input.outcome.lifecycle !== undefined ? { lifecycle: input.outcome.lifecycle } : {}),
    },
    startedAt: input.startedAt,
    evidenceIds: input.evidenceIds,
    ...(input.toolOutcomes !== undefined
      ? { toolOutcomes: input.toolOutcomes.map((tool) => ({ ...tool })) }
      : input.outcome.toolOutcomes !== undefined
        ? { toolOutcomes: input.outcome.toolOutcomes.map((tool) => ({ ...tool })) }
        : {}),
    ...(input.surfaceIdentity !== undefined ? { surfaceIdentity: input.surfaceIdentity } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.logicalRunId !== undefined ? { logicalRunId: input.logicalRunId } : {}),
    ...(input.parentExecutionId !== undefined ? { parentExecutionId: input.parentExecutionId } : {}),
    ...(input.parentEpisodeId !== undefined ? { parentEpisodeId: input.parentEpisodeId } : {}),
    ...(input.contextSnapshotId !== undefined ? { contextSnapshotId: input.contextSnapshotId } : {}),
    ...(input.verificationIndependent !== undefined ? { verificationIndependent: input.verificationIndependent } : {}),
    ...(input.rlm !== undefined ? { rlm: input.rlm } : {}),
    ...(input.contextSources !== undefined ? { contextSources: input.contextSources } : {}),
    ...(input.research !== undefined ? { research: input.research } : {}),
    ...(input.swarm !== undefined ? { swarm: input.swarm } : {}),
    ...(input.counterfactual !== undefined ? { counterfactual: input.counterfactual } : {}),
  });
}

/** Same prompt digest the bridge uses for episode identity. */
export function promptDigestFor(prompt: string): string {
  return hashPrompt(prompt);
}

function hashPrompt(prompt: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < prompt.length; index += 1) {
    hash ^= prompt.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

// ── Server path ──────────────────────────────────────────────────────────

/**
 * Server-side store. It is process-scoped: a multi-instance deployment would
 * need a shared store (the durable store is the natural home). This is recorded
 * in `.agent-work/apni-x/HANDOFF.md` rather than claimed as durable.
 */
const serverEngines = new Map<string, ApniEngine>();
let serverStore: MemoryApniStore | null = null;
let serverStoreFactory: ((userId: string) => MemoryApniStore) | null = null;
let serverContinualFactory: ((userId: string) => ContinualLearningPort | null) | null = null;

function serverEngine(userId: string): ApniEngine {
  const existing = serverEngines.get(userId);
  if (existing) return existing;
  if (serverStoreFactory === null && serverStore === null) serverStore = new MemoryApniStore();
  const store = serverStoreFactory !== null ? serverStoreFactory(userId) : serverStore;
  if (store === null) throw new Error('no APNI store');
  const continual = serverContinualFactory !== null ? serverContinualFactory(userId) : null;
  const engine = new ApniEngine({ store, continual });
  serverEngines.set(userId, engine);
  return engine;
}

/** Existing server engine for a user, if one has been created. Used by Intelligence OS adapters. */
export function existingServerApniEngine(userId: string): ApniEngine | null {
  return serverEngines.get(userId) ?? null;
}

/** Create the server engine lazily when a server-side adapter needs it. */
export function getOrCreateServerApniEngine(userId: string): ApniEngine {
  return serverEngine(userId);
}

export function beginServerApniTurn(input: ApniTurnInput): ApniBridgeTurn {
  if (!isMemoryLearningEnabled(input.userId)) return DISABLED;
  try {
    const engine = serverEngine(input.userId ?? 'anonymous');
    if (engine.controls.mode === 'off') return DISABLED;
    return beginWith(engine, input);
  } catch (error) {
    console.warn('[apni:server] begin failed; the run keeps static behaviour', error);
    return DISABLED;
  }
}

export function finishServerApniTurn(input: ApniOutcomeInput & { readonly userId: string }): void {
  if (!isMemoryLearningEnabled(input.userId)) return;
  try {
    completeWith(serverEngine(input.userId), input);
  } catch (error) {
    console.warn('[apni:server] outcome recording failed; the run stays complete', error);
  }
}

/**
 * Server bootstrap installs the durable store (one snapshot per user). The
 * default remains a memory store so a unit test or a surface that never calls
 * this still works. Changing the factory drops cached engines so the next turn
 * reads the durable state.
 */
export function configureServerApniStore(factory: (userId: string) => MemoryApniStore): void {
  serverStoreFactory = factory;
  serverEngines.clear();
}

/**
 * Attach the continual-learning adapter to server APNI engines. Null detaches
 * it. Changing the factory drops cached engines so the next turn gets it.
 */
export function configureServerApniContinual(factory: ((userId: string) => ContinualLearningPort | null) | null): void {
  serverContinualFactory = factory;
  serverEngines.clear();
}

/**
 * A correction phrase in a new turn is evidence about the previous answer, not
 * about this one. Used by both chat surfaces before their own turn begins.
 */
export function noteBrowserCorrection(conversationId: string | null, prompt: string): boolean {
  if (!isMemoryLearningEnabled()) return false;
  if (conversationId === null || !detectCorrection(prompt)) return false;
  try {
    if (typeof window === 'undefined') return false;
    const { engine } = browserApni();
    return engine.noteCorrection(APNI_LOCAL_IDENTITY.userId, conversationId) !== null;
  } catch (error) {
    console.warn('[apni] correction learning failed; the turn proceeds', error);
    return false;
  }
}

export function noteServerCorrection(userId: string, conversationId: string | null, prompt: string): boolean {
  if (!isMemoryLearningEnabled(userId)) return false;
  if (conversationId === null || !detectCorrection(prompt)) return false;
  try {
    return serverEngine(userId).noteCorrection(userId, conversationId) !== null;
  } catch (error) {
    console.warn('[apni:server] correction learning failed; the run proceeds', error);
    return false;
  }
}

/** Test seam: the server engines are process state. */
export function resetServerApni(): void {
  serverEngines.clear();
  serverStore = null;
  serverContinualFactory = null;
}

export const APNI_GLOBAL_SCOPE = GLOBAL_SCOPE;
