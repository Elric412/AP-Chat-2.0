/**
 * Verified execution → continual learning.
 *
 * Only terminal kernel runs become experiences. A run is `verified` only when
 * the kernel verdict is `VERIFIED`; every other terminal status keeps its
 * own outcome value. The record is keyed by run id, making repeated
 * finalization idempotent.
 */

import { ExperienceLedger, buildExperience } from '../intelligence/learning/collector';
import { LessonEngine } from '../intelligence/learning/lessons';
import type { ExperienceOutcome, ExperienceTool, IntelligenceStore, ToolObservationState } from '../intelligence/types';
import type { ExecutionStore } from './store';
import { isMemoryLearningEnabled } from '../memory/capability';
import { EXECUTION_RUNTIME_VERSION, type CompletionVerdict } from './types';

export interface ExecutionExperienceResult {
  recorded: boolean;
  experienceId: string | null;
  outcome: ExperienceOutcome | null;
  verdict: CompletionVerdict | null;
}

const TERMINAL_RUNS = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

function attemptToolStatus(attempt: {
  status: string;
  failure: { class: string } | null;
  result: { state: string };
}): ExperienceTool['status'] {
  if (attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING') return 'unobserved';
  if (attempt.status === 'ABORTED') {
    if (attempt.failure?.class === 'policy_denied' || attempt.failure?.class === 'approval_denied') return 'denied';
    if (attempt.failure?.class === 'timeout') return 'timeout';
    return 'cancelled';
  }
  if (
    attempt.result.state === 'committed' &&
    (attempt.status === 'RESULT_PERSISTED' || attempt.status === 'CLOSED')
  ) {
    return 'success';
  }
  return 'error';
}

export async function recordExecutionExperience(input: {
  store: ExecutionStore;
  runId: string;
  intelligenceStore: IntelligenceStore;
  scope: string;
  now?: () => number;
}): Promise<ExecutionExperienceResult> {
  const userId = input.scope.startsWith('user:') ? input.scope.slice(5) : undefined;
  if (!isMemoryLearningEnabled(userId)) {
    return { recorded: false, experienceId: null, outcome: null, verdict: null };
  }
  const run = input.store.getRun(input.runId);
  if (!run || !TERMINAL_RUNS.has(run.status)) {
    return { recorded: false, experienceId: null, outcome: null, verdict: null };
  }
  const verdict = (run.verdict as CompletionVerdict | null) ?? null;
  const attempts = input.store.listAttempts(run.id).filter((attempt) => attempt.status !== 'PREPARED');
  const revisions = input.store.listRevisions(run.id);
  const now = input.now?.() ?? Date.now();

  const outcome: ExperienceOutcome =
    run.status === 'CANCELLED'
      ? 'aborted'
      : verdict === 'VERIFIED'
        ? 'verified'
        : verdict === 'FAILED' || run.status === 'FAILED'
          ? 'failed'
          : verdict === null
            ? 'unknown'
            : 'completed';

  const invocations = attempts.map((attempt) => {
    const status = attemptToolStatus(attempt);
    const invocationId = (attempt as { id?: string }).id;
    return {
      toolName: attempt.toolId,
      status,
      ...(attempt.failure ? { errorCategory: attempt.failure.class } : {}),
      durationMs: Math.max(0, (attempt.closedAt ?? attempt.updatedAt) - attempt.preparedAt),
      attempts: attempt.iteration + 1,
      ...(invocationId ? { invocationId } : {}),
      observed: status !== 'unobserved',
    };
  });
  const observedCount = invocations.filter((invocation) => invocation.status !== 'unobserved').length;
  const toolObservations: ToolObservationState = invocations.length === 0
    ? 'unobserved'
    : observedCount === invocations.length
      ? 'observed'
      : observedCount === 0
        ? 'unobserved'
        : 'partial';
  const verificationPassed: boolean | null = verdict === 'VERIFIED' ? true : verdict === null ? null : false;

  const experience = buildExperience({
    scope: input.scope,
    surface: 'server',
    goal: run.intent.normalizedObjective,
    provider: 'harness',
    model: 'execution-kernel',
    startedAt: run.createdAt,
    finishedAt: run.updatedAt || now,
    outcome,
    verificationPassed,
    iterations: attempts.length,
    replans: Math.max(0, revisions.length - 1),
    invocations,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    policy: { version: EXECUTION_RUNTIME_VERSION, active: [], applied: [], canary: null },
    provenance: {
      source: 'execution-kernel',
      inferred: false,
      observedTask: true,
      toolObservations,
      verified: verificationPassed,
      lifecycle: String(outcome),
    },
  });
  // A stable id makes repeated finalization idempotent for the ledger.
  experience.id = `exp_exec_${run.id}`;

  const ledger = new ExperienceLedger(input.intelligenceStore, input.scope);
  await ledger.record(experience);
  // Lessons require repetition, so the engine sees the recent window and will
  // not adopt a rule from this run alone.
  const recent = await ledger.recent(40);
  await new LessonEngine(input.intelligenceStore, input.scope).extract(recent);

  return { recorded: true, experienceId: experience.id, outcome, verdict };
}
