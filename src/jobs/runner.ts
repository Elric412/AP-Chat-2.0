/**
 * Durable execution of one Agent attempt.
 *
 * This is the part that makes a background job different from a chat spinner:
 * every externally meaningful operation inside the agent loop is written down
 * *before* it runs and *after* it succeeds, and a restart resumes from the last
 * committed operation instead of re-running the loop.
 *
 * What this module deliberately does NOT do:
 * - it does not plan, and it does not decide what to do next. That is the
 *   agent loop's job (`runAgent` / `AgentTaskRuntime`), reached through a
 *   `JobTurnDriver`;
 * - it does not own structured execution. The `ExecutionKernel` still owns that
 *   for kernel runs; a job step is a different record with different guarantees.
 *
 * The contract is narrow on purpose: the driver asks for a durable step around
 * an operation, and gets back a value that was either produced now or replayed
 * from a commit that already happened.
 */

import type { BackgroundJob, JobAttempt, JobStep, JobStepKind, JobUsage, JobWaitRequest } from './types';
import {
  JobBudgetExhausted,
  JobCancelled,
  JobWaitSignal,
  addJobUsage,
  checkJobBudget,
  isStepReplayable,
  type JobBudgetVerdict,
  type JobEventType,
} from './types';
import type { BackgroundJobStore } from './store';
import type { AgentTaskState } from '../agent/task-runtime';
import type { ProviderId } from '../types/models';

/**
 * How a step behaves when it is found `in_flight` or `unknown_outcome`.
 *
 * - `retry`  — the operation is safe to run again (a model call costs money but
 *              changes nothing external). Re-armed and re-executed.
 * - `never`  — the operation may have an external effect. It is NOT retried;
 *              the job is parked in `needs_attention` for reconciliation.
 */
export type StepRetryPolicy = 'retry' | 'never';

export class JobOutcomeUnknownError extends Error {
  constructor(
    public readonly stepName: string,
    message: string,
  ) {
    super(message);
    this.name = 'JobOutcomeUnknownError';
  }
}

export type JobFailureCategory =
  | 'credentials_missing'
  | 'provider_unavailable'
  | 'rate_limited'
  | 'timeout'
  | 'model_unsupported'
  | 'context_overflow'
  | 'tool_incompatible'
  | 'structured_output_invalid'
  | 'provider_outcome_unknown'
  | 'cancelled'
  | 'budget'
  | 'unknown';

export interface ClassifiedJobFailure {
  category: JobFailureCategory;
  message: string;
  /** Whether the same attempt is worth trying again. */
  retryable: boolean;
  /** Whether an external effect may have happened without us recording it. */
  outcomeUnknown: boolean;
}

/**
 * Classify a failure once, so retry policy and the UI agree.
 *
 * This is a classifier, not a retry engine: backoff and `Retry-After` remain the
 * provider governor's job, and the tool registry still decides which tools are
 * retryable.
 */
export function classifyJobFailure(error: unknown): ClassifiedJobFailure {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  const status = Number((error as { status?: unknown })?.status);

  if (error instanceof JobOutcomeUnknownError) {
    return { category: 'provider_outcome_unknown', message, retryable: false, outcomeUnknown: true };
  }
  if (status === 401 || status === 403 || /api key|credential|unauthor|forbidden|no usable/.test(lower)) {
    return { category: 'credentials_missing', message, retryable: false, outcomeUnknown: false };
  }
  if (status === 429 || /rate.?limit|too many requests|quota exceeded/.test(lower)) {
    return { category: 'rate_limited', message, retryable: true, outcomeUnknown: false };
  }
  if (/timeout|timed out|etimedout|stalled|aborted due to timeout/.test(lower)) {
    return { category: 'timeout', message, retryable: true, outcomeUnknown: true };
  }
  if (/context (window|length)|too many tokens|maximum context|prompt is too long/.test(lower)) {
    return { category: 'context_overflow', message, retryable: false, outcomeUnknown: false };
  }
  if (/model not found|unsupported model|does not exist|no such model|invalid model/.test(lower)) {
    return { category: 'model_unsupported', message, retryable: false, outcomeUnknown: false };
  }
  if (/tool.?call|function.?call|tool_use.*invalid|no native tool/.test(lower)) {
    return { category: 'tool_incompatible', message, retryable: false, outcomeUnknown: false };
  }
  if (/json|schema|structured output|parse/.test(lower)) {
    return { category: 'structured_output_invalid', message, retryable: true, outcomeUnknown: false };
  }
  if (status >= 500 || /unavailable|overloaded|bad gateway|gateway timeout|econnreset|enotfound|network/.test(lower)) {
    return { category: 'provider_unavailable', message, retryable: true, outcomeUnknown: false };
  }
  if (/abort|cancel/.test(lower)) {
    return { category: 'cancelled', message, retryable: false, outcomeUnknown: false };
  }
  return { category: 'unknown', message, retryable: false, outcomeUnknown: true };
}

