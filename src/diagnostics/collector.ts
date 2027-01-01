import { computeFingerprint } from './fingerprint';
import { newRecordId } from './ids';
import { createOrUpdateIncident } from './incidents';
import { redactIncident, redactRecord, redactSpan } from './redact';
import {
  DIAGNOSTIC_LEVEL_ORDER,
  type DiagnosticLevel,
  type DiagnosticRecord,
  type DiagnosticStore,
  type IncidentRecord,
  type LinkedRecoveryAttempt,
  type SpanRecord,
} from './types';

export interface CollectorConfig {
  store?: DiagnosticStore | null;
  level?: DiagnosticLevel;
  maxBufferSize?: number;
  flushBatchSize?: number;
  flushIntervalMs?: number;
}

export type CollectorEvent =
  | { type: 'record'; record: DiagnosticRecord }
  | { type: 'span'; span: SpanRecord }
  | { type: 'incident'; incident: IncidentRecord }
  | { type: 'shed'; level: DiagnosticLevel; totalShed: number };

export type CollectorListener = (event: CollectorEvent) => void;

const DEFAULT_BUFFER_SIZE = 5_000;
const DEFAULT_FLUSH_BATCH = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 250;

const SHED_PRIORITY: readonly DiagnosticLevel[] = ['trace', 'debug', 'info', 'warn'];

function resolveEnvLogLevel(): DiagnosticLevel {
  try {
    const raw =
      typeof process !== 'undefined' && process.env ? process.env.LOG_LEVEL?.toLowerCase() : undefined;
    if (raw && raw in DIAGNOSTIC_LEVEL_ORDER) {
      return raw as DiagnosticLevel;
    }
  } catch {
    // ignore
  }
  return 'debug';
}

export class DiagnosticCollector {
  private store: DiagnosticStore | null;
  private level: DiagnosticLevel;
  private readonly maxBufferSize: number;
  private readonly flushBatchSize: number;
  private readonly flushIntervalMs: number;

  private recordBuffer: DiagnosticRecord[] = [];
  private spanBuffer: SpanRecord[] = [];
  private incidentBuffer = new Map<string, IncidentRecord>();
  private readonly seqByTrace = new Map<string, number>();
  private readonly listeners = new Set<CollectorListener>();

  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private closed = false;

  private readonly shedCounts: Record<DiagnosticLevel, number> = {
    trace: 0,
    debug: 0,
    info: 0,
    warn: 0,
    error: 0,
    fatal: 0,
  };
  private droppedErrorCount = 0;
  private persistenceFailureCount = 0;
  private readonly persistenceFailures: Array<{ at: number; operation: string; message: string }> = [];

  constructor(config: CollectorConfig = {}) {
    this.store = config.store ?? null;
    this.level = config.level ?? resolveEnvLogLevel();
    this.maxBufferSize = Math.max(10, config.maxBufferSize ?? DEFAULT_BUFFER_SIZE);
    this.flushBatchSize = Math.max(1, config.flushBatchSize ?? DEFAULT_FLUSH_BATCH);
    this.flushIntervalMs = Math.max(20, config.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
  }

  public setStore(store: DiagnosticStore | null): void {
    this.store = store;
  }

  public getStore(): DiagnosticStore | null {
    return this.store;
  }

  /** Count of store persistence failures encountered while flushing. Never throws. */
  public getPersistenceFailureCount(): number {
    return this.persistenceFailureCount;
  }

  /** Bounded in-memory record of persistence failures, separate from the failed store. */
  public getPersistenceFailures(): ReadonlyArray<{ at: number; operation: string; message: string }> {
    return this.persistenceFailures;
  }

  private notePersistenceFailure(operation: string, error: unknown): void {
    this.persistenceFailureCount += 1;
    const at = Date.now();
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 240);
    this.persistenceFailures.push({ at, operation, message });
    if (this.persistenceFailures.length > 20) this.persistenceFailures.shift();
    // Best-effort separate record. If the store is still unavailable this is a
    // no-op; the in-memory log above and the counter remain authoritative.
    const store = this.store;
    if (!store) return;
    try {
      const synthetic: DiagnosticRecord = {
        id: `diag_store_failure_${this.persistenceFailureCount}`,
        seq: this.persistenceFailureCount,
        timestamp: at,
        level: 'warn',
        category: 'persistence',
        event: 'diagnostics.store_failed',
        message: `Diagnostics store ${operation} failed: ${message}`,
        traceId: 'diagnostics',
        source: 'server',
        component: 'diagnostics-collector',
        operation: `persist.${operation}`,
        metadata: { operation, failures: this.persistenceFailureCount, message },
      };
      void Promise.resolve(store.writeRecords([synthetic])).catch(() => undefined);
    } catch {
      // Diagnostics must never break execution or error reporting.
    }
  }

