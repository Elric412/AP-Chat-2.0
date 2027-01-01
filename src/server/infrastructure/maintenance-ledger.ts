/**
 * Independent guardian operation ledger.
 *
 * The guardian is the component that authorizes and records live maintenance; it
 * runs outside the modifiable agent workspace. Its interface is this narrow
 * state machine plus allowlisted verification checks — there is no path to run
 * an arbitrary host command. Every transition is conditional on the expected
 * status, so duplicate or racing requests cannot skip verification, approval or
 * the health check.
 */

import type { SqliteHandle } from '../../execution/sqlite';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import {
  canTransitionMaintenance,
  isTerminalMaintenance,
  maintenanceRequestSchema,
  requiresHumanApproval,
  VERIFICATION_CHECKS,
  type MaintenanceOperation,
  type MaintenanceRequest,
  type MaintenanceStatus,
  type VerificationCheck,
  type VerificationResult,
} from '../../infrastructure/maintenance';
import { uuidv7 } from '../../lib/uuid';

export interface MaintenanceOperationRecord extends Omit<MaintenanceRequest, 'checks'> {
  readonly id: string;
  readonly status: MaintenanceStatus;
  readonly approvedBy: string | null;
  readonly checks: readonly VerificationCheck[];
  readonly verification: readonly VerificationResult[];
  readonly health: { readonly healthy: boolean; readonly detail: string; readonly checkedAt: number } | null;
  readonly result: Record<string, unknown> | null;
  readonly restoredRevision: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
  readonly fence: number;
}

export interface CandidateVerification {
  readonly eligible: boolean;
  readonly reason?: string;
}

export interface MaintenanceLedgerDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly onEvent?: (input: EventEnvelopeInput) => void;
  /** Cross-check candidate provenance/eligibility against the improvement ledger. */
  readonly verifyCandidate?: (tenantId: string, candidateId: string) => CandidateVerification;
}

export class MaintenanceError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'MaintenanceError';
  }
}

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

export class MaintenanceLedger {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onEvent?: (input: EventEnvelopeInput) => void;
  private readonly verifyCandidate?: (tenantId: string, candidateId: string) => CandidateVerification;

  constructor(deps: MaintenanceLedgerDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.onEvent = deps.onEvent;
    this.verifyCandidate = deps.verifyCandidate;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_maintenance_ops (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        candidate_id TEXT,
        candidate_revision TEXT NOT NULL,
        base_revision TEXT NOT NULL,
        reason TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        risk TEXT NOT NULL,
        autonomy_mode TEXT NOT NULL,
        checks_json TEXT NOT NULL,
        approval_required INTEGER NOT NULL,
        status TEXT NOT NULL,
        approved_by TEXT,
        verification_json TEXT NOT NULL,
        health_json TEXT,
        result_json TEXT,
        restored_revision TEXT,
        fence INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        UNIQUE(tenant_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_infra_maint_tenant ON infra_maintenance_ops(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_infra_maint_status ON infra_maintenance_ops(status, updated_at);
      CREATE TABLE IF NOT EXISTS infra_maintenance_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.db
      .prepare('INSERT OR IGNORE INTO infra_maintenance_meta (key, value) VALUES (?, ?)')
      .run('schema_version', '1');
  }

  private emit(type: EventEnvelopeInput['type'], op: MaintenanceOperationRecord, payload: Record<string, unknown>): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({
        type,
        scope: { tenantId: op.tenantId },
        source: { kind: 'guardian', id: 'maintenance-ledger' },
        payload: { operationId: op.id, ...payload },
        idempotencyKey: `${type}:${op.id}:${op.fence}`,
      });
    } catch {
      // The operation row is authoritative; event delivery is an audit hint.
    }
  }

  private mapOp(row: Record<string, unknown>): MaintenanceOperationRecord {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      operation: String(row.operation) as MaintenanceOperation,
      idempotencyKey: String(row.idempotency_key),
      candidateRevision: String(row.candidate_revision),
      baseRevision: String(row.base_revision),
      ...(row.candidate_id ? { candidateId: String(row.candidate_id) } : {}),
      reason: String(row.reason),
      requestedBy: String(row.requested_by),
      risk: String(row.risk) as MaintenanceOperationRecord['risk'],
      autonomyMode: String(row.autonomy_mode) as MaintenanceOperationRecord['autonomyMode'],
      checks: fromJson<VerificationCheck[]>(row.checks_json, []),
      status: String(row.status) as MaintenanceStatus,
      approvedBy: row.approved_by ? String(row.approved_by) : null,
      verification: fromJson<VerificationResult[]>(row.verification_json, []),
      health: fromJson<MaintenanceOperationRecord['health']>(row.health_json as string | null, null),
      result: fromJson<Record<string, unknown> | null>(row.result_json as string | null, null),
      restoredRevision: row.restored_revision ? String(row.restored_revision) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
      fence: Number(row.fence),
    };
  }