// ─── Step recorder ────────────────────────────────────────────────────────

export interface DurableStepSpec<T> {
  /** Stable identity of the logical operation, constant across attempts. */
  stableKey: string;
  kind: JobStepKind;
  name: string;
  modelId?: string | null;
  providerId?: ProviderId | null;
  routeDecisionId?: string | null;
  idempotencyKey?: string | null;
  retryPolicy: StepRetryPolicy;
  /** Rebuild the value from a committed step. */
  decode: (step: JobStep) => T;
  /** What to persist when the operation succeeds. */
  encode: (value: T) => { result?: string | null; resultRef?: string | null; usage?: JobUsage | null };
  execute: () => Promise<T>;
}

export interface DurableStepOutcome<T> {
  value: T;
  replayed: boolean;
}

export interface RecorderDeps {
  jobs: BackgroundJobStore;
  jobId: string;
  attemptId: string;
  fence: number;
  now?: () => number;
  /** Called with the usage a completed step actually consumed. */
  onUsage?: (usage: JobUsage) => void;
  /** Called when a step starts or finishes, so the timeline stays live. */
  onStep?: (phase: 'started' | 'completed' | 'failed' | 'replayed', step: JobStep) => void;
  /** Called before executing, so the worker can check its lease is still valid. */
  assertLease?: () => boolean;
}

/**
 * Writes the durable boundary around an operation.
 *
 * Order matters and is the whole point:
 *   1. look for a committed step for this key (any attempt) → replay;
 *   2. insert the step as `in_flight` *before* the effect;
 *   3. run the effect;
 *   4. commit its result.
 * A crash between 3 and 4 leaves an `unknown_outcome`, never a silent repeat.
 */
export class DurableStepRecorder {
  private readonly deps: RecorderDeps;

  constructor(deps: RecorderDeps) {
    this.deps = deps;
  }

  public get attemptId(): string {
    return this.deps.attemptId;
  }

  /**
   * Replay a previously committed step without executing anything.
   * Returns null when this operation has not completed yet.
   */
  public replay<T>(stableKey: string, decode: (step: JobStep) => T): DurableStepOutcome<T> | null {
    const committed = this.deps.jobs.findCompletedStep(this.deps.jobId, stableKey);
    if (!committed) return null;
    this.deps.onStep?.('replayed', committed);
    return { value: decode(committed), replayed: true };
  }

