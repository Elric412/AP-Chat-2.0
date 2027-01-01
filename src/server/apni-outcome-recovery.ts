/**
 * Durable APNI outcome finalization for server runs.
 *
 * The contract snapshot persisted with every run carries the APNI policy id,
 * surface and decision trace. Terminal runs can therefore finalize their APNI
 * episode from durable state alone: after a normal finish this is a no-op
 * (idempotent by logical run id), after a failure, cancellation or process
 * restart it records the one correct terminal outcome.
 */

import type { DurableRun } from './types';
import { durableStore, type DurableStore } from './storage/durable-store';
import { deserializeContract, type ResolvedExecutionContract } from '../execution/contract';
import { finishServerApniTurn, getOrCreateServerApniEngine, promptDigestFor } from '../apni/chat-bridge';
import { rlmReportFromUsage } from '../apni/rlm-intel';
import type { RlmPolicyRecommendation, VerificationMethod } from '../apni/types';
import type { AdaptiveCategory } from '../profiles/adaptive/types';

export const PENDING_APNI_COLLECTION = 'apni_pending_outcomes';

export interface PendingApniOutcome {
  readonly id: string;
  readonly userId: string;
  readonly surface: 'job' | 'mission';
  readonly surfaceIdentity: string;
  readonly policyId: string;
  readonly policyFingerprint: string | null;
  readonly taskType: string | null;
  readonly complexity: 'low' | 'medium' | 'high' | null;
  readonly promptDigest: string;
  readonly startedAt: number;
  readonly conversationId: string | null;
  readonly missionId: string | null;
  readonly jobId: string | null;
  readonly attemptId: string | null;
  readonly modelId: string | null;
  readonly providerId: string | null;
  readonly profileId: string | null;
  readonly strategy: string;
}

export function savePendingApniOutcome(record: PendingApniOutcome, store: DurableStore = durableStore): void {
  store.putIntelligenceRecord(PENDING_APNI_COLLECTION, record.id, record);
}

export function removePendingApniOutcome(id: string, store: DurableStore = durableStore): void {
  store.removeIntelligenceRecord(PENDING_APNI_COLLECTION, id);
}

export function listPendingApniOutcomes(store: DurableStore = durableStore): PendingApniOutcome[] {
  return store.listIntelligenceRecords<PendingApniOutcome>(PENDING_APNI_COLLECTION);
}

const ADAPTIVE_CATEGORIES: ReadonlySet<string> = new Set([
  'qa', 'explore', 'research', 'plan', 'architect', 'implement', 'debug',
  'review', 'security', 'verify', 'test', 'performance', 'docs', 'ui', 'orchestrate',
]);

function categoryFor(surface: string, taskType: string | null | undefined): AdaptiveCategory {
  if (taskType && ADAPTIVE_CATEGORIES.has(taskType)) return taskType as AdaptiveCategory;
  switch (surface) {
    case 'research': return 'research';
    case 'swarm':
    case 'job':
    case 'mission': return 'orchestrate';
    default: return 'qa';
  }
}

export function logicalRunIdForRun(run: Pick<DurableRun, 'id' | 'type'>, surface: string): string {
  if (surface === 'research') return `research:${run.id}`;
  if (surface === 'swarm') return `swarm:${run.id}`;
  return `server:${run.id}`;
}

function strategyForRun(run: DurableRun, surface: string): string {
  if (surface === 'research') return run.config.researchProfile === 'deep' ? 'research-deep' : 'research';
  if (surface === 'swarm') return 'swarm';
  return run.config.agentMode === true ? 'agent_loop' : 'chat_loop';
}

function surfaceIdentityForRun(run: DurableRun, surface: string): string {
  if (surface === 'research') return 'research-executor';
  if (surface === 'swarm') return 'swarm-executor';
  return run.config.agentMode === true ? 'server-agent' : 'server-chat';
}

export interface FinalizeRunResult {
  readonly status: 'recorded' | 'duplicate' | 'skipped';
  readonly note: string;
}

/**
 * Finalize the APNI episode for a durable run from its persisted contract
 * snapshot and terminal durable state. Safe to call repeatedly.
 */