  public setLevel(level: DiagnosticLevel): void {
    this.level = level;
  }

  public getLevel(): DiagnosticLevel {
    return this.level;
  }

  public getShedStats(): { byLevel: Record<DiagnosticLevel, number>; total: number; droppedErrors: number } {
    const total = Object.values(this.shedCounts).reduce((a, b) => a + b, 0);
    return { byLevel: { ...this.shedCounts }, total, droppedErrors: this.droppedErrorCount };
  }

  public getBufferedCounts(): { records: number; spans: number; incidents: number } {
    return {
      records: this.recordBuffer.length,
      spans: this.spanBuffer.length,
      incidents: this.incidentBuffer.size,
    };
  }

  private matchesUserScope(itemUserId: string | null | undefined, userId: string): boolean {
    if (itemUserId === userId) return true;
    return userId === 'unauthenticated' && (itemUserId === undefined || itemUserId === null);
  }

  /** Discard buffered diagnostics (optionally scoped to one user) and wait for any in-flight flush to finish before store deletion. */
  public async clearPending(userId?: string | null): Promise<void> {
    if (userId === undefined || userId === null) {
      this.recordBuffer = [];
      this.spanBuffer = [];
      this.incidentBuffer.clear();
      this.seqByTrace.clear();
      for (const level of Object.keys(this.shedCounts) as DiagnosticLevel[]) {
        this.shedCounts[level] = 0;
      }
      this.droppedErrorCount = 0;
      if (this.flushTimer !== null) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
    } else {
      const clearedTraceIds = new Set<string>();
      this.recordBuffer = this.recordBuffer.filter((record) => {
        const drop = this.matchesUserScope(record.userId, userId);
        if (drop && record.traceId) clearedTraceIds.add(record.traceId);
        return !drop;
      });
      this.spanBuffer = this.spanBuffer.filter((span) => {
        const drop = this.matchesUserScope(span.userId, userId);
        if (drop && span.traceId) clearedTraceIds.add(span.traceId);
        return !drop;
      });
      for (const [fingerprint, incident] of this.incidentBuffer) {
        if (this.matchesUserScope(incident.userId, userId)) {
          this.incidentBuffer.delete(fingerprint);
        }
      }
      for (const traceId of clearedTraceIds) {
        const stillReferenced =
          this.recordBuffer.some((record) => record.traceId === traceId) ||
          this.spanBuffer.some((span) => span.traceId === traceId);
        if (!stillReferenced) {
          this.seqByTrace.delete(traceId);
        }
      }
      if (
        this.recordBuffer.length === 0 &&
        this.spanBuffer.length === 0 &&
        this.incidentBuffer.size === 0 &&
        this.flushTimer !== null
      ) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
    }

    if (this.flushing) {
      await this.flushing;
    }
  }