  public async run<T>(spec: DurableStepSpec<T>): Promise<DurableStepOutcome<T>> {
    const replayed = this.replay(spec.stableKey, spec.decode);
    if (replayed) return replayed;

    // Nothing committed, but a previous attempt started this same operation and
    // never recorded an outcome. For work that cannot be repeated safely, that is
    // a stop, not an invitation to try again.
    const unfinished = this.deps.jobs.findUnfinishedStep(this.deps.jobId, spec.stableKey);
    if (unfinished && unfinished.attemptId !== this.deps.attemptId && spec.retryPolicy === 'never') {
      this.deps.jobs.markStepUnknown(
        unfinished.id,
        'A previous attempt was interrupted after this operation started.',
      );
      throw new JobOutcomeUnknownError(
        spec.name,
        `"${spec.name}" may already have run in an earlier attempt; it was not repeated because it is not safe to repeat.`,
      );
    }

    if (this.deps.assertLease && !this.deps.assertLease()) {
      throw new JobCancelled('This worker lost its lease; the attempt was reclaimed.');
    }

    const begun = this.deps.jobs.beginStep({
      jobId: this.deps.jobId,
      attemptId: this.deps.attemptId,
      stableKey: spec.stableKey,
      kind: spec.kind,
      name: spec.name,
      modelId: spec.modelId ?? null,
      providerId: spec.providerId ?? null,
      routeDecisionId: spec.routeDecisionId ?? null,
      idempotencyKey: spec.idempotencyKey ?? null,
    });
    let step = begun.step;
    if (!begun.replayed) this.deps.onStep?.('started', step);

    // A step left open by a previous pass of this same attempt: the effect may
    // have happened. Re-running is only allowed when the caller says it is safe.
    if (!begun.replayed && (step.status === 'in_flight' || step.status === 'unknown_outcome')) {
      if (spec.retryPolicy === 'never') {
        const failed = this.deps.jobs.failStep(step.id, {
          errorCategory: 'unknown_outcome',
          errorMessage: 'The operation may have completed but its result was never recorded.',
          outcomeUnknown: true,
        });
        if (failed) this.deps.onStep?.('failed', failed);
        throw new JobOutcomeUnknownError(
          spec.name,
          `"${spec.name}" was interrupted and cannot be retried safely. Its outcome is unknown.`,
        );
      }
      this.deps.jobs.reopenStep(step.id, 'Re-running after an interrupted attempt.');
    } else if (!begun.replayed && isStepReplayable(step.status)) {
      // Already committed under this attempt (a defensive path: the cross-attempt
      // lookup above normally catches this first).
      return { value: spec.decode(step), replayed: true };
    }

    try {
      const value = await spec.execute();
      const encoded = spec.encode(value);
      const completed = this.deps.jobs.completeStep(step.id, {
        result: encoded.result ?? null,
        resultRef: encoded.resultRef ?? null,
        usage: encoded.usage ?? null,
      });
      if (completed) {
        step = completed;
        this.deps.onStep?.('completed', completed);
      }
      if (encoded.usage) this.deps.onUsage?.(encoded.usage);
      return { value, replayed: false };
    } catch (error) {
      // A wait or a budget stop is not a step failure: the operation never
      // reached the point of having an outcome, and the step stays open so the
      // resume can re-enter it.
      if (error instanceof JobWaitSignal || error instanceof JobCancelled || error instanceof JobBudgetExhausted) {
        throw error;
      }
      const classified = classifyJobFailure(error);
      const failed = this.deps.jobs.failStep(step.id, {
        errorCategory: classified.category,
        errorMessage: classified.message,
        outcomeUnknown: classified.outcomeUnknown,
      });
      if (failed) this.deps.onStep?.('failed', failed);
      throw error;
    }
  }

  /** Wrap a model invocation. Always replayable: it changes nothing external. */
  public model<T>(spec: Omit<DurableStepSpec<T>, 'kind' | 'retryPolicy'> & { retryPolicy?: StepRetryPolicy }) {
    return this.run<T>({ ...spec, kind: 'model', retryPolicy: spec.retryPolicy ?? 'retry' });
  }

  /**
   * Wrap a tool invocation.
   *
   * `retryPolicy` defaults to `never`: repeating a side effect we may already
   * have performed is exactly the mistake this store exists to prevent. A tool
   * the registry marks idempotent and retryable passes `'retry'` explicitly.
   */
  public tool<T>(spec: Omit<DurableStepSpec<T>, 'kind' | 'retryPolicy'> & { retryPolicy?: StepRetryPolicy }) {
    return this.run<T>({ ...spec, kind: 'tool', retryPolicy: spec.retryPolicy ?? 'never' });
  }

  public verification<T>(spec: Omit<DurableStepSpec<T>, 'kind'>) {
    return this.run<T>({ ...spec, kind: 'verification' });
  }
}

// ─── Attempt runner ───────────────────────────────────────────────────────

export interface JobAttemptOutcome {
  done: boolean;
  text: string;
  taskState?: AgentTaskState | null;
  verification?: { passed: boolean; issues: string[] } | null;
  artifactRefs?: string[];
  usage?: Partial<JobUsage>;
}

export interface JobTurnContext {
  job: BackgroundJob;
  attempt: JobAttempt;
  recorder: DurableStepRecorder;
  /** Committed steps from this job, for a driver that wants to pre-seed state. */
  priorSteps: JobStep[];
  /** Stops when the worker shuts down or the job is cancelled. */
  signal: AbortSignal;
  /** Re-reads the job row; a cancel from another tab lands here. */
  isCancelled: () => boolean;
  emit: (payload: JobProgressPayload) => void;
  /** Append a sequenced job event (route decisions, notices). */
  emitEvent: (type: JobEventType, payload: Record<string, unknown>) => void;
}

