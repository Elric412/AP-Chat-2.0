/**
 * Durable canonical event store.
 *
 * Lives on the execution store's SQLite handle: one database, one writer, one
 * durability contract. Every event belongs to a stream (a conversation, an
 * agent or the tenant) and receives a monotonic per-stream sequence inside the
 * same transaction as the insert.
 *
 * Idempotency is enforced by a unique key per tenant stream: retrying the same
 * write returns the original event, while reusing a key for a different event is
 * refused instead of silently dropping the second write. Reads always filter by
 * tenant, so a guessed conversation id from another tenant returns nothing.
 */

import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import type { EventEnvelope, EventType } from '../../infrastructure/events';
import { parseEventEnvelope, type EventEnvelopeInput } from '../../infrastructure/events';
import { uuidv7 } from '../../lib/uuid';

export interface EventStoreDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly now?: () => number;
  readonly newId?: () => string;
}

const INFRA_SCHEMA_VERSION = 1;
const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;

export interface StoredEventRow {
  readonly event: EventEnvelope;
  readonly sequence: number;
}

export type AppendEventResult =
  | { readonly ok: true; readonly event: EventEnvelope; readonly sequence: number; readonly created: boolean }
  | { readonly ok: false; readonly issues: readonly string[] };

export interface EventFilter {
  readonly tenantId: string;
  readonly conversationId?: string;
  readonly streamId?: string;
  readonly types?: readonly EventType[];
  readonly turnId?: string;
  readonly runId?: string;
  readonly agentProfileId?: string;
  readonly sinceSequence?: number;
  readonly beforeSequence?: number;
  readonly fromTs?: number;
  readonly toTs?: number;
  readonly direction?: 'asc' | 'desc';
  readonly limit?: number;
}

export interface EventPage {
  readonly events: readonly StoredEventRow[];
  /** Pass as `sinceSequence` (asc) or `beforeSequence` (desc) for the next page. */
  readonly nextCursor: number | null;
  readonly hasMore: boolean;
}

export type EventListener = (event: EventEnvelope, sequence: number) => void;

function json(value: unknown): string {
  return JSON.stringify(value);
}

function parseEnvelope(raw: unknown): EventEnvelope | null {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw) as EventEnvelope;
  } catch {
    return null;
  }
}

function mapRow(row: Record<string, unknown>): StoredEventRow | null {
  const event = parseEnvelope(row.envelope_json);
  if (!event) return null;
  return { event, sequence: Number(row.sequence) };
}

export class ConversationEventStore {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly listeners = new Map<string, Set<EventListener>>();
  private stmtCache = new Map<string, SqliteStatement>();

  constructor(deps: EventStoreDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.migrate();
  }

  private stmt(sql: string): SqliteStatement {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      if (this.stmtCache.size < 128) this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conv_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        stream_id TEXT NOT NULL,
        conversation_id TEXT,
        agent_profile_id TEXT,
        turn_id TEXT,
        run_id TEXT,
        event_type TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        sequence INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        UNIQUE(tenant_id, stream_id, idempotency_key),
        UNIQUE(tenant_id, stream_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS idx_conv_events_stream ON conv_events(tenant_id, stream_id, sequence);
      CREATE INDEX IF NOT EXISTS idx_conv_events_type ON conv_events(tenant_id, event_type, ts);
      CREATE INDEX IF NOT EXISTS idx_conv_events_turn ON conv_events(tenant_id, turn_id, sequence);
      CREATE INDEX IF NOT EXISTS idx_conv_events_run ON conv_events(tenant_id, run_id, sequence);
      CREATE INDEX IF NOT EXISTS idx_conv_events_ts ON conv_events(tenant_id, ts);
    `);
    const row = this.db
      .prepare('SELECT value FROM infra_schema_meta WHERE key = ?')
      .get('schema_version') as { value?: unknown } | undefined;
    if (!row) {
      this.db
        .prepare('INSERT INTO infra_schema_meta (key, value) VALUES (?, ?)')
        .run('schema_version', String(INFRA_SCHEMA_VERSION));
    }
  }

  /**
   * Validate and append one event. A retried call with the same idempotency key
   * returns the stored event (`created: false`) without writing a second row.
   */
  append(raw: EventEnvelopeInput | Record<string, unknown>): AppendEventResult {
    const parsed = parseEventEnvelope(raw, { now: this.now, newId: this.newId });
    if (!parsed.ok) return { ok: false, issues: parsed.issues };
    const event = parsed.event;

    const outcome = this.tx((): AppendEventResult => {
      const payloadHash = this.payloadHash(event);
      const existing = this.stmt(
        'SELECT envelope_json, sequence, payload_hash FROM conv_events WHERE tenant_id = ? AND stream_id = ? AND idempotency_key = ?',
      ).get(event.scope.tenantId, event.streamId, event.idempotencyKey) as
        | { envelope_json: string; sequence: number; payload_hash: string }
        | undefined;
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          return {
            ok: false as const,
            issues: [`idempotency key "${event.idempotencyKey}" was already used for a different event`],
          };
        }
        const storedEvent = parseEnvelope(existing.envelope_json) ?? event;
        return { ok: true as const, event: storedEvent, sequence: Number(existing.sequence), created: false };
      }

      const last = this.stmt(
        'SELECT COALESCE(MAX(sequence), 0) AS n FROM conv_events WHERE tenant_id = ? AND stream_id = ?',
      ).get(event.scope.tenantId, event.streamId) as { n: number };
      const sequence = Number(last.n) + 1;
      const stored: EventEnvelope = { ...event, sequence };
      this.stmt(
        `INSERT INTO conv_events
          (event_id, tenant_id, stream_id, conversation_id, agent_profile_id, turn_id, run_id,
           event_type, schema_version, ts, sequence, idempotency_key, payload_hash, envelope_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        stored.id,
        stored.scope.tenantId,
        stored.streamId,
        stored.scope.conversationId ?? null,
        stored.scope.agentProfileId ?? null,
        stored.scope.turnId ?? null,
        stored.scope.runId ?? null,
        stored.type,
        stored.schemaVersion,
        stored.ts,
        sequence,
        stored.idempotencyKey,
        payloadHash,
        json(stored),
      );
      return { ok: true as const, event: stored, sequence, created: true };
    });

