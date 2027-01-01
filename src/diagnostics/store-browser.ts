import type { IDBPDatabase } from 'idb';
import { getDB } from '../db/connection';
import type { ByokChatDB } from '../db/schema';
import {
  buildRunSummaries,
  clampLimit,
  computeDiagnosticMetrics,
  decodeCursor,
  matchesIncidentQuery,
  matchesRecordQuery,
  matchesSpanQuery,
  paginateByTimeId,
} from './query';
import { redactIncident, redactRecord, redactSpan } from './redact';
import type {
  DiagnosticMetrics,
  DiagnosticQuery,
  DiagnosticRecord,
  DiagnosticStore,
  IncidentQuery,
  IncidentRecord,
  PageResult,
  RetentionPolicy,
  RunSummary,
  SpanQuery,
  SpanRecord,
} from './types';

export const BROWSER_RETENTION_DEFAULTS: RetentionPolicy = {
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxRecords: 20_000,
};

export interface BrowserDiagnosticStoreOptions {
  dbProvider?: () => Promise<IDBPDatabase<ByokChatDB>>;
  retention?: Partial<RetentionPolicy>;
  sweepIntervalMs?: number;
}

export class BrowserDiagnosticStore implements DiagnosticStore {
  private readonly dbProvider: () => Promise<IDBPDatabase<ByokChatDB>>;
  private readonly retention: RetentionPolicy;
  private initialized = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: BrowserDiagnosticStoreOptions = {}) {
    this.dbProvider = options.dbProvider ?? getDB;
    this.retention = {
      maxAgeMs: options.retention?.maxAgeMs ?? BROWSER_RETENTION_DEFAULTS.maxAgeMs,
      maxRecords: options.retention?.maxRecords ?? BROWSER_RETENTION_DEFAULTS.maxRecords,
    };
    const intervalMs = options.sweepIntervalMs ?? 15 * 60 * 1000;
    if (intervalMs > 0 && typeof setInterval === 'function') {
      this.sweepTimer = setInterval(() => {
        void this.sweepRetention().catch(() => {});
      }, intervalMs);
      if (typeof this.sweepTimer === 'object' && 'unref' in this.sweepTimer && typeof this.sweepTimer.unref === 'function') {
        this.sweepTimer.unref();
      }
    }
  }

  private async db(): Promise<IDBPDatabase<ByokChatDB>> {
    const db = await this.dbProvider();
    if (!this.initialized) {
      this.initialized = true;
      void this.sweepRetention().catch(() => {});
    }
    return db;
  }

  public dispose(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  public async writeRecords(records: readonly DiagnosticRecord[]): Promise<void> {
    if (records.length === 0) return;
    const db = await this.db();
    const tx = db.transaction('diagnostic_records', 'readwrite');
    const store = tx.objectStore('diagnostic_records');
    for (const record of records) {
      await store.put(redactRecord(record));
    }
    await tx.done;
  }

  public async writeSpans(spans: readonly SpanRecord[]): Promise<void> {
    if (spans.length === 0) return;
    const db = await this.db();
    const tx = db.transaction('diagnostic_spans', 'readwrite');
    const store = tx.objectStore('diagnostic_spans');
    for (const span of spans) {
      await store.put(redactSpan(span));
    }
    await tx.done;
  }

  public async upsertIncident(incident: IncidentRecord): Promise<void> {
    const db = await this.db();
    await db.put('diagnostic_incidents', redactIncident(incident));
  }

  private async fetchCandidateRecords(
    db: IDBPDatabase<ByokChatDB>,
    query: DiagnosticQuery,
  ): Promise<DiagnosticRecord[]> {
    // Use the narrowest available index first, then filter remaining predicates.
    if (query.traceId) {
      return db.getAllFromIndex('diagnostic_records', 'by-traceId', query.traceId);
    }
    if (query.runId) {
      return db.getAllFromIndex('diagnostic_records', 'by-runId', query.runId);
    }
    if (query.fingerprint) {
      return db.getAllFromIndex('diagnostic_records', 'by-fingerprint', query.fingerprint);
    }
    if (typeof query.level === 'string') {
      return db.getAllFromIndex('diagnostic_records', 'by-level', query.level);
    }
    if (typeof query.category === 'string') {
      return db.getAllFromIndex('diagnostic_records', 'by-category', query.category);
    }

    // Use an IDB cursor on `by-timestamp` when available so large stores don't materialize everything.
    try {
      const tx = db.transaction('diagnostic_records', 'readonly');
      const store = tx.objectStore('diagnostic_records') as unknown as {
        index?: (name: string) => {
          openCursor?: (
            range?: IDBKeyRange | null,
            direction?: IDBCursorDirection,
          ) => Promise<{ value: DiagnosticRecord; continue: () => Promise<unknown> } | null>;
        };
      };
      const tsIndex = store.index?.('by-timestamp');
      if (tsIndex && typeof tsIndex.openCursor === 'function') {
        const order = query.order ?? 'desc';
        const direction: IDBCursorDirection = order === 'asc' ? 'next' : 'prev';
        const hasBounds = query.from !== undefined || query.to !== undefined;
        let range: IDBKeyRange | null = null;
        if (hasBounds && typeof IDBKeyRange !== 'undefined') {
          if (query.from !== undefined && query.to !== undefined) {
            range = IDBKeyRange.bound(query.from, query.to);
          } else if (query.from !== undefined) {
            range = IDBKeyRange.lowerBound(query.from);
          } else if (query.to !== undefined) {
            range = IDBKeyRange.upperBound(query.to);
          }
        }
        const results: DiagnosticRecord[] = [];
        const target = clampLimit(query.limit) + 1;
        const cursorDecode = decodeCursor(query.cursor);
        let unresolvedSet: Set<string> | undefined;
        if (query.unresolvedOnly) {
          const allInc = await db.getAll('diagnostic_incidents');
          unresolvedSet = new Set(allInc.filter((i) => i.status !== 'resolved').map((i) => i.fingerprint));
        }

        let cursor = await tsIndex.openCursor(range, direction);
        while (cursor) {
          const rec = cursor.value;
          const pastCursor =
            !cursorDecode ||
            (order === 'asc'
              ? rec.timestamp > cursorDecode.t || (rec.timestamp === cursorDecode.t && rec.id > cursorDecode.id)
              : rec.timestamp < cursorDecode.t || (rec.timestamp === cursorDecode.t && rec.id < cursorDecode.id));
          if (pastCursor && matchesRecordQuery(rec, query, unresolvedSet)) {
            results.push(rec);
            if (results.length >= target && !cursorDecode) {
              // Keep reading same-timestamp siblings so tie-break ordering is deterministic.
              let next = (await cursor.continue()) as typeof cursor;
              while (next && next.value.timestamp === rec.timestamp) {
                if (matchesRecordQuery(next.value, query, unresolvedSet)) results.push(next.value);
                next = (await next.continue()) as typeof cursor;
              }
              return results;
            }
          }
          cursor = (await cursor.continue()) as typeof cursor;
        }
        return results;
      }
    } catch {
      // Fall back to getAll below when using the minimal in-memory store.
    }

    return db.getAll('diagnostic_records');
  }

  public async queryRecords(query: DiagnosticQuery): Promise<PageResult<DiagnosticRecord>> {
    const db = await this.db();
    let unresolvedSet: Set<string> | undefined;
    if (query.unresolvedOnly) {
      const incidents = await db.getAll('diagnostic_incidents');
      unresolvedSet = new Set(incidents.filter((i) => i.status !== 'resolved').map((i) => i.fingerprint));
    }

    const candidates = await this.fetchCandidateRecords(db, query);
    const filtered = candidates.filter((r) => matchesRecordQuery(r, query, unresolvedSet));
    return paginateByTimeId(
      filtered,
      (r) => r.timestamp,
      (r) => r.id,
      query.order ?? 'desc',
      query.cursor,
      query.limit,
    );
  }

  public async querySpans(query: SpanQuery): Promise<PageResult<SpanRecord>> {
    const db = await this.db();
    let candidates: SpanRecord[];
    if (query.traceId) {
      candidates = await db.getAllFromIndex('diagnostic_spans', 'by-traceId', query.traceId);
    } else if (query.runId) {
      candidates = await db.getAllFromIndex('diagnostic_spans', 'by-runId', query.runId);
    } else {
      candidates = await db.getAll('diagnostic_spans');
    }
    const filtered = candidates.filter((s) => matchesSpanQuery(s, query));
    return paginateByTimeId(
      filtered,
      (s) => s.startTime,
      (s) => s.spanId,
      query.order ?? 'asc',
      query.cursor,
      query.limit,
    );
  }

  public async queryIncidents(query: IncidentQuery): Promise<PageResult<IncidentRecord>> {
    const db = await this.db();
    let candidates: IncidentRecord[];
    if (typeof query.status === 'string') {
      candidates = await db.getAllFromIndex('diagnostic_incidents', 'by-status', query.status);
    } else if (typeof query.category === 'string') {
      candidates = await db.getAllFromIndex('diagnostic_incidents', 'by-category', query.category);
    } else {
      candidates = await db.getAll('diagnostic_incidents');
    }
    const filtered = candidates.filter((i) => matchesIncidentQuery(i, query));
    return paginateByTimeId(
      filtered,
      (i) => i.lastSeenAt,
      (i) => i.fingerprint,
      'desc',
      query.cursor,
      query.limit,
    );
  }

  public async getIncident(fingerprint: string, userId?: string | null): Promise<IncidentRecord | null> {
    const db = await this.db();
    const row = await db.get('diagnostic_incidents', fingerprint);
    if (!row) return null;
    if (userId !== undefined && userId !== null && row.userId !== userId) return null;
    return row;
  }

  public async updateIncident(
    fingerprint: string,
    patch: Partial<Pick<IncidentRecord, 'status' | 'developerNotes' | 'resolvedAt' | 'verifiedRecovery' | 'rootCauseTiers'>>,
    userId?: string | null,
  ): Promise<IncidentRecord | null> {
    const db = await this.db();
    const existing = await this.getIncident(fingerprint, userId);
    if (!existing) return null;
    const updated = redactIncident({
      ...existing,
      ...patch,
      ...(patch.status === 'resolved' && !patch.resolvedAt ? { resolvedAt: Date.now() } : {}),
    });
    await db.put('diagnostic_incidents', updated);
    return updated;
  }

  public async getMetrics(options: { userId?: string | null; from?: number; to?: number } = {}): Promise<DiagnosticMetrics> {
    const db = await this.db();
    const [allRecords, allIncidents] = await Promise.all([
      db.getAll('diagnostic_records'),
      db.getAll('diagnostic_incidents'),
    ]);
    const scopedRecords = options.userId !== undefined && options.userId !== null
      ? allRecords.filter((r) => r.userId === options.userId)
      : allRecords;
    const scopedIncidents = options.userId !== undefined && options.userId !== null
      ? allIncidents.filter((i) => i.userId === options.userId)
      : allIncidents;
    return computeDiagnosticMetrics(scopedRecords, scopedIncidents, options);
  }

  public async listRuns(options: { userId?: string | null; limit?: number; cursor?: string } = {}): Promise<PageResult<RunSummary>> {
    const db = await this.db();
    const allRecords = await db.getAll('diagnostic_records');
    const scoped = options.userId !== undefined && options.userId !== null
      ? allRecords.filter((r) => r.userId === options.userId)
      : allRecords;
    const summaries = buildRunSummaries(scoped);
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
    const maxAgeMs = policy?.maxAgeMs ?? this.retention.maxAgeMs;
    const maxRecords = policy?.maxRecords ?? this.retention.maxRecords;
    const cutoff = Date.now() - maxAgeMs;
    const db = await this.db();

    const allRecords = await db.getAll('diagnostic_records');
    allRecords.sort((a, b) => b.timestamp - a.timestamp);
    const toDeleteRecords: string[] = [];
    for (let i = 0; i < allRecords.length; i += 1) {
      const r = allRecords[i]!;
      if (r.timestamp < cutoff || i >= maxRecords) {
        toDeleteRecords.push(r.id);
      }
    }
    if (toDeleteRecords.length > 0) {
      const tx = db.transaction('diagnostic_records', 'readwrite');
      const store = tx.objectStore('diagnostic_records');
      for (const id of toDeleteRecords) {
        await store.delete(id);
      }
      await tx.done;
    }

    const allSpans = await db.getAll('diagnostic_spans');
    allSpans.sort((a, b) => b.startTime - a.startTime);
    const toDeleteSpans: string[] = [];
    for (let i = 0; i < allSpans.length; i += 1) {
      const s = allSpans[i]!;
      if (s.startTime < cutoff || i >= maxRecords) {
        toDeleteSpans.push(s.spanId);
      }
    }
    if (toDeleteSpans.length > 0) {
      const tx = db.transaction('diagnostic_spans', 'readwrite');
      const store = tx.objectStore('diagnostic_spans');
      for (const spanId of toDeleteSpans) {
        await store.delete(spanId);
      }
      await tx.done;
    }

    const allIncidents = await db.getAll('diagnostic_incidents');
    const expiredIncidents = allIncidents.filter(
      (i) => i.status === 'resolved' && i.lastSeenAt < cutoff,
    );
    if (expiredIncidents.length > 0) {
      const tx = db.transaction('diagnostic_incidents', 'readwrite');
      const store = tx.objectStore('diagnostic_incidents');
      for (const inc of expiredIncidents) {
        await store.delete(inc.fingerprint);
      }
      await tx.done;
    }

    return {
      deletedRecords: toDeleteRecords.length,
      deletedSpans: toDeleteSpans.length,
    };
  }

  public async clear(userId?: string | null): Promise<void> {
    const db = await this.db();
    if (userId === undefined || userId === null) {
      await db.clear('diagnostic_records');
      await db.clear('diagnostic_spans');
      await db.clear('diagnostic_incidents');
      return;
    }

    const [records, spans, incidents] = await Promise.all([
      db.getAll('diagnostic_records'),
      db.getAll('diagnostic_spans'),
      db.getAll('diagnostic_incidents'),
    ]);
    const recTx = db.transaction('diagnostic_records', 'readwrite');
    for (const r of records) {
      if (r.userId === userId) await recTx.objectStore('diagnostic_records').delete(r.id);
    }
    await recTx.done;

    const spanTx = db.transaction('diagnostic_spans', 'readwrite');
    for (const s of spans) {
      if (s.userId === userId) await spanTx.objectStore('diagnostic_spans').delete(s.spanId);
    }
    await spanTx.done;

    const incTx = db.transaction('diagnostic_incidents', 'readwrite');
    for (const i of incidents) {
      if (i.userId === userId) await incTx.objectStore('diagnostic_incidents').delete(i.fingerprint);
    }
    await incTx.done;
  }
}
