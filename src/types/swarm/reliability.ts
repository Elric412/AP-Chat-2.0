import type { ProviderId } from '../models';
import type { TaskId } from './ids';
import type { ReviewVerdict, ReviewVerdictStatus } from './verification';

export type ProviderFailureKind =
  | 'account_rate_limit'
  | 'free_tier_rate_limit'
  | 'upstream_capacity'
  | 'model_unavailable'
  | 'request_budget'
  | 'auth'
  | 'insufficient_credits'
  | 'context_length'
  | 'transient_server'
  | 'bad_request'
  | 'safety'
  | 'aborted'
  | 'unknown';

export type RequestPriority = 'worker' | 'recovery' | 'planning' | 'verification' | 'finalization';

export type SubtaskExecutionStatus =
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'cancelled';

export type SubtaskVerificationStatus =
  | 'verified'
  | 'unverified'
  | 'provisional'
  | 'not_run'
  | ReviewVerdictStatus;

export type SubtaskOverallState =
  | 'completed_verified'
  | 'completed_unverified'
  | 'partially_completed'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'cancelled';

export interface SubtaskResult {
  taskId: TaskId;
  title: string;
  objective: string;
  executionStatus: SubtaskExecutionStatus;
  verificationStatus: SubtaskVerificationStatus;
  verificationReason?: string;
  findings: string[];
  deliverables: string[];
  evidenceRefs: string[];
  sources: Array<{ title?: string; url: string }>;
  assumptions: string[];
  uncertainties: string[];
  error?: { kind: string; message: string; retryable?: boolean; failureKind?: string; httpStatus?: number };
  artifacts: Array<{ id: string; type: string; validationState: string }>;
  completionReason: string;
  model?: { provider: ProviderId; model: string };
  /** True when the synthesis/finalization stage received this output. */
  consumedByFinalizer: boolean;
  overallState: SubtaskOverallState;
}

export interface SubtaskAggregate {
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  verified: number;
  unverified: number;
  rejected: number;
  results: SubtaskResult[];
  verifiedFindings: string[];
  provisionalFindings: string[];
  missingDeliverables: string[];
  conflicts: string[];
  failedTasks: string[];
  skippedTasks: string[];
  hasUnverified: boolean;
  allRequiredVerified: boolean;
}

export type FinalizationState =
  | 'pending'
  | 'ready'
  | 'running'
  | 'completed'
  | 'completed_with_warnings'
  | 'failed'
  | 'unavailable'
  | 'skipped_by_policy';

export interface FinalizationSummary {
  state: FinalizationState;
  required: boolean;
  finalizerTaskId?: TaskId;
  finalizerTitle?: string;
  reason: string;
  partial: boolean;
  warnings: string[];
}

export type OverallRunStatus =
  | 'COMPLETE'
  | 'COMPLETE_WITH_WARNINGS'
  | 'INCOMPLETE'
  | 'FAILED'
  | 'ABORTED';

export interface SwarmStageDiagnostics {
  status: string;
  detail?: string;
  degraded?: boolean;
}

export interface ProviderCallTrace {
  runId?: string;
  taskId?: string;
  agentId?: string;
  phase: string;
  provider: ProviderId;
  model: string;
  requestId: string;
  attempt: number;
  startedAt: number;
  endedAt: number;
  queueWaitMs: number;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  errorCategory?: string;
  httpStatus?: number;
  providerCode?: string;
  failureKind?: string;
  retryable?: boolean;
  retryDeadline?: number;
  fallbackDecision?: string;
  verificationStatus?: string;
}

export interface SwarmRunDiagnostics {
  runId: string;
  planning: SwarmStageDiagnostics;
  fallbackRoster: SwarmStageDiagnostics;
  subtasks: { completed: number; total: number; detail: string };
  verification: { verified: number; unverified: number; rejected: number; detail: string };
  finalReview: SwarmStageDiagnostics;
  finalization: SwarmStageDiagnostics;
  overall: OverallRunStatus;
  providerCalls: ProviderCallTrace[];
  technicalValidation?: {
    issues: number;
    unsupportedClaims: number;
    inventedUserConstraints: number;
  };
}

export interface VerdictRecord {
  taskId: TaskId;
  verdict: ReviewVerdict;
}