export interface JobProgressPayload {
  phase: string;
  detail?: string | null;
  completedSteps?: number;
}

/** The agent loop, injected. The runner owns durability; the driver owns the work. */
export type JobTurnDriver = (context: JobTurnContext) => Promise<JobAttemptOutcome>;

export interface AttemptRunResult {
  status: 'completed' | 'waiting' | 'paused' | 'cancelled' | 'failed' | 'retrying' | 'needs_attention';
  attemptId: string;
  detail?: string;
}

export interface BackgroundJobRunnerDeps {
  jobs: BackgroundJobStore;
  now?: () => number;
  /** Lease length renewed by the worker while an attempt runs. */
  leaseMs: number;
  /** Called after every attempt transition so the worker can extend its lease. */
  onHeartbeat?: () => void;
}

export class BackgroundJobRunner {
  constructor(private readonly deps: BackgroundJobRunnerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Run one attempt to a durable stopping point.
   *
   * "Stopping point" is one of: completed, waiting on the user, cancelled,
   * failed, or handed back for retry. In every case the work committed so far is
   * already on disk before this returns.
   */
  public async runAttempt(
    job: BackgroundJob,
    options: {
      driver: JobTurnDriver;
      workerId: string;
      fence: number;
      signal: AbortSignal;
      /** Prior attempts' committed steps, merged for replay. */
      emit?: (type: JobEventType, payload: Record<string, unknown>) => void;
    },
  ): Promise<AttemptRunResult> {
    const now = this.now();
    const attempt = this.deps.jobs.createAttempt({
      jobId: job.id,
      workerId: options.workerId,
      fence: options.fence,
      leaseExpiresAt: now + this.deps.leaseMs,
      runId: null,
    });

    const emit = options.emit ?? (() => undefined);
    emit('attempt_started', { attemptId: attempt.id, attemptNumber: attempt.attemptNumber, workerId: options.workerId });

    const usage: { value: JobUsage } = { value: { ...attempt.usage } };
    const priorSteps = this.deps.jobs.listAttempts(job.id).flatMap((prior) => this.deps.jobs.listSteps(prior.id));

    const recorder = new DurableStepRecorder({
      jobs: this.deps.jobs,
      jobId: job.id,
      attemptId: attempt.id,
      fence: attempt.fence,
      now: this.deps.now,
      onUsage: (delta) => {
        usage.value = addJobUsage(usage.value, delta);
        this.deps.jobs.updateJob(job.id, { usage: usage.value }, { expectAttemptId: attempt.id });
        this.deps.jobs.updateAttempt(attempt.id, { usage: usage.value }, { fence: attempt.fence });
        emit('usage', { attemptId: attempt.id, usage: usage.value });
      },
      onStep: (phase, step) => {
        if (phase === 'started') {
          emit('step_started', { attemptId: attempt.id, stepId: step.id, kind: step.kind, name: step.name, seq: step.seq });
        } else if (phase === 'completed' || phase === 'failed') {
          emit('step_finished', {
            attemptId: attempt.id,
            stepId: step.id,
            kind: step.kind,
            name: step.name,
            status: step.status,
            errorCategory: step.errorCategory,
          });
        }
        const steps = this.deps.jobs.listSteps(attempt.id);
        const completed = steps.filter((entry) => entry.status === 'completed' || entry.status === 'skipped').length;
        this.deps.jobs.updateJob(
          job.id,
          {
            progress: {
              phase: phase === 'started' ? step.name : phase === 'replayed' ? `Reused: ${step.name}` : step.name,
              completedSteps: completed,
              totalSteps: null,
              percent: null,
              detail: step.kind,
            },
          },
          { expectAttemptId: attempt.id },
        );
      },
      assertLease: () => {
        const current = this.deps.jobs.getAttempt(attempt.id);
        return Boolean(current && current.fence === attempt.fence && current.status === 'running');
      },
    });

    const isCancelled = () => {
      const fresh = this.deps.jobs.getJobById(job.id);
      return !fresh || fresh.status === 'cancelled';
    };

    try {
      const verdict = this.budgetVerdict(job, usage.value, attempt);
      if (!verdict.withinBudget) {
        throw new JobBudgetExhausted(verdict.breach ?? 'runtime', verdict.detail ?? 'Budget exhausted.');
      }

      const outcome = await options.driver({
        job,
        attempt,
        recorder,
        priorSteps,
        signal: options.signal,
        isCancelled,
        emitEvent: (type, payload) => emit(type, payload),
        emit: (payload) => {
          this.deps.jobs.updateJob(
            job.id,
            {
              progress: {
                phase: payload.phase,
                completedSteps: payload.completedSteps ?? 0,
                totalSteps: null,
                percent: null,
                detail: payload.detail ?? null,
              },
            },
            { expectAttemptId: attempt.id },
          );
          emit('progress', { attemptId: attempt.id, phase: payload.phase, detail: payload.detail ?? null });
        },
      });

      if (isCancelled()) return this.finishCancelled(job, attempt, emit);

      const finalUsage = addJobUsage(usage.value, outcome.usage ?? {});
      this.deps.jobs.updateAttempt(
        attempt.id,
        { taskState: outcome.taskState ?? null, usage: finalUsage, leaseExpiresAt: null },
        { fence: attempt.fence },
      );

      if (!outcome.done) {
        // The driver reached a natural pause point without a wait signal. Treat
        // it as needing input rather than inventing a completion.
        return this.parkForInput(job, attempt, 'The agent stopped before finishing and needs a continuation decision.', emit);
      }

      return this.finishCompleted(job, attempt, outcome, finalUsage, emit);
    } catch (error) {
      // A pause is a user action, not a failure: it must win over whatever the
      // aborted operation threw, or pausing would look like a crash.
      const fresh = this.deps.jobs.getJobById(job.id);
      if (fresh?.status === 'paused') {
        return this.finishPaused(job, attempt, error, emit);
      }
      if (error instanceof JobWaitSignal) {
        return this.park(job, attempt, error.request, error.status, emit);
      }
      if (error instanceof JobCancelled) {
        return this.finishCancelled(job, attempt, emit);
      }
      if (error instanceof JobBudgetExhausted) {
        return this.finishBudget(job, attempt, error, usage.value, emit);
      }
      return this.finishFailed(job, attempt, error, usage.value, emit);
    }
  }

  private budgetVerdict(job: BackgroundJob, usage: JobUsage, attempt: JobAttempt): JobBudgetVerdict {
    return checkJobBudget(job.budget, usage, {
      startedAt: job.createdAt,
      now: this.now(),
      recoveries: attempt.recoveryCount,
    });
  }

  private finishCompleted(
    job: BackgroundJob,
    attempt: JobAttempt,
    outcome: JobAttemptOutcome,
    usage: JobUsage,
    emit: (type: JobEventType, payload: Record<string, unknown>) => void,
  ): AttemptRunResult {
    const now = this.now();
    const verification = outcome.verification ?? null;
    const updated = this.deps.jobs.updateJob(
      job.id,
      {
        status: 'completed',
        progress: { phase: 'Completed', completedSteps: 0, totalSteps: null, percent: 100, detail: null },
        usage,
        result: {
          text: outcome.text,
          artifactRefs: outcome.artifactRefs ?? [],
          verificationPassed: verification ? verification.passed : null,
          verificationIssues: verification?.issues ?? [],
          finishedAt: now,
        },
        attention: null,
        errorCode: null,
        errorMessage: null,
        finishedAt: now,
      },
      { expectAttemptId: attempt.id },
    );
    this.deps.jobs.updateAttempt(
      attempt.id,
      {
        status: 'completed',
        finishedAt: now,
        leaseExpiresAt: null,
        usage,
        taskState: outcome.taskState ?? null,
      },
      { fence: attempt.fence },
    );
    if (updated) {
      emit('status_changed', { from: job.status, to: 'completed' });
      emit('result', {
        finishedAt: now,
        verificationPassed: verification ? verification.passed : null,
        chars: outcome.text.length,
      });
    }
    return { status: 'completed', attemptId: attempt.id };
  }

  private park(
    job: BackgroundJob,
    attempt: JobAttempt,
    request: JobWaitRequest,
    status: BackgroundJob['status'],
    emit: (type: JobEventType, payload: Record<string, unknown>) => void,
  ): AttemptRunResult {
    const now = this.now();
    this.deps.jobs.updateAttempt(
      attempt.id,
      { status: 'waiting', leaseExpiresAt: null },
      { fence: attempt.fence },
    );
    this.deps.jobs.updateJob(
      job.id,
      {
        status,
        attention: {
          kind: request.kind === 'approval' ? 'approval' : request.kind === 'credentials' ? 'credentials' : 'input',
          requestId: request.id,
          reason: request.reason,
          since: now,
          expiresAt: request.expiresAt,
        },
        progress: {
          phase: request.kind === 'approval' ? 'Waiting for approval' : request.kind === 'credentials' ? 'Waiting for credentials' : 'Waiting for input',
          completedSteps: 0,
          totalSteps: null,
          percent: null,
          detail: request.reason,
        },
      },
      { expectAttemptId: attempt.id },
    );
    const type = request.kind === 'approval' ? 'approval_required' : request.kind === 'credentials' ? 'credentials_required' : 'status_changed';
    emit(type, {
      requestId: request.id,
      reason: request.reason,
      toolName: request.toolName,
      providerId: request.providerId,
      expiresAt: request.expiresAt,
    });
    return { status: 'waiting', attemptId: attempt.id, detail: request.reason };
  }

  private parkForInput(
    job: BackgroundJob,
    attempt: JobAttempt,
    reason: string,
    emit: (type: JobEventType, payload: Record<string, unknown>) => void,
  ): AttemptRunResult {
    const now = this.now();
    const request = this.deps.jobs.createWait({
      jobId: job.id,
      attemptId: attempt.id,
      kind: 'input',
      toolName: null,
      toolCallId: null,
      operation: null,
      target: null,
      reason,
      providerId: null,
      expiresAt: null,
    });
    return this.park(job, attempt, request, 'waiting_input', emit);
  }

  /**
   * Stop at the current durable boundary because the user paused the job.
   *
   * The attempt is closed as interrupted and the job stays `paused` with no
   * lease. Resuming queues it again, and the new attempt replays every completed
   * step instead of starting over.
   */
  private finishPaused(
    job: BackgroundJob,
    attempt: JobAttempt,
    error: unknown,
    emit: (type: JobEventType, payload: Record<string, unknown>) => void,
  ): AttemptRunResult {
    const now = this.now();
    const reason = error instanceof Error ? error.message : 'Paused by the user.';
    this.deps.jobs.markOpenStepsUnknown(attempt.id, 'Paused while in flight.');
    this.deps.jobs.updateAttempt(
      attempt.id,
      { status: 'failed', finishedAt: now, leaseExpiresAt: null, errorCategory: 'paused', errorMessage: reason },
      { fence: attempt.fence },
    );
    emit('status_changed', { to: 'paused', detail: 'Stopped at a safe step boundary.' });
    return { status: 'paused', attemptId: attempt.id, detail: reason };
  }

  private finishCancelled(
    job: BackgroundJob,
    attempt: JobAttempt,
    emit: (type: JobEventType, payload: Record<string, unknown>) => void,
  ): AttemptRunResult {
    const now = this.now();
    this.deps.jobs.markOpenStepsUnknown(attempt.id, 'Cancelled while in flight.');
    this.deps.jobs.updateAttempt(
      attempt.id,
      { status: 'cancelled', finishedAt: now, leaseExpiresAt: null },
      { fence: attempt.fence },
    );
    this.deps.jobs.updateJob(
      job.id,
      {
        status: 'cancelled',
        attention: null,
        finishedAt: now,
        progress: { phase: 'Cancelled', completedSteps: 0, totalSteps: null, percent: null, detail: null },
      },
      { expectAttemptId: attempt.id },
    );
    emit('status_changed', { from: job.status, to: 'cancelled' });
    return { status: 'cancelled', attemptId: attempt.id };
  }

  private finishBudget(
    job: BackgroundJob,
    attempt: JobAttempt,
    error: JobBudgetExhausted,
    usage: JobUsage,
    emit: (type: JobEventType, payload: Record<string, unknown>) => void,
  ): AttemptRunResult {
    const now = this.now();
    this.deps.jobs.updateAttempt(
      attempt.id,
      {
        status: 'failed',
        finishedAt: now,
        leaseExpiresAt: null,
        errorCategory: 'budget',
        errorMessage: error.message,
        usage,
      },
      { fence: attempt.fence },
    );
    this.deps.jobs.updateJob(
      job.id,
      {
        status: 'needs_attention',
        usage,
        errorCode: 'BUDGET_EXHAUSTED',
        errorMessage: error.message,
        attention: { kind: 'budget', requestId: null, reason: error.message, since: now, expiresAt: null },
        progress: { phase: 'Stopped: budget', completedSteps: 0, totalSteps: null, percent: null, detail: error.message },
      },
      { expectAttemptId: attempt.id },
    );
    emit('budget_exhausted', { breach: error.breach, message: error.message });
    return { status: 'needs_attention', attemptId: attempt.id, detail: error.message };
  }

  private finishFailed(
    job: BackgroundJob,
    attempt: JobAttempt,
    error: unknown,
    usage: JobUsage,
    emit: (type: JobEventType, payload: Record<string, unknown>) => void,
  ): AttemptRunResult {
    const now = this.now();
    const classified = classifyJobFailure(error);
    this.deps.jobs.markOpenStepsUnknown(attempt.id, classified.message);

    // Credentials are a wait, not a failure: the job can continue once the user
    // restores the key, and a failure would lose that possibility.
    if (classified.category === 'credentials_missing') {
      const request = this.deps.jobs.createWait({
        jobId: job.id,
        attemptId: attempt.id,
        kind: 'credentials',
        toolName: null,
        toolCallId: null,
        operation: null,
        target: null,
        reason: classified.message,
        providerId: attempt.providerId,
        expiresAt: null,
      });
      return this.park(job, attempt, request, 'waiting_credentials', emit);
    }

    if (classified.outcomeUnknown && !classified.retryable) {
      this.deps.jobs.updateAttempt(
        attempt.id,
        {
          status: 'unknown_outcome',
          finishedAt: now,
          leaseExpiresAt: null,
          errorCategory: classified.category,
          errorMessage: classified.message,
          usage,
        },
        { fence: attempt.fence },
      );
      this.deps.jobs.updateJob(
        job.id,
        {
          status: 'needs_attention',
          usage,
          errorCode: 'OUTCOME_UNKNOWN',
          errorMessage: classified.message,
          attention: {
            kind: 'failure',
            requestId: null,
            reason: `${classified.message} Its outcome is unknown and it will not be retried automatically.`,
            since: now,
            expiresAt: null,
          },
          progress: { phase: 'Needs attention', completedSteps: 0, totalSteps: null, percent: null, detail: classified.message },
        },
        { expectAttemptId: attempt.id },
      );
      emit('error', { category: classified.category, message: classified.message, outcomeUnknown: true });
      return { status: 'needs_attention', attemptId: attempt.id, detail: classified.message };
    }

    const recoveries = attempt.recoveryCount + 1;
    const canRetry = classified.retryable && recoveries <= job.budget.maxRecoveries;
    this.deps.jobs.updateAttempt(
      attempt.id,
      {
        status: 'failed',
        finishedAt: now,
        leaseExpiresAt: null,
        errorCategory: classified.category,
        errorMessage: classified.message,
        usage,
      },
      { fence: attempt.fence },
    );
    this.deps.jobs.updateJob(
      job.id,
      canRetry
        ? {
          status: 'retrying',
          usage,
          errorCode: classified.category.toUpperCase(),
          errorMessage: classified.message,
          progress: { phase: 'Retrying', completedSteps: 0, totalSteps: null, percent: null, detail: classified.message },
        }
        : {
          status: 'failed',
          usage,
          errorCode: classified.category.toUpperCase(),
          errorMessage: classified.message,
          attention: { kind: 'failure', requestId: null, reason: classified.message, since: now, expiresAt: null },
          finishedAt: now,
        },
      { expectAttemptId: attempt.id },
    );
    emit('attempt_finished', { attemptId: attempt.id, status: canRetry ? 'retrying' : 'failed', category: classified.category });
    emit('error', { category: classified.category, message: classified.message });
    return {
      status: canRetry ? 'retrying' : 'failed',
      attemptId: attempt.id,
      detail: classified.message,
    };
  }
}

