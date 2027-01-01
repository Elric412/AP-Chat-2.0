/**
 * Continual Learning adapter.
 *
 * Continual Learning (`src/intelligence/learning/`) owns experience records,
 * lesson extraction, procedures and consolidation. APNI owns adaptation policy
 * and emits typed episodes. This adapter maps an APNI episode onto the existing
 * `RunExperience` contract, records it idempotently, and runs the existing
 * slow path at a bounded cadence. It never writes a second learning store.
 */

import { PROVIDER_IDS, type ProviderId } from '../types/models';
import { buildExperience } from '../intelligence/learning/collector';
import { ExperienceLedger, type CollectExperienceInput } from '../intelligence/learning/collector';
import { LessonEngine } from '../intelligence/learning/lessons';
import { consolidate } from '../intelligence/learning/memory';
import type { EvidenceSource, ExperienceOutcome, IntelligenceStore, IntelligenceSurface, RunExperience, ToolObservationState } from '../intelligence/types';
import { taskCategoryFor } from './rlm-intel';
import type { InteractionEpisode } from './types';

export interface ContinualCaptureMeta {
  readonly surface: IntelligenceSurface;
  readonly rlm?: {
    readonly used: boolean;
    readonly calls: number;
    readonly modelCalls: number;
    readonly tokens: number;
    readonly costUsd: number;
  };
}

export interface ContinualSlowReport {
  readonly extracted: number;
  readonly adopted: number;
  readonly procedures: number;
  readonly factsMerged: number;
  readonly factsPruned: number;
  readonly lessonsRetired: number;
}

export interface ContinualLearningPort {
  /** Record one APNI episode as a continual-learning experience. Idempotent by episode id. */
  capture(episode: InteractionEpisode, meta: ContinualCaptureMeta): Promise<RunExperience | null>;
  /** Run the existing consolidation/extraction slow path. */
  slowLearn(): Promise<ContinualSlowReport>;
}

const PROVIDER_VALUES = new Set<string>(Object.values(PROVIDER_IDS));

function providerFor(providerId: string | null): ProviderId | 'harness' {
  if (providerId !== null && PROVIDER_VALUES.has(providerId)) {
    // The set is built from the exhaustive provider union, so membership is proof of type.
    return providerId as ProviderId;
  }
  return 'harness';
}

const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'run_shell', 'run_code', 'reset_sandbox']);

function outcomeLabel(episode: InteractionEpisode): ExperienceOutcome {
  const lifecycle = episode.outcome.lifecycle;
  if (lifecycle === 'aborted') return 'aborted';
  if (lifecycle === 'interrupted') return 'interrupted';
  if (lifecycle === 'partial') return 'partial';
  if (lifecycle === 'unknown') return 'unknown';
  if (lifecycle === 'failed') return 'failed';
  if (episode.outcome.verified && episode.outcome.completed) return 'verified';
  if (episode.outcome.completed) return 'completed';
  return 'failed';
}

function verificationPassed(episode: InteractionEpisode): boolean | null {
  // Only an explicit passing verification counts. A failed task did not
  // necessarily run a failed check, so failure is never inferred here.
  return episode.outcome.verified && episode.outcome.completed ? true : null;
}

function evidenceSourceFor(episode: InteractionEpisode): EvidenceSource {
  // Research evidence is its own provenance class: a research run can complete
  // while its claims stay provisional, so it is never relabelled as a test or
  // independent validation result.
  if (episode.research) return 'research_evidence';
  if (episode.outcome.userCorrected) return 'user_feedback';
  if (episode.outcome.verified && episode.outcome.completed) {
    return episode.verificationIndependent ? 'independent_validation' : 'automated_tests';
  }
  if ((episode.toolOutcomes ?? episode.outcome.toolOutcomes ?? []).some((tool) => tool.observed !== false && tool.status !== 'unobserved')) {
    return 'tool_execution';
  }
  return 'none';
}

