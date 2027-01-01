/**
 * Durable storage for Background Agent Jobs.
 *
 * This is a module over the *same* SQLite database the execution kernel owns —
 * one file, one writer, one durability contract. It does not open its own
 * connection and it does not introduce a second queue: `openJobStore()` is handed
 * the kernel's handle and the kernel's transaction wrapper.
 *
 * Why separate tables rather than kernel tables: the kernel's `attempts` are
 * structured-execution attempts with envelopes, effect declarations and
 * verification refs. An LLM agent loop has none of those, and forcing it through
 * kernel semantics to reuse a table is how two ownership models become one vague
 * engine. What is shared is the infrastructure, not the schema.
 *
 * Durability rules inherited from the kernel store:
 * - `BEGIN IMMEDIATE` for every multi-row transition;
 * - a job mutation is conditional on status/version, so a stale writer loses;
 * - attempts carry a fencing token, and every attempt write checks it.
 */

import type {
  BackgroundJob,
  JobAttempt,
  JobAttemptStatus,
  JobBudget,
  JobEvent,
  JobEventType,
  JobExecutionConfig,
  JobListFilter,
  JobProgress,
  JobResult,
  JobRoutingPolicy,
  JobStatus,
  JobStep,
  JobStepKind,
  JobStepStatus,
  JobUsage,
  JobWaitRequest,
  JobAttention,
} from './types';
import { EMPTY_JOB_USAGE } from './types';
import type { AgentTaskState } from '../agent/task-runtime';
import type { ProviderId } from '../types/models';
import type { SqliteHandle, SqliteStatement } from '../execution/sqlite';
import { uuidv7 } from '../lib/uuid';

/** The handle types are shared with the kernel and the observation store. */
export type { SqliteHandle, SqliteStatement };

export interface JobStoreDeps {
  db: SqliteHandle;
  /** `ExecutionStore.tx` — same transaction, same durability. */
  tx: <T>(fn: () => T) => T;
  now?: () => number;
}

const JOBS_SCHEMA_VERSION = 1;

const ACTIVE_STATUSES: readonly JobStatus[] = ['planning', 'running'];
const CLAIMABLE_STATUSES: readonly JobStatus[] = ['queued', 'retrying'];

/** Rows kept for a job's timeline: enough to explain it, not an archive. */
export const MAX_EVENTS_PER_JOB = 2_000;

/**
 * Ceiling for a step's stored payload.
 *
 * A model step stores its complete response because replay depends on it, so the
 * bound is a replay ceiling rather than a display limit — the UI previews a step
 * instead of rendering the whole payload. A single turn larger than this would be
 * far beyond any declared output ceiling.
 */
const MAX_STEP_RESULT_CHARS = 400_000;

