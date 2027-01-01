/**
 * Server bridge between APNI evidence and Intelligence OS.
 *
 * Two directions only:
 *   - mission outcomes: a dispatched kernel run that reaches a terminal state
 *     records one APNI episode from durable run state (never from an assumed
 *     result);
 *   - improvement hypotheses: repeated verified weaknesses are submitted to the
 *     existing EvolutionLab as experiments, where the host evaluator and human
 *     approval gate any promotion.
 */

import type { DurableRun } from '../types';
import type { EvolutionLab } from '../../intelligence-os/evolution';
import { proposeImprovements } from '../../apni/rsi-bridge';
import { promptDigestOf } from '../../apni/experiential';
import { recordSurfaceOutcome } from '../../apni/surfaces';
import { getOrCreateServerApniEngine } from '../../apni/chat-bridge';
import type { ApniBridgeTurn } from '../../apni/chat-bridge';
import { durableStore, type DurableStore } from '../storage/durable-store';
import type { ApniRunCorrelation } from './sqlite-store';

export const PENDING_APNI_COLLECTION = 'apni_pending_outcomes';

export interface PendingMissionTurn {
  readonly kind?: 'mission';
  readonly userId: string;
  readonly tenantId: string;
  readonly missionId: string;
  readonly objectiveId: string;
  readonly runId: string;
  readonly policyId: string;
  readonly startedAt: number;
  readonly promptDigest: string;
  readonly availableTools: readonly string[];
}

export const pendingMissionTurns = new Map<string, PendingMissionTurn>();

/** Persist the run-to-policy correlation so a restarted process can finalize it. */
export function savePendingMissionTurn(turn: PendingMissionTurn, store: DurableStore = durableStore): void {
  store.putIntelligenceRecord(PENDING_APNI_COLLECTION, `mission:${turn.runId}`, { ...turn, kind: 'mission' });
}

export function removePendingMissionTurn(runId: string, store: DurableStore = durableStore): void {
  store.removeIntelligenceRecord(PENDING_APNI_COLLECTION, `mission:${runId}`);
}

export function listPendingMissionTurns(store: DurableStore = durableStore): PendingMissionTurn[] {
  return store.listIntelligenceRecords<PendingMissionTurn>(PENDING_APNI_COLLECTION)
    .filter((record) => record.kind === 'mission');
}

const TERMINAL = new Set<DurableRun['status']>(['completed', 'failed', 'cancelled']);

/**
 * Record the APNI episode for a finished mission kernel run. Verification is
 * taken from the durable run's own task verification, never inferred from
 * status alone.
 */
export function recordMissionRunOutcome(turn: PendingMissionTurn, run: DurableRun): ReturnType<typeof recordSurfaceOutcome> | null {
  if (!TERMINAL.has(run.status)) return null;
  const engine = getOrCreateServerApniEngine(turn.userId);
  const taskState = run.output.taskState;
  const verification = taskState?.verification ?? null;
  const verified = run.status === 'completed' && verification?.passed === true;
  const tools = (run.output.toolCalls ?? []).map((call) => call.toolName);
  const lifecycle = run.status === 'cancelled' ? 'aborted' : run.status === 'failed' ? 'failed' : 'completed';
  const startedAt = run.startedAt ?? turn.startedAt;
  const endedAt = run.finishedAt ?? Date.now();
  return recordSurfaceOutcome(engine, {
    ownerId: turn.userId,
    conversationId: run.conversationId,
    projectId: null,
    missionId: turn.missionId,
    surface: 'mission',
    surfaceIdentity: 'intelligence-os-mission',
    runId: run.id,
    logicalRunId: `mission:${run.id}`,
    policyId: turn.policyId,
    taskType: 'orchestrate',
    complexity: 'high',
    promptDigest: turn.promptDigest,
    components: {
      modelId: run.config.modelId ?? null,
      providerId: run.config.providerId ?? null,
      profileId: run.config.profileId ?? null,
      skills: [],
      tools,
      strategy: 'mission-dispatch',
      agentRole: 'orchestrator',
    },
    outcome: {
      status: run.status === 'completed' ? (verified ? 'verified' : 'completed') : run.status === 'cancelled' ? 'aborted' : 'failed',
      statusLabel: run.errorCode ?? run.error ?? undefined,
      verificationMethod: verification !== null ? 'independent_review' : 'none',
      verificationIndependent: verification !== null,
      failureKinds: run.status === 'completed' ? [] : ['strategy_problem'],
      userCorrected: false,
      userAccepted: null,
      tokens: run.tokenUsage?.totalTokens ?? 0,
      latencyMs: Math.max(0, endedAt - startedAt),
      costUsd: run.cost?.totalCost ?? 0,
    },
    evidenceIds: [`run:${run.id}`],
    startedAt,
    endedAt,
  });
}

