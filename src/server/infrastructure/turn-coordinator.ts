/**
 * Durable turn coordinator.
 *
 * A turn is one accepted user or automation request for a conversation. The
 * coordinator owns admission, ordering, leases and terminal acknowledgement on
 * the shared SQLite database:
 * - FIFO per conversation, bounded parallelism across conversations;
 * - idempotent submission keyed by `(tenant, conversation, idempotencyKey)`;
 * - a claimed turn carries a fencing token, so a worker that lost its lease
 *   cannot commit a result over newer state;
 * - explicit user cancellation always wins and can never be resumed;
 * - abandoned turns are reconciled back to the queue (bounded) after a crash.
 *
 * Execution lives elsewhere. This module never calls a model or a tool.
 */

import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import { uuidv7 } from '../../lib/uuid';

export type TurnStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type TurnControl = 'run' | 'pause' | 'cancel';
export const TERMINAL_TURN_STATUSES: readonly TurnStatus[] = ['completed', 'failed', 'cancelled'];

export interface TurnRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly conversationId: string;
  readonly principal: string;
  readonly idempotencyKey: string;
  readonly input: Record<string, unknown>;
  readonly priority: number;
  readonly status: TurnStatus;
  readonly control: TurnControl;
  readonly attempt: number;
  readonly recoveryCount: number;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: number | null;
  readonly fence: number;
  readonly result: Record<string, unknown> | null;
  readonly error: Record<string, unknown> | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export interface TurnCoordinatorDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly onEvent?: (input: EventEnvelopeInput) => void;
  readonly maxRecoveries?: number;
}

export interface EnqueueTurnInput {
  readonly tenantId: string;
  readonly conversationId: string;
  readonly principal: string;
  readonly idempotencyKey: string;
  readonly input: Record<string, unknown>;
  readonly priority?: number;
}

export interface ClaimedTurn {
  readonly turn: TurnRecord;
  readonly leaseExpiresAt: number;
}

export type TurnControlOutcome =
  | { readonly outcome: 'queued' | 'running' | 'not_found' | 'not_allowed' | 'terminal' }
  | { readonly outcome: 'signalled'; readonly status: TurnStatus };

const DEFAULT_MAX_RECOVERIES = 3;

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

export class TurnCoordinator {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onEvent?: (input: EventEnvelopeInput) => void;
  private readonly maxRecoveries: number;
  private readonly stmts = new Map<string, SqliteStatement>();

  constructor(deps: TurnCoordinatorDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.onEvent = deps.onEvent;
    this.maxRecoveries = deps.maxRecoveries ?? DEFAULT_MAX_RECOVERIES;
    this.migrate();
  }

