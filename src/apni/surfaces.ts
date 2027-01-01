/**
 * Unified surface experience pipeline.
 *
 * Every execution surface — chat, agent, research, swarm, jobs, missions and
 * nested child agents — reports one typed outcome. The normalizer keeps each
 * surface's identity, run identity, parent link and evidence, then records it
 * through the existing APNI engine exactly once per logical run. Child agent
 * outcomes are recorded separately so one successful child never counts as a
 * successful swarm task.
 */

import type {
  ApniTaskType,
  ChildAgentOutcome,
  EpisodeResearchEvidence,
  EpisodeSwarmEvidence,
  EpisodeToolOutcome,
  InteractionEpisode,
  InteractionSurface,
  RlmStrategy,
  VerificationMethod,
} from './types';
import type { ApniEngine, CompleteTurnInput } from './engine';
import { contentId } from './util';

export type SurfaceOutcomeStatus = 'verified' | 'completed' | 'failed' | 'aborted' | 'interrupted' | 'partial' | 'unknown';

export interface SurfaceRlmReport {
  readonly strategy: RlmStrategy;
  readonly depth: number;
  readonly recursiveOps: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly evidenceCoverage: number;
  readonly outputQuality: number;
  readonly failureMode: string | null;
  readonly contextSizeChars: number;
  readonly sourceCount: number;
  readonly independentRegions: number;
  readonly costUsd: number;
  readonly tokens: number;
}

export interface SurfaceContextUsage {
  readonly sourceKind: import('./types').ApniContextSourceKind;
  readonly tokens: number;
}

export interface SurfaceOutcomeInput {
  readonly ownerId: string;
  readonly tenantId?: string;
  readonly conversationId: string | null;
  readonly projectId: string | null;
  readonly missionId: string | null;
  readonly surface: InteractionSurface;
  /** Concrete transport/executor identity, e.g. `server-chat` or `research-executor`. */
  readonly surfaceIdentity: string;
  readonly runId: string;
  readonly logicalRunId: string;
  readonly parentExecutionId?: string | null;
  readonly parentEpisodeId?: string | null;
  readonly policyId: string;
  readonly contextSnapshotId?: string | null;
  readonly taskType: ApniTaskType;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly promptDigest: string;
  readonly components: {
    readonly modelId: string | null;
    readonly providerId: string | null;
    readonly profileId: string | null;
    readonly skills: readonly string[];
    readonly tools: readonly string[];
    readonly strategy: string;
    readonly recipeId?: string | null;
    readonly agentRole?: string | null;
  };
  readonly outcome: {
    readonly status: SurfaceOutcomeStatus;
    readonly statusLabel?: string;
    readonly verificationMethod: VerificationMethod;
    readonly verificationIndependent?: boolean;
    readonly toolOutcomes?: readonly EpisodeToolOutcome[];
    readonly failureKinds?: InteractionEpisode['outcome']['failureKinds'];
    readonly userCorrected?: boolean;
    readonly userAccepted?: boolean | null;
    readonly tokens: number;
    readonly latencyMs: number;
    readonly costUsd: number;
  };
  readonly rlm?: SurfaceRlmReport | null;
  readonly context?: readonly SurfaceContextUsage[];
  readonly research?: EpisodeResearchEvidence;
  readonly swarm?: EpisodeSwarmEvidence;
  readonly evidenceIds: readonly string[];
  readonly startedAt: number;
  readonly endedAt?: number;
}

const ABORTED_LABEL = /\b(abort|cancel|stopped by user|timed out)\b/i;

function lifecycleFor(input: SurfaceOutcomeInput): NonNullable<InteractionEpisode['outcome']['lifecycle']> {
  if (input.outcome.status === 'aborted') return 'aborted';
  if (input.outcome.status === 'interrupted') return 'interrupted';
  if (input.outcome.status === 'partial') return 'partial';
  if (input.outcome.status === 'unknown') return 'unknown';
  if (input.outcome.status === 'failed') return 'failed';
  if (input.outcome.statusLabel && ABORTED_LABEL.test(input.outcome.statusLabel) && input.outcome.status !== 'verified') return 'aborted';
  return 'completed';
}

