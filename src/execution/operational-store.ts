/**
 * Durable operational records for the Intelligence & Reversibility milestone.
 *
 * Lives in the execution store's single SQLite database through
 * `durableHandle()`: one file, one writer, one durability contract. It owns
 * only the tables the kernel does not already have — provider-request context
 * manifests, workspace change sets and revisions, failure diagnoses and the
 * qualified learning records derived from them. Runs, journal, attempts,
 * evidence and artifacts stay owned by `ExecutionStore`.
 */

import type { ExecutionStore } from './store';
import type { SqliteAccess } from './sqlite';
import type { ContextRequestManifest, ContextRequestStatus } from '../context-intelligence/observatory';
import type {
  ChangeOperation,
  ChangeSetEntry,
  ChangeSetState,
  WorkspaceChangeSet,
  WorkspaceManifest,
} from './workspace-changes';

export const OPERATIONAL_SCHEMA_VERSION = 1;

export const DEFAULT_CONTEXT_MANIFEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_DIAGNOSIS_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_MANIFEST_BYTES = 2_000_000;

export class OperationalStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationalStoreError';
  }
}

export interface StoredContextRequest {
  readonly requestId: string;
  readonly runId: string;
  readonly logicalRunId: string;
  readonly conversationId: string | null;
  readonly providerId: string;
  readonly modelId: string;
  readonly snapshotId: string;
  readonly status: ContextRequestStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly dispatchedAt: number | null;
  readonly completedAt: number | null;
  readonly manifest: ContextRequestManifest;
}

export interface StoredWorkspaceRevision {
  readonly id: string;
  readonly workspaceId: string;
  readonly revisionNumber: number;
  readonly parentId: string | null;
  readonly changeSetId: string | null;
  readonly manifestHash: string | null;
  readonly manifest: WorkspaceManifest;
  readonly createdAt: number;
}

export interface DiagnosisConfirmation {
  readonly confirmed: boolean;
  readonly correctedPrimaryCategory: string | null;
  readonly note: string | null;
  readonly confirmedBy: string | null;
  readonly confirmedAt: number;
}

export interface StoredDiagnosis<T = unknown> {
  readonly id: string;
  readonly runId: string;
  readonly schemaVersion: number;
  readonly primaryCategory: string | null;
  readonly confidence: string;
  readonly createdAt: number;
  readonly payload: T;
  readonly confirmation: DiagnosisConfirmation | null;
}

export interface StoredLearningRecord {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly diagnosisId: string | null;
  readonly createdAt: number;
  readonly event: Record<string, unknown>;
}

export interface ChangeSetFilter {
  readonly runId?: string;
  readonly workspaceId?: string;
  readonly conversationId?: string;
  readonly state?: readonly ChangeSetState[];
  readonly limit?: number;
}

function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function fromJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

type Row = Record<string, unknown>;

export class OperationalStore {
  private readonly access: SqliteAccess;
  private schemaReady = false;

  constructor(private readonly executionStore: ExecutionStore) {
    this.access = executionStore.durableHandle();
  }

