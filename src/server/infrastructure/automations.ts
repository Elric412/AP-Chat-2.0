/**
 * Persistent recurring automation store and dispatcher.
 *
 * Each scheduled occurrence has an identity: `(automation_id, scheduled_slot)`
 * is unique in the database, so two scheduler workers racing for the same slot
 * cannot both create a run — the loser's insert is ignored. Claiming, leasing
 * and completion use fencing tokens, and the round-one-shot / interval / cron
 * grid comes from the pure scheduler module.
 *
 * This is separate from the tool-call scheduler, task DAG scheduler and
 * heartbeats: it schedules whole agent objectives, not individual calls.
 */

import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import {
  computeDueSlots,
  isValidTimeZone,
  nextOccurrence,
  parseSchedule,
  ScheduleError,
  type MissedRunPolicy,
  type ParsedSchedule,
} from '../../infrastructure/schedule';
import { uuidv7 } from '../../lib/uuid';

export type AutomationStatus = 'active' | 'paused' | 'completed' | 'cancelled';
export type AutomationRunStatus = 'leased' | 'running' | 'retrying' | 'completed' | 'failed' | 'cancelled';

export interface AutomationPolicy {
  readonly workspacePolicy?: Record<string, unknown>;
  readonly budget?: Record<string, unknown>;
  readonly permissionPolicy?: Record<string, unknown>;
  readonly notification?: Record<string, unknown>;
}

export interface AutomationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly scheduleExpression: string;
  readonly scheduleKind: ParsedSchedule['kind'];
  readonly timeZone: string;
  readonly missedPolicy: MissedRunPolicy;
  readonly maxCatchup: number;
  readonly maxAttempts: number;
  readonly status: AutomationStatus;
  readonly agentProfileId: string | null;
  readonly objective: string;
  readonly input: Record<string, unknown>;
  readonly conversationId: string | null;
  readonly policy: AutomationPolicy;
  readonly anchorMs: number;
  readonly lastScheduledMs: number | null;
  readonly nextScheduledAt: number | null;
  readonly lastSkipped: number;
  readonly completedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface AutomationRun {
  readonly id: string;
  readonly automationId: string;
  readonly tenantId: string;
  readonly scheduledSlot: number;
  readonly scheduledFor: number;
  readonly status: AutomationRunStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: number | null;
  readonly fence: number;
  readonly error: Record<string, unknown> | null;
  readonly result: Record<string, unknown> | null;
  readonly cost: Record<string, unknown> | null;
  readonly createdAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly updatedAt: number;
}

export interface CreateAutomationInput {
  readonly tenantId: string;
  readonly name: string;
  readonly schedule: string;
  readonly timeZone?: string;
  readonly missedPolicy?: MissedRunPolicy;
  readonly maxCatchup?: number;
  readonly maxAttempts?: number;
  readonly agentProfileId?: string;
  readonly objective: string;
  readonly input?: Record<string, unknown>;
  readonly conversationId?: string;
  readonly policy?: AutomationPolicy;
}

export interface AutomationStoreDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly onEvent?: (input: EventEnvelopeInput) => void;
}

export class AutomationError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'AutomationError';
  }
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

