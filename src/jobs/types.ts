/**
 * Background Agent Jobs — domain model.
 *
 * A job is the user's durable, inspectable objective. It is deliberately NOT the
 * same thing as one execution attempt, and neither is the same thing as one
 * durable step:
 *
 *   BackgroundJob    long-lived work item the user watches and controls
 *     JobAttempt     one actual execution of that objective (retry = new attempt)
 *       JobStep      one externally meaningful operation inside an attempt
 *
 * The split is what makes recovery honest. An attempt can die mid-turn without
 * the job being wrong, a step can be completed while the attempt is unknown, and
 * a retry never erases the history that came before it.
 *
 * Ownership boundaries this module respects:
 * - `AgentTaskRuntime` (src/agent/task-runtime.ts) owns the *plan* for an attempt.
 *   A job stores the latest serialized task state as a projection; it never
 *   re-plans.
 * - `ExecutionKernel` owns structured execution, transactional progress and its
 *   own authority. Jobs do not push the LLM loop through kernel semantics.
 * - `src/jobs/store.ts` owns persistence for this domain, on the same SQLite
 *   database the kernel uses (see docs/adr/0003).
 */

import type { AgentTaskState } from '../agent/task-runtime';
import type { ProviderId } from '../types/models';
import type { JobRoutingPolicy } from '../models/routing-policy';
import type { MemoryPolicySnapshot, MemoryPreferences } from '../memory/policy';

/**
 * Lifecycle states.
 *
 * Deliberately fine-grained. Collapsing `waiting_credentials` into `failed`, or
 * `needs_attention` into `running`, is how a durable system starts lying to the
 * user about what it is doing.
 */
export type JobStatus =
  | 'queued'
  | 'planning'
  | 'running'
  | 'waiting_approval'
  | 'waiting_credentials'
  | 'waiting_input'
  | 'paused'
  | 'retrying'
  | 'needs_attention'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const TERMINAL_JOB_STATUSES = ['completed', 'failed', 'cancelled'] as const;
export type TerminalJobStatus = (typeof TERMINAL_JOB_STATUSES)[number];

/** A job in one of these states does not occupy a worker slot. */
export const IDLE_JOB_STATUSES = [
  'waiting_approval',
  'waiting_credentials',
  'waiting_input',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const;

/** A job in one of these states is waiting on the user, not on the machine. */
export const USER_WAITING_STATUSES = [
  'waiting_approval',
  'waiting_credentials',
  'waiting_input',
] as const;

export function isTerminalJobStatus(status: JobStatus): status is TerminalJobStatus {
  return (TERMINAL_JOB_STATUSES as readonly string[]).includes(status);
}

export function isJobAwaitingUser(status: JobStatus): boolean {
  return (USER_WAITING_STATUSES as readonly string[]).includes(status);
}

/**
 * Legal transitions, defined once.
 *
 * Every write path goes through `canTransitionJob`, so a status can never be set
 * by a route handler that happened to remember a different set of rules.
 */
export const JOB_TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  queued: ['planning', 'running', 'paused', 'cancelled', 'failed'],
  planning: ['running', 'paused', 'waiting_input', 'waiting_credentials', 'cancelled', 'failed'],
  running: [
    'planning',
    'waiting_approval',
    'waiting_credentials',
    'waiting_input',
    'paused',
    'retrying',
    'needs_attention',
    'completed',
    'failed',
    'cancelled',
  ],
  waiting_approval: ['running', 'paused', 'retrying', 'needs_attention', 'cancelled', 'failed'],
  waiting_credentials: ['running', 'paused', 'retrying', 'needs_attention', 'cancelled', 'failed'],
  waiting_input: ['running', 'planning', 'paused', 'retrying', 'needs_attention', 'cancelled', 'failed'],
  paused: ['queued', 'running', 'retrying', 'cancelled', 'failed'],
  retrying: ['running', 'planning', 'paused', 'needs_attention', 'cancelled', 'failed'],
  needs_attention: ['running', 'retrying', 'paused', 'completed', 'cancelled', 'failed'],
  // A finished job is immutable. Retrying a failure is expressed by moving it
  // back to `retrying`, which opens a new attempt and keeps the old one.
  completed: [],
  failed: ['retrying'],
  cancelled: [],
};

export function canTransitionJob(from: JobStatus, to: JobStatus): boolean {
  if (from === to) return true;
  return (JOB_TRANSITIONS[from] ?? []).includes(to);
}

export function assertJobTransition(from: JobStatus, to: JobStatus): void {
  if (!canTransitionJob(from, to)) {
    throw new Error(`Illegal job transition ${from} → ${to}`);
  }
}

// ─── Steps ────────────────────────────────────────────────────────────────