    if (outcome.ok && outcome.created) this.notify(outcome.event, outcome.sequence);
    return outcome;
  }

  private payloadHash(event: EventEnvelope): string {
    // Stable for key order differences while still distinguishing real changes.
    const canonical = JSON.stringify({
      type: event.type,
      scope: event.scope,
      payload: event.payload,
      artifactRefs: event.artifactRefs,
    });
    let hash = 2166136261;
    for (let index = 0; index < canonical.length; index += 1) {
      hash ^= canonical.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  private notify(event: EventEnvelope, sequence: number): void {
    const listeners = this.listeners.get(`${event.scope.tenantId}:${event.streamId}`);
    if (!listeners || listeners.size === 0) return;
    // Delivery is a post-commit hint; the durable table is the source of truth.
    queueMicrotask(() => {
      if (event.sequence === undefined) return;
      for (const listener of listeners) {
        try {
          listener(event, sequence);
        } catch {
          // A live subscriber must never break the writer it observes.
        }
      }
    });
  }

  /** Subscribe to new events on one tenant stream. Returns the unsubscribe function. */
  subscribe(tenantId: string, streamId: string, listener: EventListener): () => void {
    const key = `${tenantId}:${streamId}`;
    const set = this.listeners.get(key) ?? new Set<EventListener>();
    set.add(listener);
    this.listeners.set(key, set);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  get(tenantId: string, eventId: string): StoredEventRow | null {
    const row = this.stmt('SELECT * FROM conv_events WHERE event_id = ? AND tenant_id = ?').get(eventId, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapRow(row) : null;
  }

  list(filter: EventFilter): EventPage {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [filter.tenantId];
    if (filter.conversationId) {
      conditions.push('conversation_id = ?');
      params.push(filter.conversationId);
    }
    if (filter.streamId) {
      conditions.push('stream_id = ?');
      params.push(filter.streamId);
    }
    if (filter.types && filter.types.length > 0) {
      conditions.push(`event_type IN (${filter.types.map(() => '?').join(', ')})`);
      params.push(...filter.types);
    }
    if (filter.turnId) {
      conditions.push('turn_id = ?');
      params.push(filter.turnId);
    }
    if (filter.runId) {
      conditions.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.agentProfileId) {
      conditions.push('agent_profile_id = ?');
      params.push(filter.agentProfileId);
    }
    if (filter.fromTs !== undefined) {
      conditions.push('ts >= ?');
      params.push(filter.fromTs);
    }
    if (filter.toTs !== undefined) {
      conditions.push('ts <= ?');
      params.push(filter.toTs);
    }
    const direction = filter.direction === 'desc' ? 'DESC' : 'ASC';
    const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(filter.limit ?? DEFAULT_PAGE_SIZE)));
    if (filter.sinceSequence !== undefined) {
      conditions.push('sequence > ?');
      params.push(filter.sinceSequence);
    }
    if (filter.beforeSequence !== undefined) {
      conditions.push('sequence < ?');
      params.push(filter.beforeSequence);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM conv_events WHERE ${conditions.join(' AND ')} ORDER BY sequence ${direction} LIMIT ${limit + 1}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const events = pageRows
      .map((row) => mapRow(row))
      .filter((entry): entry is StoredEventRow => entry !== null);
    const last = events[events.length - 1];
    return {
      events,
      nextCursor: hasMore && last ? last.sequence : null,
      hasMore,
    };
  }

  /** Bounded export of a stream, in ascending order, for backup or lineage. */
  exportStream(tenantId: string, streamId: string, sinceSequence = 0, limit = 2_000): StoredEventRow[] {
    const bounded = Math.max(1, Math.min(10_000, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM conv_events WHERE tenant_id = ? AND stream_id = ? AND sequence > ?
         ORDER BY sequence ASC LIMIT ${bounded}`,
      )
      .all(tenantId, streamId, sinceSequence) as Array<Record<string, unknown>>;
    return rows.map((row) => mapRow(row)).filter((entry): entry is StoredEventRow => entry !== null);
  }

  latestSequence(tenantId: string, streamId: string): number {
    const row = this.stmt(
      'SELECT COALESCE(MAX(sequence), 0) AS n FROM conv_events WHERE tenant_id = ? AND stream_id = ?',
    ).get(tenantId, streamId) as { n: number };
    return Number(row.n);
  }

  countByType(tenantId: string, options: { conversationId?: string; sinceTs?: number } = {}): Record<string, number> {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (options.conversationId) {
      conditions.push('conversation_id = ?');
      params.push(options.conversationId);
    }
    if (options.sinceTs !== undefined) {
      conditions.push('ts >= ?');
      params.push(options.sinceTs);
    }
    const rows = this.db
      .prepare(`SELECT event_type, COUNT(*) AS n FROM conv_events WHERE ${conditions.join(' AND ')} GROUP BY event_type`)
      .all(...params) as Array<{ event_type: string; n: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) counts[String(row.event_type)] = Number(row.n);
    return counts;
  }
}

export type { EventEnvelopeInput };