export function finalizeRunApniOutcome(
  run: DurableRun,
  store: DurableStore = durableStore,
): FinalizeRunResult {
  if (run.status !== 'completed' && run.status !== 'failed' && run.status !== 'cancelled') {
    return { status: 'skipped', note: `run ${run.id} is not terminal (${run.status})` };
  }
  const snapshot = store.getContractSnapshot(run.id, run.userId) ?? run.contractSnapshot ?? null;
  if (!snapshot) return { status: 'skipped', note: 'no contract snapshot' };
  let contract: ResolvedExecutionContract;
  try {
    contract = deserializeContract(snapshot);
  } catch (error) {
    console.warn('[apni:recovery] contract snapshot rejected:', error instanceof Error ? error.message : String(error));
    return { status: 'skipped', note: 'invalid contract snapshot' };
  }
  const apni = contract.apni;
  if (!apni.enabled || apni.policyId === null) {
    return { status: 'skipped', note: 'APNI was not active for this run' };
  }
  const engine = getOrCreateServerApniEngine(run.userId);
  const logicalRunId = logicalRunIdForRun(run, contract.surface);
  if (engine.findEpisodeByLogicalRun(run.userId, logicalRunId) !== null) {
    return { status: 'duplicate', note: 'APNI outcome already finalized' };
  }

  const verification = run.output.taskState?.verification ?? null;
  const verified = run.status === 'completed' && verification?.passed === true;
  const lifecycle = run.status === 'cancelled' ? 'aborted' : run.status === 'failed' ? 'failed' : 'completed';
  const startedAt = run.startedAt ?? run.createdAt;
  const endedAt = run.finishedAt ?? Date.now();
  const verificationMethod: VerificationMethod = verification ? 'tests' : 'none';
  const toolResultById = new Map((run.output.toolResults ?? []).map((result) => [result.toolCallId, result]));
  const toolOutcomes = (run.output.toolCalls ?? []).map((call) => {
    const result = toolResultById.get(call.id);
    if (result) {
      return {
        invocationId: call.id,
        toolName: call.toolName,
        status: result.isError ? 'error' as const : 'success' as const,
        observed: true,
      };
    }
    if (call.status === 'denied') {
      return { invocationId: call.id, toolName: call.toolName, status: 'denied' as const, observed: true };
    }
    return { invocationId: call.id, toolName: call.toolName, status: 'unobserved' as const, observed: false };
  });
  const tokens = run.tokenUsage?.totalTokens ?? 0;
  const costUsd = run.cost?.totalCost ?? 0;
  const advice: RlmPolicyRecommendation = apni.rlm
    ? {
      mode: apni.rlm.mode,
      strategy: apni.rlm.strategy as RlmPolicyRecommendation['strategy'],
      reason: apni.rlm.reason,
      thresholdOffset: apni.rlm.thresholdOffset,
    }
    : { mode: 'off', strategy: 'direct', reason: 'no APNI RLM recommendation', thresholdOffset: 0 };

  finishServerApniTurn({
    userId: run.userId,
    policyId: apni.policyId,
    conversationId: run.conversationId,
    projectId: null,
    missionId: null,
    category: categoryFor(contract.surface, apni.taskType),
    complexity: apni.complexity ?? 'medium',
    prompt: run.input.text,
    components: {
      modelId: run.config.modelId ?? null,
      providerId: run.config.providerId ?? null,
      profileId: run.config.profileId ?? null,
      skills: [],
      tools: [...new Set((run.output.toolCalls ?? []).map((call) => call.toolName))],
      strategy: strategyForRun(run, contract.surface),
    },
    outcome: {
      completed: lifecycle === 'completed',
      verified,
      verificationMethod,
      userCorrected: false,
      userAccepted: null,
      tokens,
      latencyMs: Math.max(0, endedAt - startedAt),
      costUsd,
      lifecycle,
    },
    toolOutcomes,
    startedAt,
    evidenceIds: [`run:${run.id}`],
    surfaceIdentity: apni.surfaceIdentity ?? surfaceIdentityForRun(run, contract.surface),
    runId: run.id,
    logicalRunId,
    contextSnapshotId: store.getEnvelopeSnapshot?.(run.id, run.userId)?.context?.snapshotId ?? null,
    verificationIndependent: false,
    rlm: rlmReportFromUsage({
      usage: null,
      calls: [],
      advice,
      contextSizeChars: 0,
      sourceCount: 0,
      independentRegions: 0,
      verified,
      completed: lifecycle === 'completed',
      costUsd,
      tokens,
    }),
  });
  const recorded = engine.findEpisodeByLogicalRun(run.userId, logicalRunId) !== null;
  return recorded
    ? { status: 'recorded', note: `recorded ${logicalRunId} (${lifecycle})` }
    : { status: 'skipped', note: `outcome not recorded for ${logicalRunId}` };
}