function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function fromJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function num(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'bigint' ? Number(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export interface ClaimResult {
  job: BackgroundJob;
  /** True when this call performed the transition (false = someone else did). */
  claimed: boolean;
}

export class BackgroundJobStore {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;

  constructor(deps: JobStoreDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS job_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bg_jobs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        current_attempt_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        execution_mode TEXT NOT NULL,
        execution_surface TEXT NOT NULL,
        source TEXT NOT NULL,
        config_json TEXT NOT NULL,
        routing_json TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        progress_json TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        result_json TEXT,
        attention_json TEXT,
        error_code TEXT,
        error_message TEXT,
        idempotency_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        archived_at INTEGER,
        retain_until INTEGER,
        version INTEGER NOT NULL DEFAULT 1
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bg_jobs_idem ON bg_jobs(user_id, idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_user_created ON bg_jobs(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_status ON bg_jobs(status, created_at);

      CREATE TABLE IF NOT EXISTS bg_attempts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        run_id TEXT,
        status TEXT NOT NULL,
        worker_id TEXT,
        fence INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        model_id TEXT,
        provider_id TEXT,
        route_decision_id TEXT,
        usage_json TEXT NOT NULL,
        recovery_count INTEGER NOT NULL DEFAULT 0,
        error_category TEXT,
        error_message TEXT,
        task_state_json TEXT,
        UNIQUE(job_id, attempt_number)
      );
      CREATE INDEX IF NOT EXISTS idx_bg_attempts_job ON bg_attempts(job_id, attempt_number);
      CREATE INDEX IF NOT EXISTS idx_bg_attempts_lease ON bg_attempts(status, lease_expires_at);
      CREATE INDEX IF NOT EXISTS idx_bg_attempts_worker ON bg_attempts(worker_id, status);

      CREATE TABLE IF NOT EXISTS bg_steps (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        stable_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        model_id TEXT,
        provider_id TEXT,
        route_decision_id TEXT,
        result TEXT,
        result_ref TEXT,
        error_category TEXT,
        error_message TEXT,
        usage_json TEXT,
        idempotency_key TEXT,
        outcome_unknown INTEGER NOT NULL DEFAULT 0,
        UNIQUE(attempt_id, stable_key)
      );
      CREATE INDEX IF NOT EXISTS idx_bg_steps_attempt ON bg_steps(attempt_id, seq);

      CREATE TABLE IF NOT EXISTS bg_events (
        job_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, seq)
      );

      CREATE TABLE IF NOT EXISTS bg_shell_tasks (
        task_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bg_shell_tasks_conv ON bg_shell_tasks(conversation_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS bg_waits (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT,
        tool_call_id TEXT,
        operation TEXT,
        target TEXT,
        reason TEXT NOT NULL,
        provider_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        resolved_at INTEGER,
        resolution TEXT,
        resolved_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bg_waits_open ON bg_waits(job_id, resolved_at);
    `);
    this.db
      .prepare('INSERT OR IGNORE INTO job_schema_meta (key, value) VALUES (?, ?)')
      .run('version', String(JOBS_SCHEMA_VERSION));
  }

  public schemaVersion(): number {
    const row = this.db.prepare('SELECT value FROM job_schema_meta WHERE key = ?').get('version') as
      | { value: string }
      | undefined;
    return num(row?.value, 0);
  }

  // ── Job mapping ───────────────────────────────────────────────────────

  private mapJob(row: Record<string, unknown>): BackgroundJob {
    return {
      id: str(row.id),
      userId: str(row.user_id),
      conversationId: str(row.conversation_id),
      title: str(row.title),
      objective: str(row.objective),
      status: str(row.status) as JobStatus,
      currentAttemptId: nullableStr(row.current_attempt_id),
      attemptCount: num(row.attempt_count),
      executionMode: 'background',
      executionSurface: str(row.execution_surface) === 'browser_only' ? 'browser_only' : 'persistent_host',
      source: str(row.source) as BackgroundJob['source'],
      config: fromJson<JobExecutionConfig>(row.config_json, {} as JobExecutionConfig),
      routing: fromJson<JobRoutingPolicy>(row.routing_json, {} as JobRoutingPolicy),
      budget: fromJson<JobBudget>(row.budget_json, {} as JobBudget),
      progress: fromJson<JobProgress>(row.progress_json, {
        phase: 'Queued',
        completedSteps: 0,
        totalSteps: null,
        percent: null,
        detail: null,
      }),
      usage: fromJson<JobUsage>(row.usage_json, EMPTY_JOB_USAGE),
      result: fromJson<JobResult | null>(row.result_json, null),
      attention: fromJson<JobAttention | null>(row.attention_json, null),
      errorCode: nullableStr(row.error_code),
      errorMessage: nullableStr(row.error_message),
      idempotencyKey: str(row.idempotency_key),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
      finishedAt: row.finished_at === null || row.finished_at === undefined ? null : num(row.finished_at),
      archivedAt: row.archived_at === null || row.archived_at === undefined ? null : num(row.archived_at),
      retainUntil: row.retain_until === null || row.retain_until === undefined ? null : num(row.retain_until),
      version: num(row.version, 1),
    };
  }

  private mapAttempt(row: Record<string, unknown>): JobAttempt {
    return {
      id: str(row.id),
      jobId: str(row.job_id),
      attemptNumber: num(row.attempt_number),
      runId: nullableStr(row.run_id),
      status: str(row.status) as JobAttemptStatus,
      workerId: nullableStr(row.worker_id),
      fence: num(row.fence),
      leaseExpiresAt:
        row.lease_expires_at === null || row.lease_expires_at === undefined ? null : num(row.lease_expires_at),
      startedAt: num(row.started_at),
      finishedAt: row.finished_at === null || row.finished_at === undefined ? null : num(row.finished_at),
      modelId: nullableStr(row.model_id),
      providerId: nullableStr(row.provider_id) as ProviderId | null,
      routeDecisionId: nullableStr(row.route_decision_id),
      usage: fromJson<JobUsage>(row.usage_json, EMPTY_JOB_USAGE),
      recoveryCount: num(row.recovery_count),
      errorCategory: nullableStr(row.error_category),
      errorMessage: nullableStr(row.error_message),
      taskState: fromJson<AgentTaskState | null>(row.task_state_json, null),
    };
  }

  private mapStep(row: Record<string, unknown>): JobStep {
    return {
      id: str(row.id),
      jobId: str(row.job_id),
      attemptId: str(row.attempt_id),
      seq: num(row.seq),
      stableKey: str(row.stable_key),
      kind: str(row.kind) as JobStepKind,
      name: str(row.name),
      status: str(row.status) as JobStepStatus,
      startedAt: num(row.started_at),
      finishedAt: row.finished_at === null || row.finished_at === undefined ? null : num(row.finished_at),
      modelId: nullableStr(row.model_id),
      providerId: nullableStr(row.provider_id) as ProviderId | null,
      routeDecisionId: nullableStr(row.route_decision_id),
      result: nullableStr(row.result),
      resultRef: nullableStr(row.result_ref),
      errorCategory: nullableStr(row.error_category),
      errorMessage: nullableStr(row.error_message),
      usage: fromJson<JobUsage | null>(row.usage_json ?? null, null),
      idempotencyKey: nullableStr(row.idempotency_key),
      outcomeUnknown: num(row.outcome_unknown) === 1,
    };
  }

  private mapWait(row: Record<string, unknown>): JobWaitRequest {
    return {
      id: str(row.id),
      jobId: str(row.job_id),
      attemptId: str(row.attempt_id),
      kind: str(row.kind) as JobWaitRequest['kind'],
      toolName: nullableStr(row.tool_name),
      toolCallId: nullableStr(row.tool_call_id),
      operation: nullableStr(row.operation),
      target: nullableStr(row.target),
      reason: str(row.reason),
      providerId: nullableStr(row.provider_id) as ProviderId | null,
      createdAt: num(row.created_at),
      expiresAt: row.expires_at === null || row.expires_at === undefined ? null : num(row.expires_at),
      resolvedAt: row.resolved_at === null || row.resolved_at === undefined ? null : num(row.resolved_at),
      resolution: (row.resolution ?? null) as JobWaitRequest['resolution'],
      resolvedBy: nullableStr(row.resolved_by),
    };
  }

  // ── Jobs ──────────────────────────────────────────────────────────────

  /**
   * Insert a job, or return the one this `(userId, idempotencyKey)` already
   * created. Creation is idempotent: a retried submit must not start a second
   * job, and must not fail either.
   */
  public createJob(job: BackgroundJob): { job: BackgroundJob; created: boolean } {
    return this.tx(() => {
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO bg_jobs
            (id, user_id, conversation_id, title, objective, status, current_attempt_id, attempt_count,
             execution_mode, execution_surface, source, config_json, routing_json, budget_json, progress_json,
             usage_json, result_json, attention_json, error_code, error_message, idempotency_key,
             created_at, updated_at, finished_at, archived_at, retain_until, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          job.id,
          job.userId,
          job.conversationId,
          job.title,
          job.objective,
          job.status,
          job.currentAttemptId,
          job.attemptCount,
          job.executionMode,
          job.executionSurface,
          job.source,
          toJson(job.config),
          toJson(job.routing),
          toJson(job.budget),
          toJson(job.progress),
          toJson(job.usage),
          job.result ? toJson(job.result) : null,
          job.attention ? toJson(job.attention) : null,
          job.errorCode,
          job.errorMessage,
          job.idempotencyKey,
          job.createdAt,
          job.updatedAt,
          job.finishedAt,
          job.archivedAt,
          job.retainUntil,
          job.version,
        );
      const created = num(result.changes) > 0;
      const stored = this.getJobById(job.id) ?? this.getJobByIdempotencyKey(job.userId, job.idempotencyKey);
      return { job: stored ?? job, created };
    });
  }

  public getJobByIdempotencyKey(userId: string, idempotencyKey: string): BackgroundJob | null {
    const row = this.db
      .prepare('SELECT * FROM bg_jobs WHERE user_id = ? AND idempotency_key = ?')
      .get(userId, idempotencyKey) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  public getJobById(id: string): BackgroundJob | null {
    const row = this.db.prepare('SELECT * FROM bg_jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  /** Owner-scoped read: a job belonging to another tenant is indistinguishable from missing. */
  public getJob(id: string, userId: string): BackgroundJob | null {
    const row = this.db
      .prepare('SELECT * FROM bg_jobs WHERE id = ? AND user_id = ?')
      .get(id, userId) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  public listJobs(filter: JobListFilter): BackgroundJob[] {
    const conditions = ['user_id = ?'];
    const params: unknown[] = [filter.userId];
    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
      params.push(...filter.statuses);
    }
    if (!filter.includeArchived) conditions.push('archived_at IS NULL');
    if (filter.before !== null && filter.before !== undefined) {
      conditions.push('created_at < ?');
      params.push(filter.before);
    }
    const limit = Math.max(1, Math.min(100, filter.limit ?? 40));
    const rows = this.db
      .prepare(
        `SELECT * FROM bg_jobs WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapJob(row));
  }

  /** How many jobs this user has occupying a worker right now. */
  public countActiveForUser(userId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM bg_jobs
         WHERE user_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`,
      )
      .get(userId, ...ACTIVE_STATUSES) as { count: number } | undefined;
    return num(row?.count);
  }

  /**
   * Optimistic, status-guarded update. Returns the updated job, or null when the
   * row has moved on (stale writer, terminal job, wrong attempt).
   */
  public updateJob(
    id: string,
    patch: Partial<
      Pick<
        BackgroundJob,
        | 'status'
        | 'title'
        | 'progress'
        | 'usage'
        | 'result'
        | 'attention'
        | 'errorCode'
        | 'errorMessage'
        | 'currentAttemptId'
        | 'attemptCount'
        | 'finishedAt'
        | 'archivedAt'
        | 'retainUntil'
      >
    >,
    options: { expectStatus?: JobStatus[]; expectVersion?: number; expectAttemptId?: string } = {},
  ): BackgroundJob | null {
    return this.tx(() => {
      const assignments: string[] = [];
      const params: unknown[] = [];
      const set = (column: string, value: unknown) => {
        assignments.push(`${column} = ?`);
        params.push(value);
      };
      if (patch.status !== undefined) set('status', patch.status);
      if (patch.title !== undefined) set('title', patch.title);
      if (patch.progress !== undefined) set('progress_json', toJson(patch.progress));
      if (patch.usage !== undefined) set('usage_json', toJson(patch.usage));
      if (patch.result !== undefined) set('result_json', patch.result ? toJson(patch.result) : null);
      if (patch.attention !== undefined) set('attention_json', patch.attention ? toJson(patch.attention) : null);
      if (patch.errorCode !== undefined) set('error_code', patch.errorCode);
      if (patch.errorMessage !== undefined) set('error_message', patch.errorMessage);
      if (patch.currentAttemptId !== undefined) set('current_attempt_id', patch.currentAttemptId);
      if (patch.attemptCount !== undefined) set('attempt_count', patch.attemptCount);
      if (patch.finishedAt !== undefined) set('finished_at', patch.finishedAt);
      if (patch.archivedAt !== undefined) set('archived_at', patch.archivedAt);
      if (patch.retainUntil !== undefined) set('retain_until', patch.retainUntil);
      if (assignments.length === 0) return this.getJobById(id);

      set('updated_at', this.now());
      assignments.push('version = version + 1');

      const conditions = ['id = ?'];
      params.push(id);
      if (options.expectStatus && options.expectStatus.length > 0) {
        conditions.push(`status IN (${options.expectStatus.map(() => '?').join(',')})`);
        params.push(...options.expectStatus);
      }
      if (options.expectVersion !== undefined) {
        conditions.push('version = ?');
        params.push(options.expectVersion);
      }
      if (options.expectAttemptId !== undefined) {
        conditions.push('current_attempt_id = ?');
        params.push(options.expectAttemptId);
      }
      const result = this.db
        .prepare(`UPDATE bg_jobs SET ${assignments.join(', ')} WHERE ${conditions.join(' AND ')}`)
        .run(...params);
      return num(result.changes) > 0 ? this.getJobById(id) : null;
    });
  }

  /**
   * Atomically claim the oldest claimable job.
   *
   * The whole claim is one statement, so two workers in the same process cannot
   * both take it; across processes the kernel's host lease is what makes this
   * host the only writer (see docs/adr/0003).
   */
  public claimNextJob(options: { now: number; maxActivePerUser: number }): BackgroundJob | null {
    return this.tx(() => {
      const row = this.db
        .prepare(
          `UPDATE bg_jobs SET status = 'running', updated_at = ?, version = version + 1
           WHERE id = (
             SELECT j.id FROM bg_jobs j
             WHERE j.status IN (${CLAIMABLE_STATUSES.map(() => '?').join(',')})
               AND j.archived_at IS NULL
               AND (
                 SELECT COUNT(*) FROM bg_jobs a
                 WHERE a.user_id = j.user_id
                   AND a.status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})
               ) < ?
             ORDER BY j.created_at ASC
             LIMIT 1
           )
           RETURNING *`,
        )
        .get(
          options.now,
          ...CLAIMABLE_STATUSES,
          ...ACTIVE_STATUSES,
          Math.max(1, options.maxActivePerUser),
        ) as Record<string, unknown> | undefined;
      return row ? this.mapJob(row) : null;
    });
  }

  /** Jobs that are claimable right now, for the worker's own accounting. */
  public countClaimable(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM bg_jobs
         WHERE status IN (${CLAIMABLE_STATUSES.map(() => '?').join(',')}) AND archived_at IS NULL`,
      )
      .get(...CLAIMABLE_STATUSES) as { count: number } | undefined;
    return num(row?.count);
  }

  // ── Attempts ──────────────────────────────────────────────────────────

  public createAttempt(input: {
    jobId: string;
    workerId: string;
    fence: number;
    leaseExpiresAt: number | null;
    runId?: string | null;
  }): JobAttempt {
    return this.tx(() => {
      const previous = this.db
        .prepare('SELECT COALESCE(MAX(attempt_number), 0) AS n FROM bg_attempts WHERE job_id = ?')
        .get(input.jobId) as { n: number } | undefined;
      const attemptNumber = num(previous?.n) + 1;
      const attempt: JobAttempt = {
        id: uuidv7(),
        jobId: input.jobId,
        attemptNumber,
        runId: input.runId ?? null,
        status: 'running',
        workerId: input.workerId,
        fence: input.fence,
        leaseExpiresAt: input.leaseExpiresAt,
        startedAt: this.now(),
        finishedAt: null,
        modelId: null,
        providerId: null,
        routeDecisionId: null,
        usage: { ...EMPTY_JOB_USAGE },
        recoveryCount: 0,
        errorCategory: null,
        errorMessage: null,
        taskState: null,
      };
      this.db
        .prepare(
          `INSERT INTO bg_attempts
            (id, job_id, attempt_number, run_id, status, worker_id, fence, lease_expires_at, started_at, finished_at,
             model_id, provider_id, route_decision_id, usage_json, recovery_count, error_category, error_message, task_state_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          attempt.id,
          attempt.jobId,
          attempt.attemptNumber,
          attempt.runId,
          attempt.status,
          attempt.workerId,
          attempt.fence,
          attempt.leaseExpiresAt,
          attempt.startedAt,
          attempt.finishedAt,
          attempt.modelId,
          attempt.providerId,
          attempt.routeDecisionId,
          toJson(attempt.usage),
          attempt.recoveryCount,
          attempt.errorCategory,
          attempt.errorMessage,
          null,
        );
      this.db
        .prepare('UPDATE bg_jobs SET current_attempt_id = ?, attempt_count = ?, updated_at = ?, version = version + 1 WHERE id = ?')
        .run(attempt.id, attemptNumber, this.now(), input.jobId);
      return attempt;
    });
  }

  public getAttempt(id: string): JobAttempt | null {
    const row = this.db.prepare('SELECT * FROM bg_attempts WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAttempt(row) : null;
  }

  public listAttempts(jobId: string): JobAttempt[] {
    const rows = this.db
      .prepare('SELECT * FROM bg_attempts WHERE job_id = ? ORDER BY attempt_number ASC')
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAttempt(row));
  }

  /**
   * Fenced attempt update. Zero rows changed means this worker lost its lease:
   * the caller must stop, not retry the write.
   */
  public updateAttempt(
    id: string,
    patch: Partial<
      Pick<
        JobAttempt,
        | 'status'
        | 'runId'
        | 'modelId'
        | 'providerId'
        | 'routeDecisionId'
        | 'usage'
        | 'recoveryCount'
        | 'errorCategory'
        | 'errorMessage'
        | 'taskState'
        | 'finishedAt'
        | 'leaseExpiresAt'
      >
    >,
    options: { fence?: number; expectStatus?: JobAttemptStatus[] } = {},
  ): boolean {
    return this.tx(() => {
      const assignments: string[] = [];
      const params: unknown[] = [];
      const set = (column: string, value: unknown) => {
        assignments.push(`${column} = ?`);
        params.push(value);
      };
      if (patch.status !== undefined) set('status', patch.status);
      if (patch.runId !== undefined) set('run_id', patch.runId);
      if (patch.modelId !== undefined) set('model_id', patch.modelId);
      if (patch.providerId !== undefined) set('provider_id', patch.providerId);
      if (patch.routeDecisionId !== undefined) set('route_decision_id', patch.routeDecisionId);
      if (patch.usage !== undefined) set('usage_json', toJson(patch.usage));
      if (patch.recoveryCount !== undefined) set('recovery_count', patch.recoveryCount);
      if (patch.errorCategory !== undefined) set('error_category', patch.errorCategory);
      if (patch.errorMessage !== undefined) set('error_message', patch.errorMessage);
      if (patch.taskState !== undefined) set('task_state_json', patch.taskState ? toJson(patch.taskState) : null);
      if (patch.finishedAt !== undefined) set('finished_at', patch.finishedAt);
      if (patch.leaseExpiresAt !== undefined) set('lease_expires_at', patch.leaseExpiresAt);
      if (assignments.length === 0) return true;

      const conditions = ['id = ?'];
      params.push(id);
      if (options.fence !== undefined) {
        conditions.push('fence = ?');
        params.push(options.fence);
      }
      if (options.expectStatus && options.expectStatus.length > 0) {
        conditions.push(`status IN (${options.expectStatus.map(() => '?').join(',')})`);
        params.push(...options.expectStatus);
      }
      const result = this.db
        .prepare(`UPDATE bg_attempts SET ${assignments.join(', ')} WHERE ${conditions.join(' AND ')}`)
        .run(...params);
      return num(result.changes) > 0;
    });
  }

  /**
   * Shell task metadata, in the same database and transaction wrapper as jobs.
   *
   * Output buffers are never stored: a restart cannot resume a process, so the
   * row exists to mark the task `interrupted` honestly, not to replay its log.
   */
  public putShellTask(record: Record<string, unknown>): void {
    const taskId = str(record.taskId);
    if (!taskId) return;
    const conversationId = str(record.conversationId);
    const status = str(record.status) || 'unknown';
    const now = this.now();
    this.tx(() => {
      this.db.prepare('DELETE FROM bg_shell_tasks WHERE task_id = ?').run(taskId);
      this.db
        .prepare(
          'INSERT INTO bg_shell_tasks (task_id, conversation_id, status, updated_at, record_json) VALUES (?, ?, ?, ?, ?)',
        )
        .run(taskId, conversationId, status, now, toJson(record));
    });
  }

  public listShellTasks(filter: { conversationId?: string; limit?: number } = {}): Array<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(filter.limit ?? 500, 5_000));
    const rows = filter.conversationId
      ? this.db
          .prepare('SELECT record_json FROM bg_shell_tasks WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT ?')
          .all(filter.conversationId, limit)
      : this.db.prepare('SELECT record_json FROM bg_shell_tasks ORDER BY updated_at DESC LIMIT ?').all(limit);
    return (rows as Array<Record<string, unknown>>)
      .map((row) => fromJson<Record<string, unknown> | null>(row.record_json, null))
      .filter((record): record is Record<string, unknown> => Boolean(record));
  }

  public deleteShellTask(taskId: string): void {
    this.db.prepare('DELETE FROM bg_shell_tasks WHERE task_id = ?').run(taskId);
  }

  /** Drop shell task rows older than `before`. Returns how many were removed. */
  public pruneShellTasks(before: number): number {
    const result = this.db.prepare('DELETE FROM bg_shell_tasks WHERE updated_at < ?').run(before);
    return num(result.changes);
  }

  /** Extend the attempt lease. Fenced: a reclaim bumps the fence, so this fails. */
  public heartbeatAttempt(attemptId: string, fence: number, leaseExpiresAt: number): boolean {
    const result = this.db
      .prepare('UPDATE bg_attempts SET lease_expires_at = ? WHERE id = ? AND fence = ? AND status = ?')
      .run(leaseExpiresAt, attemptId, fence, 'running');
    return num(result.changes) > 0;
  }

  /**
   * Reclaim attempts whose worker stopped renewing.
   *
   * The attempt becomes `unknown_outcome` (not `failed`): the process may have
   * completed external work it never recorded. Its fence is bumped so the old
   * worker cannot commit, and the job goes back to `retrying`.
   */
  public reclaimExpiredAttempts(now: number): Array<{ jobId: string; attemptId: string; recoveryCount: number }> {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT id, job_id, recovery_count FROM bg_attempts
           WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        )
        .all(now) as Array<Record<string, unknown>>;
      const reclaimed: Array<{ jobId: string; attemptId: string; recoveryCount: number }> = [];
      for (const row of rows) {
        const attemptId = str(row.id);
        const jobId = str(row.job_id);
        const recoveryCount = num(row.recovery_count) + 1;
        this.db
          .prepare(
            `UPDATE bg_attempts
             SET status = 'unknown_outcome', finished_at = ?, fence = fence + 1, recovery_count = ?, lease_expires_at = NULL
             WHERE id = ? AND status = 'running'`,
          )
          .run(now, recoveryCount, attemptId);
        // Only a job still pointing at this attempt is moved: a job that already
        // finished or started a newer attempt must not be rewound.
        this.db
          .prepare(
            `UPDATE bg_jobs SET status = 'retrying', updated_at = ?, version = version + 1
             WHERE id = ? AND current_attempt_id = ? AND status IN ('planning','running')`,
          )
          .run(now, jobId, attemptId);
        reclaimed.push({ jobId, attemptId, recoveryCount });
      }
      return reclaimed;
    });
  }

  /** Close an attempt left `running` with no lease at all (defensive reconciliation). */
  public closeOrphanAttempts(now: number): number {
    return this.tx(() => {
      const rows = this.db
        .prepare("SELECT id FROM bg_attempts WHERE status = 'running' AND lease_expires_at IS NULL")
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        this.db
          .prepare("UPDATE bg_attempts SET status = 'unknown_outcome', finished_at = ?, fence = fence + 1 WHERE id = ?")
          .run(now, str(row.id));
      }
      return rows.length;
    });
  }

  // ── Steps ─────────────────────────────────────────────────────────────

  /**
   * Record a step as in-flight before its external effect runs.
   *
   * If the key already exists it is returned untouched — that is the replay
   * path, and it is why a completed model call is never generated twice.
   */
  public beginStep(input: {
    jobId: string;
    attemptId: string;
    stableKey: string;
    kind: JobStepKind;
    name: string;
    modelId?: string | null;
    providerId?: ProviderId | null;
    routeDecisionId?: string | null;
    idempotencyKey?: string | null;
  }): { step: JobStep; replayed: boolean } {
    return this.tx(() => {
      const existing = this.db
        .prepare('SELECT * FROM bg_steps WHERE attempt_id = ? AND stable_key = ?')
        .get(input.attemptId, input.stableKey) as Record<string, unknown> | undefined;
      if (existing) return { step: this.mapStep(existing), replayed: true };

      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM bg_steps WHERE attempt_id = ?')
        .get(input.attemptId) as { n: number } | undefined;
      const step: JobStep = {
        id: uuidv7(),
        jobId: input.jobId,
        attemptId: input.attemptId,
        seq: num(seqRow?.n) + 1,
        stableKey: input.stableKey,
        kind: input.kind,
        name: input.name,
        status: 'in_flight',
        startedAt: this.now(),
        finishedAt: null,
        modelId: input.modelId ?? null,
        providerId: input.providerId ?? null,
        routeDecisionId: input.routeDecisionId ?? null,
        result: null,
        resultRef: null,
        errorCategory: null,
        errorMessage: null,
        usage: null,
        idempotencyKey: input.idempotencyKey ?? null,
        outcomeUnknown: false,
      };
      this.db
        .prepare(
          `INSERT INTO bg_steps
            (id, job_id, attempt_id, seq, stable_key, kind, name, status, started_at, finished_at, model_id, provider_id,
             route_decision_id, result, result_ref, error_category, error_message, usage_json, idempotency_key, outcome_unknown)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          step.id,
          step.jobId,
          step.attemptId,
          step.seq,
          step.stableKey,
          step.kind,
          step.name,
          step.status,
          step.startedAt,
          null,
          step.modelId,
          step.providerId,
          step.routeDecisionId,
          null,
          null,
          null,
          null,
          null,
          step.idempotencyKey,
          0,
        );
      return { step, replayed: false };
    });
  }

  /**
   * The completed step for a logical operation, from any attempt of this job.
   *
   * Replay is job-scoped on purpose. A retry opens a new attempt, so a step that
   * completed under attempt 1 is not visible through attempt 2's rows — and a
   * model call that already produced an answer must not be generated again just
   * because a worker restarted.
   */
  public findCompletedStep(jobId: string, stableKey: string): JobStep | null {
    const row = this.db
      .prepare(
        `SELECT * FROM bg_steps WHERE job_id = ? AND stable_key = ? AND status IN ('completed','skipped')
         ORDER BY finished_at DESC, seq DESC LIMIT 1`,
      )
      .get(jobId, stableKey) as Record<string, unknown> | undefined;
    return row ? this.mapStep(row) : null;
  }

  /**
   * A step of this job that started but never committed, from any attempt.
   *
   * This is the cross-attempt guard for non-idempotent work. An attempt that died
   * between performing the effect and committing its result leaves this row
   * behind (or `unknown_outcome` once a reclaim noticed it). The next attempt must
   * refuse to repeat it rather than guess that it did not happen.
   */
  public findUnfinishedStep(jobId: string, stableKey: string): JobStep | null {
    const row = this.db
      .prepare(
        `SELECT * FROM bg_steps WHERE job_id = ? AND stable_key = ?
           AND status IN ('in_flight','unknown_outcome')
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(jobId, stableKey) as Record<string, unknown> | undefined;
    return row ? this.mapStep(row) : null;
  }

  /** Record that an operation may have happened but its result was never saved. */
  public markStepUnknown(stepId: string, note: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE bg_steps SET status = 'unknown_outcome', finished_at = ?, outcome_unknown = 1,
           error_category = COALESCE(error_category, 'interrupted'), error_message = ?
         WHERE id = ? AND status IN ('in_flight','failed')`,
      )
      .run(this.now(), note.slice(0, 2_000), stepId);
    return num(result.changes) > 0;
  }

  public findStep(attemptId: string, stableKey: string): JobStep | null {
    const row = this.db
      .prepare('SELECT * FROM bg_steps WHERE attempt_id = ? AND stable_key = ?')
      .get(attemptId, stableKey) as Record<string, unknown> | undefined;
    return row ? this.mapStep(row) : null;
  }

  public listSteps(attemptId: string): JobStep[] {
    const rows = this.db
      .prepare('SELECT * FROM bg_steps WHERE attempt_id = ? ORDER BY seq ASC')
      .all(attemptId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapStep(row));
  }

  public completeStep(
    stepId: string,
    input: { result?: string | null; resultRef?: string | null; usage?: JobUsage | null },
  ): JobStep | null {
    return this.tx(() => {
      const result = this.db
        .prepare(
          `UPDATE bg_steps SET status = 'completed', finished_at = ?, result = ?, result_ref = ?, usage_json = ?
           WHERE id = ? AND status IN ('in_flight','failed')`,
        )
        .run(
          this.now(),
          input.result === undefined || input.result === null ? null : input.result.slice(0, MAX_STEP_RESULT_CHARS),
          input.resultRef ?? null,
          input.usage ? toJson(input.usage) : null,
          stepId,
        );
      if (num(result.changes) === 0) return null;
      const row = this.db.prepare('SELECT * FROM bg_steps WHERE id = ?').get(stepId) as
        | Record<string, unknown>
        | undefined;
      return row ? this.mapStep(row) : null;
    });
  }

  /**
   * Re-arm a step whose previous execution may have happened but was never
   * recorded. `outcome_unknown` stays set so the timeline keeps saying so.
   */
  public reopenStep(stepId: string, note: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE bg_steps SET status = 'in_flight', finished_at = NULL, outcome_unknown = 1,
           error_category = COALESCE(error_category, 'unknown_outcome'), error_message = ?
         WHERE id = ? AND status IN ('in_flight','unknown_outcome','failed')`,
      )
      .run(note.slice(0, 2_000), stepId);
    return num(result.changes) > 0;
  }

  public failStep(
    stepId: string,
    input: { errorCategory: string; errorMessage: string; outcomeUnknown?: boolean },
  ): JobStep | null {
    return this.tx(() => {
      const result = this.db
        .prepare(
          `UPDATE bg_steps SET status = ?, finished_at = ?, error_category = ?, error_message = ?, outcome_unknown = ?
           WHERE id = ? AND status = 'in_flight'`,
        )
        .run(
          input.outcomeUnknown ? 'unknown_outcome' : 'failed',
          this.now(),
          input.errorCategory,
          input.errorMessage.slice(0, 2_000),
          input.outcomeUnknown ? 1 : 0,
          stepId,
        );
      if (num(result.changes) === 0) return null;
      const row = this.db.prepare('SELECT * FROM bg_steps WHERE id = ?').get(stepId) as
        | Record<string, unknown>
        | undefined;
      return row ? this.mapStep(row) : null;
    });
  }

  /** Mark every still-open step of an attempt unknown, after a lease loss. */
  public markOpenStepsUnknown(attemptId: string, reason: string): number {
    const result = this.db
      .prepare(
        `UPDATE bg_steps SET status = 'unknown_outcome', finished_at = ?, outcome_unknown = 1, error_category = 'interrupted', error_message = ?
         WHERE attempt_id = ? AND status = 'in_flight'`,
      )
      .run(this.now(), reason, attemptId);
    return num(result.changes);
  }

  // ── Events ────────────────────────────────────────────────────────────

  /**
   * Append a sequenced event.
   *
   * `seq` is computed inside the same transaction as the state change that
   * emitted it, so a subscriber that reconnects with `since` can never skip or
   * double-apply an event.
   */
  public appendEvent(jobId: string, type: JobEventType, payload: Record<string, unknown>): JobEvent {
    return this.tx(() => {
      const last = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM bg_events WHERE job_id = ?')
        .get(jobId) as { n: number } | undefined;
      const seq = num(last?.n) + 1;
      const event: JobEvent = {
        jobId,
        id: uuidv7(),
        schemaVersion: 1,
        seq,
        type,
        payload,
        createdAt: this.now(),
      };
      this.db
        .prepare(
          'INSERT INTO bg_events (job_id, seq, id, schema_version, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(event.jobId, seq, event.id, 1, event.type, toJson(event.payload), event.createdAt);
      // Bounded history: the oldest entries are dropped, never the newest.
      this.db
        .prepare(
          `DELETE FROM bg_events WHERE job_id = ? AND seq <= (
             SELECT MAX(seq) FROM bg_events WHERE job_id = ?
           ) - ?`,
        )
        .run(jobId, jobId, MAX_EVENTS_PER_JOB);
      return event;
    });
  }

  public listEvents(jobId: string, sinceSeq = 0, limit = 500): JobEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM bg_events WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(jobId, sinceSeq, Math.max(1, Math.min(2_000, limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      jobId: str(row.job_id),
      id: str(row.id),
      schemaVersion: 1,
      seq: num(row.seq),
      type: str(row.type) as JobEventType,
      payload: fromJson<Record<string, unknown>>(row.payload_json, {}),
      createdAt: num(row.created_at),
    }));
  }

  public latestEventSeq(jobId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM bg_events WHERE job_id = ?')
      .get(jobId) as { n: number } | undefined;
    return num(row?.n);
  }

  // ── Waits (durable approval / credential / input) ─────────────────────

  /**
   * Persist a wait. This replaces the in-memory approval Promise for background
   * jobs: the row, not a live function, is what the user's answer resolves.
   */
  public createWait(input: Omit<JobWaitRequest, 'id' | 'createdAt' | 'resolvedAt' | 'resolution' | 'resolvedBy'>): JobWaitRequest {
    return this.tx(() => {
      const wait: JobWaitRequest = {
        ...input,
        id: uuidv7(),
        createdAt: this.now(),
        resolvedAt: null,
        resolution: null,
        resolvedBy: null,
      };
      this.db
        .prepare(
          `INSERT INTO bg_waits
            (id, job_id, attempt_id, kind, tool_name, tool_call_id, operation, target, reason, provider_id,
             created_at, expires_at, resolved_at, resolution, resolved_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          wait.id,
          wait.jobId,
          wait.attemptId,
          wait.kind,
          wait.toolName,
          wait.toolCallId,
          wait.operation,
          wait.target,
          wait.reason,
          wait.providerId,
          wait.createdAt,
          wait.expiresAt,
          null,
          null,
          null,
        );
      return wait;
    });
  }

  public getWait(id: string): JobWaitRequest | null {
    const row = this.db.prepare('SELECT * FROM bg_waits WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWait(row) : null;
  }

  /** The open wait for a job, if any. Used on resume and by the UI. */
  public openWaitForJob(jobId: string): JobWaitRequest | null {
    const row = this.db
      .prepare('SELECT * FROM bg_waits WHERE job_id = ? AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1')
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? this.mapWait(row) : null;
  }

  public listWaits(jobId: string): JobWaitRequest[] {
    const rows = this.db
      .prepare('SELECT * FROM bg_waits WHERE job_id = ? ORDER BY created_at ASC')
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapWait(row));
  }

  /**
   * Resolve a wait exactly once. The `resolved_at IS NULL` guard is what makes a
   * double-click, a replayed request or a stale tab harmless.
   */
  public resolveWait(
    id: string,
    resolution: NonNullable<JobWaitRequest['resolution']>,
    resolvedBy: string,
  ): JobWaitRequest | null {
    return this.tx(() => {
      const result = this.db
        .prepare('UPDATE bg_waits SET resolved_at = ?, resolution = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL')
        .run(this.now(), resolution, resolvedBy, id);
      return num(result.changes) > 0 ? this.getWait(id) : null;
    });
  }

  /** Expire waits past their deadline. Returns the jobs they belong to. */
  public expireWaits(now: number): string[] {
    return this.tx(() => {
      const rows = this.db
        .prepare('SELECT id, job_id FROM bg_waits WHERE resolved_at IS NULL AND expires_at IS NOT NULL AND expires_at < ?')
        .all(now) as Array<Record<string, unknown>>;
      for (const row of rows) {
        this.db
          .prepare("UPDATE bg_waits SET resolved_at = ?, resolution = 'expired' WHERE id = ? AND resolved_at IS NULL")
          .run(now, str(row.id));
      }
      return rows.map((row) => str(row.job_id));
    });
  }

  /** Record the agent task state for an attempt (the plan projection). */
  public saveAttemptTaskState(attemptId: string, fence: number, state: AgentTaskState): boolean {
    return this.updateAttempt(attemptId, { taskState: state }, { fence });
  }

  /**
   * Retention sweep. A job past `retain_until` loses its steps and events but
   * keeps its row: the user's history stays honest about what ran and what it
   * cost, while the bulk data goes away.
   */
  public pruneExpired(now: number): number {
    return this.tx(() => {
      const rows = this.db
        .prepare('SELECT id FROM bg_jobs WHERE retain_until IS NOT NULL AND retain_until < ?')
        .all(now) as Array<Record<string, unknown>>;
      let removed = 0;
      for (const row of rows) {
        const jobId = str(row.id);
        this.db.prepare('DELETE FROM bg_steps WHERE job_id = ?').run(jobId);
        this.db.prepare('DELETE FROM bg_events WHERE job_id = ?').run(jobId);
        // Waits are part of the bulk data too: a resolved or abandoned wait on
        // a pruned job must not stay behind as an orphan.
        this.db.prepare('DELETE FROM bg_waits WHERE job_id = ?').run(jobId);
        // Clear the deadline. Leaving `retain_until` in the past made every
        // later sweep re-prune the same job and report it as removed again.
        this.db
          .prepare('UPDATE bg_jobs SET retain_until = NULL, updated_at = ? WHERE id = ?')
          .run(now, jobId);
        removed += 1;
      }
      return removed;
    });
  }
}

export type { BackgroundJobStore as JobStore };