/** Convert one surface outcome into the engine's complete-turn contract. */
export function normalizeSurfaceOutcome(input: SurfaceOutcomeInput): Omit<CompleteTurnInput, 'policyId'> & {
  readonly runId: string;
  readonly logicalRunId: string;
  readonly surfaceIdentity: string;
  readonly surface: InteractionSurface;
  readonly ownerId: string;
} & Pick<CompleteTurnInput, 'rlm' | 'contextSources' | 'research' | 'swarm'> {
  const lifecycle = lifecycleFor(input);
  const completed = lifecycle === 'completed';
  const verified = input.outcome.status === 'verified' && completed;
  return {
    ownerId: input.ownerId,
    surface: input.surface,
    surfaceIdentity: input.surfaceIdentity,
    runId: input.runId,
    logicalRunId: input.logicalRunId,
    parentExecutionId: input.parentExecutionId ?? null,
    parentEpisodeId: input.parentEpisodeId ?? null,
    contextSnapshotId: input.contextSnapshotId ?? null,
    conversationId: input.conversationId,
    projectId: input.projectId,
    missionId: input.missionId,
    taskType: input.taskType,
    complexity: input.complexity,
    promptDigest: input.promptDigest,
    components: {
      modelId: input.components.modelId,
      providerId: input.components.providerId,
      profileId: input.components.profileId,
      skills: input.components.skills,
      tools: input.components.tools,
      strategy: input.components.strategy,
      recipeId: input.components.recipeId ?? null,
      agentRole: input.components.agentRole ?? null,
    },
    outcome: {
      completed,
      verified,
      verificationMethod: input.outcome.verificationMethod,
      failureKinds: [...(input.outcome.failureKinds ?? [])],
      userCorrected: input.outcome.userCorrected ?? false,
      userAccepted: input.outcome.userAccepted ?? null,
      tokens: Math.max(0, input.outcome.tokens),
      latencyMs: Math.max(0, input.outcome.latencyMs),
      costUsd: Math.max(0, input.outcome.costUsd),
      lifecycle,
      ...(input.outcome.toolOutcomes !== undefined ? { toolOutcomes: input.outcome.toolOutcomes.map((tool) => ({ ...tool })) } : {}),
    },
    ...(input.outcome.verificationIndependent !== undefined ? { verificationIndependent: input.outcome.verificationIndependent } : {}),
    ...(input.rlm ? { rlm: input.rlm } : {}),
    ...(input.context && input.context.length > 0 ? { contextSources: input.context } : {}),
    ...(input.research ? { research: input.research } : {}),
    ...(input.swarm ? { swarm: input.swarm } : {}),
    startedAt: input.startedAt,
    evidenceIds: [...input.evidenceIds],
  };
}

export interface SurfaceRecordResult {
  readonly episode: InteractionEpisode | null;
  readonly duplicate: boolean;
  readonly note: string;
}

/**
 * Record a surface outcome through the engine. Idempotent by logical run id:
 * a retry, resume or duplicate callback for the same logical run returns the
 * original episode and changes nothing.
 */
export function recordSurfaceOutcome(engine: ApniEngine, input: SurfaceOutcomeInput): SurfaceRecordResult {
  const existing = engine.findEpisodeByLogicalRun(input.ownerId, input.logicalRunId);
  if (existing !== null) {
    return { episode: existing, duplicate: true, note: 'duplicate logical run suppressed' };
  }
  const normalized = normalizeSurfaceOutcome(input);
  const result = engine.completeTurn({
    ...normalized,
    policyId: input.policyId,
    startedAt: input.startedAt,
  });
  return { episode: result.episode, duplicate: result.note === 'duplicate finalization suppressed', note: result.note };
}

export interface ChildAgentInput {
  readonly ownerId: string;
  readonly parentEpisodeId: string | null;
  readonly parentRunId: string | null;
  readonly agentId: string;
  readonly role: string;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly surface: InteractionSurface;
  readonly modelId: string | null;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly contextProjectionTokens: number;
  readonly strategy: string;
  readonly completed: boolean;
  readonly independentlyVerified: boolean;
  readonly parentSynthesisVerified: boolean;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly handoffQuality?: number | null;
  readonly evidenceIds: readonly string[];
  readonly at: number;
}

export function draftChildOutcome(input: ChildAgentInput): ChildAgentOutcome {
  return {
    id: contentId('child', input.ownerId, input.parentRunId ?? '-', input.agentId, input.role, String(input.at)),
    ownerId: input.ownerId,
    parentEpisodeId: input.parentEpisodeId,
    parentRunId: input.parentRunId,
    agentId: input.agentId,
    role: input.role,
    taskType: input.taskType,
    projectId: input.projectId,
    surface: input.surface,
    modelId: input.modelId,
    tools: [...input.tools],
    skills: [...input.skills],
    contextProjectionTokens: Math.max(0, Math.round(input.contextProjectionTokens)),
    strategy: input.strategy,
    completed: input.completed,
    independentlyVerified: input.independentlyVerified,
    parentSynthesisVerified: input.parentSynthesisVerified,
    costUsd: Math.max(0, input.costUsd),
    latencyMs: Math.max(0, input.latencyMs),
    handoffQuality: input.handoffQuality ?? null,
    evidenceIds: [...input.evidenceIds],
    at: input.at,
  };
}