function json(value: unknown): string {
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

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export class AutomationStore {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onEvent?: (input: EventEnvelopeInput) => void;
  private readonly stmts = new Map<string, SqliteStatement>();

  constructor(deps: AutomationStoreDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.onEvent = deps.onEvent;
    this.migrate();
  }

  private stmt(sql: string): SqliteStatement {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      if (this.stmts.size < 96) this.stmts.set(sql, cached);
    }
    return cached;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_automations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        schedule_expression TEXT NOT NULL,
        schedule_kind TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        missed_policy TEXT NOT NULL,
        max_catchup INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL,
        agent_profile_id TEXT,
        objective TEXT NOT NULL,
        input_json TEXT NOT NULL,
        conversation_id TEXT,
        policy_json TEXT NOT NULL,
        anchor_ms INTEGER NOT NULL,
        last_scheduled_ms INTEGER,
        next_scheduled_at INTEGER,
        last_skipped INTEGER NOT NULL DEFAULT 0,
        completed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        UNIQUE(tenant_id, name)
      );
      CREATE INDEX IF NOT EXISTS idx_infra_autos_due ON infra_automations(status, next_scheduled_at);

      CREATE TABLE IF NOT EXISTS infra_automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL REFERENCES infra_automations(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        scheduled_slot INTEGER NOT NULL,
        scheduled_for INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        fence INTEGER NOT NULL DEFAULT 0,
        error_json TEXT,
        result_json TEXT,
        cost_json TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL,
        UNIQUE(automation_id, scheduled_slot)
      );
      CREATE INDEX IF NOT EXISTS idx_infra_runs_auto ON infra_automation_runs(automation_id, scheduled_for DESC);
      CREATE INDEX IF NOT EXISTS idx_infra_runs_lease ON infra_automation_runs(status, lease_expires_at);
    `);
  }

  private mapAutomation(row: Record<string, unknown>): AutomationRecord {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      name: String(row.name),
      scheduleExpression: String(row.schedule_expression),
      scheduleKind: String(row.schedule_kind) as ParsedSchedule['kind'],
      timeZone: String(row.time_zone),
      missedPolicy: String(row.missed_policy) as MissedRunPolicy,
      maxCatchup: Number(row.max_catchup),
      maxAttempts: Number(row.max_attempts),
      status: String(row.status) as AutomationStatus,
      agentProfileId: row.agent_profile_id ? String(row.agent_profile_id) : null,
      objective: String(row.objective),
      input: fromJson<Record<string, unknown>>(row.input_json, {}),
      conversationId: row.conversation_id ? String(row.conversation_id) : null,
      policy: fromJson<AutomationPolicy>(row.policy_json, {}),
      anchorMs: Number(row.anchor_ms),
      lastScheduledMs: nullableNumber(row.last_scheduled_ms),
      nextScheduledAt: nullableNumber(row.next_scheduled_at),
      lastSkipped: Number(row.last_skipped ?? 0),
      completedAt: nullableNumber(row.completed_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      version: Number(row.version),
    };
  }

  private mapRun(row: Record<string, unknown>): AutomationRun {
    return {
      id: String(row.id),
      automationId: String(row.automation_id),
      tenantId: String(row.tenant_id),
      scheduledSlot: Number(row.scheduled_slot),
      scheduledFor: Number(row.scheduled_for),
      status: String(row.status) as AutomationRunStatus,
      attempt: Number(row.attempt),
      maxAttempts: Number(row.max_attempts),
      leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
      leaseExpiresAt: nullableNumber(row.lease_expires_at),
      fence: Number(row.fence),
      error: fromJson<Record<string, unknown> | null>(row.error_json as string | null, null),
      result: fromJson<Record<string, unknown> | null>(row.result_json as string | null, null),
      cost: fromJson<Record<string, unknown> | null>(row.cost_json as string | null, null),
      createdAt: Number(row.created_at),
      startedAt: nullableNumber(row.started_at),
      finishedAt: nullableNumber(row.finished_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private emit(type: EventEnvelopeInput['type'], automation: AutomationRecord, payload: Record<string, unknown>): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({
        type,
        scope: {
          tenantId: automation.tenantId,
          automationId: automation.id,
          ...(automation.agentProfileId ? { agentProfileId: automation.agentProfileId } : {}),
          ...(automation.conversationId ? { conversationId: automation.conversationId } : {}),
        },
        source: { kind: 'scheduler', id: 'automation-store' },
        payload: { automationId: automation.id, ...payload },
        idempotencyKey: `${type}:${automation.id}:${String(payload.runId ?? payload.slot ?? automation.updatedAt)}`,
      });
    } catch {
      // Audit events never roll back committed schedule state.
    }
  }

  createAutomation(input: CreateAutomationInput): AutomationRecord {
    if (!NAME_PATTERN.test(input.name)) {
      throw new AutomationError('invalid', 'Automation name must use letters, numbers, dots, dashes or underscores.');
    }
    if (!input.objective.trim()) throw new AutomationError('invalid', 'Automation objective is required.');
    const timeZone = input.timeZone?.trim() || 'UTC';
    if (!isValidTimeZone(timeZone)) throw new AutomationError('invalid', `Unknown timezone "${timeZone}".`);
    let schedule: ParsedSchedule;
    try {
      schedule = parseSchedule(input.schedule);
    } catch (error) {
      throw new AutomationError('invalid', error instanceof Error ? error.message : 'Invalid schedule.');
    }
    const missedPolicy = input.missedPolicy ?? 'skip';
    if (!['skip', 'once', 'all'].includes(missedPolicy)) {
      throw new AutomationError('invalid', 'missedPolicy must be skip, once or all.');
    }
    const maxCatchup = Math.max(1, Math.min(100, Math.trunc(input.maxCatchup ?? 100)));
    const maxAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxAttempts ?? 3)));
    const createdAt = this.now();
    if (schedule.kind === 'at' && schedule.atMs <= createdAt) {
      throw new AutomationError('invalid', 'A one-shot automation must be scheduled in the future.');
    }
    const nextAt = nextOccurrence(schedule, createdAt, timeZone, createdAt);
    if (nextAt === null) {
      throw new AutomationError('invalid', 'The schedule has no future occurrence.');
    }

    const existing = this.stmt('SELECT id FROM infra_automations WHERE tenant_id = ? AND name = ?').get(
      input.tenantId,
      input.name,
    ) as { id: string } | undefined;
    if (existing) throw new AutomationError('conflict', `Automation "${input.name}" already exists.`);

    const id = this.newId();
    const policy = input.policy ?? {};
    this.stmt(
      `INSERT INTO infra_automations
        (id, tenant_id, name, schedule_expression, schedule_kind, time_zone, missed_policy, max_catchup, max_attempts,
         status, agent_profile_id, objective, input_json, conversation_id, policy_json, anchor_ms,
         next_scheduled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.tenantId,
      input.name,
      input.schedule.trim(),
      schedule.kind,
      timeZone,
      missedPolicy,
      maxCatchup,
      maxAttempts,
      input.agentProfileId ?? null,
      input.objective.trim(),
      json(input.input ?? {}),
      input.conversationId ?? null,
      json(policy),
      createdAt,
      nextAt,
      createdAt,
      createdAt,
    );
    const automation = this.getAutomation(input.tenantId, id)!;
    this.emit('automation.created', automation, {
      name: automation.name,
      schedule: automation.scheduleExpression,
      nextScheduledAt: automation.nextScheduledAt,
    });
    return automation;
  }

  getAutomation(tenantId: string, id: string): AutomationRecord | null {
    const row = this.stmt('SELECT * FROM infra_automations WHERE id = ? AND tenant_id = ?').get(id, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAutomation(row) : null;
  }

  listAutomations(
    tenantId: string,
    filter: { statuses?: readonly AutomationStatus[]; limit?: number } = {},
  ): AutomationRecord[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 100)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_automations WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAutomation(row));
  }

  private loadSchedule(automation: AutomationRecord): ParsedSchedule {
    try {
      return parseSchedule(automation.scheduleExpression);
    } catch (error) {
      throw new ScheduleError(error instanceof Error ? error.message : 'Stored schedule is invalid.');
    }
  }

  pause(tenantId: string, id: string): AutomationRecord | null {
    const result = this.stmt(
      "UPDATE infra_automations SET status = 'paused', updated_at = ?, version = version + 1 WHERE id = ? AND tenant_id = ? AND status = 'active'",
    ).run(this.now(), id, tenantId);
    if (Number(result.changes) === 0) return null;
    const automation = this.getAutomation(tenantId, id)!;
    this.emit('automation.paused', automation, {});
    return automation;
  }

  resume(tenantId: string, id: string): AutomationRecord | null {
    const now = this.now();
    const automation = this.getAutomation(tenantId, id);
    if (!automation || automation.status !== 'paused') return null;
    const schedule = this.loadSchedule(automation);
    const next = nextOccurrence(schedule, Math.max(now, automation.lastScheduledMs ?? automation.anchorMs), automation.timeZone, automation.anchorMs);
    const result = this.stmt(
      "UPDATE infra_automations SET status = 'active', next_scheduled_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND tenant_id = ? AND status = 'paused'",
    ).run(next, now, id, tenantId);
    if (Number(result.changes) === 0) return null;
    const updated = this.getAutomation(tenantId, id)!;
    this.emit('automation.resumed', updated, {});
    return updated;
  }

  cancel(tenantId: string, id: string): AutomationRecord | null {
    const now = this.now();
    const result = this.stmt(
      "UPDATE infra_automations SET status = 'cancelled', next_scheduled_at = NULL, updated_at = ?, version = version + 1 WHERE id = ? AND tenant_id = ? AND status IN ('active','paused')",
    ).run(now, id, tenantId);
    if (Number(result.changes) === 0) return null;
    const automation = this.getAutomation(tenantId, id)!;
    this.emit('automation.cancelled', automation, {});
    return automation;
  }

  getRun(tenantId: string, runId: string): AutomationRun | null {
    const row = this.stmt('SELECT * FROM infra_automation_runs WHERE id = ? AND tenant_id = ?').get(runId, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRun(row) : null;
  }

  listRuns(
    tenantId: string,
    filter: { automationId?: string; statuses?: readonly AutomationRunStatus[]; limit?: number } = {},
  ): AutomationRun[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.automationId) {
      conditions.push('automation_id = ?');
      params.push(filter.automationId);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
    const rows = this.db
      .prepare(
        `SELECT * FROM infra_automation_runs WHERE ${conditions.join(' AND ')} ORDER BY scheduled_for DESC LIMIT ${limit}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRun(row));
  }

  /**
   * Return leased, running or retrying runs whose worker stopped renewing. A
   * retrying run becomes claimable again while attempts remain; otherwise it
   * fails. The fence is bumped so the expired worker cannot commit.
   */
  reclaimExpiredRuns(now = this.now()): Array<{ runId: string; action: 'retrying' | 'failed' }> {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM infra_automation_runs
           WHERE status IN ('leased','running','retrying')
             AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        )
        .all(now) as Array<Record<string, unknown>>;
      const outcomes: Array<{ runId: string; action: 'retrying' | 'failed' }> = [];
      for (const row of rows) {
        const run = this.mapRun(row);
        const exhausted = run.attempt >= run.maxAttempts;
        if (exhausted) {
          this.stmt(
            `UPDATE infra_automation_runs SET status = 'failed', finished_at = ?, updated_at = ?, error_json = ?,
               lease_owner = NULL, lease_expires_at = NULL, fence = fence + 1
             WHERE id = ? AND tenant_id = ? AND fence = ?`,
          ).run(
            now,
            now,
            json({ reason: 'lease_expired', message: 'Scheduled run lease expired and attempts were exhausted.' }),
            run.id,
            run.tenantId,
            run.fence,
          );
          outcomes.push({ runId: run.id, action: 'failed' });
        } else {
          this.stmt(
            `UPDATE infra_automation_runs SET status = 'retrying', updated_at = ?, error_json = ?,
               lease_owner = NULL, lease_expires_at = NULL, fence = fence + 1
             WHERE id = ? AND tenant_id = ? AND fence = ?`,
          ).run(now, json({ reason: 'lease_expired', message: 'Lease expired; scheduled run will retry.' }), run.id, run.tenantId, run.fence);
          outcomes.push({ runId: run.id, action: 'retrying' });
        }
      }
      return outcomes;
    });
  }

  /**
   * Atomically claim due occurrences and retryable runs. Every occurrence is
   * guarded by the `(automation_id, scheduled_slot)` unique key, so concurrent
   * workers — in one process or several — cannot claim the same slot twice.
   */
  claimDueRuns(input: {
    workerId: string;
    now?: number;
    leaseMs: number;
    limit?: number;
    tenantId?: string;
  }): AutomationRun[] {
    const now = input.now ?? this.now();
    const leaseExpiresAt = now + Math.max(1_000, input.leaseMs);
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 10)));
    this.reclaimExpiredRuns(now);

    return this.tx(() => {
      const claimed: AutomationRun[] = [];
      const claimedByAutomation = new Map<string, AutomationRecord>();

      // Re-lease retryable runs first: they are overdue work.
      const retryParams: Array<string | number> = [input.workerId, leaseExpiresAt, now, now];
      const tenantClause = input.tenantId ? 'AND r.tenant_id = ?' : '';
      if (input.tenantId) retryParams.push(input.tenantId);
      const retryRows = this.db
        .prepare(
          `UPDATE infra_automation_runs
           SET status = 'leased', attempt = attempt + 1, fence = fence + 1,
               lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE id IN (
             SELECT r.id FROM infra_automation_runs r
             JOIN infra_automations a ON a.id = r.automation_id
             WHERE r.status = 'retrying' AND r.attempt < r.max_attempts AND a.status IN ('active','paused','completed') ${tenantClause}
             ORDER BY r.scheduled_for ASC LIMIT ?
           )
           RETURNING *`,
        )
        .all(...retryParams, Math.max(1, limit - claimed.length)) as Array<Record<string, unknown>>;
      for (const row of retryRows) {
        const run = this.mapRun(row);
        claimed.push(run);
        const automation = this.getAutomation(run.tenantId, run.automationId);
        if (automation) {
          claimedByAutomation.set(automation.id, automation);
          this.emit('automation.run.started', automation, {
            runId: run.id,
            slot: run.scheduledSlot,
            attempt: run.attempt,
            retry: true,
          });
        }
      }

      if (claimed.length >= limit) return claimed;
      const automationParams: Array<string | number> = [];
      const automationWhere = input.tenantId ? 'WHERE tenant_id = ? ' : '';
      if (input.tenantId) automationParams.push(input.tenantId);
      const automations = this.db
        .prepare(
          `SELECT * FROM infra_automations ${automationWhere}${automationWhere ? 'AND' : 'WHERE'}
             status = 'active' AND (next_scheduled_at IS NULL OR next_scheduled_at <= ?)
           ORDER BY next_scheduled_at ASC LIMIT 100`,
        )
        .all(...automationParams, now) as Array<Record<string, unknown>>;

      for (const rawAutomation of automations) {
        if (claimed.length >= limit) break;
        const automation = this.mapAutomation(rawAutomation);
        const schedule = this.loadSchedule(automation);
        const due = computeDueSlots({
          schedule,
          anchorMs: automation.anchorMs,
          lastScheduledMs: automation.lastScheduledMs,
          nowMs: now,
          timeZone: automation.timeZone,
          missedPolicy: automation.missedPolicy,
          maxCatchup: automation.maxCatchup,
        });

        const remaining = limit - claimed.length;
        const slotsToRun = due.slots.slice(0, remaining);
        for (const slot of slotsToRun) {
          const runId = this.newId();
          const inserted = this.stmt(
            `INSERT OR IGNORE INTO infra_automation_runs
              (id, automation_id, tenant_id, scheduled_slot, scheduled_for, status, attempt, max_attempts,
               lease_owner, lease_expires_at, fence, created_at, started_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'leased', 1, ?, ?, ?, 1, ?, ?, ?)`,
          ).run(
            runId,
            automation.id,
            automation.tenantId,
            slot,
            slot,
            automation.maxAttempts,
            input.workerId,
            leaseExpiresAt,
            now,
            now,
            now,
          );
          if (Number(inserted.changes) === 0) continue;
          const run = this.getRun(automation.tenantId, runId)!;
          claimed.push(run);
          claimedByAutomation.set(automation.id, automation);
          this.emit('automation.run.started', automation, {
            runId: run.id,
            slot: run.scheduledSlot,
            attempt: run.attempt,
          });
        }

        const overflowPending = due.pendingOverflow || due.slots.length > slotsToRun.length;
        const oneShotFired = schedule.kind === 'at' && due.slots.length > 0;
        const nextAfterCursor = oneShotFired
          ? null
          : nextOccurrence(schedule, Math.max(due.cursorMs, now), automation.timeZone, automation.anchorMs);
        const nextScheduledAt = oneShotFired ? null : overflowPending ? now : nextAfterCursor;
        const status: AutomationStatus = oneShotFired ? 'completed' : automation.status;
        const completedAt = oneShotFired ? now : automation.completedAt;
        this.stmt(
          `UPDATE infra_automations
           SET last_scheduled_ms = ?, next_scheduled_at = ?, last_skipped = ?, status = ?, completed_at = ?,
               updated_at = ?, version = version + 1
           WHERE id = ? AND tenant_id = ? AND version = ?`,
        ).run(
          due.cursorMs,
          nextScheduledAt,
          due.skipped,
          status,
          completedAt,
          now,
          automation.id,
          automation.tenantId,
          automation.version,
        );
        claimedByAutomation.set(automation.id, this.getAutomation(automation.tenantId, automation.id) ?? automation);
      }

      return claimed;
    });
  }

  /** Mark a leased run as actively executing. Fenced like every other write. */
  startRun(tenantId: string, runId: string, fence: number, now = this.now()): AutomationRun | null {
    const result = this.stmt(
      `UPDATE infra_automation_runs SET status = 'running', updated_at = ?
       WHERE id = ? AND tenant_id = ? AND fence = ? AND status = 'leased'`,
    ).run(now, runId, tenantId, fence);
    return Number(result.changes) > 0 ? this.getRun(tenantId, runId) : null;
  }

  heartbeatRun(tenantId: string, runId: string, fence: number, leaseMs: number, now = this.now()): boolean {
    const result = this.stmt(
      `UPDATE infra_automation_runs SET lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND fence = ? AND status IN ('leased','running')`,
    ).run(now + Math.max(1_000, leaseMs), now, runId, tenantId, fence);
    return Number(result.changes) > 0;
  }

  completeRun(input: {
    tenantId: string;
    runId: string;
    fence: number;
    status: 'completed' | 'failed';
    result?: Record<string, unknown>;
    error?: Record<string, unknown>;
    cost?: Record<string, unknown>;
  }): AutomationRun | null {
    const now = this.now();
    const result = this.stmt(
      `UPDATE infra_automation_runs
       SET status = ?, result_json = ?, error_json = ?, cost_json = ?, finished_at = ?, updated_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = ? AND tenant_id = ? AND fence = ? AND status IN ('leased','running')`,
    ).run(
      input.status,
      input.result ? json(input.result) : null,
      input.error ? json(input.error) : null,
      input.cost ? json(input.cost) : null,
      now,
      now,
      input.runId,
      input.tenantId,
      input.fence,
    );
    if (Number(result.changes) === 0) return null;
    const run = this.getRun(input.tenantId, input.runId)!;
    const automation = this.getAutomation(input.tenantId, run.automationId);
    if (automation) {
      this.emit(input.status === 'completed' ? 'automation.run.completed' : 'automation.run.failed', automation, {
        runId: run.id,
        slot: run.scheduledSlot,
        status: input.status,
      });
    }
    return run;
  }
}
