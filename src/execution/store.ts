/**
 * Durable execution store.
 *
 * SQLite with WAL is the authoritative store for the execution kernel: runs,
 * immutable plan revisions, node states, activity attempts, the execution
 * journal, the transactional outbox, approvals, evidence, artifacts and trace
 * spans.
 *
 * Durability choices are deliberate and stated once:
 * - `journal_mode=WAL` so readers never block the single writer;
 * - `synchronous=FULL` so a committed transition survives power loss, not just
 *   process death (a batch of adaptive writes trades durability for speed, and
 *   this kernel does not make that trade for authoritative state);
 * - `busy_timeout` so a second process fails slowly instead of corrupting;
 * - every multi-row transition runs in `BEGIN IMMEDIATE`, so a state change and
 *   its journal/outbox rows cannot diverge.
 *
 * The store is a single-writer host: `claimHost` holds the execution-host lease
 * and returns a fencing token that increments on every claim. Attempt rows carry
 * their own fencing token; a stale worker's update matches zero rows and is
 * rejected rather than overwriting newer state.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as SqliteDatabaseSync, StatementSync } from 'node:sqlite';
import type { BudgetUsage } from './policy';
import type { SqliteAccess, SqliteHandle } from './sqlite';
import type {
  ApprovalId,
  ApprovalRecord,
  ArtifactRecord,
  AttemptRecord,
  ExecutionGraph,
  JournalEntry,
  JournalKind,
  NodeStatus,
  PlanRevision,
  RunId,
  RunStatus,
  SpanKind,
  TaskSpec,
  TraceSpan,
  IntentContract,
  EvidenceRecord,
} from './types';

export interface RunRow {
  id: RunId;
  userId: string;
  status: RunStatus;
  intent: IntentContract;
  spec: TaskSpec;
  verdict: string | null;
  verdictReport: Record<string, unknown> | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  parentRunId: string | null;
  parentNodeId: string | null;
  hostOwner: string | null;
  hostFence: number;
  version: number;
}

export interface ChatHandoffRow {
  key: string;
  runId: string;
  operationId: string;
  requestHash: string;
  idempotencyKey: string;
  toolName: string;
  argsHash: string;
  effect: string;
  status: string;
  result: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OutboxRow {
  id: number;
  runId: string;
  nodeId: string;
  kind: 'dispatch_attempt' | 'advance_run';
  payload: Record<string, unknown>;
  availableAt: number;
  claimedBy: string | null;
  claimedAt: number | null;
  leaseExpiresAt: number | null;
  attempts: number;
  doneAt: number | null;
}

export interface RevisionRow {
  revision: PlanRevision;
  graph: ExecutionGraph;
}

const SCHEMA_VERSION = 3;

/**
 * How long a chat handoff is remembered. It exists so a replayed turn does not
 * repeat a write; a month is far longer than any retry window, and the rows are
 * tiny, but they must not accumulate forever.
 */
export const CHAT_HANDOFF_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Values SQLite accepts as a bound parameter. */
type SqlValue = string | number | bigint | null | Uint8Array;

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

function bool(value: unknown): boolean {
  return value === 1 || value === true;
}

function openSqliteDatabase(filePath: string): SqliteDatabaseSync {
  const req = createRequire(import.meta.url);
  const sqlite = req('node:sqlite') as { DatabaseSync: new (target: string) => SqliteDatabaseSync };
  return new sqlite.DatabaseSync(filePath);
}

export class ExecutionStore {
  private readonly db: SqliteDatabaseSync;
  private readonly stmts = new Map<string, StatementSync>();
  private readonly runSeqCache = new Map<string, number>();
  private readonly revisionByIdCache = new Map<string, RevisionRow>();
  private readonly latestRevisionCache = new Map<string, RevisionRow>();
  private txDepth = 0;
  private closed = false;