  private stmt(sql: string): SqliteStatement {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      if (this.stmts.size < 64) this.stmts.set(sql, cached);
    }
    return cached;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_turns (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        input_json TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        control TEXT NOT NULL DEFAULT 'run',
        attempt INTEGER NOT NULL DEFAULT 0,
        recovery_count INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        fence INTEGER NOT NULL DEFAULT 0,
        result_json TEXT,
        error_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        UNIQUE(tenant_id, conversation_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_infra_turns_queue
        ON infra_turns(tenant_id, conversation_id, status, priority DESC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_infra_turns_lease ON infra_turns(status, lease_expires_at);
    `);
  }

  private mapTurn(row: Record<string, unknown>): TurnRecord {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      conversationId: String(row.conversation_id),
      principal: String(row.principal),
      idempotencyKey: String(row.idempotency_key),
      input: fromJson<Record<string, unknown>>(row.input_json, {}),
      priority: Number(row.priority),
      status: String(row.status) as TurnStatus,
      control: String(row.control) as TurnControl,
      attempt: Number(row.attempt),
      recoveryCount: Number(row.recovery_count),
      leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
      leaseExpiresAt: row.lease_expires_at === null || row.lease_expires_at === undefined ? null : Number(row.lease_expires_at),
      fence: Number(row.fence),
      result: fromJson<Record<string, unknown> | null>(row.result_json as string | null, null),
      error: fromJson<Record<string, unknown> | null>(row.error_json as string | null, null),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      startedAt: row.started_at === null || row.started_at === undefined ? null : Number(row.started_at),
      finishedAt: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
    };
  }

  private emit(type: EventEnvelopeInput['type'], turn: TurnRecord, payload: Record<string, unknown> = {}): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({
        type,
        scope: {
          tenantId: turn.tenantId,
          conversationId: turn.conversationId,
          turnId: turn.id,
        },
        source: { kind: 'server', id: 'turn-coordinator' },
        payload,
        idempotencyKey: `${type}:${turn.id}:${turn.fence}:${turn.updatedAt}`,
      });
    } catch {
      // Event delivery is an audit hint; committed turn state is authoritative.
    }
  }

  /** Admit a turn, or return the existing turn for the same idempotency key. */
  enqueue(input: EnqueueTurnInput): { turn: TurnRecord; duplicate: boolean } {
    const timestamp = this.now();
    const result = this.tx(() => {
      const existing = this.stmt(
        'SELECT * FROM infra_turns WHERE tenant_id = ? AND conversation_id = ? AND idempotency_key = ?',
      ).get(input.tenantId, input.conversationId, input.idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) return { turn: this.mapTurn(existing), duplicate: true };
      const id = this.newId();
      this.stmt(
        `INSERT INTO infra_turns
          (id, tenant_id, conversation_id, principal, idempotency_key, input_json, priority, status, control,
           attempt, recovery_count, fence, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 'run', 0, 0, 0, ?, ?)`,
      ).run(
        id,
        input.tenantId,
        input.conversationId,
        input.principal,
        input.idempotencyKey,
        json(input.input),
        Math.trunc(input.priority ?? 0),
        timestamp,
        timestamp,
      );
      return { turn: this.get(input.tenantId, id)!, duplicate: false };
    });
    if (!result.duplicate) this.emit('turn.submitted', result.turn);
    return result;
  }

  get(tenantId: string, turnId: string): TurnRecord | null {
    const row = this.stmt('SELECT * FROM infra_turns WHERE id = ? AND tenant_id = ?').get(turnId, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTurn(row) : null;
  }

  list(
    tenantId: string,
    filter: { conversationId?: string; statuses?: readonly TurnStatus[]; limit?: number } = {},
  ): TurnRecord[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.conversationId) {
      conditions.push('conversation_id = ?');
      params.push(filter.conversationId);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
    const rows = this.db
      .prepare(
        `SELECT * FROM infra_turns WHERE ${conditions.join(' AND ')}
         ORDER BY status = 'running' DESC, priority DESC, created_at ASC LIMIT ${limit}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapTurn(row));
  }

  /**
   * Claim the oldest eligible queued turn. A conversation can have at most one
   * running turn, which preserves FIFO order inside it while separate
   * conversations proceed in parallel.
   */
  claimNext(input: {
    workerId: string;
    leaseMs: number;
    now?: number;
    tenantId?: string;
  }): ClaimedTurn | null {
    const now = input.now ?? this.now();
    const leaseExpiresAt = now + Math.max(1_000, input.leaseMs);
    const tenantClause = input.tenantId ? 'AND t.tenant_id = ?' : '';
    const params: Array<string | number> = [input.workerId, leaseExpiresAt, now, now];
    if (input.tenantId) params.push(input.tenantId);

    const claimed = this.tx(() => {
      const row = this.db
        .prepare(
          `UPDATE infra_turns
           SET status = 'running', control = 'run', attempt = attempt + 1, fence = fence + 1,
               lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE id = (
             SELECT t.id FROM infra_turns t
             WHERE t.status = 'queued' AND t.control = 'run' ${tenantClause}
               AND NOT EXISTS (
                 SELECT 1 FROM infra_turns r
                 WHERE r.tenant_id = t.tenant_id AND r.conversation_id = t.conversation_id
                   AND r.status = 'running'
               )
             ORDER BY t.priority DESC, t.created_at ASC, t.id ASC
             LIMIT 1
           )
           RETURNING *`,
        )
        .get(...params) as Record<string, unknown> | undefined;
      return row ? this.mapTurn(row) : null;
    });
    if (!claimed) return null;
    this.emit('turn.started', claimed, { workerId: input.workerId, attempt: claimed.attempt });
    return { turn: claimed, leaseExpiresAt };
  }

  /** Extend a running turn's lease. Fencing fails the call after a reclaim. */
  heartbeat(tenantId: string, turnId: string, fence: number, leaseMs: number, now = this.now()): boolean {
    const result = this.stmt(
      `UPDATE infra_turns SET lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND fence = ? AND status = 'running'`,
    ).run(now + Math.max(1_000, leaseMs), now, turnId, tenantId, fence);
    return Number(result.changes) > 0;
  }

  /** Current control signal for a running turn, for workers that poll. */
  liveControl(tenantId: string, turnId: string): { control: TurnControl; fence: number } | null {
    const row = this.stmt('SELECT control, fence FROM infra_turns WHERE id = ? AND tenant_id = ?').get(turnId, tenantId) as
      | { control: TurnControl; fence: number }
      | undefined;
    return row ? { control: row.control, fence: Number(row.fence) } : null;
  }

  private loadForActor(tenantId: string, turnId: string, actor: string): TurnRecord | null | 'not_allowed' {
    const turn = this.get(tenantId, turnId);
    if (!turn) return null;
    if (turn.principal !== actor) return 'not_allowed';
    return turn;
  }

  /**
   * Signal a running turn to pause, or park a queued turn. A paused turn keeps
   * its identity and original queue position when resumed.
   */
  pause(tenantId: string, turnId: string, actor: string): TurnControlOutcome {
    const turn = this.loadForActor(tenantId, turnId, actor);
    if (turn === null) return { outcome: 'not_found' };
    if (turn === 'not_allowed') return { outcome: 'not_allowed' };
    if (TERMINAL_TURN_STATUSES.includes(turn.status)) return { outcome: 'terminal' };
    if (turn.status === 'paused') return { outcome: 'queued' };
    const now = this.now();
    if (turn.status === 'queued') {
      this.stmt("UPDATE infra_turns SET status = 'paused', control = 'pause', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'queued'").run(
        now,
        turnId,
        tenantId,
      );
      const updated = this.get(tenantId, turnId)!;
      this.emit('turn.paused', updated, { reason: 'paused before start' });
      return { outcome: 'queued' };
    }
    this.stmt("UPDATE infra_turns SET control = 'pause', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'running'").run(
      now,
      turnId,
      tenantId,
    );
    this.emit('turn.paused', this.get(tenantId, turnId)!, { reason: 'pause signalled to worker' });
    return { outcome: 'signalled', status: 'running' };
  }

  resume(tenantId: string, turnId: string, actor: string): TurnControlOutcome {
    const turn = this.loadForActor(tenantId, turnId, actor);
    if (turn === null) return { outcome: 'not_found' };
    if (turn === 'not_allowed') return { outcome: 'not_allowed' };
    if (turn.status === 'cancelled' || turn.control === 'cancel') return { outcome: 'terminal' };
    if (TERMINAL_TURN_STATUSES.includes(turn.status)) return { outcome: 'terminal' };
    const now = this.now();
    if (turn.status === 'paused') {
      this.stmt("UPDATE infra_turns SET status = 'queued', control = 'run', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'paused'").run(
        now,
        turnId,
        tenantId,
      );
      const updated = this.get(tenantId, turnId)!;
      this.emit('turn.resumed', updated, {});
      return { outcome: 'queued' };
    }
    this.stmt("UPDATE infra_turns SET control = 'run', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'running'").run(
      now,
      turnId,
      tenantId,
    );
    this.emit('turn.resumed', this.get(tenantId, turnId)!, {});
    return { outcome: 'signalled', status: 'running' };
  }

  /**
   * Interrupt a turn: a queued turn is cancelled immediately, a running turn
   * receives a cancel signal that its worker must observe and acknowledge.
   */
  interrupt(tenantId: string, turnId: string, actor: string, reason?: string): TurnControlOutcome {
    const turn = this.loadForActor(tenantId, turnId, actor);
    if (turn === null) return { outcome: 'not_found' };
    if (turn === 'not_allowed') return { outcome: 'not_allowed' };
    if (TERMINAL_TURN_STATUSES.includes(turn.status)) return { outcome: 'terminal' };
    const now = this.now();
    if (turn.status === 'queued' || turn.status === 'paused') {
      this.stmt(
        `UPDATE infra_turns SET status = 'cancelled', control = 'cancel', finished_at = ?, updated_at = ?,
           error_json = ? WHERE id = ? AND tenant_id = ? AND status IN ('queued','paused')`,
      ).run(now, now, json({ cancelledByUser: true, reason: reason ?? null }), turnId, tenantId);
      const updated = this.get(tenantId, turnId)!;
      this.emit('turn.cancelled', updated, reason ? { reason } : {});
      return { outcome: 'queued' };
    }
    this.stmt(
      "UPDATE infra_turns SET control = 'cancel', updated_at = ?, error_json = ? WHERE id = ? AND tenant_id = ? AND status = 'running'",
    ).run(now, json({ cancelRequested: true, reason: reason ?? null }), turnId, tenantId);
    const updated = this.get(tenantId, turnId)!;
    this.emit('turn.interrupted', updated, { reason: reason ?? 'interrupted by user' });
    return { outcome: 'signalled', status: 'running' };
  }

  cancel(tenantId: string, turnId: string, actor: string, reason?: string): TurnControlOutcome {
    return this.interrupt(tenantId, turnId, actor, reason);
  }

  /**
   * Commit a terminal turn state. The update is conditional on the worker's
   * fencing token; a stale worker changes zero rows and is refused. A user
   * cancellation that arrived before acknowledgement always wins.
   */
  acknowledge(input: {
    tenantId: string;
    turnId: string;
    fence: number;
    status: 'completed' | 'failed' | 'cancelled';
    result?: Record<string, unknown> | null;
    error?: Record<string, unknown> | null;
  }): { acknowledged: boolean; turn: TurnRecord | null } {
    const now = this.now();
    const current = this.get(input.tenantId, input.turnId);
    if (!current || current.status !== 'running' || current.fence !== input.fence) {
      return { acknowledged: false, turn: current };
    }
    const finalStatus: TurnStatus = current.control === 'cancel' ? 'cancelled' : input.status;
    const result = this.stmt(
      `UPDATE infra_turns
       SET status = ?, result_json = ?, error_json = ?, finished_at = ?, updated_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = ? AND tenant_id = ? AND status = 'running' AND fence = ?`,
    ).run(
      finalStatus,
      input.result ? json(input.result) : current.result ? json(current.result) : null,
      input.error ? json(input.error) : current.error ? json(current.error) : null,
      now,
      now,
      input.turnId,
      input.tenantId,
      input.fence,
    );
    if (Number(result.changes) === 0) return { acknowledged: false, turn: this.get(input.tenantId, input.turnId) };
    const updated = this.get(input.tenantId, input.turnId)!;
    if (finalStatus === 'completed') this.emit('turn.completed', updated, input.result ?? {});
    else if (finalStatus === 'cancelled') this.emit('turn.cancelled', updated, { reason: 'cancelled' });
    else this.emit('turn.failed', updated, { errorClass: 'turn_failed', message: String(input.error?.message ?? 'turn failed') });
    return { acknowledged: true, turn: updated };
  }

  /**
   * Recover turns whose worker stopped renewing its lease. The turn returns to
   * the queue for another attempt with a bumped fence, so the dead worker's
   * later writes are fenced out. After the bounded recovery count the turn fails.
   */
  reconcileExpired(now = this.now(), maxRecoveries = this.maxRecoveries): Array<{
    turnId: string;
    tenantId: string;
    action: 'requeued' | 'failed' | 'cancelled';
  }> {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM infra_turns
           WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        )
        .all(now) as Array<Record<string, unknown>>;
      const outcomes: Array<{ turnId: string; tenantId: string; action: 'requeued' | 'failed' | 'cancelled' }> = [];
      for (const row of rows) {
        const turn = this.mapTurn(row);
        if (turn.control === 'cancel') {
          this.stmt(
            `UPDATE infra_turns SET status = 'cancelled', finished_at = ?, updated_at = ?,
               lease_owner = NULL, lease_expires_at = NULL, fence = fence + 1
             WHERE id = ? AND tenant_id = ? AND status = 'running' AND fence = ?`,
          ).run(now, now, turn.id, turn.tenantId, turn.fence);
          outcomes.push({ turnId: turn.id, tenantId: turn.tenantId, action: 'cancelled' });
          continue;
        }
        const nextRecovery = turn.recoveryCount + 1;
        if (nextRecovery > maxRecoveries) {
          this.stmt(
            `UPDATE infra_turns SET status = 'failed', finished_at = ?, updated_at = ?, error_json = ?,
               lease_owner = NULL, lease_expires_at = NULL, fence = fence + 1, recovery_count = ?
             WHERE id = ? AND tenant_id = ? AND status = 'running' AND fence = ?`,
          ).run(
            now,
            now,
            json({ reason: 'lease_expired', message: 'Worker lease expired and recovery attempts were exhausted.' }),
            nextRecovery,
            turn.id,
            turn.tenantId,
            turn.fence,
          );
          this.emit('turn.failed', this.get(turn.tenantId, turn.id)!, {
            errorClass: 'lease_expired',
            message: 'Worker lease expired and recovery attempts were exhausted.',
          });
          outcomes.push({ turnId: turn.id, tenantId: turn.tenantId, action: 'failed' });
          continue;
        }
        this.stmt(
          `UPDATE infra_turns SET status = 'queued', control = 'run', updated_at = ?, recovery_count = ?,
             error_json = ?, lease_owner = NULL, lease_expires_at = NULL, fence = fence + 1
           WHERE id = ? AND tenant_id = ? AND status = 'running' AND fence = ?`,
        ).run(
          now,
          nextRecovery,
          json({ reason: 'lease_expired', message: 'Worker lease expired; turn requeued.', attempt: turn.attempt }),
          turn.id,
          turn.tenantId,
          turn.fence,
        );
        outcomes.push({ turnId: turn.id, tenantId: turn.tenantId, action: 'requeued' });
      }
      return outcomes;
    });
  }
}