export function toCollectExperienceInput(
  episode: InteractionEpisode,
  meta: ContinualCaptureMeta,
): CollectExperienceInput {
  const totalTokens = Math.max(0, Math.round(episode.outcome.tokens));
  const recordedTools = episode.toolOutcomes ?? episode.outcome.toolOutcomes;
  const invocations = recordedTools !== undefined && recordedTools.length > 0
    ? recordedTools.map((tool) => ({
        toolName: tool.toolName,
        status: tool.observed === false || tool.status === 'unobserved' ? 'unobserved' as const : tool.status,
        ...(tool.errorCategory ? { errorCategory: tool.errorCategory } : {}),
        durationMs: Math.max(0, tool.durationMs ?? 0),
        attempts: Math.max(0, tool.attempts ?? 0),
        ...(tool.invocationId ? { invocationId: tool.invocationId } : {}),
        observed: tool.observed && tool.status !== 'unobserved',
      }))
    : episode.components.tools.map((toolName) => ({
        // No tool result was reported: keep the tool name but mark it
        // unobserved instead of inventing success or failure from the task.
        toolName,
        status: 'unobserved' as const,
        durationMs: 0,
        attempts: 0,
        observed: false,
      }));
  const observedCount = invocations.filter((invocation) => invocation.status !== 'unobserved' && invocation.observed).length;
  const toolObservations: ToolObservationState = invocations.length === 0
    ? 'unobserved'
    : observedCount === invocations.length
      ? 'observed'
      : observedCount === 0
        ? 'unobserved'
        : 'partial';
  return {
    scope: episode.ownerId,
    surface: meta.surface,
    goal: `${episode.taskType} task ${episode.promptDigest}`,
    provider: providerFor(episode.components.providerId),
    model: episode.components.modelId ?? 'unknown',
    startedAt: episode.startedAt,
    finishedAt: episode.endedAt,
    outcome: outcomeLabel(episode),
    verificationPassed: verificationPassed(episode),
    iterations: 1,
    replans: episode.outcome.failureKinds.includes('strategy_problem') ? 1 : 0,
    invocations,
    provenance: {
      source: episode.research ? 'research-assessment' : 'apni-episode',
      inferred: false,
      observedTask: true,
      toolObservations,
      verified: verificationPassed(episode),
      evidenceSource: evidenceSourceFor(episode),
      ...(episode.outcome.lifecycle !== undefined ? { lifecycle: episode.outcome.lifecycle } : {}),
    },
    usage: {
      inputTokens: Math.round(totalTokens * 0.7),
      outputTokens: totalTokens - Math.round(totalTokens * 0.7),
      totalTokens,
    },
    rlm: meta.rlm ?? { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    feedback: episode.outcome.userCorrected
      ? 'correction'
      : episode.outcome.userAccepted === false
        ? 'rejection'
        : episode.outcome.userAccepted === true
          ? 'praise'
          : 'none',
    category: taskCategoryFor(episode.taskType),
    sensitivity: 'normal',
  };
}

/**
 * Build the adapter against the existing continual-learning store.
 *
 * `scope` must match the current user's isolation scope; `episode.ownerId` is
 * not assumed to equal it, so a caller passes the scope the store is keyed by.
 */
export function createContinualLearningBridge(options: {
  readonly store: IntelligenceStore;
  readonly scope: string;
  /** When set, episodes from any other owner are refused before they touch the store. */
  readonly ownerId?: string;
  readonly now?: () => number;
}): ContinualLearningPort & { readonly scope: string } {
  const now = options.now ?? (() => Date.now());
  const ledger = new ExperienceLedger(options.store, options.scope);
  const lessons = new LessonEngine(options.store, options.scope);

  return {
    scope: options.scope,
    async capture(episode, meta) {
      if (options.ownerId !== undefined && episode.ownerId !== options.ownerId) return null;
      const input = toCollectExperienceInput(episode, meta);
      const built = buildExperience({ ...input, scope: options.scope });
      const record: RunExperience = {
        ...built,
        // The APNI episode id is deterministic, so re-recording is an upsert.
        id: episode.id,
        createdAt: episode.startedAt,
        finishedAt: episode.endedAt,
      };
      await ledger.record(record);
      return record;
    },
    async slowLearn() {
      const history = await ledger.recent(40);
      const extraction = await lessons.extract(history);
      const memoryReport = await consolidate(options.store, options.scope, now());
      return {
        extracted: extraction.created.length + extraction.updated.length,
        adopted: extraction.created.filter((lesson) => lesson.status === 'adopted').length
          + extraction.updated.filter((lesson) => lesson.status === 'adopted').length,
        procedures: extraction.procedures.length,
        factsMerged: memoryReport.factsMerged,
        factsPruned: memoryReport.factsPruned,
        lessonsRetired: memoryReport.lessonsRetired,
      };
    },
  };
}

/**
 * A bounded in-memory port for tests and for surfaces that should only prove
 * capture happened without a continual-learning store attached.
 */
export function createRecordingContinualPort(): ContinualLearningPort & {
  readonly captured: RunExperience[];
  slowLearnCalls: number;
} {
  const captured: RunExperience[] = [];
  const port = {
    captured,
    slowLearnCalls: 0,
    async capture(episode: InteractionEpisode, meta: ContinualCaptureMeta) {
      const built = buildExperience({ ...toCollectExperienceInput(episode, meta), scope: episode.ownerId });
      const record: RunExperience = { ...built, id: episode.id, createdAt: episode.startedAt, finishedAt: episode.endedAt };
      const existing = captured.findIndex((item) => item.id === record.id);
      if (existing >= 0) captured[existing] = record;
      else captured.push(record);
      return record;
    },
    async slowLearn(): Promise<ContinualSlowReport> {
      port.slowLearnCalls += 1;
      return { extracted: 0, adopted: 0, procedures: 0, factsMerged: 0, factsPruned: 0, lessonsRetired: 0 };
    },
  };
  return port;
}

/** Whether an APNI episode is evidence the learning layer may retain. */
export function isLearnableEpisode(episode: InteractionEpisode): boolean {
  if (episode.outcome.lifecycle === 'aborted') return false;
  if (episode.surface === 'chat' && episode.components.tools.length === 0 && !episode.outcome.userCorrected && !episode.outcome.verified) {
    // Plain unverified chat has no verified signal to teach; avoid learning noise.
    return false;
  }
  return episode.outcome.completed || episode.outcome.lifecycle === 'failed' || episode.components.tools.length > 0 || episode.outcome.userCorrected;
}

export { MUTATING_TOOLS };