/**
 * Record the APNI episode for a mission run from the execution kernel's own
 * durable state. Verification comes from the kernel verdict, never from the
 * run status alone. Returns false when the episode could not be recorded, so
 * the durable correlation stays pending for a later attempt.
 */
export function recordKernelMissionOutcome(
  correlation: ApniRunCorrelation,
  run: { readonly status: string; readonly verdict: string | null; readonly error: string | null; readonly startedAt: number; readonly endedAt: number | null },
): boolean {
  if (!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status)) return false;
  try {
    const engine = getOrCreateServerApniEngine(correlation.userId);
    const verified = run.status === 'SUCCEEDED' && run.verdict === 'VERIFIED';
    const lifecycle = run.status === 'CANCELLED' ? 'aborted' : run.status === 'FAILED' ? 'failed' : verified ? 'verified' : 'completed';
    const endedAt = run.endedAt ?? Date.now();
    recordSurfaceOutcome(engine, {
      ownerId: correlation.userId,
      conversationId: `mission:${correlation.missionId}`,
      projectId: null,
      missionId: correlation.missionId,
      surface: 'mission',
      surfaceIdentity: 'intelligence-os-mission',
      runId: correlation.runId,
      logicalRunId: `mission:${correlation.runId}`,
      policyId: correlation.policyId,
      taskType: 'orchestrate',
      complexity: 'high',
      promptDigest: correlation.promptDigest,
      components: {
        modelId: null,
        providerId: null,
        profileId: null,
        skills: [],
        tools: [...correlation.availableTools],
        strategy: 'mission-dispatch',
        agentRole: 'orchestrator',
      },
      outcome: {
        status: lifecycle,
        statusLabel: run.error ?? undefined,
        verificationMethod: verified ? 'independent_review' : 'none',
        verificationIndependent: verified,
        failureKinds: run.status === 'SUCCEEDED' ? [] : ['strategy_problem'],
        userCorrected: false,
        userAccepted: null,
        tokens: 0,
        latencyMs: Math.max(0, endedAt - run.startedAt),
        costUsd: 0,
      },
      evidenceIds: [`run:${correlation.runId}`],
      startedAt: run.startedAt,
      endedAt,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Submit APNI-derived improvement hypotheses to the existing EvolutionLab.
 * Creating an experiment is not promotion: candidates, protected evaluation,
 * approval and rollback stay in the lab.
 */
export function submitApniImprovementsToEvolutionLab(
  lab: EvolutionLab,
  userId: string,
  now: number,
): { readonly created: string[]; readonly refused: { readonly id: string; readonly code: string; readonly detail: string }[] } {
  const engine = getOrCreateServerApniEngine(userId);
  const proposals = proposeImprovements(engine, userId, now, { limit: 5 });
  const created: string[] = [];
  const refused: { readonly id: string; readonly code: string; readonly detail: string }[] = [];
  for (const proposal of proposals) {
    const decision = lab.createExperiment(proposal.hypothesis);
    if (decision.ok) created.push(decision.value.hypothesis.id);
    else refused.push({ id: proposal.hypothesis.id, code: decision.code, detail: decision.detail });
  }
  return { created, refused };
}

/** Build the pending record for a dispatched mission turn. */
export function missionTurnFor(
  input: { readonly userId: string; readonly tenantId: string; readonly missionId: string; readonly objectiveId: string; readonly request: string },
  turn: ApniBridgeTurn,
  runId: string,
  startedAt: number,
  availableTools: readonly string[],
): PendingMissionTurn | null {
  if (!turn.enabled || turn.policyId === null) return null;
  return {
    kind: 'mission',
    userId: input.userId,
    tenantId: input.tenantId,
    missionId: input.missionId,
    objectiveId: input.objectiveId,
    runId,
    policyId: turn.policyId,
    startedAt,
    promptDigest: promptDigestOf(input.request),
    availableTools,
  };
}