  public ensureSchema(): void {
    if (this.schemaReady) return;
    const { db, tx } = this.access;
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS op_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS op_context_requests (
          request_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          logical_run_id TEXT NOT NULL,
          conversation_id TEXT,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          snapshot_id TEXT NOT NULL,
          status TEXT NOT NULL,
          manifest_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          dispatched_at INTEGER,
          completed_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_op_ctx_run ON op_context_requests(run_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_op_ctx_logical ON op_context_requests(logical_run_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_op_ctx_conversation ON op_context_requests(conversation_id, created_at);

        CREATE TABLE IF NOT EXISTS op_workspace_revisions (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          revision_number INTEGER NOT NULL,
          parent_id TEXT,
          change_set_id TEXT,
          manifest_hash TEXT,
          manifest_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE(workspace_id, revision_number)
        );
        CREATE INDEX IF NOT EXISTS idx_op_rev_workspace ON op_workspace_revisions(workspace_id, revision_number DESC);

        CREATE TABLE IF NOT EXISTS op_change_sets (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          conversation_id TEXT,
          objective TEXT NOT NULL,
          state TEXT NOT NULL,
          base_revision_id TEXT,
          result_revision_id TEXT,
          rollback_of_change_set_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          verification_json TEXT NOT NULL,
          conflict_detail TEXT,
          metadata_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_op_cs_run ON op_change_sets(run_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_op_cs_workspace ON op_change_sets(workspace_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_op_cs_conversation ON op_change_sets(conversation_id, created_at);

        CREATE TABLE IF NOT EXISTS op_change_entries (
          id TEXT PRIMARY KEY,
          change_set_id TEXT NOT NULL REFERENCES op_change_sets(id) ON DELETE CASCADE,
          run_id TEXT NOT NULL,
          attempt_id TEXT,
          node_id TEXT,
          workspace_id TEXT NOT NULL,
          path TEXT NOT NULL,
          previous_path TEXT,
          operation TEXT NOT NULL,
          base_revision TEXT,
          before_hash TEXT,
          after_hash TEXT,
          before_ref TEXT,
          after_ref TEXT,
          bytes INTEGER NOT NULL,
          mime TEXT NOT NULL,
          binary INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          provenance_json TEXT NOT NULL,
          verification TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_op_ce_changeset ON op_change_entries(change_set_id);
        CREATE INDEX IF NOT EXISTS idx_op_ce_run ON op_change_entries(run_id);

        CREATE TABLE IF NOT EXISTS op_diagnoses (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          primary_category TEXT,
          confidence TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          confirmation_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_op_diag_run ON op_diagnoses(run_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS op_learning_records (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          run_id TEXT NOT NULL,
          diagnosis_id TEXT,
          event_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_op_learning_run ON op_learning_records(run_id);
      `);
      const existing = db.prepare('SELECT value FROM op_schema_meta WHERE key = ?').get('schema_version') as
        | { value?: unknown }
        | undefined;
      const version = existing ? Number(existing.value) : 0;
      if (version > OPERATIONAL_SCHEMA_VERSION) {
        throw new OperationalStoreError(
          `operational store schema ${version} is newer than supported ${OPERATIONAL_SCHEMA_VERSION}`,
        );
      }
      if (!existing) {
        db.prepare('INSERT INTO op_schema_meta (key, value) VALUES (?, ?)').run('schema_version', String(OPERATIONAL_SCHEMA_VERSION));
      }
    });
    this.schemaReady = true;
  }

  public schemaVersion(): number {
    this.ensureSchema();
    const row = this.access.db.prepare('SELECT value FROM op_schema_meta WHERE key = ?').get('schema_version') as
      | { value?: unknown }
      | undefined;
    return Number(row?.value ?? 0);
  }

  // ── Context Observatory ─────────────────────────────────────────────

  private mapContextRequest(row: Row): StoredContextRequest {
    const manifest = fromJson<ContextRequestManifest>(String(row.manifest_json), {} as ContextRequestManifest);
    return {
      requestId: String(row.request_id),
      runId: String(row.run_id),
      logicalRunId: String(row.logical_run_id),
      conversationId: row.conversation_id ? String(row.conversation_id) : null,
      providerId: String(row.provider_id),
      modelId: String(row.model_id),
      snapshotId: String(row.snapshot_id),
      status: String(row.status) as ContextRequestStatus,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      dispatchedAt: row.dispatched_at === null || row.dispatched_at === undefined ? null : Number(row.dispatched_at),
      completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
      manifest,
    };
  }

  public insertContextRequest(manifest: ContextRequestManifest, now = Date.now()): StoredContextRequest {
    this.ensureSchema();
    const json = toJson(manifest);
    if (Buffer.byteLength(json, 'utf8') > MAX_MANIFEST_BYTES) {
      throw new OperationalStoreError('context manifest exceeds the persistence size limit');
    }
    const identity = manifest.identity;
    this.access.tx(() => {
      this.access.db
        .prepare(
          `INSERT INTO op_context_requests
            (request_id, run_id, logical_run_id, conversation_id, provider_id, model_id, snapshot_id, status, manifest_json, created_at, updated_at, dispatched_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(request_id) DO UPDATE SET
             status = excluded.status, manifest_json = excluded.manifest_json, updated_at = excluded.updated_at,
             dispatched_at = COALESCE(excluded.dispatched_at, op_context_requests.dispatched_at),
             completed_at = COALESCE(excluded.completed_at, op_context_requests.completed_at)`,
        )
        .run(
          identity.requestId,
          identity.runId,
          identity.logicalRunId,
          identity.conversationId,
          identity.providerId,
          identity.modelId,
          identity.snapshotId,
          manifest.status,
          json,
          identity.createdAt,
          now,
          manifest.status === 'dispatched' || manifest.status === 'responded' || manifest.status === 'failed' || manifest.status === 'delivery_uncertain' ? now : null,
          manifest.status === 'responded' || manifest.status === 'failed' || manifest.status === 'not_dispatched' ? now : null,
        );
    });
    return this.getContextRequest(identity.requestId)!;
  }

  public updateContextRequest(manifest: ContextRequestManifest, now = Date.now()): StoredContextRequest {
    // Same persistence path: insert-or-update keyed by request id.
    return this.insertContextRequest(manifest, now);
  }

  public getContextRequest(requestId: string): StoredContextRequest | null {
    this.ensureSchema();
    const row = this.access.db.prepare('SELECT * FROM op_context_requests WHERE request_id = ?').get(requestId) as Row | undefined;
    return row ? this.mapContextRequest(row) : null;
  }

  public listContextRequests(runId: string, limit = 100): StoredContextRequest[] {
    this.ensureSchema();
    const bounded = Math.max(1, Math.min(500, limit));
    const rows = this.access.db
      .prepare(`SELECT * FROM op_context_requests WHERE run_id = ? ORDER BY created_at ASC LIMIT ${bounded}`)
      .all(runId) as Row[];
    return rows.map((row) => this.mapContextRequest(row));
  }

  public listContextRequestsByLogicalRun(logicalRunId: string, limit = 100): StoredContextRequest[] {
    this.ensureSchema();
    const bounded = Math.max(1, Math.min(500, limit));
    const rows = this.access.db
      .prepare(`SELECT * FROM op_context_requests WHERE logical_run_id = ? ORDER BY created_at ASC LIMIT ${bounded}`)
      .all(logicalRunId) as Row[];
    return rows.map((row) => this.mapContextRequest(row));
  }

  public listContextRequestsByConversation(conversationId: string, limit = 100): StoredContextRequest[] {
    this.ensureSchema();
    const bounded = Math.max(1, Math.min(500, limit));
    const rows = this.access.db
      .prepare(`SELECT * FROM op_context_requests WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ${bounded}`)
      .all(conversationId) as Row[];
    return rows.map((row) => this.mapContextRequest(row));
  }

  public pruneContextRequests(olderThanMs = DEFAULT_CONTEXT_MANIFEST_RETENTION_MS, now = Date.now()): number {
    this.ensureSchema();
    const cutoff = now - Math.max(0, olderThanMs);
    const result = this.access.db.prepare('DELETE FROM op_context_requests WHERE created_at < ?').run(cutoff);
    return Number(result.changes);
  }

  // ── Workspace revisions ─────────────────────────────────────────────

  private mapRevision(row: Row): StoredWorkspaceRevision {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      revisionNumber: Number(row.revision_number),
      parentId: row.parent_id ? String(row.parent_id) : null,
      changeSetId: row.change_set_id ? String(row.change_set_id) : null,
      manifestHash: row.manifest_hash ? String(row.manifest_hash) : null,
      manifest: fromJson<WorkspaceManifest>(String(row.manifest_json), {} as WorkspaceManifest),
      createdAt: Number(row.created_at),
    };
  }

  public insertWorkspaceRevision(revision: StoredWorkspaceRevision): StoredWorkspaceRevision {
    this.ensureSchema();
    this.access.db
      .prepare(
        `INSERT INTO op_workspace_revisions (id, workspace_id, revision_number, parent_id, change_set_id, manifest_hash, manifest_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revision.id,
        revision.workspaceId,
        revision.revisionNumber,
        revision.parentId,
        revision.changeSetId,
        revision.manifestHash,
        toJson(revision.manifest),
        revision.createdAt,
      );
    return revision;
  }

  public latestWorkspaceRevision(workspaceId: string): StoredWorkspaceRevision | null {
    this.ensureSchema();
    const row = this.access.db
      .prepare('SELECT * FROM op_workspace_revisions WHERE workspace_id = ? ORDER BY revision_number DESC LIMIT 1')
      .get(workspaceId) as Row | undefined;
    return row ? this.mapRevision(row) : null;
  }

  public getWorkspaceRevision(id: string): StoredWorkspaceRevision | null {
    this.ensureSchema();
    const row = this.access.db.prepare('SELECT * FROM op_workspace_revisions WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapRevision(row) : null;
  }

  public listWorkspaceRevisions(workspaceId: string, limit = 100): StoredWorkspaceRevision[] {
    this.ensureSchema();
    const bounded = Math.max(1, Math.min(500, limit));
    const rows = this.access.db
      .prepare(`SELECT * FROM op_workspace_revisions WHERE workspace_id = ? ORDER BY revision_number DESC LIMIT ${bounded}`)
      .all(workspaceId) as Row[];
    return rows.map((row) => this.mapRevision(row));
  }

  // ── Change sets ─────────────────────────────────────────────────────

  private mapChangeSet(row: Row): WorkspaceChangeSet {
    const verification = fromJson<WorkspaceChangeSet['verification']>(String(row.verification_json), {
      build: 'not_run',
      tests: 'not_run',
      mandatoryPassed: false,
    });
    return {
      schemaVersion: 1,
      id: String(row.id),
      runId: String(row.run_id),
      workspaceId: String(row.workspace_id),
      objective: String(row.objective),
      state: String(row.state) as ChangeSetState,
      baseRevisionId: row.base_revision_id ? String(row.base_revision_id) : null,
      resultRevisionId: row.result_revision_id ? String(row.result_revision_id) : null,
      rollbackOfChangeSetId: row.rollback_of_change_set_id ? String(row.rollback_of_change_set_id) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      verification,
      conflictDetail: row.conflict_detail ? String(row.conflict_detail) : null,
      metadata: fromJson<Record<string, unknown>>(String(row.metadata_json), {}),
    };
  }

  private mapChangeEntry(row: Row): ChangeSetEntry {
    const provenance = fromJson<ChangeSetEntry['provenance']>(String(row.provenance_json), {
      tool: null,
      process: null,
      surface: null,
    });
    return {
      id: String(row.id),
      changeSetId: String(row.change_set_id),
      runId: String(row.run_id),
      attemptId: row.attempt_id ? String(row.attempt_id) : null,
      nodeId: row.node_id ? String(row.node_id) : null,
      workspaceId: String(row.workspace_id),
      path: String(row.path),
      previousPath: row.previous_path ? String(row.previous_path) : null,
      operation: String(row.operation) as ChangeOperation,
      baseRevision: row.base_revision ? String(row.base_revision) : null,
      beforeHash: row.before_hash ? String(row.before_hash) : null,
      afterHash: row.after_hash ? String(row.after_hash) : null,
      beforeRef: row.before_ref ? String(row.before_ref) : null,
      afterRef: row.after_ref ? String(row.after_ref) : null,
      bytes: Number(row.bytes),
      mime: String(row.mime),
      binary: Number(row.binary) === 1,
      createdAt: Number(row.created_at),
      provenance,
      verification: String(row.verification) as ChangeSetEntry['verification'],
    };
  }

  public insertChangeSet(
    changeSet: WorkspaceChangeSet,
    entries: readonly ChangeSetEntry[],
    conversationId: string | null = null,
  ): void {
    this.ensureSchema();
    const db = this.access.db;
    this.access.tx(() => {
      db.prepare(
        `INSERT INTO op_change_sets
          (id, run_id, workspace_id, conversation_id, objective, state, base_revision_id, result_revision_id, rollback_of_change_set_id, created_at, updated_at, verification_json, conflict_detail, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        changeSet.id,
        changeSet.runId,
        changeSet.workspaceId,
        conversationId,
        changeSet.objective,
        changeSet.state,
        changeSet.baseRevisionId,
        changeSet.resultRevisionId,
        changeSet.rollbackOfChangeSetId,
        changeSet.createdAt,
        changeSet.updatedAt,
        toJson(changeSet.verification),
        changeSet.conflictDetail,
        toJson(changeSet.metadata),
      );
      const insertEntry = db.prepare(
        `INSERT INTO op_change_entries
          (id, change_set_id, run_id, attempt_id, node_id, workspace_id, path, previous_path, operation, base_revision, before_hash, after_hash, before_ref, after_ref, bytes, mime, binary, created_at, provenance_json, verification)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entry of entries) {
        insertEntry.run(
          entry.id,
          entry.changeSetId,
          entry.runId,
          entry.attemptId,
          entry.nodeId,
          entry.workspaceId,
          entry.path,
          entry.previousPath,
          entry.operation,
          entry.baseRevision,
          entry.beforeHash,
          entry.afterHash,
          entry.beforeRef,
          entry.afterRef,
          entry.bytes,
          entry.mime,
          entry.binary ? 1 : 0,
          entry.createdAt,
          toJson(entry.provenance),
          entry.verification,
        );
      }
    });
  }

  public updateChangeSet(
    id: string,
    patch: {
      state?: ChangeSetState;
      resultRevisionId?: string | null;
      conflictDetail?: string | null;
      verification?: WorkspaceChangeSet['verification'];
      metadata?: Record<string, unknown>;
    },
    now = Date.now(),
  ): WorkspaceChangeSet | null {
    this.ensureSchema();
    const existing = this.getChangeSet(id);
    if (!existing) return null;
    const next: WorkspaceChangeSet = {
      ...existing,
      ...(patch.state !== undefined ? { state: patch.state } : {}),
      ...(patch.resultRevisionId !== undefined ? { resultRevisionId: patch.resultRevisionId } : {}),
      ...(patch.conflictDetail !== undefined ? { conflictDetail: patch.conflictDetail } : {}),
      ...(patch.verification !== undefined ? { verification: patch.verification } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
      updatedAt: now,
    };
    this.access.db
      .prepare(
        `UPDATE op_change_sets SET state = ?, result_revision_id = ?, updated_at = ?, verification_json = ?, conflict_detail = ?, metadata_json = ? WHERE id = ?`,
      )
      .run(
        next.state,
        next.resultRevisionId,
        next.updatedAt,
        toJson(next.verification),
        next.conflictDetail,
        toJson(next.metadata),
        id,
      );
    return next;
  }

  public getChangeSet(id: string): WorkspaceChangeSet | null {
    this.ensureSchema();
    const row = this.access.db.prepare('SELECT * FROM op_change_sets WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapChangeSet(row) : null;
  }

  public getChangeSetEntries(changeSetId: string): ChangeSetEntry[] {
    this.ensureSchema();
    const rows = this.access.db
      .prepare('SELECT * FROM op_change_entries WHERE change_set_id = ? ORDER BY path ASC, created_at ASC')
      .all(changeSetId) as Row[];
    return rows.map((row) => this.mapChangeEntry(row));
  }

  public updateChangeEntryVerification(changeSetId: string, verification: ChangeSetEntry['verification']): void {
    this.ensureSchema();
    this.access.db.prepare('UPDATE op_change_entries SET verification = ? WHERE change_set_id = ?').run(verification, changeSetId);
  }

  public listChangeSets(filter: ChangeSetFilter = {}): WorkspaceChangeSet[] {
    this.ensureSchema();
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.runId) {
      conditions.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.workspaceId) {
      conditions.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.conversationId) {
      conditions.push('conversation_id = ?');
      params.push(filter.conversationId);
    }
    if (filter.state && filter.state.length > 0) {
      conditions.push(`state IN (${filter.state.map(() => '?').join(',')})`);
      params.push(...filter.state);
    }
    const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.access.db
      .prepare(`SELECT * FROM op_change_sets ${where} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...params) as Row[];
    return rows.map((row) => this.mapChangeSet(row));
  }

  public conversationIdForChangeSet(changeSetId: string): string | null {
    this.ensureSchema();
    const row = this.access.db.prepare('SELECT conversation_id FROM op_change_sets WHERE id = ?').get(changeSetId) as
      | { conversation_id?: unknown }
      | undefined;
    return row?.conversation_id ? String(row.conversation_id) : null;
  }

  // ── Diagnoses ───────────────────────────────────────────────────────

  private mapDiagnosis<T>(row: Row): StoredDiagnosis<T> {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      schemaVersion: Number(row.schema_version),
      primaryCategory: row.primary_category ? String(row.primary_category) : null,
      confidence: String(row.confidence),
      createdAt: Number(row.created_at),
      payload: fromJson<T>(String(row.payload_json), {} as T),
      confirmation: fromJson<DiagnosisConfirmation | null>(row.confirmation_json as string | null, null),
    };
  }

  public insertDiagnosis<T>(record: Omit<StoredDiagnosis<T>, 'confirmation'>): StoredDiagnosis<T> {
    this.ensureSchema();
    this.access.db
      .prepare(
        `INSERT INTO op_diagnoses (id, run_id, schema_version, primary_category, confidence, payload_json, confirmation_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           primary_category = excluded.primary_category,
           confidence = excluded.confidence,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at
         WHERE op_diagnoses.confirmation_json IS NULL`,
      )
      .run(
        record.id,
        record.runId,
        record.schemaVersion,
        record.primaryCategory,
        record.confidence,
        toJson(record.payload),
        record.createdAt,
        record.createdAt,
      );
    return this.getDiagnosis<T>(record.id)!;
  }

  public getDiagnosis<T = unknown>(id: string): StoredDiagnosis<T> | null {
    this.ensureSchema();
    const row = this.access.db.prepare('SELECT * FROM op_diagnoses WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapDiagnosis<T>(row) : null;
  }

  public listDiagnoses<T = unknown>(runId: string, limit = 20): StoredDiagnosis<T>[] {
    this.ensureSchema();
    const bounded = Math.max(1, Math.min(100, limit));
    const rows = this.access.db
      .prepare(`SELECT * FROM op_diagnoses WHERE run_id = ? ORDER BY created_at DESC LIMIT ${bounded}`)
      .all(runId) as Row[];
    return rows.map((row) => this.mapDiagnosis<T>(row));
  }

  public confirmDiagnosis(
    id: string,
    confirmation: DiagnosisConfirmation,
  ): StoredDiagnosis | null {
    this.ensureSchema();
    const existing = this.getDiagnosis(id);
    if (!existing) return null;
    this.access.db
      .prepare('UPDATE op_diagnoses SET confirmation_json = ?, updated_at = ? WHERE id = ?')
      .run(toJson(confirmation), confirmation.confirmedAt, id);
    return this.getDiagnosis(id);
  }

  public pruneDiagnoses(olderThanMs = DEFAULT_DIAGNOSIS_RETENTION_MS, now = Date.now()): number {
    this.ensureSchema();
    const cutoff = now - Math.max(0, olderThanMs);
    const result = this.access.db
      .prepare('DELETE FROM op_diagnoses WHERE created_at < ? AND confirmation_json IS NULL')
      .run(cutoff);
    return Number(result.changes);
  }

  // ── Learning records (idempotent) ───────────────────────────────────

  public insertLearningRecord(record: Omit<StoredLearningRecord, 'id'> & { id?: string }): { record: StoredLearningRecord; created: boolean } {
    this.ensureSchema();
    const id = record.id ?? `oprec_${record.idempotencyKey}`;
    const result = this.access.db
      .prepare(
        `INSERT OR IGNORE INTO op_learning_records (id, idempotency_key, run_id, diagnosis_id, event_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, record.idempotencyKey, record.runId, record.diagnosisId, toJson(record.event), record.createdAt);
    const created = Number(result.changes) > 0;
    return { record: this.getLearningRecordByKey(record.idempotencyKey)!, created };
  }

  public getLearningRecordByKey(idempotencyKey: string): StoredLearningRecord | null {
    this.ensureSchema();
    const row = this.access.db.prepare('SELECT * FROM op_learning_records WHERE idempotency_key = ?').get(idempotencyKey) as
      | Row
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      runId: String(row.run_id),
      diagnosisId: row.diagnosis_id ? String(row.diagnosis_id) : null,
      createdAt: Number(row.created_at),
      event: fromJson<Record<string, unknown>>(String(row.event_json), {}),
    };
  }

  public listLearningRecords(runId?: string): StoredLearningRecord[] {
    this.ensureSchema();
    const rows = (runId
      ? this.access.db.prepare('SELECT * FROM op_learning_records WHERE run_id = ? ORDER BY created_at ASC').all(runId)
      : this.access.db.prepare('SELECT * FROM op_learning_records ORDER BY created_at ASC').all()) as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      runId: String(row.run_id),
      diagnosisId: row.diagnosis_id ? String(row.diagnosis_id) : null,
      createdAt: Number(row.created_at),
      event: fromJson<Record<string, unknown>>(String(row.event_json), {}),
    }));
  }

  /** Execution store this operational store shares a connection with. */
  public execution(): ExecutionStore {
    return this.executionStore;
  }
}
