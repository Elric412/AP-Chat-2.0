import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite';
import {
  buildRunSummaries,
  clampLimit,
  computeDiagnosticMetrics,
  decodeCursor,
  encodeCursor,
  paginateByTimeId,
} from './query';
import { redactIncident, redactRecord, redactSpan } from './redact';
import type {
  DiagnosticMetrics,
  DiagnosticQuery,
  DiagnosticRecord,
  DiagnosticSource,
  DiagnosticStore,
  ErrorCategory,
  IncidentQuery,
  IncidentRecord,
  IncidentStatus,
  LinkedRecoveryAttempt,
  NormalizedError,
  PageResult,
  RetentionPolicy,
  RootCauseEvidenceItem,
  RunSummary,
  SpanKind,
  SpanQuery,
  SpanRecord,
  SpanStatus,
  ToolStage,
} from './types';

export const SERVER_RETENTION_DEFAULTS: RetentionPolicy = {
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxRecords: 200_000,
};

type SqlValue = string | number | bigint | null | Uint8Array;

const SCHEMA_VERSION = 1;

function openSqlite(filePath: string): SqliteDatabaseSync {
  const req = createRequire(import.meta.url);
  const sqlite = req('node:sqlite') as { DatabaseSync: new (target: string) => SqliteDatabaseSync };
  return new sqlite.DatabaseSync(filePath);
}

function toJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

function fromJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ServerDiagnosticStoreOptions {
  retention?: Partial<RetentionPolicy>;
  sweepIntervalMs?: number;
}

export class ServerDiagnosticStore implements DiagnosticStore {
  private readonly db: SqliteDatabaseSync;
  private readonly retention: RetentionPolicy;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(filePath: string, options: ServerDiagnosticStoreOptions = {}) {
    if (filePath !== ':memory:') {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    }
    this.db = openSqlite(filePath);
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(`PRAGMA journal_mode = ${filePath === ':memory:' ? 'MEMORY' : 'WAL'}`);
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.retention = {
      maxAgeMs: options.retention?.maxAgeMs ?? SERVER_RETENTION_DEFAULTS.maxAgeMs,
      maxRecords: options.retention?.maxRecords ?? SERVER_RETENTION_DEFAULTS.maxRecords,
    };
    this.migrate();
    void this.sweepRetention().catch(() => {});

    const intervalMs = options.sweepIntervalMs ?? 15 * 60 * 1000;
    if (intervalMs > 0 && typeof setInterval === 'function') {
      this.sweepTimer = setInterval(() => {
        if (!this.closed) void this.sweepRetention().catch(() => {});
      }, intervalMs);
      if (typeof this.sweepTimer === 'object' && 'unref' in this.sweepTimer && typeof this.sweepTimer.unref === 'function') {
        this.sweepTimer.unref();
      }
    }
  }