  private approvalRequiredFor(op: Pick<MaintenanceOperationRecord, 'operation' | 'risk' | 'autonomyMode'>): boolean {
    return requiresHumanApproval({ operation: op.operation, risk: op.risk, autonomyMode: op.autonomyMode });
  }

  /** Record an operation request idempotently. The same key returns the same row. */
  requestOperation(raw: unknown): { operation: MaintenanceOperationRecord; duplicate: boolean } {
    const parsed = maintenanceRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MaintenanceError('invalid', parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    const input = parsed.data;
    const existing = this.db
      .prepare('SELECT * FROM infra_maintenance_ops WHERE tenant_id = ? AND idempotency_key = ?')
      .get(input.tenantId, input.idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) return { operation: this.mapOp(existing), duplicate: true };
    if (this.verifyCandidate && (input.operation === 'activate_build' || input.operation === 'prepare_activation' || input.operation === 'validate_candidate')) {
      if (!input.candidateId) {
        throw new MaintenanceError('forbidden', 'This maintenance operation requires a candidateId.');
      }
      const verification = this.verifyCandidate(input.tenantId, input.candidateId);
      if (!verification.eligible) {
        throw new MaintenanceError(
          'forbidden',
          verification.reason ?? 'The candidate is not eligible for activation.',
          { candidateId: input.candidateId },
        );
      }
    }

    const checks: VerificationCheck[] = input.checks ?? [...VERIFICATION_CHECKS];
    const approvalRequired = requiresHumanApproval({
      operation: input.operation,
      risk: input.risk,
      autonomyMode: input.autonomyMode,
    });
    const id = this.newId();
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO infra_maintenance_ops
          (id, tenant_id, operation, idempotency_key, candidate_id, candidate_revision, base_revision, reason,
           requested_by, risk, autonomy_mode, checks_json, approval_required, status, verification_json, fence,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '[]', 0, ?, ?)`,
      )
      .run(
        id,
        input.tenantId,
        input.operation,
        input.idempotencyKey,
        input.candidateId ?? null,
        input.candidateRevision,
        input.baseRevision,
        input.reason,
        input.requestedBy,
        input.risk,
        input.autonomyMode,
        json(checks),
        approvalRequired ? 1 : 0,
        now,
        now,
      );
    const operation = this.getOperation(input.tenantId, id)!;
    if (input.operation === 'prepare_activation' || input.operation === 'activate_build' || input.operation === 'rollback') {
      this.emit('activation.requested', operation, {
        candidateRevision: operation.candidateRevision,
        reason: operation.reason,
      });
    }
    return { operation, duplicate: false };
  }

  getOperation(tenantId: string, id: string): MaintenanceOperationRecord | null {
    const row = this.db.prepare('SELECT * FROM infra_maintenance_ops WHERE id = ? AND tenant_id = ?').get(id, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapOp(row) : null;
  }

  listOperations(tenantId: string, filter: { statuses?: readonly MaintenanceStatus[]; limit?: number } = {}): MaintenanceOperationRecord[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_maintenance_ops WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapOp(row));
  }

  private transition(
    tenantId: string,
    id: string,
    allowedFrom: readonly MaintenanceStatus[],
    to: MaintenanceStatus,
    patch: {
      approvedBy?: string | null;
      verification?: readonly VerificationResult[];
      health?: MaintenanceOperationRecord['health'];
      result?: Record<string, unknown> | null;
      restoredRevision?: string | null;
      completed?: boolean;
    } = {},
  ): MaintenanceOperationRecord {
    const now = this.now();
    const result = this.tx(() => {
      const current = this.getOperation(tenantId, id);
      if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
      if (!allowedFrom.includes(current.status)) {
        throw new MaintenanceError('conflict', `Operation is ${current.status}; expected one of ${allowedFrom.join(', ')}.`, {
          status: current.status,
        });
      }
      if (!canTransitionMaintenance(current.status, to)) {
        throw new MaintenanceError('conflict', `Illegal maintenance transition ${current.status} -> ${to}.`);
      }
      const changed = this.db
        .prepare(
          `UPDATE infra_maintenance_ops
           SET status = ?, approved_by = ?, verification_json = ?, health_json = ?, result_json = ?,
               restored_revision = ?, completed_at = ?, updated_at = ?, fence = fence + 1
           WHERE id = ? AND tenant_id = ? AND status = ?`,
        )
        .run(
          to,
          patch.approvedBy !== undefined ? patch.approvedBy : current.approvedBy,
          patch.verification ? json(patch.verification) : json(current.verification),
          patch.health !== undefined ? (patch.health ? json(patch.health) : null) : current.health ? json(current.health) : null,
          patch.result !== undefined ? (patch.result ? json(patch.result) : null) : current.result ? json(current.result) : null,
          patch.restoredRevision !== undefined ? patch.restoredRevision : current.restoredRevision,
          patch.completed || isTerminalMaintenance(to) ? now : current.completedAt,
          now,
          id,
          tenantId,
          current.status,
        );
      if (Number(changed.changes) === 0) {
        throw new MaintenanceError('conflict', 'Operation changed during transition.');
      }
      return this.getOperation(tenantId, id)!;
    });
    return result;
  }

  /** Guardian claims a queued request and starts isolated verification. */
  beginVerification(tenantId: string, id: string): MaintenanceOperationRecord {
    const op = this.transition(tenantId, id, ['queued'], 'verifying', { result: null });
    this.emit('guardian.started', op, { operation: op.operation });
    return op;
  }

  /**
   * Store verification results. Any failed check rejects the candidate
   * immediately. When all checks pass the operation becomes `approved` only when
   * no human approval is required; otherwise it waits in `verifying` for
   * `approve`.
   */
  recordVerification(tenantId: string, id: string, results: readonly VerificationResult[]): MaintenanceOperationRecord {
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (current.status !== 'verifying') {
      throw new MaintenanceError('conflict', `Operation is ${current.status}; verification can only be recorded while verifying.`);
    }
    if (results.length === 0) throw new MaintenanceError('invalid', 'Verification results are required.');
    for (const result of results) {
      if (!VERIFICATION_CHECKS.includes(result.check)) {
        throw new MaintenanceError('invalid', `Verification check "${String(result.check)}" is not allowlisted.`);
      }
      if (!current.checks.includes(result.check)) {
        throw new MaintenanceError('invalid', `Check "${result.check}" was not requested for this operation.`);
      }
    }
    const recordedChecks = new Set(results.map((result) => result.check));
    const missing = current.checks.filter((check) => !recordedChecks.has(check));
    if (missing.length > 0) {
      throw new MaintenanceError('invalid', `Missing verification results for: ${missing.join(', ')}.`);
    }
    const allPassed = results.every((result) => result.passed);
    if (!allPassed) {
      const rejected = this.transition(tenantId, id, ['verifying'], 'rejected', {
        verification: [...results],
        result: { reason: 'verification_failed' },
        completed: true,
      });
      return rejected;
    }
    const approvalRequired = this.approvalRequiredFor(current);
    if (approvalRequired) {
      return this.transition(tenantId, id, ['verifying'], 'verifying', { verification: [...results] });
    }
    const approved = this.transition(tenantId, id, ['verifying'], 'approved', { verification: [...results] });
    this.emit('candidate.verified', approved, { candidateRevision: approved.candidateRevision, passed: true });
    return approved;
  }

  /** Human approval for a verified operation that requires one. */
  approve(tenantId: string, id: string, approver: string): MaintenanceOperationRecord {
    if (!approver.trim()) throw new MaintenanceError('invalid', 'An approver is required.');
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (current.status !== 'verifying') {
      throw new MaintenanceError('conflict', `Operation is ${current.status}; approval applies to verified operations waiting in verifying.`);
    }
    const checksPassed = current.verification.length > 0 && current.verification.every((entry) => entry.passed);
    if (!checksPassed) {
      throw new MaintenanceError('forbidden', 'Verification has not passed; the operation cannot be approved.');
    }
    const approved = this.transition(tenantId, id, ['verifying'], 'approved', { approvedBy: approver });
    this.emit('candidate.verified', approved, { candidateRevision: approved.candidateRevision, passed: true, approvedBy: approver });
    return approved;
  }

  reject(tenantId: string, id: string, actor: string, reason: string): MaintenanceOperationRecord {
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (!['queued', 'verifying', 'approved'].includes(current.status)) {
      throw new MaintenanceError('conflict', `Operation is ${current.status} and cannot be rejected.`);
    }
    return this.transition(tenantId, id, [current.status], 'rejected', {
      result: { rejectedBy: actor, reason },
      completed: true,
    });
  }

  /**
   * Move an approved operation to activation. The candidate must have an
   * immutable revision distinct from the base, passing verification, and an
   * approval when policy requires it.
   */
  beginActivation(tenantId: string, id: string): MaintenanceOperationRecord {
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (current.status !== 'approved') {
      throw new MaintenanceError('conflict', `Operation is ${current.status}; only approved operations can be activated.`);
    }
    if (!current.candidateRevision || current.candidateRevision === current.baseRevision) {
      throw new MaintenanceError('forbidden', 'Activation needs a candidate revision different from the base revision.');
    }
    const verificationPassed = current.verification.length > 0 && current.verification.every((entry) => entry.passed);
    if (!verificationPassed) {
      throw new MaintenanceError('forbidden', 'Verification must pass before activation starts.');
    }
    if (this.approvalRequiredFor(current) && !current.approvedBy) {
      throw new MaintenanceError('forbidden', 'This operation requires human approval before activation.');
    }
    const activating = this.transition(tenantId, id, ['approved'], 'activating');
    this.emit('activation.requested', activating, { candidateRevision: activating.candidateRevision, reason: activating.reason });
    return activating;
  }

  recordHealth(tenantId: string, id: string, health: { healthy: boolean; detail: string }): MaintenanceOperationRecord {
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (current.status !== 'activating') {
      throw new MaintenanceError('conflict', `Operation is ${current.status}; health checks apply while activating.`);
    }
    const now = this.now();
    const op = this.transition(tenantId, id, ['activating'], 'activating', {
      health: { healthy: health.healthy, detail: health.detail.slice(0, 2_000), checkedAt: now },
    });
    this.emit('health.check.completed', op, { healthy: health.healthy, detail: health.detail });
    return op;
  }

  markActive(tenantId: string, id: string): MaintenanceOperationRecord {
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (!current.health?.healthy) {
      throw new MaintenanceError('forbidden', 'A passing health check is required before marking a build active.');
    }
    const active = this.transition(tenantId, id, ['activating'], 'active', {
      result: { activatedRevision: current.candidateRevision },
      completed: true,
    });
    this.emit('candidate.built', active, { candidateRevision: active.candidateRevision });
    return active;
  }

  /** Restore the previous healthy revision and record the rollback. */
  rollback(tenantId: string, id: string, input: { restoredRevision?: string; reason: string; actor: string }): MaintenanceOperationRecord {
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (!['activating', 'active'].includes(current.status)) {
      throw new MaintenanceError('conflict', `Operation is ${current.status}; rollback applies to activating or active builds.`);
    }
    const restored = input.restoredRevision?.trim() || current.baseRevision;
    if (!restored) throw new MaintenanceError('invalid', 'A restored revision is required for rollback.');
    const rolledBack = this.transition(tenantId, id, [current.status], 'rolled_back', {
      restoredRevision: restored,
      result: { rolledBackBy: input.actor, reason: input.reason, restoredRevision: restored },
      completed: true,
    });
    this.emit('rollback.performed', rolledBack, { restoredRevision: restored, reason: input.reason });
    return rolledBack;
  }

  markFailed(tenantId: string, id: string, error: string): MaintenanceOperationRecord {
    const current = this.getOperation(tenantId, id);
    if (!current) throw new MaintenanceError('not_found', 'Maintenance operation not found.');
    if (isTerminalMaintenance(current.status)) {
      throw new MaintenanceError('conflict', `Operation is already ${current.status}.`);
    }
    return this.transition(tenantId, id, [current.status], 'failed', {
      result: { error: error.slice(0, 2_000) },
      completed: true,
    });
  }

  /**
   * Operations left in `activating` by a crashed guardian. A fresh guardian
   * checks them, marks healthy ones active or rolls the rest back to their base
   * revision; the live build is never assumed healthy.
   */
  listInterruptedActivations(tenantId: string, staleBefore: number): MaintenanceOperationRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM infra_maintenance_ops WHERE tenant_id = ? AND status = 'activating' AND updated_at < ? ORDER BY updated_at ASC",
      )
      .all(tenantId, staleBefore) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapOp(row));
  }
}