  constructor(filePath: string, options: { busyTimeoutMs?: number; durability?: 'full' | 'normal' } = {}) {
    if (filePath !== ':memory:') {
      const directory = path.dirname(filePath);
      if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
    }
    this.db = openSqliteDatabase(filePath);
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(1000, options.busyTimeoutMs ?? 5000)}`);
    this.db.exec(`PRAGMA journal_mode = ${filePath === ':memory:' ? 'MEMORY' : 'WAL'}`);
    this.db.exec(`PRAGMA synchronous = ${options.durability === 'normal' ? 'NORMAL' : 'FULL'}`);
    this.migrate();
  }

  public static openMemory(): ExecutionStore {
    return new ExecutionStore(':memory:');
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      if (this.stmts.size < 256) this.stmts.set(sql, cached);
    }
    return cached;
  }

  private migrate(): void {
    const current = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0);
        if (current >= SCHEMA_VERSION) return;

    if (current < 1) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        intent_json TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        verdict TEXT,
        verdict_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        parent_run_id TEXT,
        parent_node_id TEXT,
        host_owner TEXT,
        host_fence INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

      CREATE TABLE IF NOT EXISTS revisions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        previous_id TEXT,
        reason TEXT NOT NULL,
        graph_json TEXT NOT NULL,
        revision_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(run_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_revisions_run ON revisions(run_id, revision);

      CREATE TABLE IF NOT EXISTS node_states (
        run_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, revision_id, node_id)
      );

      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        logical_action_id TEXT NOT NULL,
        iteration INTEGER NOT NULL DEFAULT 0,
        worker_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        tool_id TEXT NOT NULL,
        tool_version TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        input_json TEXT NOT NULL,
        envelope_ref TEXT NOT NULL,
        approval_ref TEXT,
        effect_json TEXT NOT NULL,
        status TEXT NOT NULL,
        dispatch_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        verification_ref TEXT,
        failure_json TEXT,
        prepared_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        lease_expires_at INTEGER,
        UNIQUE(run_id, logical_action_id, iteration)
      );
      CREATE INDEX IF NOT EXISTS idx_attempts_run ON attempts(run_id, node_id);
      CREATE INDEX IF NOT EXISTS idx_attempts_idem ON attempts(idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_attempts_status ON attempts(status);

      CREATE TABLE IF NOT EXISTS journal (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        run_seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        causation_id TEXT,
        correlation_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_journal_run ON journal(run_id, run_seq);

      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        available_at INTEGER NOT NULL,
        claimed_by TEXT,
        claimed_at INTEGER,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        done_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(done_at, available_at);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        attempt_id TEXT,
        principal TEXT NOT NULL,
        tool_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        target TEXT NOT NULL,
        params_hash TEXT NOT NULL,
        scope TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        decision TEXT,
        decided_by TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals(run_id);

      CREATE TABLE IF NOT EXISTS evidence (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT,
        criterion_id TEXT,
        requirement_id TEXT,
        source TEXT NOT NULL,
        observation_type TEXT NOT NULL,
        artifact_ref TEXT,
        expected TEXT NOT NULL,
        observed TEXT NOT NULL,
        method TEXT NOT NULL,
        verifier_id TEXT NOT NULL,
        verifier_version TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        result TEXT NOT NULL,
        confidence REAL NOT NULL,
        provenance_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence(run_id, criterion_id);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        mime TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        metadata_json TEXT NOT NULL,
        UNIQUE(run_id, path)
      );

      CREATE TABLE IF NOT EXISTS spans (
        span_id TEXT PRIMARY KEY,
        parent_span_id TEXT,
        run_id TEXT NOT NULL,
        node_id TEXT,
        attempt_id TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER,
        status TEXT NOT NULL,
        attributes_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_spans_run ON spans(run_id, start_ts);

      CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS host_leases (id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL, fence INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS budget_usage (
        run_id TEXT PRIMARY KEY,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        retries INTEGER NOT NULL DEFAULT 0,
        artifact_bytes INTEGER NOT NULL DEFAULT 0,
        nodes INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL
      );
    `);
    }

    if (current < 2) {
      // A consequential chat tool links its operation here before it runs, so a
      // replayed turn finds the attempt it already made instead of repeating a
      // write whose outcome may be unknown. Same store, same durability rules.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS chat_handoffs (
          key TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          args_hash TEXT NOT NULL,
          effect TEXT NOT NULL,
          status TEXT NOT NULL,
          result_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_handoffs_idem ON chat_handoffs(idempotency_key);
      `);
    }

    if (current < 3) {
      // Pruning is by age, so it needs its own index.
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_handoffs_created ON chat_handoffs(created_at)');
    }
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  // ── Chat handoffs ───────────────────────────────────────────────────

  public getChatHandoff(key: string): ChatHandoffRow | null {
    const row = this.stmt('SELECT * FROM chat_handoffs WHERE key = ?').get(key) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      key: String(row.key),
      runId: String(row.run_id),
      operationId: String(row.operation_id),
      requestHash: String(row.request_hash),
      idempotencyKey: String(row.idempotency_key),
      toolName: String(row.tool_name),
      argsHash: String(row.args_hash),
      effect: String(row.effect),
      status: String(row.status),
      result: row.result_json === null ? null : String(row.result_json),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  /** Insert once per key; an existing link wins and is returned unchanged. */
  public insertChatHandoff(row: ChatHandoffRow): { row: ChatHandoffRow; created: boolean } {
    const result = this.stmt(
      `INSERT OR IGNORE INTO chat_handoffs
        (key, run_id, operation_id, request_hash, idempotency_key, tool_name, args_hash, effect, status, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.key,
      row.runId,
      row.operationId,
      row.requestHash,
      row.idempotencyKey,
      row.toolName,
      row.argsHash,
      row.effect,
      row.status,
      row.result,
      row.createdAt,
      row.updatedAt,
    );
    // Bounded by age: the table is a retry ledger, not a history.
    this.pruneChatHandoffs();
    return { row: this.getChatHandoff(row.key) ?? row, created: Number(result.changes) > 0 };
  }

  /** Delete handoffs older than the retention window; returns rows removed. */
  public pruneChatHandoffs(olderThanMs = CHAT_HANDOFF_RETENTION_MS): number {
    const cutoff = Date.now() - Math.max(0, olderThanMs);
    const result = this.stmt('DELETE FROM chat_handoffs WHERE created_at < ?').run(cutoff);
    return Number(result.changes);
  }

  public updateChatHandoff(key: string, patch: { status: string; result?: string | null }): ChatHandoffRow | null {
    this.stmt('UPDATE chat_handoffs SET status = ?, result_json = ?, updated_at = ? WHERE key = ?').run(
      patch.status,
      patch.result ?? null,
      Date.now(),
      key,
    );
    return this.getChatHandoff(key);
  }

  // Transactions

  public tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      // Clear cached sequence/revision state that may have been written inside the rolled-back tx.
      this.runSeqCache.clear();
      this.revisionByIdCache.clear();
      this.latestRevisionCache.clear();
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // A failed rollback means the transaction is already gone; the original error is useful.
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  /**
   * The database handle and its transaction wrapper, for adjacent domains that
   * own their own tables.
   *
   * Background jobs and model observations live in this same file and share
   * `tx()` deliberately: one SQLite database, one writer, one durability
   * contract. Handing out the handle keeps their SQL out of this class without
   * inventing a second connection (see docs/adr/0003).
   */
  public durableHandle(): SqliteAccess {
    return {
      db: this.db as unknown as SqliteHandle,
      tx: <T>(fn: () => T): T => this.tx(fn),
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmts.clear();
    this.runSeqCache.clear();
    this.revisionByIdCache.clear();
    this.latestRevisionCache.clear();
    this.db.close();
  }

  public schemaVersion(): number {
    return Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0);
  }

  /** Actual durability settings, for operational checks and benchmarks. */
  public durability(): { journalMode: string; synchronous: string; walAutocheckpoint: number } {
    const pragma = (name: string): string => {
      const row = this.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
      return row ? String(Object.values(row)[0]) : 'unknown';
    };
    return {
      journalMode: pragma('journal_mode'),
      synchronous: pragma('synchronous'),
      walAutocheckpoint: Number(pragma('wal_autocheckpoint')),
    };
  }

  public integrityCheck(): { ok: boolean; messages: string[] } {
    const rows = this.db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    const messages = rows.map((row) => String(row.integrity_check));
    return { ok: messages.length === 1 && messages[0] === 'ok', messages };
  }

  public backupTo(file: string): void {
    const directory = path.dirname(file);
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
    this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  }

  // ── Runs ────────────────────────────────────────────────────────────

  public insertRun(run: RunRow): void {
    this.stmt(
      `INSERT INTO runs (id, user_id, status, intent_json, spec_json, verdict, verdict_json, error, created_at, updated_at, parent_run_id, parent_node_id, host_owner, host_fence, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.id,
      run.userId,
      run.status,
      toJson(run.intent),
      toJson(run.spec),
      run.verdict,
      run.verdictReport ? toJson(run.verdictReport) : null,
      run.error,
      run.createdAt,
      run.updatedAt,
      run.parentRunId,
      run.parentNodeId,
      run.hostOwner,
      run.hostFence,
      run.version,
    );
    this.stmt('INSERT OR IGNORE INTO budget_usage (run_id, started_at) VALUES (?, ?)').run(run.id, run.createdAt);
  }

  private mapRun(row: Record<string, unknown>): RunRow {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      status: String(row.status) as RunStatus,
      intent: fromJson<IntentContract>(String(row.intent_json), {} as IntentContract),
      spec: fromJson<TaskSpec>(String(row.spec_json), {} as TaskSpec),
      verdict: row.verdict ? String(row.verdict) : null,
      verdictReport: fromJson<Record<string, unknown> | null>(row.verdict_json as string | null, null),
      error: row.error ? String(row.error) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      parentRunId: row.parent_run_id ? String(row.parent_run_id) : null,
      parentNodeId: row.parent_node_id ? String(row.parent_node_id) : null,
      hostOwner: row.host_owner ? String(row.host_owner) : null,
      hostFence: Number(row.host_fence),
      version: Number(row.version),
    };
  }

  public getRun(id: string): RunRow | null {
    const row = this.stmt('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRun(row) : null;
  }

  /** Child runs created by a delegation node on a parent run. */
  public listChildRuns(parentRunId: string, parentNodeId: string): RunRow[] {
    return (this.stmt('SELECT * FROM runs WHERE parent_run_id = ? AND parent_node_id = ? ORDER BY created_at ASC')
      .all(parentRunId, parentNodeId) as Array<Record<string, unknown>>).map((row) => this.mapRun(row));
  }

  public listRuns(filter: { userId?: string; status?: RunStatus[]; limit?: number } = {}): RunRow[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (filter.userId) {
      conditions.push('user_id = ?');
      params.push(filter.userId);
    }
    if (filter.status && filter.status.length > 0) {
      conditions.push(`status IN (${filter.status.map(() => '?').join(',')})`);
      params.push(...filter.status);
    }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const sql = `SELECT * FROM runs ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ${limit}`;
    return (this.stmt(sql).all(...params) as Array<Record<string, unknown>>).map((row) => this.mapRun(row));
  }

  /**
   * Conditional update with an optional expected status. Returns false when a
   * newer writer already changed the row, or when the expected status no longer
   * holds — the caller must not treat that as success.
   */
  public updateRun(
    id: string,
    patch: Partial<Omit<RunRow, 'id' | 'intent' | 'spec' | 'version'>>,
    options: { expectStatus?: RunStatus[]; expectVersion?: number } = {},
  ): boolean {
    const assignments: string[] = [];
    const params: SqlValue[] = [];
    const set = (column: string, value: SqlValue) => {
      assignments.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.status !== undefined) set('status', patch.status);
    if (patch.verdict !== undefined) set('verdict', patch.verdict);
    if (patch.verdictReport !== undefined) set('verdict_json', patch.verdictReport ? toJson(patch.verdictReport) : null);
    if (patch.error !== undefined) set('error', patch.error);
    if (patch.userId !== undefined) set('user_id', patch.userId);
    if (patch.updatedAt !== undefined) set('updated_at', patch.updatedAt);
    if (patch.hostOwner !== undefined) set('host_owner', patch.hostOwner);
    if (patch.hostFence !== undefined) set('host_fence', patch.hostFence);
    if (patch.parentRunId !== undefined) set('parent_run_id', patch.parentRunId);
    if (patch.parentNodeId !== undefined) set('parent_node_id', patch.parentNodeId);
    if (assignments.length === 0) return true;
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
    const result = this.stmt(`UPDATE runs SET ${assignments.join(', ')} WHERE ${conditions.join(' AND ')}`).run(...params);
    return Number(result.changes) > 0;
  }

  // Revisions

  public insertRevision(revision: PlanRevision, graph: ExecutionGraph): void {
    this.stmt(
      `INSERT INTO revisions (id, run_id, revision, previous_id, reason, graph_json, revision_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      revision.id,
      revision.runId,
      revision.revision,
      revision.previousRevision,
      revision.reason,
      toJson(graph),
      toJson(revision),
      revision.createdAt,
    );
    const entry: RevisionRow = { revision, graph };
    this.revisionByIdCache.set(revision.id, entry);
    const prev = this.latestRevisionCache.get(revision.runId);
    if (!prev || revision.revision >= prev.revision.revision) {
      this.latestRevisionCache.set(revision.runId, entry);
    }
  }

  public getRevision(id: string): RevisionRow | null {
    const cached = this.revisionByIdCache.get(id);
    if (cached) return cached;
    const row = this.stmt('SELECT * FROM revisions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const mapped = this.mapRevision(row);
    this.revisionByIdCache.set(id, mapped);
    return mapped;
  }

  public getRevisionByNumber(runId: string, revision: number): RevisionRow | null {
    const row = this.stmt('SELECT * FROM revisions WHERE run_id = ? AND revision = ?').get(runId, revision) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRevision(row) : null;
  }

  public latestRevision(runId: string): RevisionRow | null {
    const cached = this.latestRevisionCache.get(runId);
    if (cached) return cached;
    const row = this.stmt('SELECT * FROM revisions WHERE run_id = ? ORDER BY revision DESC LIMIT 1').get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const mapped = this.mapRevision(row);
    this.revisionByIdCache.set(mapped.revision.id, mapped);
    this.latestRevisionCache.set(runId, mapped);
    return mapped;
  }

  public listRevisions(runId: string): RevisionRow[] {
    return (this.stmt('SELECT * FROM revisions WHERE run_id = ? ORDER BY revision ASC').all(runId) as Array<
      Record<string, unknown>
    >).map((row) => this.mapRevision(row));
  }

  /** Fetch the latest graph for active runs in a single JOIN instead of N+1 revision reads. */
  public listLatestGraphsForStatuses(statuses: readonly RunStatus[], limit = 5000): ExecutionGraph[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(',');
    const bounded = Math.max(1, Math.min(5000, limit));
    const rows = this.stmt(
      `SELECT rev.graph_json
       FROM runs r
       JOIN revisions rev ON rev.run_id = r.id
       WHERE r.status IN (${placeholders})
         AND rev.revision = (SELECT MAX(rev2.revision) FROM revisions rev2 WHERE rev2.run_id = r.id)
       ORDER BY r.created_at DESC
       LIMIT ${bounded}`,
    ).all(...statuses) as Array<{ graph_json: string }>;
    return rows.map((row) => fromJson<ExecutionGraph>(row.graph_json, {} as ExecutionGraph));
  }

  private mapRevision(row: Record<string, unknown>): RevisionRow {
    return {
      revision: fromJson<PlanRevision>(String(row.revision_json), {} as PlanRevision),
      graph: fromJson<ExecutionGraph>(String(row.graph_json), {} as ExecutionGraph),
    };
  }

  // Node states

  public initNodeStates(runId: string, revisionId: string, states: Map<string, NodeStatus>, now: number): void {
    const statement = this.stmt(
      'INSERT OR REPLACE INTO node_states (run_id, revision_id, node_id, status, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const [nodeId, status] of states) statement.run(runId, revisionId, nodeId, status, now);
  }

  public getNodeStates(runId: string, revisionId: string): Map<string, NodeStatus> {
    const rows = this.stmt('SELECT node_id, status FROM node_states WHERE run_id = ? AND revision_id = ?').all(
      runId,
      revisionId,
    ) as Array<{ node_id: string; status: string }>;
    return new Map(rows.map((row) => [row.node_id, row.status as NodeStatus]));
  }

  public setNodeStatus(runId: string, revisionId: string, nodeId: string, status: NodeStatus, now: number): void {
    this.stmt(
      'UPDATE node_states SET status = ?, updated_at = ? WHERE run_id = ? AND revision_id = ? AND node_id = ?',
    ).run(status, now, runId, revisionId, nodeId);
  }

  // Attempts

  public insertAttempt(attempt: AttemptRecord): AttemptRecord {
    try {
      this.stmt(
        `INSERT INTO attempts (id, run_id, revision_id, node_id, logical_action_id, iteration, worker_id, fencing_token,
          tool_id, tool_version, idempotency_key, input_hash, input_json, envelope_ref, approval_ref, effect_json, status,
          dispatch_json, result_json, verification_ref, failure_json, prepared_at, updated_at, closed_at, lease_expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        attempt.id,
        attempt.runId,
        attempt.revisionId,
        attempt.nodeId,
        attempt.logicalActionId,
        attempt.iteration,
        attempt.workerId,
        attempt.fencingToken,
        attempt.toolId,
        attempt.toolVersion,
        attempt.idempotencyKey,
        attempt.inputHash,
        toJson(attempt.input),
        attempt.envelopeRef,
        attempt.approvalRef,
        toJson(attempt.effect),
        attempt.status,
        toJson(attempt.dispatch),
        toJson(attempt.result),
        attempt.verificationRef,
        attempt.failure ? toJson(attempt.failure) : null,
        attempt.preparedAt,
        attempt.updatedAt,
        attempt.closedAt,
        attempt.leaseExpiresAt,
      );
      return attempt;
    } catch (error) {
      const existing = this.getAttemptByIdempotencyKey(attempt.idempotencyKey);
      if (existing) return existing;
      throw error;
    }
  }

  private mapAttempt(row: Record<string, unknown>): AttemptRecord {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      revisionId: String(row.revision_id),
      nodeId: String(row.node_id),
      logicalActionId: String(row.logical_action_id),
      workerId: String(row.worker_id),
      fencingToken: Number(row.fencing_token),
      toolId: String(row.tool_id),
      toolVersion: String(row.tool_version),
      idempotencyKey: String(row.idempotency_key),
      inputHash: String(row.input_hash),
      input: fromJson<Record<string, unknown>>(row.input_json as string, {}),
      envelopeRef: String(row.envelope_ref),
      approvalRef: row.approval_ref ? String(row.approval_ref) : null,
      effect: fromJson(row.effect_json as string, {} as AttemptRecord['effect']),
      status: String(row.status) as AttemptRecord['status'],
      iteration: Number(row.iteration),
      dispatch: fromJson(row.dispatch_json as string, { state: 'not_dispatched', at: null, externalRef: null }),
      result: fromJson(row.result_json as string, { state: 'none', ref: null, outputHash: null, output: null }),
      verificationRef: row.verification_ref ? String(row.verification_ref) : null,
      failure: fromJson(row.failure_json as string | null, null),
      preparedAt: Number(row.prepared_at),
      updatedAt: Number(row.updated_at),
      closedAt: row.closed_at === null ? null : Number(row.closed_at),
      leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    };
  }

  public getAttempt(id: string): AttemptRecord | null {
    const row = this.stmt('SELECT * FROM attempts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAttempt(row) : null;
  }

  public getAttemptByIdempotencyKey(key: string): AttemptRecord | null {
    const row = this.stmt('SELECT * FROM attempts WHERE idempotency_key = ?').get(key) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAttempt(row) : null;
  }

  public listAttempts(runId: string, filter: { nodeId?: string; status?: AttemptRecord['status'][] } = {}): AttemptRecord[] {
    const conditions = ['run_id = ?'];
    const params: SqlValue[] = [runId];
    if (filter.nodeId) {
      conditions.push('node_id = ?');
      params.push(filter.nodeId);
    }
    if (filter.status && filter.status.length > 0) {
      conditions.push(`status IN (${filter.status.map(() => '?').join(',')})`);
      params.push(...filter.status);
    }
    return (this.stmt(`SELECT * FROM attempts WHERE ${conditions.join(' AND ')} ORDER BY prepared_at ASC`).all(
      ...params,
    ) as Array<Record<string, unknown>>).map((row) => this.mapAttempt(row));
  }

  /**
   * Update an attempt only if the caller's fencing token is still the newest.
   * Zero changes means this writer was superseded: the result is discarded.
   */
  public updateAttempt(
    id: string,
    patch: Partial<Pick<AttemptRecord, 'status' | 'dispatch' | 'result' | 'failure' | 'approvalRef' | 'verificationRef' | 'closedAt' | 'leaseExpiresAt' | 'updatedAt' | 'workerId' | 'fencingToken'>>,
    options: { fence?: number; expectStatus?: AttemptRecord['status'][] } = {},
  ): boolean {
    const assignments: string[] = [];
    const params: SqlValue[] = [];
    const set = (column: string, value: SqlValue) => {
      assignments.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.status !== undefined) set('status', patch.status);
    if (patch.dispatch !== undefined) set('dispatch_json', toJson(patch.dispatch));
    if (patch.result !== undefined) set('result_json', toJson(patch.result));
    if (patch.failure !== undefined) set('failure_json', patch.failure ? toJson(patch.failure) : null);
    if (patch.approvalRef !== undefined) set('approval_ref', patch.approvalRef);
    if (patch.verificationRef !== undefined) set('verification_ref', patch.verificationRef);
    if (patch.closedAt !== undefined) set('closed_at', patch.closedAt);
    if (patch.leaseExpiresAt !== undefined) set('lease_expires_at', patch.leaseExpiresAt);
    if (patch.updatedAt !== undefined) set('updated_at', patch.updatedAt);
    if (patch.workerId !== undefined) set('worker_id', patch.workerId);
    if (patch.fencingToken !== undefined) set('fencing_token', patch.fencingToken);
    if (assignments.length === 0) return true;
    const conditions = ['id = ?'];
    params.push(id);
    if (options.fence !== undefined) {
      conditions.push('fencing_token = ?');
      params.push(options.fence);
    }
    if (options.expectStatus && options.expectStatus.length > 0) {
      conditions.push(`status IN (${options.expectStatus.map(() => '?').join(',')})`);
      params.push(...options.expectStatus);
    }
    const result = this.stmt(`UPDATE attempts SET ${assignments.join(', ')} WHERE ${conditions.join(' AND ')}`).run(
      ...params,
    );
    return Number(result.changes) > 0;
  }

  public nextCounter(name: string): number {
    const row = this.stmt(
      'INSERT INTO counters (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1 RETURNING value',
    ).get(name) as { value: number };
    return Number(row.value);
  }

  public counter(name: string): number {
    const row = this.stmt('SELECT value FROM counters WHERE name = ?').get(name) as { value: number } | undefined;
    return Number(row?.value ?? 0);
  }

  // Journal

  public appendJournal(entry: Omit<JournalEntry, 'seq' | 'runSeq'>): JournalEntry {
    let lastSeq = this.runSeqCache.get(entry.runId);
    if (lastSeq === undefined) {
      const last = this.stmt('SELECT COALESCE(MAX(run_seq), 0) AS seq FROM journal WHERE run_id = ?').get(
        entry.runId,
      ) as { seq: number };
      lastSeq = Number(last.seq);
    }
    const runSeq = lastSeq + 1;
    const result = this.stmt(
      'INSERT INTO journal (run_id, run_seq, ts, kind, causation_id, correlation_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(entry.runId, runSeq, entry.ts, entry.kind, entry.causationId, entry.correlationId, toJson(entry.payload));
    this.runSeqCache.set(entry.runId, runSeq);
    return { ...entry, seq: Number(result.lastInsertRowid), runSeq };
  }

  public listJournal(runId: string, sinceRunSeq = 0): JournalEntry[] {
    const rows = this.stmt('SELECT * FROM journal WHERE run_id = ? AND run_seq > ? ORDER BY run_seq ASC').all(
      runId,
      sinceRunSeq,
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      seq: Number(row.seq),
      runSeq: Number(row.run_seq),
      runId: String(row.run_id),
      ts: Number(row.ts),
      kind: String(row.kind) as JournalKind,
      causationId: row.causation_id ? String(row.causation_id) : null,
      correlationId: row.correlation_id ? String(row.correlation_id) : null,
      payload: fromJson<Record<string, unknown>>(String(row.payload_json), {}),
    }));
  }

  public journalLagMs(now: number): number {
    const row = this.stmt('SELECT MAX(ts) AS ts FROM journal').get() as { ts: number | null };
    return row.ts === null ? 0 : Math.max(0, now - Number(row.ts));
  }

  // Outbox

  public enqueueOutbox(entry: {
    runId: string;
    nodeId: string;
    kind: OutboxRow['kind'];
    payload: Record<string, unknown>;
    availableAt?: number;
  }): number {
    const result = this.stmt(
      'INSERT INTO outbox (run_id, node_id, kind, payload_json, available_at) VALUES (?, ?, ?, ?, ?)',
    ).run(entry.runId, entry.nodeId, entry.kind, toJson(entry.payload), entry.availableAt ?? 0);
    return Number(result.lastInsertRowid);
  }

  public claimOutbox(workerId: string, limit: number, leaseMs: number, now: number): OutboxRow[] {
    const rows = this.stmt(
      `UPDATE outbox SET claimed_by = ?, claimed_at = ?, lease_expires_at = ?, attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM outbox
         WHERE done_at IS NULL AND available_at <= ?
           AND (claimed_at IS NULL OR lease_expires_at IS NULL OR lease_expires_at < ?)
         ORDER BY id ASC LIMIT ?
       )
       RETURNING *`,
    ).all(workerId, now, now + leaseMs, now, now, Math.max(1, limit)) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      runId: String(row.run_id),
      nodeId: String(row.node_id),
      kind: String(row.kind) as OutboxRow['kind'],
      payload: fromJson<Record<string, unknown>>(String(row.payload_json), {}),
      availableAt: Number(row.available_at),
      claimedBy: row.claimed_by ? String(row.claimed_by) : null,
      claimedAt: row.claimed_at === null ? null : Number(row.claimed_at),
      leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
      attempts: Number(row.attempts ?? 0),
      doneAt: null,
    }));
  }

  public completeOutbox(id: number, now: number): void {
    this.stmt('UPDATE outbox SET done_at = ? WHERE id = ?').run(now, id);
  }

  public releaseOutbox(id: number, availableAt: number): void {
    this.stmt(
      'UPDATE outbox SET claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL, available_at = ? WHERE id = ?',
    ).run(availableAt, id);
  }

  public outboxBacklog(now: number): number {
    const row = this.stmt('SELECT COUNT(*) AS count FROM outbox WHERE done_at IS NULL AND available_at <= ?').get(
      now,
    ) as { count: number };
    return Number(row.count);
  }

  public listOutbox(runId?: string): OutboxRow[] {
    const rows = (runId
      ? this.stmt('SELECT * FROM outbox WHERE run_id = ? ORDER BY id').all(runId)
      : this.stmt('SELECT * FROM outbox ORDER BY id').all()) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      runId: String(row.run_id),
      nodeId: String(row.node_id),
      kind: String(row.kind) as OutboxRow['kind'],
      payload: fromJson<Record<string, unknown>>(String(row.payload_json), {}),
      availableAt: Number(row.available_at),
      claimedBy: row.claimed_by ? String(row.claimed_by) : null,
      claimedAt: row.claimed_at === null ? null : Number(row.claimed_at),
      leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
      attempts: Number(row.attempts ?? 0),
      doneAt: row.done_at === null ? null : Number(row.done_at),
    }));
  }

  // Approvals

  public insertApproval(record: ApprovalRecord): void {
    this.stmt(
      `INSERT INTO approvals (id, run_id, node_id, attempt_id, principal, tool_id, operation, target, params_hash,
        scope, policy_version, expires_at, consumed_at, decision, decided_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.runId,
      record.nodeId,
      record.attemptId,
      record.principal,
      record.toolId,
      record.operation,
      record.target,
      record.paramsHash,
      record.scope,
      record.policyVersion,
      record.expiresAt,
      record.consumedAt,
      record.decision,
      record.decidedBy,
      record.createdAt,
    );
  }

  private mapApproval(row: Record<string, unknown>): ApprovalRecord {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      nodeId: String(row.node_id),
      attemptId: row.attempt_id ? String(row.attempt_id) : null,
      principal: String(row.principal),
      toolId: String(row.tool_id),
      operation: String(row.operation),
      target: String(row.target),
      paramsHash: String(row.params_hash),
      scope: String(row.scope),
      policyVersion: String(row.policy_version),
      expiresAt: Number(row.expires_at),
      consumedAt: row.consumed_at === null ? null : Number(row.consumed_at),
      decision: row.decision === null ? null : (String(row.decision) as 'approved' | 'denied'),
      decidedBy: row.decided_by ? String(row.decided_by) : null,
      createdAt: Number(row.created_at),
    };
  }

  public getApproval(id: string): ApprovalRecord | null {
    const row = this.stmt('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapApproval(row) : null;
  }

  public listApprovals(runId: string): ApprovalRecord[] {
    return (this.stmt('SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at ASC').all(runId) as Array<
      Record<string, unknown>
    >).map((row) => this.mapApproval(row));
  }

  /**
   * Consume an approval exactly once. The `consumed_at IS NULL` guard is what
   * makes approval reuse impossible, even under duplicate delivery.
   */
  public consumeApproval(id: string, decidedBy: string, decision: 'approved' | 'denied', now: number): boolean {
    const result = this.stmt(
      'UPDATE approvals SET consumed_at = ?, decision = ?, decided_by = ? WHERE id = ? AND consumed_at IS NULL',
    ).run(now, decision, decidedBy, id);
    return Number(result.changes) > 0;
  }

  // Evidence & artifacts

  public addEvidence(record: EvidenceRecord): void {
    // Deterministic evidence ids make re-verification idempotent: replaying the same observation never inflates evidence.
    this.stmt(
      `INSERT OR IGNORE INTO evidence (id, run_id, node_id, criterion_id, requirement_id, source, observation_type, artifact_ref,
        expected, observed, method, verifier_id, verifier_version, observed_at, result, confidence, provenance_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.runId,
      record.nodeId,
      record.criterionId,
      record.requirementId,
      record.source,
      record.observationType,
      record.artifactRef,
      record.expected,
      record.observed,
      record.method,
      record.verifierId,
      record.verifierVersion,
      record.observedAt,
      record.result,
      record.confidence,
      toJson(record.provenance),
    );
  }

  public listEvidence(runId: string): EvidenceRecord[] {
    return (this.stmt('SELECT * FROM evidence WHERE run_id = ? ORDER BY observed_at ASC').all(runId) as Array<
      Record<string, unknown>
    >).map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      nodeId: row.node_id ? String(row.node_id) : null,
      criterionId: row.criterion_id ? String(row.criterion_id) : null,
      requirementId: row.requirement_id ? String(row.requirement_id) : null,
      source: String(row.source) as EvidenceRecord['source'],
      observationType: String(row.observation_type),
      artifactRef: row.artifact_ref ? String(row.artifact_ref) : null,
      expected: String(row.expected),
      observed: String(row.observed),
      method: String(row.method),
      verifierId: String(row.verifier_id),
      verifierVersion: String(row.verifier_version),
      observedAt: Number(row.observed_at),
      result: String(row.result) as EvidenceRecord['result'],
      confidence: Number(row.confidence),
      provenance: fromJson(String(row.provenance_json), { trust: 'trusted', derivedFrom: [] }),
    }));
  }

  public putArtifact(record: ArtifactRecord): void {
    this.stmt(
      `INSERT INTO artifacts (id, run_id, node_id, path, sha256, bytes, mime, created_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, path) DO UPDATE SET
         sha256 = excluded.sha256, bytes = excluded.bytes, mime = excluded.mime, metadata_json = excluded.metadata_json`,
    ).run(
      record.id,
      record.runId,
      record.nodeId,
      record.path,
      record.sha256,
      record.bytes,
      record.mime,
      record.createdAt,
      toJson(record.metadata),
    );
  }

  public listArtifacts(runId: string): ArtifactRecord[] {
    return (this.stmt('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at ASC').all(runId) as Array<
      Record<string, unknown>
    >).map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      nodeId: row.node_id ? String(row.node_id) : null,
      path: String(row.path),
      sha256: String(row.sha256),
      bytes: Number(row.bytes),
      mime: String(row.mime),
      createdAt: Number(row.created_at),
      metadata: fromJson(String(row.metadata_json), {}),
    }));
  }

  // Spans

  public addSpan(span: TraceSpan): void {
    this.stmt(
      `INSERT INTO spans (span_id, parent_span_id, run_id, node_id, attempt_id, kind, name, start_ts, end_ts, status, attributes_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      span.spanId,
      span.parentSpanId,
      span.runId,
      span.nodeId,
      span.attemptId,
      span.kind,
      span.name,
      span.startTs,
      span.endTs,
      span.status,
      toJson(span.attributes),
    );
  }

  public endSpan(spanId: string, status: TraceSpan['status'], endTs: number, attributes?: Record<string, unknown>): void {
    if (attributes) {
      const existing = this.stmt('SELECT attributes_json FROM spans WHERE span_id = ?').get(spanId) as
        | { attributes_json: string }
        | undefined;
      const merged = { ...fromJson<Record<string, unknown>>(existing?.attributes_json, {}), ...attributes };
      this.stmt('UPDATE spans SET end_ts = ?, status = ?, attributes_json = ? WHERE span_id = ?').run(
        endTs,
        status,
        toJson(merged),
        spanId,
      );
      return;
    }
    this.stmt('UPDATE spans SET end_ts = ?, status = ? WHERE span_id = ?').run(endTs, status, spanId);
  }

  private mapSpan(row: Record<string, unknown>): TraceSpan {
    return {
      spanId: String(row.span_id),
      parentSpanId: row.parent_span_id ? String(row.parent_span_id) : null,
      runId: String(row.run_id),
      nodeId: row.node_id ? String(row.node_id) : null,
      attemptId: row.attempt_id ? String(row.attempt_id) : null,
      kind: String(row.kind) as SpanKind,
      name: String(row.name),
      startTs: Number(row.start_ts),
      endTs: row.end_ts === null ? null : Number(row.end_ts),
      status: String(row.status) as TraceSpan['status'],
      attributes: fromJson(String(row.attributes_json), {}),
    };
  }

  public getOpenAttemptSpan(runId: string, attemptId: string): TraceSpan | null {
    const row = this.stmt(
      'SELECT * FROM spans WHERE run_id = ? AND attempt_id = ? AND end_ts IS NULL ORDER BY start_ts ASC LIMIT 1',
    ).get(runId, attemptId) as Record<string, unknown> | undefined;
    return row ? this.mapSpan(row) : null;
  }

  public listSpans(runId: string): TraceSpan[] {
    return (this.stmt('SELECT * FROM spans WHERE run_id = ? ORDER BY start_ts ASC').all(runId) as Array<
      Record<string, unknown>
    >).map((row) => this.mapSpan(row));
  }

  // Host lease & fencing

  public claimHost(owner: string, ttlMs: number, now: number): { ok: true; fence: number } | { ok: false; owner: string; expiresAt: number } {
    return this.tx(() => {
      const row = this.stmt('SELECT * FROM host_leases WHERE id = ?').get('execution-host') as
        | { owner: string; expires_at: number; fence: number }
        | undefined;
      if (row && row.owner !== owner && Number(row.expires_at) > now) {
        return { ok: false as const, owner: String(row.owner), expiresAt: Number(row.expires_at) };
      }
      const fence = Number(row?.fence ?? 0) + 1;
      this.stmt(
        `INSERT INTO host_leases (id, owner, expires_at, fence) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at, fence = excluded.fence`,
      ).run('execution-host', owner, now + ttlMs, fence);
      return { ok: true as const, fence };
    });
  }

  public renewHost(owner: string, ttlMs: number, now: number): boolean {
    const result = this.stmt('UPDATE host_leases SET expires_at = ? WHERE id = ? AND owner = ?').run(
      now + ttlMs,
      'execution-host',
      owner,
    );
    return Number(result.changes) > 0;
  }

  public releaseHost(owner: string): void {
    this.stmt('DELETE FROM host_leases WHERE id = ? AND owner = ?').run('execution-host', owner);
  }

  public getHost(): { owner: string; expiresAt: number; fence: number } | null {
    const row = this.stmt('SELECT * FROM host_leases WHERE id = ?').get('execution-host') as
      | { owner: string; expires_at: number; fence: number }
      | undefined;
    return row ? { owner: String(row.owner), expiresAt: Number(row.expires_at), fence: Number(row.fence) } : null;
  }

  // Budgets

  public getUsage(runId: string): BudgetUsage {
    const row = this.stmt('SELECT * FROM budget_usage WHERE run_id = ?').get(runId) as
      | { tool_calls: number; retries: number; artifact_bytes: number; nodes: number; started_at: number }
      | undefined;
    return {
      toolCalls: Number(row?.tool_calls ?? 0),
      retries: Number(row?.retries ?? 0),
      artifactBytes: Number(row?.artifact_bytes ?? 0),
      nodes: Number(row?.nodes ?? 0),
      startedAt: Number(row?.started_at ?? Date.now()),
    };
  }

  public recordUsage(
    runId: string,
    delta: { toolCalls?: number; retries?: number; artifactBytes?: number; nodes?: number },
  ): void {
    this.stmt(
      `INSERT INTO budget_usage (run_id, tool_calls, retries, artifact_bytes, nodes, started_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         tool_calls = tool_calls + excluded.tool_calls,
         retries = retries + excluded.retries,
         artifact_bytes = artifact_bytes + excluded.artifact_bytes,
         nodes = nodes + excluded.nodes`,
    ).run(
      runId,
      delta.toolCalls ?? 0,
      delta.retries ?? 0,
      delta.artifactBytes ?? 0,
      delta.nodes ?? 0,
      Date.now(),
    );
  }

  // Health queries

  public healthCounts(now: number, staleAfterMs = 30_000): {
    runsActive: number;
    attemptsUnknown: number;
    staleLeases: number;
    outboxBacklog: number;
    verificationRejections: number;
    journalLagMs: number;
  } {
    const active = this.stmt("SELECT COUNT(*) AS count FROM runs WHERE status IN ('RUNNING','WAITING','READY')").get() as {
      count: number;
    };
    const unknown = this.stmt("SELECT COUNT(*) AS count FROM attempts WHERE status IN ('OUTCOME_UNKNOWN','RECONCILING')").get() as {
      count: number;
    };
    const stale = this.stmt(
      "SELECT COUNT(*) AS count FROM attempts WHERE status = 'DISPATCHED' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?",
    ).get(now - staleAfterMs) as { count: number };
    const rejections = this.stmt(
      "SELECT COUNT(*) AS count FROM journal WHERE kind = 'verdict' AND json_extract(payload_json, '$.verdict') IN ('FAILED','UNVERIFIED','INCONCLUSIVE')",
    ).get() as { count: number };
    return {
      runsActive: Number(active.count),
      attemptsUnknown: Number(unknown.count),
      staleLeases: Number(stale.count),
      outboxBacklog: this.outboxBacklog(now),
      verificationRejections: Number(rejections.count),
      journalLagMs: this.journalLagMs(now),
    };
  }

  /** Raw access for replay/benchmarks; never used for authoritative writes. */
  public raw(): SqliteDatabaseSync {
    return this.db;
  }
}

export { bool };