  public static openMemory(options: ServerDiagnosticStoreOptions = {}): ServerDiagnosticStore {
    return new ServerDiagnosticStore(':memory:', options);
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const current = Number(row?.user_version ?? 0);
    if (current >= SCHEMA_VERSION) return;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS diagnostic_records (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        level TEXT NOT NULL,
        category TEXT NOT NULL,
        event TEXT NOT NULL,
        message TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        span_id TEXT,
        parent_span_id TEXT,
        run_id TEXT,
        task_id TEXT,
        step_id TEXT,
        conversation_id TEXT,
        parent_trace_id TEXT,
        kernel_run_id TEXT,
        user_id TEXT,
        source TEXT NOT NULL,
        component TEXT NOT NULL,
        operation TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        execution_route TEXT,
        tool_name TEXT,
        tool_call_id TEXT,
        tool_stage TEXT,
        duration_ms REAL,
        fingerprint TEXT,
        error_json TEXT,
        metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_diag_rec_trace ON diagnostic_records(trace_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_diag_rec_run ON diagnostic_records(run_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_diag_rec_level ON diagnostic_records(level, timestamp);
      CREATE INDEX IF NOT EXISTS idx_diag_rec_cat ON diagnostic_records(category, timestamp);
      CREATE INDEX IF NOT EXISTS idx_diag_rec_fp ON diagnostic_records(fingerprint, timestamp);
      CREATE INDEX IF NOT EXISTS idx_diag_rec_ts ON diagnostic_records(timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_diag_rec_user_ts ON diagnostic_records(user_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS diagnostic_spans (
        span_id TEXT PRIMARY KEY,
        parent_span_id TEXT,
        trace_id TEXT NOT NULL,
        run_id TEXT,
        task_id TEXT,
        step_id TEXT,
        conversation_id TEXT,
        parent_trace_id TEXT,
        kernel_run_id TEXT,
        user_id TEXT,
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        start_time INTEGER NOT NULL,
        end_time INTEGER,
        duration_ms REAL,
        status TEXT NOT NULL,
        attributes_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_diag_span_trace ON diagnostic_spans(trace_id, start_time);
      CREATE INDEX IF NOT EXISTS idx_diag_span_run ON diagnostic_spans(run_id, start_time);
      CREATE INDEX IF NOT EXISTS idx_diag_span_parent ON diagnostic_spans(parent_span_id);
      CREATE INDEX IF NOT EXISTS idx_diag_span_start ON diagnostic_spans(start_time);

      CREATE TABLE IF NOT EXISTS diagnostic_incidents (
        fingerprint TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        level TEXT NOT NULL,
        severity_score REAL NOT NULL,
        title TEXT NOT NULL,
        component TEXT NOT NULL,
        operation TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        occurrence_count INTEGER NOT NULL,
        affected_runs_json TEXT NOT NULL,
        affected_traces_json TEXT NOT NULL,
        affected_components_json TEXT NOT NULL,
        status TEXT NOT NULL,
        developer_notes TEXT,
        sample_message TEXT NOT NULL,
        sample_stack TEXT,
        sample_error_json TEXT,
        linked_recovery_json TEXT NOT NULL,
        root_cause_tiers_json TEXT,
        user_id TEXT,
        source TEXT NOT NULL,
        resolved_at INTEGER,
        verified_recovery INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_diag_inc_status ON diagnostic_incidents(status, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_diag_inc_cat ON diagnostic_incidents(category, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_diag_inc_last ON diagnostic_incidents(last_seen_at DESC);

      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  public close(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  public async writeRecords(records: readonly DiagnosticRecord[]): Promise<void> {
    if (records.length === 0 || this.closed) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO diagnostic_records (
        id, seq, timestamp, level, category, event, message,
        trace_id, span_id, parent_span_id, run_id, task_id, step_id,
        conversation_id, parent_trace_id, kernel_run_id, user_id,
        source, component, operation, provider, model, execution_route,
        tool_name, tool_call_id, tool_stage, duration_ms, fingerprint,
        error_json, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const raw of records) {
        const r = redactRecord(raw);
        stmt.run(
          r.id,
          r.seq,
          r.timestamp,
          r.level,
          r.category,
          r.event,
          r.message,
          r.traceId,
          r.spanId ?? null,
          r.parentSpanId ?? null,
          r.runId ?? null,
          r.taskId ?? null,
          r.stepId ?? null,
          r.conversationId ?? null,
          r.parentTraceId ?? null,
          r.kernelRunId ?? null,
          r.userId ?? null,
          r.source,
          r.component,
          r.operation,
          r.provider ?? null,
          r.model ?? null,
          r.executionRoute ?? null,
          r.toolName ?? null,
          r.toolCallId ?? null,
          r.toolStage ?? null,
          r.durationMs ?? null,
          r.fingerprint ?? null,
          toJson(r.error),
          toJson(r.metadata),
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }

  public async writeSpans(spans: readonly SpanRecord[]): Promise<void> {
    if (spans.length === 0 || this.closed) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO diagnostic_spans (
        span_id, parent_span_id, trace_id, run_id, task_id, step_id,
        conversation_id, parent_trace_id, kernel_run_id, user_id,
        source, kind, name, start_time, end_time, duration_ms, status, attributes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const raw of spans) {
        const s = redactSpan(raw);
        stmt.run(
          s.spanId,
          s.parentSpanId ?? null,
          s.traceId,
          s.runId ?? null,
          s.taskId ?? null,
          s.stepId ?? null,
          s.conversationId ?? null,
          s.parentTraceId ?? null,
          s.kernelRunId ?? null,
          s.userId ?? null,
          s.source,
          s.kind,
          s.name,
          s.startTime,
          s.endTime ?? null,
          s.durationMs ?? null,
          s.status,
          toJson(s.attributes),
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }

  public async upsertIncident(incident: IncidentRecord): Promise<void> {
    if (this.closed) return;
    const inc = redactIncident(incident);
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO diagnostic_incidents (
        fingerprint, category, level, severity_score, title, component, operation,
        first_seen_at, last_seen_at, occurrence_count,
        affected_runs_json, affected_traces_json, affected_components_json,
        status, developer_notes, sample_message, sample_stack, sample_error_json,
        linked_recovery_json, root_cause_tiers_json, user_id, source, resolved_at, verified_recovery
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      inc.fingerprint,
      inc.category,
      inc.level,
      inc.severityScore,
      inc.title,
      inc.component,
      inc.operation,
      inc.firstSeenAt,
      inc.lastSeenAt,
      inc.occurrenceCount,
      JSON.stringify(inc.affectedRuns),
      JSON.stringify(inc.affectedTraces),
      JSON.stringify(inc.affectedComponents),
      inc.status,
      inc.developerNotes ?? null,
      inc.sampleMessage,
      inc.sampleStack ?? null,
      toJson(inc.sampleError),
      JSON.stringify(inc.linkedRecoveryAttempts),
      toJson(inc.rootCauseTiers),
      inc.userId ?? null,
      inc.source,
      inc.resolvedAt ?? null,
      inc.verifiedRecovery ? 1 : 0,
    );
  }

  private mapRecordRow(row: Record<string, unknown>): DiagnosticRecord {
    const error = fromJson<NormalizedError | null>(row.error_json, null);
    const metadata = fromJson<Record<string, unknown> | undefined>(row.metadata_json, undefined);
    return {
      id: String(row.id),
      seq: Number(row.seq),
      timestamp: Number(row.timestamp),
      level: String(row.level) as DiagnosticRecord['level'],
      category: String(row.category) as ErrorCategory,
      event: String(row.event),
      message: String(row.message),
      traceId: String(row.trace_id),
      spanId: row.span_id ? String(row.span_id) : null,
      parentSpanId: row.parent_span_id ? String(row.parent_span_id) : null,
      runId: row.run_id ? String(row.run_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      stepId: row.step_id ? String(row.step_id) : null,
      conversationId: row.conversation_id ? String(row.conversation_id) : null,
      parentTraceId: row.parent_trace_id ? String(row.parent_trace_id) : null,
      kernelRunId: row.kernel_run_id ? String(row.kernel_run_id) : null,
      userId: row.user_id ? String(row.user_id) : null,
      source: String(row.source) as DiagnosticSource,
      component: String(row.component),
      operation: String(row.operation),
      provider: row.provider ? String(row.provider) : null,
      model: row.model ? String(row.model) : null,
      executionRoute: row.execution_route ? String(row.execution_route) : null,
      toolName: row.tool_name ? String(row.tool_name) : null,
      toolCallId: row.tool_call_id ? String(row.tool_call_id) : null,
      toolStage: row.tool_stage ? (String(row.tool_stage) as ToolStage) : null,
      durationMs: row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
      fingerprint: row.fingerprint ? String(row.fingerprint) : null,
      ...(error ? { error } : {}),
      ...(metadata ? { metadata } : {}),
    };
  }

  private mapSpanRow(row: Record<string, unknown>): SpanRecord {
    const attributes = fromJson<Record<string, unknown> | undefined>(row.attributes_json, undefined);
    return {
      spanId: String(row.span_id),
      parentSpanId: row.parent_span_id ? String(row.parent_span_id) : null,
      traceId: String(row.trace_id),
      runId: row.run_id ? String(row.run_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      stepId: row.step_id ? String(row.step_id) : null,
      conversationId: row.conversation_id ? String(row.conversation_id) : null,
      parentTraceId: row.parent_trace_id ? String(row.parent_trace_id) : null,
      kernelRunId: row.kernel_run_id ? String(row.kernel_run_id) : null,
      userId: row.user_id ? String(row.user_id) : null,
      source: String(row.source) as DiagnosticSource,
      kind: String(row.kind) as SpanKind,
      name: String(row.name),
      startTime: Number(row.start_time),
      endTime: row.end_time !== null && row.end_time !== undefined ? Number(row.end_time) : null,
      durationMs: row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
      status: String(row.status) as SpanStatus,
      ...(attributes ? { attributes } : {}),
    };
  }

  private mapIncidentRow(row: Record<string, unknown>): IncidentRecord {
    const sampleError = fromJson<NormalizedError | null>(row.sample_error_json, null);
    const rootCauseTiers = fromJson<RootCauseEvidenceItem[] | undefined>(row.root_cause_tiers_json, undefined);
    return {
      fingerprint: String(row.fingerprint),
      category: String(row.category) as ErrorCategory,
      level: String(row.level) as IncidentRecord['level'],
      severityScore: Number(row.severity_score),
      title: String(row.title),
      component: String(row.component),
      operation: String(row.operation),
      firstSeenAt: Number(row.first_seen_at),
      lastSeenAt: Number(row.last_seen_at),
      occurrenceCount: Number(row.occurrence_count),
      affectedRuns: fromJson<string[]>(row.affected_runs_json, []),
      affectedTraces: fromJson<string[]>(row.affected_traces_json, []),
      affectedComponents: fromJson<string[]>(row.affected_components_json, []),
      status: String(row.status) as IncidentStatus,
      ...(row.developer_notes !== null && row.developer_notes !== undefined
        ? { developerNotes: String(row.developer_notes) }
        : {}),
      sampleMessage: String(row.sample_message),
      ...(row.sample_stack ? { sampleStack: String(row.sample_stack) } : {}),
      ...(sampleError ? { sampleError } : {}),
      linkedRecoveryAttempts: fromJson<LinkedRecoveryAttempt[]>(row.linked_recovery_json, []),
      ...(rootCauseTiers ? { rootCauseTiers } : {}),
      userId: row.user_id ? String(row.user_id) : null,
      source: String(row.source) as DiagnosticSource,
      resolvedAt: row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
      verifiedRecovery: row.verified_recovery === 1,
    };
  }

  public async queryRecords(query: DiagnosticQuery): Promise<PageResult<DiagnosticRecord>> {
    const where: string[] = [];
    const params: SqlValue[] = [];
    const order = query.order ?? 'desc';
    const limit = clampLimit(query.limit);

    if (query.userId !== undefined && query.userId !== null) {
      where.push('user_id = ?');
      params.push(query.userId);
    }
    if (query.level) {
      const levels = Array.isArray(query.level) ? query.level : [query.level];
      if (levels.length > 0) {
        where.push(`level IN (${levels.map(() => '?').join(',')})`);
        params.push(...levels);
      }
    }
    if (query.minLevel) {
      const allowed = (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).slice(
        ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].indexOf(query.minLevel),
      );
      where.push(`level IN (${allowed.map(() => '?').join(',')})`);
      params.push(...allowed);
    }
    if (query.category) {
      const categories = Array.isArray(query.category) ? query.category : [query.category];
      if (categories.length > 0) {
        where.push(`category IN (${categories.map(() => '?').join(',')})`);
        params.push(...categories);
      }
    }
    if (query.component) {
      where.push('component = ?');
      params.push(query.component);
    }
    if (query.provider) {
      where.push('provider = ?');
      params.push(query.provider);
    }
    if (query.model) {
      where.push('model = ?');
      params.push(query.model);
    }
    if (query.runId) {
      where.push('run_id = ?');
      params.push(query.runId);
    }
    if (query.traceId) {
      where.push('trace_id = ?');
      params.push(query.traceId);
    }
    if (query.taskId) {
      where.push('task_id = ?');
      params.push(query.taskId);
    }
    if (query.conversationId) {
      where.push('conversation_id = ?');
      params.push(query.conversationId);
    }
    if (query.toolName) {
      where.push('tool_name = ?');
      params.push(query.toolName);
    }
    if (query.fingerprint) {
      where.push('fingerprint = ?');
      params.push(query.fingerprint);
    }
    if (query.from !== undefined) {
      where.push('timestamp >= ?');
      params.push(query.from);
    }
    if (query.to !== undefined) {
      where.push('timestamp <= ?');
      params.push(query.to);
    }
    if (query.unresolvedOnly) {
      where.push("fingerprint IS NOT NULL AND fingerprint IN (SELECT fingerprint FROM diagnostic_incidents WHERE status != 'resolved')");
    }
    if (query.search && query.search.trim()) {
      const pattern = `%${query.search.trim().toLowerCase()}%`;
      where.push(
        '(LOWER(message) LIKE ? OR LOWER(event) LIKE ? OR LOWER(component) LIKE ? OR LOWER(operation) LIKE ? OR LOWER(COALESCE(provider, \'\')) LIKE ? OR LOWER(COALESCE(model, \'\')) LIKE ? OR LOWER(COALESCE(tool_name, \'\')) LIKE ? OR LOWER(trace_id) LIKE ? OR LOWER(COALESCE(run_id, \'\')) LIKE ? OR LOWER(COALESCE(error_json, \'\')) LIKE ?)',
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const cursor = decodeCursor(query.cursor);
    if (cursor) {
      if (order === 'asc') {
        where.push('(timestamp > ? OR (timestamp = ? AND id > ?))');
      } else {
        where.push('(timestamp < ? OR (timestamp = ? AND id < ?))');
      }
      params.push(cursor.t, cursor.t, cursor.id);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const dir = order === 'asc' ? 'ASC' : 'DESC';
    const sql = `SELECT * FROM diagnostic_records ${whereSql} ORDER BY timestamp ${dir}, id ${dir} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit + 1) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = pageRows.map((row) => this.mapRecordRow(row));
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeCursor({ t: last.timestamp, id: last.id }) : null,
    };
  }

  public async querySpans(query: SpanQuery): Promise<PageResult<SpanRecord>> {
    const where: string[] = [];
    const params: SqlValue[] = [];
    const order = query.order ?? 'asc';
    const limit = clampLimit(query.limit);

    if (query.userId !== undefined && query.userId !== null) {
      where.push('user_id = ?');
      params.push(query.userId);
    }
    if (query.traceId) {
      where.push('trace_id = ?');
      params.push(query.traceId);
    }
    if (query.runId) {
      where.push('run_id = ?');
      params.push(query.runId);
    }
    if (query.kind) {
      const kinds = Array.isArray(query.kind) ? query.kind : [query.kind];
      if (kinds.length > 0) {
        where.push(`kind IN (${kinds.map(() => '?').join(',')})`);
        params.push(...kinds);
      }
    }
    if (query.status) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status];
      if (statuses.length > 0) {
        where.push(`status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
    }
    if (query.from !== undefined) {
      where.push('start_time >= ?');
      params.push(query.from);
    }
    if (query.to !== undefined) {
      where.push('start_time <= ?');
      params.push(query.to);
    }

    const cursor = decodeCursor(query.cursor);
    if (cursor) {
      if (order === 'asc') {
        where.push('(start_time > ? OR (start_time = ? AND span_id > ?))');
      } else {
        where.push('(start_time < ? OR (start_time = ? AND span_id < ?))');
      }
      params.push(cursor.t, cursor.t, cursor.id);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const dir = order === 'asc' ? 'ASC' : 'DESC';
    const rows = this.db
      .prepare(`SELECT * FROM diagnostic_spans ${whereSql} ORDER BY start_time ${dir}, span_id ${dir} LIMIT ?`)
      .all(...params, limit + 1) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = pageRows.map((row) => this.mapSpanRow(row));
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeCursor({ t: last.startTime, id: last.spanId }) : null,
    };
  }

  public async queryIncidents(query: IncidentQuery): Promise<PageResult<IncidentRecord>> {
    const where: string[] = [];
    const params: SqlValue[] = [];
    const limit = clampLimit(query.limit);

    if (query.userId !== undefined && query.userId !== null) {
      where.push('user_id = ?');
      params.push(query.userId);
    }
    if (query.status) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status];
      if (statuses.length > 0) {
        where.push(`status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
    }
    if (query.category) {
      const categories = Array.isArray(query.category) ? query.category : [query.category];
      if (categories.length > 0) {
        where.push(`category IN (${categories.map(() => '?').join(',')})`);
        params.push(...categories);
      }
    }
    if (query.component) {
      where.push('component = ?');
      params.push(query.component);
    }
    if (query.minOccurrences !== undefined) {
      where.push('occurrence_count >= ?');
      params.push(query.minOccurrences);
    }
    if (query.search && query.search.trim()) {
      const pattern = `%${query.search.trim().toLowerCase()}%`;
      where.push(
        '(LOWER(title) LIKE ? OR LOWER(sample_message) LIKE ? OR LOWER(component) LIKE ? OR LOWER(operation) LIKE ? OR LOWER(fingerprint) LIKE ? OR LOWER(COALESCE(developer_notes, \'\')) LIKE ?)',
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const cursor = decodeCursor(query.cursor);
    if (cursor) {
      where.push('(last_seen_at < ? OR (last_seen_at = ? AND fingerprint < ?))');
      params.push(cursor.t, cursor.t, cursor.id);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM diagnostic_incidents ${whereSql} ORDER BY last_seen_at DESC, fingerprint DESC LIMIT ?`)
      .all(...params, limit + 1) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = pageRows.map((row) => this.mapIncidentRow(row));
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeCursor({ t: last.lastSeenAt, id: last.fingerprint }) : null,
    };
  }

  public async getIncident(fingerprint: string, userId?: string | null): Promise<IncidentRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM diagnostic_incidents WHERE fingerprint = ?')
      .get(fingerprint) as Record<string, unknown> | undefined;
    if (!row) return null;
    const mapped = this.mapIncidentRow(row);
    if (userId !== undefined && userId !== null && mapped.userId !== userId) return null;
    return mapped;
  }

  public async updateIncident(
    fingerprint: string,
    patch: Partial<Pick<IncidentRecord, 'status' | 'developerNotes' | 'resolvedAt' | 'verifiedRecovery' | 'rootCauseTiers'>>,
    userId?: string | null,
  ): Promise<IncidentRecord | null> {
    const existing = await this.getIncident(fingerprint, userId);
    if (!existing) return null;
    const updated = redactIncident({
      ...existing,
      ...patch,
      ...(patch.status === 'resolved' && !patch.resolvedAt ? { resolvedAt: Date.now() } : {}),
    });
    await this.upsertIncident(updated);
    return updated;
  }

  public async getMetrics(options: { userId?: string | null; from?: number; to?: number } = {}): Promise<DiagnosticMetrics> {
    const recWhere: string[] = [];
    const recParams: SqlValue[] = [];
    if (options.userId !== undefined && options.userId !== null) {
      recWhere.push('user_id = ?');
      recParams.push(options.userId);
    }
    if (options.from !== undefined) {
      recWhere.push('timestamp >= ?');
      recParams.push(options.from);
    }
    if (options.to !== undefined) {
      recWhere.push('timestamp <= ?');
      recParams.push(options.to);
    }
    const recSql = `SELECT * FROM diagnostic_records ${recWhere.length ? `WHERE ${recWhere.join(' AND ')}` : ''} ORDER BY timestamp DESC LIMIT 10000`;
    const recRows = this.db.prepare(recSql).all(...recParams) as Array<Record<string, unknown>>;

    const incWhere = options.userId !== undefined && options.userId !== null ? 'WHERE user_id = ?' : '';
    const incParams: SqlValue[] = options.userId !== undefined && options.userId !== null ? [options.userId] : [];
    const incRows = this.db
      .prepare(`SELECT * FROM diagnostic_incidents ${incWhere}`)
      .all(...incParams) as Array<Record<string, unknown>>;

    return computeDiagnosticMetrics(
      recRows.map((r) => this.mapRecordRow(r)),
      incRows.map((r) => this.mapIncidentRow(r)),
      options,
    );
  }

  public async listRuns(options: { userId?: string | null; limit?: number; cursor?: string } = {}): Promise<PageResult<RunSummary>> {
    const where = options.userId !== undefined && options.userId !== null ? 'WHERE user_id = ?' : '';
    const params: SqlValue[] = options.userId !== undefined && options.userId !== null ? [options.userId] : [];
    const rows = this.db
      .prepare(`SELECT * FROM diagnostic_records ${where} ORDER BY timestamp DESC LIMIT 10000`)
      .all(...params) as Array<Record<string, unknown>>;
    const summaries = buildRunSummaries(rows.map((r) => this.mapRecordRow(r)));
    return paginateByTimeId(
      summaries,
      (s) => s.lastEventAt,
      (s) => s.runId,
      'desc',
      options.cursor,
      options.limit,
    );
  }

  public async sweepRetention(
    policy?: Partial<RetentionPolicy>,
  ): Promise<{ deletedRecords: number; deletedSpans: number }> {
    if (this.closed) return { deletedRecords: 0, deletedSpans: 0 };
    const maxAgeMs = policy?.maxAgeMs ?? this.retention.maxAgeMs;
    const maxRecords = policy?.maxRecords ?? this.retention.maxRecords;
    const cutoff = Date.now() - maxAgeMs;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delOldRec = this.db.prepare('DELETE FROM diagnostic_records WHERE timestamp < ?').run(cutoff);
      const countRow = this.db.prepare('SELECT COUNT(*) as cnt FROM diagnostic_records').get() as { cnt: number };
      let overflowDeleted = 0;
      if (countRow.cnt > maxRecords) {
        const excess = countRow.cnt - maxRecords;
        const delExcess = this.db
          .prepare('DELETE FROM diagnostic_records WHERE id IN (SELECT id FROM diagnostic_records ORDER BY timestamp ASC, id ASC LIMIT ?)')
          .run(excess);
        overflowDeleted = Number(delExcess.changes ?? 0);
      }

      const delOldSpans = this.db.prepare('DELETE FROM diagnostic_spans WHERE start_time < ?').run(cutoff);
      const spanCountRow = this.db.prepare('SELECT COUNT(*) as cnt FROM diagnostic_spans').get() as { cnt: number };
      let spanOverflowDeleted = 0;
      if (spanCountRow.cnt > maxRecords) {
        const excess = spanCountRow.cnt - maxRecords;
        const delExcess = this.db
          .prepare('DELETE FROM diagnostic_spans WHERE span_id IN (SELECT span_id FROM diagnostic_spans ORDER BY start_time ASC, span_id ASC LIMIT ?)')
          .run(excess);
        spanOverflowDeleted = Number(delExcess.changes ?? 0);
      }

      this.db.prepare("DELETE FROM diagnostic_incidents WHERE status = 'resolved' AND last_seen_at < ?").run(cutoff);
      this.db.exec('COMMIT');

      return {
        deletedRecords: Number(delOldRec.changes ?? 0) + overflowDeleted,
        deletedSpans: Number(delOldSpans.changes ?? 0) + spanOverflowDeleted,
      };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }

  public async clear(userId?: string | null): Promise<void> {
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (userId === undefined || userId === null) {
        this.db.exec('DELETE FROM diagnostic_records; DELETE FROM diagnostic_spans; DELETE FROM diagnostic_incidents;');
      } else {
        this.db.prepare('DELETE FROM diagnostic_records WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM diagnostic_spans WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM diagnostic_incidents WHERE user_id = ?').run(userId);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }
}
