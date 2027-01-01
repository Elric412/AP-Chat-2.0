/**
 * Build the task-aware outcome evidence for a finished run.
 *
 * Only observed facts are passed in. Completion without verification never
 * becomes a passing deterministic check; agent-generated checks stay in their
 * own evidence class and are excluded from the deterministic channel.
 */

import type { TaskCategory } from '../types';
import { assessOutcomeQuality, evaluationCategoryFor, type QualityCheckInput } from './quality';
import type {
  IndependentVerificationRecord,
  OutcomeQualityAssessment,
  ResourceConsumption,
  UserFeedbackRecord,
} from './types';

export interface RunEvidenceInput {
  readonly category: TaskCategory | string;
  readonly outcome: string;
  readonly verificationPassed: boolean | null;
  readonly toolSequence: readonly string[];
  readonly toolFailures?: number;
  readonly toolAttempts?: readonly number[];
  readonly toolDurationsMs?: readonly number[];
  readonly elapsedMs: number;
  readonly tokens: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number };
  readonly costUsd?: number;
  readonly recursiveOps?: number;
  readonly rlmModelCalls?: number;
  readonly checks?: readonly QualityCheckInput[];
  readonly independentVerification?: IndependentVerificationRecord;
  readonly userFeedback?: UserFeedbackRecord;
  readonly claimCoverage?: number | null;
  readonly citationVerified?: boolean | null;
  readonly contradictionsResolved?: boolean | null;
  readonly delegationOverheadMs?: number | null;
  readonly requirementsSatisfied?: boolean | null;
  readonly recoveryAttempted?: boolean | null;
  readonly recoverySucceeded?: boolean | null;
}

export interface RunEvidence {
  readonly outcomeQuality: OutcomeQualityAssessment;
  readonly independentVerification: IndependentVerificationRecord;
  readonly userFeedback: UserFeedbackRecord;
  readonly resourceConsumption: ResourceConsumption;
}

export function buildRunOutcomeEvidence(input: RunEvidenceInput): RunEvidence {
  const evaluationCategory = evaluationCategoryFor(input.category);
  const completed = input.outcome !== 'failed' && input.outcome !== 'aborted' && input.outcome !== 'interrupted';
  const verified = input.verificationPassed === true || input.outcome === 'verified';
  const toolFailures = Math.max(0, input.toolFailures ?? 0);
  const retries = (input.toolAttempts ?? []).reduce((sum, attempts) => sum + Math.max(0, attempts - 1), 0);
  const toolDurations = (input.toolDurationsMs ?? []).reduce((sum, duration) => sum + Math.max(0, duration), 0);

  const checks: QualityCheckInput[] = [...(input.checks ?? [])];
  const hasVerificationCheck = checks.some((check) => /verif|test/i.test(check.name));
  if (input.verificationPassed !== null && !hasVerificationCheck) {
    checks.push({
      name: 'runtime_verification',
      status: input.verificationPassed ? 'passed' : 'failed',
      kind: 'deterministic',
      evidence: [`runner verification result: ${input.verificationPassed ? 'passed' : 'failed'}`],
      note: 'Gym verification outcome reported by the agent runner.',
    });
  }
  if (input.toolSequence.length > 0) {
    checks.push({
      name: 'tool_outcomes',
      status: toolFailures === 0 ? 'passed' : 'failed',
      kind: 'agent_generated',
      evidence: [`${input.toolSequence.length} tool call(s), ${toolFailures} failed`],
      note: 'Tool calls completed without error; this says nothing about answer correctness.',
    });
  }

  const recoveryAttempted = input.recoveryAttempted ?? (toolFailures > 0 || retries > 0);
  const recoverySucceeded = input.recoverySucceeded ?? (recoveryAttempted ? completed && input.verificationPassed !== false : null);

  const independentVerification: IndependentVerificationRecord = input.independentVerification ?? {
    performed: false,
    passed: null,
    method: 'none',
    evidence: [],
  };
  const userFeedback: UserFeedbackRecord = input.userFeedback ?? {
    accepted: null,
    corrected: false,
    rating: null,
    note: null,
  };
  const resource: ResourceConsumption = {
    inputTokens: Math.max(0, Math.round(input.tokens.inputTokens)),
    outputTokens: Math.max(0, Math.round(input.tokens.outputTokens)),
    totalTokens: Math.max(0, Math.round(input.tokens.totalTokens)),
    latencyMs: Math.max(0, Math.round(input.elapsedMs)),
    costUsd: Math.max(0, Number((input.costUsd ?? 0).toFixed(6))),
    toolCalls: input.toolSequence.length,
    retries,
    recursiveOps: Math.max(0, Math.round(input.recursiveOps ?? 0)),
    agentOverheadMs: Math.max(0, Math.round(input.elapsedMs - toolDurations)),
  };

  const outcomeQuality = assessOutcomeQuality({
    category: input.category,
    checks,
    independentVerification,
    userFeedback,
    completion: {
      completed,
      verified,
      lifecycle: input.outcome,
    },
    resource,
    ...(input.claimCoverage !== undefined ? { claimCoverage: input.claimCoverage } : {}),
    ...(input.citationVerified !== undefined ? { citationVerified: input.citationVerified } : {}),
    ...(input.contradictionsResolved !== undefined ? { contradictionsResolved: input.contradictionsResolved } : {}),
    ...(input.delegationOverheadMs !== undefined ? { delegationOverheadMs: input.delegationOverheadMs } : {}),
    ...(input.requirementsSatisfied !== undefined ? { requirementsSatisfied: input.requirementsSatisfied } : {}),
    recoveryAttempted,
    recoverySucceeded,
  });

  return {
    outcomeQuality,
    independentVerification,
    userFeedback,
    resourceConsumption: outcomeQuality.resource,
  };
}