  public subscribe(listener: CollectorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(event: CollectorEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must never disrupt diagnostics or caller execution.
      }
    }
  }

  public nextSeq(traceId: string): number {
    const next = (this.seqByTrace.get(traceId) ?? 0) + 1;
    this.seqByTrace.set(traceId, next);
    if (this.seqByTrace.size > 4_000) {
      const oldest = this.seqByTrace.keys().next().value;
      if (oldest !== undefined) this.seqByTrace.delete(oldest);
    }
    return next;
  }

  public record(
    input: Omit<DiagnosticRecord, 'id' | 'seq' | 'timestamp'> & {
      id?: string;
      seq?: number;
      timestamp?: number;
      recoveryAttempt?: LinkedRecoveryAttempt;
    },
  ): DiagnosticRecord | null {
    try {
      if (this.closed) return null;
      if (DIAGNOSTIC_LEVEL_ORDER[input.level] < DIAGNOSTIC_LEVEL_ORDER[this.level]) {
        return null;
      }

      const timestamp = input.timestamp ?? Date.now();
      const seq = input.seq ?? this.nextSeq(input.traceId);
      const isFailure = input.level === 'error' || input.level === 'fatal' || input.level === 'warn';
      const fingerprint =
        input.fingerprint ??
        (isFailure
          ? computeFingerprint({
              category: input.category,
              component: input.component,
              operation: input.operation,
              errorName: input.error?.name,
              message: input.message,
              toolName: input.toolName,
              failureClass: input.error?.failureClass,
            })
          : null);

      const { recoveryAttempt: _recoveryAttempt, ...rest } = input;
      const safeRecord = redactRecord({
        ...rest,
        id: input.id ?? newRecordId(),
        seq,
        timestamp,
        fingerprint,
      });

      const accepted = this.enqueueRecord(safeRecord);
      if (!accepted) return null;

      this.notify({ type: 'record', record: safeRecord });

      if (safeRecord.level === 'error' || safeRecord.level === 'fatal') {
        this.recordIncidentFrom(safeRecord, input.recoveryAttempt);
      }

      this.scheduleFlush();
      return safeRecord;
    } catch {
      return null;
    }
  }

  private enqueueRecord(record: DiagnosticRecord): boolean {
    if (this.recordBuffer.length < this.maxBufferSize) {
      this.recordBuffer.push(record);
      return true;
    }

    const isCritical = record.level === 'error' || record.level === 'fatal';
    // Shed oldest lower-priority records first (trace -> debug -> info -> warn).
    for (const candidateLevel of SHED_PRIORITY) {
      const idx = this.recordBuffer.findIndex((item) => item.level === candidateLevel);
      if (idx >= 0) {
        this.recordBuffer.splice(idx, 1);
        this.shedCounts[candidateLevel] += 1;
        this.notify({
          type: 'shed',
          level: candidateLevel,
          totalShed: this.shedCounts[candidateLevel],
        });
        this.recordBuffer.push(record);
        return true;
      }
    }

    // Buffer is 100% full of error/fatal records.
    if (!isCritical) {
      this.shedCounts[record.level] += 1;
      return false;
    }

    // Never silently drop error/fatal: evict oldest error if needed and record explicit drop count.
    this.recordBuffer.shift();
    this.droppedErrorCount += 1;
    this.recordBuffer.push(record);
    return true;
  }

  private recordIncidentFrom(record: DiagnosticRecord, recoveryAttempt?: LinkedRecoveryAttempt): void {
    try {
      const fp = record.fingerprint;
      if (!fp) return;
      const existing = this.incidentBuffer.get(fp) ?? null;
      const updated = createOrUpdateIncident(existing, record, recoveryAttempt);
      this.incidentBuffer.set(fp, updated);
      if (this.incidentBuffer.size > 1_000) {
        const oldestKey = this.incidentBuffer.keys().next().value;
        if (oldestKey !== undefined) this.incidentBuffer.delete(oldestKey);
      }
      this.notify({ type: 'incident', incident: updated });
    } catch {
      // Never throw from incident aggregation.
    }
  }

  public recordIncident(incident: IncidentRecord): void {
    try {
      if (this.closed) return;
      const safe = redactIncident(incident);
      this.incidentBuffer.set(safe.fingerprint, safe);
      this.notify({ type: 'incident', incident: safe });
      this.scheduleFlush();
    } catch {
      // ignore
    }
  }

  public recordSpan(span: SpanRecord): void {
    try {
      if (this.closed) return;
      const safe = redactSpan(span);
      if (safe.parentSpanId === safe.spanId) {
        safe.parentSpanId = null;
      }
      const existingIdx = this.spanBuffer.findIndex((s) => s.spanId === safe.spanId);
      if (existingIdx >= 0) {
        this.spanBuffer[existingIdx] = safe;
      } else {
        if (this.spanBuffer.length >= this.maxBufferSize) {
          this.spanBuffer.shift();
        }
        this.spanBuffer.push(safe);
      }
      this.notify({ type: 'span', span: safe });
      this.scheduleFlush();
    } catch {
      // ignore
    }
  }

  private scheduleFlush(): void {
    if (!this.store || this.closed) return;
    if (this.recordBuffer.length >= this.flushBatchSize || this.spanBuffer.length >= this.flushBatchSize) {
      if (this.flushTimer !== null) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      void this.flush();
      return;
    }
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushIntervalMs);
    if (typeof this.flushTimer === 'object' && 'unref' in this.flushTimer && typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  public async flush(): Promise<void> {
    if (!this.store) return;
    if (this.flushing) {
      await this.flushing;
    }

    const work = async () => {
      while (
        this.recordBuffer.length > 0 ||
        this.spanBuffer.length > 0 ||
        this.incidentBuffer.size > 0
      ) {
        const records = this.recordBuffer.splice(0, this.flushBatchSize);
        const spans = this.spanBuffer.splice(0, this.flushBatchSize);
        const incidents = [...this.incidentBuffer.values()].slice(0, this.flushBatchSize);
        for (const inc of incidents) {
          this.incidentBuffer.delete(inc.fingerprint);
        }

        if (records.length > 0) {
          try {
            await this.store?.writeRecords(records);
          } catch (error) {
            // Persist failure must never throw out of flush or replace the root error.
            this.notePersistenceFailure('writeRecords', error);
          }
        }
        if (spans.length > 0) {
          try {
            await this.store?.writeSpans(spans);
          } catch (error) {
            this.notePersistenceFailure('writeSpans', error);
          }
        }
        for (const inc of incidents) {
          try {
            const existing = await this.store?.getIncident(inc.fingerprint, inc.userId);
            if (existing) {
              const merged: IncidentRecord = {
                ...existing,
                level: inc.level === 'fatal' || existing.level === 'fatal' ? 'fatal' : inc.level,
                lastSeenAt: Math.max(existing.lastSeenAt, inc.lastSeenAt),
                occurrenceCount: existing.occurrenceCount + inc.occurrenceCount,
                affectedRuns: [...new Set([...existing.affectedRuns, ...inc.affectedRuns])].slice(-50),
                affectedTraces: [...new Set([...existing.affectedTraces, ...inc.affectedTraces])].slice(-50),
                affectedComponents: [...new Set([...existing.affectedComponents, ...inc.affectedComponents])].slice(-20),
                status: existing.status === 'resolved' ? 'open' : existing.status,
                sampleMessage: inc.sampleMessage,
                ...(inc.sampleStack ? { sampleStack: inc.sampleStack } : {}),
                ...(inc.sampleError ? { sampleError: inc.sampleError } : {}),
                linkedRecoveryAttempts: [...existing.linkedRecoveryAttempts, ...inc.linkedRecoveryAttempts].slice(-25),
                rootCauseTiers: inc.rootCauseTiers ?? existing.rootCauseTiers,
                verifiedRecovery: existing.verifiedRecovery || inc.verifiedRecovery,
              };
              await this.store?.upsertIncident(merged);
            } else {
              await this.store?.upsertIncident(inc);
            }
          } catch (error) {
            this.notePersistenceFailure('upsertIncident', error);
          }
        }
      }
    };

    const run = work().finally(() => {
      if (this.flushing === run) this.flushing = null;
    });
    this.flushing = run;
    await run;
  }

  public async shutdown(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
    this.closed = true;
  }
}