/**
 * What kind of external operation a step records.
 *
 * `checkpoint` is the plan-state boundary; `wait` is an external event the job
 * is parked on. Both are durable in the same way as a model call.
 */
export type JobStepKind = 'model' | 'tool' | 'verification' | 'approval' | 'wait' | 'checkpoint';

/**
 * A step is inserted as `in_flight` *before* the side effect runs — that row is
 * the durability boundary. The other states describe what happened next:
 * `completed` (and replayable), `failed` (retryable per policy), `unknown_outcome`
 * (the effect may have happened but no result was committed) and `skipped`.
 */
export type JobStepStatus = 'in_flight' | 'completed' | 'failed' | 'unknown_outcome' | 'skipped';

export const REPLAYABLE_STEP_STATUSES: readonly JobStepStatus[] = ['completed', 'skipped'];

export function isStepReplayable(status: JobStepStatus): boolean {
  return REPLAYABLE_STEP_STATUSES.includes(status);
}

// ─── Usage and budgets ────────────────────────────────────────────────────

export interface JobUsage {
  modelTurns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
  estimatedCostUsd: number;
}

export const EMPTY_JOB_USAGE: JobUsage = {
  modelTurns: 0,
  toolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  cachedTokens: 0,
  estimatedCostUsd: 0,
};

export function addJobUsage(a: JobUsage, b: Partial<JobUsage>): JobUsage {
  return {
    modelTurns: a.modelTurns + (b.modelTurns ?? 0),
    toolCalls: a.toolCalls + (b.toolCalls ?? 0),
    inputTokens: a.inputTokens + (b.inputTokens ?? 0),
    outputTokens: a.outputTokens + (b.outputTokens ?? 0),
    thinkingTokens: a.thinkingTokens + (b.thinkingTokens ?? 0),
    cachedTokens: a.cachedTokens + (b.cachedTokens ?? 0),
    estimatedCostUsd: a.estimatedCostUsd + (b.estimatedCostUsd ?? 0),
  };
}

/**
 * Hard limits, enforced by the runtime and not only by the UI.
 *
 * `maxCostUsd` is an estimate ceiling: providers do not let a caller stop
 * mid-generation by price, so the runtime checks after each durable step and
 * stops the job rather than continuing to spend.
 */
export interface JobBudget {
  maxRuntimeMs: number;
  maxModelTurns: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  maxCostUsd: number;
  maxRecoveries: number;
}

export const DEFAULT_JOB_BUDGET: JobBudget = {
  maxRuntimeMs: 60 * 60 * 1000,
  maxModelTurns: 60,
  maxToolCalls: 200,
  maxTotalTokens: 4_000_000,
  maxCostUsd: 12,
  maxRecoveries: 3,
};

/** Which limit was hit, so the job can say why it stopped instead of "failed". */
export type JobBudgetBreach =
  | 'runtime'
  | 'model_turns'
  | 'tool_calls'
  | 'total_tokens'
  | 'cost'
  | 'recoveries';

export interface JobBudgetVerdict {
  withinBudget: boolean;
  breach: JobBudgetBreach | null;
  detail: string | null;
}

export function checkJobBudget(
  budget: JobBudget,
  usage: JobUsage,
  opts: { startedAt: number; now: number; recoveries: number },
): JobBudgetVerdict {
  if (opts.now - opts.startedAt >= budget.maxRuntimeMs) {
    return { withinBudget: false, breach: 'runtime', detail: `Runtime limit reached (${Math.round(budget.maxRuntimeMs / 1000)}s).` };
  }
  if (usage.modelTurns >= budget.maxModelTurns) {
    return { withinBudget: false, breach: 'model_turns', detail: `Model turn limit reached (${budget.maxModelTurns}).` };
  }
  if (usage.toolCalls >= budget.maxToolCalls) {
    return { withinBudget: false, breach: 'tool_calls', detail: `Tool call limit reached (${budget.maxToolCalls}).` };
  }
  const tokens = usage.inputTokens + usage.outputTokens + usage.thinkingTokens;
  if (tokens >= budget.maxTotalTokens) {
    return { withinBudget: false, breach: 'total_tokens', detail: `Token limit reached (${budget.maxTotalTokens}).` };
  }
  if (usage.estimatedCostUsd >= budget.maxCostUsd) {
    return {
      withinBudget: false,
      breach: 'cost',
      detail: `Estimated cost limit reached ($${budget.maxCostUsd.toFixed(2)}).`,
    };
  }
  if (opts.recoveries >= budget.maxRecoveries) {
    return {
      withinBudget: false,
      breach: 'recoveries',
      detail: `Recovery limit reached (${budget.maxRecoveries}); the job is not retrying again.`,
    };
  }
  return { withinBudget: true, breach: null, detail: null };
}