/**
 * Reconcile job outcome correlations left behind by a crash or lease loss.
 * Attempts still running or waiting keep their record; terminal attempts get
 * their one terminal APNI episode and the correlation is removed.
 */
export function reconcilePendingJobApniOutcomes(
  jobs: { getAttempt(id: string): { readonly status: string } | null },
  store: DurableStore = durableStore,
): { finalized: number; skipped: number; pending: number } {
  let finalized = 0;
  let skipped = 0;
  let pending = 0;
  for (const record of listPendingApniOutcomes(store)) {
    if (record.surface !== 'job' || typeof record.policyId !== 'string') continue;
    const attempt = record.attemptId ? jobs.getAttempt(record.attemptId) : null;
    if (attempt && (attempt.status === 'running' || attempt.status === 'waiting')) {
      pending += 1;
      continue;
    }
    const engine = getOrCreateServerApniEngine(record.userId);
    if (engine.findEpisodeByLogicalRun(record.userId, record.id) !== null) {
      removePendingApniOutcome(record.id, store);
      skipped += 1;
      continue;
    }
    const status = attempt?.status ?? 'unknown';
    const lifecycle = status === 'completed'
      ? 'completed'
      : status === 'failed'
        ? 'failed'
        : status === 'cancelled'
          ? 'aborted'
          : 'interrupted';
    finishServerApniTurn({
      userId: record.userId,
      policyId: record.policyId,
      conversationId: record.conversationId,
      projectId: null,
      missionId: null,
      category: categoryFor('job', record.taskType),
      complexity: record.complexity ?? 'high',
      prompt: '',
      promptDigest: record.promptDigest || promptDigestFor(''),
      components: {
        modelId: record.modelId,
        providerId: record.providerId,
        profileId: record.profileId,
        skills: [],
        tools: [],
        strategy: record.strategy || 'background_job',
      },
      outcome: {
        completed: lifecycle === 'completed',
        verified: false,
        verificationMethod: 'none',
        userCorrected: false,
        userAccepted: null,
        tokens: 0,
        latencyMs: Math.max(0, Date.now() - record.startedAt),
        costUsd: 0,
        lifecycle,
      },
      startedAt: record.startedAt,
      evidenceIds: [`job:${record.jobId ?? 'unknown'}:attempt:${record.attemptId ?? 'unknown'}`],
      surfaceIdentity: record.surfaceIdentity || 'job-turn-driver',
      runId: record.attemptId ?? record.id,
      logicalRunId: record.id,
    });
    const recorded = engine.findEpisodeByLogicalRun(record.userId, record.id) !== null;
    removePendingApniOutcome(record.id, store);
    if (recorded) finalized += 1;
    else skipped += 1;
  }
  return { finalized, skipped, pending };
}

/** Reconcile every terminal durable run that still lacks its APNI episode. */
export function reconcileTerminalApniOutcomes(
  store: DurableStore = durableStore,
  options: { readonly limit?: number } = {},
): { recorded: number; duplicate: number; skipped: number; pending: number } {
  let recorded = 0;
  let duplicate = 0;
  let skipped = 0;
  let pending = 0;
  const terminal = store.listRuns({ status: ['completed', 'failed', 'cancelled'], ...(options.limit ? { limit: options.limit } : {}) });
  for (const run of terminal) {
    const result = finalizeRunApniOutcome(run, store);
    if (result.status === 'recorded') recorded += 1;
    else if (result.status === 'duplicate') duplicate += 1;
    else {
      skipped += 1;
      if (result.note === 'outcome not recorded for ' || result.note.startsWith('outcome not recorded')) pending += 1;
    }
  }
  return { recorded, duplicate, skipped, pending };
}