// ─── Progress ─────────────────────────────────────────────────────────────

/**
 * Progress derived from real state.
 *
 * `percent` is null when the run's total step count is not known — a chat-style
 * agent turn does not know how many turns it will take, and inventing a
 * percentage for it is a lie the UI cannot walk back.
 */
export interface JobProgress {
  phase: string;
  completedSteps: number;
  totalSteps: number | null;
  percent: number | null;
  detail: string | null;
}

export const INITIAL_PROGRESS: JobProgress = {
  phase: 'Queued',
  completedSteps: 0,
  totalSteps: null,
  percent: null,
  detail: null,
};

/** Clamp and derive a percentage only when the denominator is real. */
export function derivePercent(completed: number, total: number | null): number | null {
  if (total === null || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
}

// ─── Attention ────────────────────────────────────────────────────────────

export type JobAttentionKind = 'approval' | 'credentials' | 'input' | 'budget' | 'failure';

/**
 * Why the job stopped and what the user has to do about it.
 *
 * `requestId` points at the durable approval/credential request row, which is
 * what lets the wait survive a restart: the job stores a reference, not a
 * promise.
 */
export interface JobAttention {
  kind: JobAttentionKind;
  requestId: string | null;
  reason: string;
  since: number;
  expiresAt: number | null;
}

// ─── Execution configuration ──────────────────────────────────────────────

/**
 * The configuration snapshot taken at creation.
 *
 * Credentials are deliberately absent: a job record must never be able to leak
 * a key. The runtime resolves them per attempt through the credential vault and
 * parks the job in `waiting_credentials` when it cannot.
 */
export interface JobExecutionConfig {
  /** Explicit model when the job is pinned; ignored when routing is not manual. */
  modelId: string | null;
  providerId: ProviderId | null;
  /** Sparse user overrides resolved against the model per attempt. */
  parameters: Record<string, unknown>;
  sandboxEnabled: boolean;
  webSearchEnabled: boolean;
  memoryEnabled: boolean;
  /** Versioned immutable snapshot of effective user memory preferences. */
  memoryPolicySnapshot?: MemoryPolicySnapshot;
  /** Validated user memory preferences carried into the execution contract. */
  memoryPreferences?: Partial<MemoryPreferences>;
  agentMode: boolean;
  systemPrompt: string | null;
  /** Ceiling on tool iterations for one attempt. */
  maxIterations: number;
}

export type JobSource = 'agent' | 'chat' | 'research' | 'swarm';

/**
 * The execution surface the job was created on.
 *
 * This is recorded rather than inferred so the UI can state the guarantee: only
 * a `persistent_host` job promises to continue after the browser closes.
 */
export type JobExecutionSurface = 'persistent_host' | 'browser_only';

// ─── Routing ──────────────────────────────────────────────────────────────

/**
 * Routing policy types live in `src/models/routing-policy.ts` and are re-exported
 * here because a job snapshots one. Dependencies point jobs → models, never the
 * reverse.
 */
export type { RoutingMode, JobRoutingPolicy, RoutingPolicy } from '../models/routing-policy';
export {
  ROUTING_MODES,
  ROUTING_POLICY_VERSION,
  DEFAULT_ROUTING_POLICY,
  ROUTING_MODE_LABELS,
  isRoutingMode,
} from '../models/routing-policy';

// ─── Records ──────────────────────────────────────────────────────────────

export interface JobResult {
  text: string;
  /** Sandbox-relative artifact references; the bytes live in the existing store. */
  artifactRefs: string[];
  verificationPassed: boolean | null;
  verificationIssues: string[];
  finishedAt: number;
}

export type JobAttemptStatus =
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown_outcome';

export interface BackgroundJob {
  id: string;
  userId: string;
  conversationId: string;
  title: string;
  objective: string;
  status: JobStatus;
  currentAttemptId: string | null;
  attemptCount: number;
  executionMode: 'background';
  executionSurface: JobExecutionSurface;
  source: JobSource;
  config: JobExecutionConfig;
  routing: JobRoutingPolicy;
  budget: JobBudget;
  progress: JobProgress;
  usage: JobUsage;
  result: JobResult | null;
  attention: JobAttention | null;
  errorCode: string | null;
  errorMessage: string | null;
  idempotencyKey: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  archivedAt: number | null;
  retainUntil: number | null;
  /** Optimistic-concurrency counter; every mutation increments it. */
  version: number;
}

export interface JobAttempt {
  id: string;
  jobId: string;
  attemptNumber: number;
  /** The existing run id this attempt drives, when one was created. */
  runId: string | null;
  status: JobAttemptStatus;
  workerId: string | null;
  /** Fencing token: a stale worker's write matches zero rows. */
  fence: number;
  leaseExpiresAt: number | null;
  startedAt: number;
  finishedAt: number | null;
  modelId: string | null;
  providerId: ProviderId | null;
  routeDecisionId: string | null;
  usage: JobUsage;
  recoveryCount: number;
  errorCategory: string | null;
  errorMessage: string | null;
  /** Serialized `AgentTaskState`: the plan projection for this attempt. */
  taskState: AgentTaskState | null;
}

export interface JobStep {
  id: string;
  jobId: string;
  attemptId: string;
  seq: number;
  /**
   * Stable identity of the logical operation. Replaying the same step reuses
   * this key, which is what makes a completed model/tool call replayable rather
   * than repeated.
   */
  stableKey: string;
  kind: JobStepKind;
  name: string;
  status: JobStepStatus;
  startedAt: number;
  finishedAt: number | null;
  modelId: string | null;
  providerId: ProviderId | null;
  routeDecisionId: string | null;
  /** Bounded textual result (a model reply, a tool output summary). */
  result: string | null;
  /** Reference into the artifact/tool-spill store for a large result. */
  resultRef: string | null;
  errorCategory: string | null;
  errorMessage: string | null;
  usage: JobUsage | null;
  idempotencyKey: string | null;
  outcomeUnknown: boolean;
}

export type JobEventType =
  | 'job_created'
  | 'status_changed'
  | 'attempt_started'
  | 'attempt_finished'
  | 'attempt_reclaimed'
  | 'step_started'
  | 'step_finished'
  | 'progress'
  | 'route_decided'
  | 'approval_required'
  | 'approval_resolved'
  | 'credentials_required'
  | 'credentials_restored'
  | 'usage'
  | 'result'
  | 'budget_exhausted'
  | 'error'
  | 'archived';

export interface JobEvent {
  jobId: string;
  id: string;
  schemaVersion: 1;
  /** Monotonic per job. Reconnect uses this; it is never reused. */
  seq: number;
  type: JobEventType;
  payload: Record<string, unknown>;
  createdAt: number;
}

// ─── Durable approval / credential waits ──────────────────────────────────

export type JobWaitKind = 'approval' | 'credentials' | 'input';

export interface JobWaitRequest {
  id: string;
  jobId: string;
  attemptId: string;
  kind: JobWaitKind;
  /** Approval only: the tool the user is being asked about. */
  toolName: string | null;
  toolCallId: string | null;
  operation: string | null;
  target: string | null;
  reason: string;
  /** Credentials only: which provider's key is required. */
  providerId: ProviderId | null;
  createdAt: number;
  expiresAt: number | null;
  resolvedAt: number | null;
  resolution: 'approved' | 'denied' | 'expired' | 'provided' | 'cancelled' | null;
  resolvedBy: string | null;
}

/** Raised inside a worker when the job parks; caught by the runner loop. */
export class JobWaitSignal extends Error {
  public readonly request: JobWaitRequest;
  public readonly status: JobStatus;

  constructor(request: JobWaitRequest, status: JobStatus) {
    super(`Job is waiting for ${request.kind}: ${request.reason}`);
    this.name = 'JobWaitSignal';
    this.request = request;
    this.status = status;
  }
}

/** Raised when a budget limit stops the job at a durable boundary. */
export class JobBudgetExhausted extends Error {
  constructor(
    public readonly breach: JobBudgetBreach,
    message: string,
  ) {
    super(message);
    this.name = 'JobBudgetExhausted';
  }
}

/** Raised when the user cancelled; never treated as a failure. */
export class JobCancelled extends Error {
  constructor(message = 'The job was cancelled.') {
    super(message);
    this.name = 'JobCancelled';
  }
}

// ─── Request shapes ───────────────────────────────────────────────────────

export interface CreateBackgroundJobInput {
  userId: string;
  conversationId: string;
  title: string;
  objective: string;
  source?: JobSource;
  config?: Partial<JobExecutionConfig>;
  routing?: Partial<JobRoutingPolicy>;
  budget?: Partial<JobBudget>;
  /** Client-supplied submission identity; repeated submits create one job. */
  idempotencyKey: string;
  executionSurface?: JobExecutionSurface;
}

export interface JobListFilter {
  userId: string;
  statuses?: JobStatus[];
  includeArchived?: boolean;
  limit?: number;
  /** Cursor: return jobs created strictly before this timestamp. */
  before?: number | null;
}

/** Server-side validation result for a submitted job. */
export interface JobValidation {
  ok: boolean;
  problems: string[];
  value: CreateBackgroundJobInput | null;
}
