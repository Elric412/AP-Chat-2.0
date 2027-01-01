/**
 * SQLite-backed Intelligence OS store.
 *
 * Mission orchestration that must be transactionally coordinated with kernel
 * execution lives in the execution kernel's own database, through
 * `ExecutionStore.durableHandle()`. There is no second connection and no second
 * authority for mission state.
 *
 * This adapter implements the domain `IntelligenceStore` port and adds the
 * orchestration tables the domain port cannot express: mission origin and
 * idempotency, dispatch intents, the durable outbox, scheduler leases with
 * fencing, and APNI run correlations.
 *
 * Migration is additive and idempotent. Legacy records imported from the JSON
 * snapshot are never deleted here; that is an operator decision taken only
 * after this store has been validated.
 */

import type { Mission, MissionRunLink, OsEvent, StoreSnapshot, StoredRecord } from '../../intelligence-os/types';
import { STORE_SCHEMA_VERSION } from '../../intelligence-os/types';
import {
  MAX_STORE_EVENTS,
  STORE_COLLECTIONS,
  type CollectionName,
  type IntelligenceStore,
  type StoreSchema,
} from '../../intelligence-os/store';
import { serializeRecord } from '../../intelligence-os/json';
import type { SqliteAccess } from '../../execution/sqlite';

export const INTEL_SCHEMA_VERSION = 1;

export type MissionOrigin = 'manual' | 'automatic';

export interface MissionMeta {
  readonly missionId: string;
  readonly tenantId: string;
  readonly ownerId: string;
  readonly status: string;
  readonly origin: MissionOrigin;
  readonly conversationId: string | null;
  readonly messageId: string | null;
  readonly fingerprint: string | null;
  readonly planVersion: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MissionOriginInput {
  readonly origin: MissionOrigin;
  readonly conversationId?: string | null;
  readonly messageId?: string | null;
  readonly fingerprint?: string | null;
}

export type DispatchIntentState = 'pending' | 'linked' | 'failed' | 'reconciliation';

export const VALID_DISPATCH_INTENT_TRANSITIONS: Readonly<Record<DispatchIntentState, readonly DispatchIntentState[]>> = {
  pending: ['linked', 'failed', 'reconciliation'],
  reconciliation: ['linked', 'failed'],
  linked: [],
  failed: ['pending', 'reconciliation'],
};

export function canTransitionDispatchIntent(from: DispatchIntentState, to: DispatchIntentState): boolean {
  if (from === to) return true;
  return VALID_DISPATCH_INTENT_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface DispatchIntent {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly missionId: string;
  readonly tenantId: string;
  readonly objectiveId: string;
  readonly attempt: number;
  readonly runId: string;
  readonly state: DispatchIntentState;
  readonly detail: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ApniRunCorrelation {
  readonly runId: string;
  readonly missionId: string;
  readonly objectiveId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly policyId: string;
  readonly startedAt: number;
  readonly promptDigest: string;
  readonly availableTools: readonly string[];
  readonly recordedAt: number | null;
}

export interface OutboxItem {
  readonly id: number;
  readonly kind: string;
  readonly payload: Record<string, string | number | boolean | null>;
  readonly attempts: number;
}

export interface SchedulerLease {
  readonly owner: string;
  readonly fence: number;
  readonly expiresAt: number;
}

export interface MigrationReport {
  readonly importedMissions: number;
  readonly importedRecords: number;
  readonly importedEvents: number;
  readonly skipped: boolean;
  readonly detail: string;
}

const META_VERSION = 'schema_version';
const META_MIGRATED_AT = 'legacy_migrated_at';
const META_MIGRATION_DIGEST = 'legacy_migration_digest';
const EVENTS_COLLECTION = '__events__';

function nowMs(): number {
  return Date.now();
}

function fromJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export class SqliteIntelligenceStore implements IntelligenceStore {
  private seq: number;

  constructor(private readonly access: SqliteAccess) {
    this.migrate();
    const row = this.access.db.prepare('SELECT MAX(seq) AS max FROM intel_events').get() as { max: number | null } | undefined;
    this.seq = Number(row?.max ?? 0);
  }

  // ── Schema ───────────────────────────────────────────────────────────

  private migrate(): void {
    this.access.tx(() => {
      this.access.db.exec(`
        CREATE TABLE IF NOT EXISTS intel_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS intel_records (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          tenant_id TEXT NOT NULL DEFAULT '',
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (collection, id)
        );
        CREATE INDEX IF NOT EXISTS idx_intel_records_tenant ON intel_records(collection, tenant_id);
        CREATE TABLE IF NOT EXISTS intel_events (
          seq INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          mission_id TEXT,
          correlation_id TEXT,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS intel_mission_meta (
          mission_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          status TEXT NOT NULL,
          origin TEXT NOT NULL,
          conversation_id TEXT,
          message_id TEXT,
          fingerprint TEXT,
          plan_version INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_intel_mission_tenant ON intel_mission_meta(tenant_id, updated_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_intel_mission_fingerprint
          ON intel_mission_meta(tenant_id, fingerprint) WHERE fingerprint IS NOT NULL;
        CREATE TABLE IF NOT EXISTS intel_dispatch_intents (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          mission_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          objective_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          run_id TEXT NOT NULL,
          state TEXT NOT NULL,
          detail TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_intel_dispatch_state ON intel_dispatch_intents(state, updated_at);
        CREATE INDEX IF NOT EXISTS idx_intel_dispatch_mission ON intel_dispatch_intents(mission_id, objective_id);
        CREATE TABLE IF NOT EXISTS intel_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          available_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          claimed_by TEXT,
          claimed_at INTEGER,
          lease_expires_at INTEGER,
          done_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_intel_outbox_pending ON intel_outbox(done_at, available_at);
        CREATE TABLE IF NOT EXISTS intel_leases (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          fence INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS intel_apni_correlations (
          run_id TEXT PRIMARY KEY,
          mission_id TEXT NOT NULL,
          objective_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          policy_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          prompt_digest TEXT NOT NULL,
          available_tools_json TEXT NOT NULL,
          recorded_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_intel_apni_pending ON intel_apni_correlations(recorded_at);
      `);
      const current = Number(
        (this.access.db.prepare('SELECT value FROM intel_meta WHERE key = ?').get(META_VERSION) as { value?: string } | undefined)?.value ?? 0,
      );
      if (current < INTEL_SCHEMA_VERSION) {
        this.access.db
          .prepare('INSERT INTO intel_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run(META_VERSION, String(INTEL_SCHEMA_VERSION));
      }
    });
  }

  public schemaVersion(): number {
    const row = this.access.db.prepare('SELECT value FROM intel_meta WHERE key = ?').get(META_VERSION) as { value?: string } | undefined;
    return Number(row?.value ?? 0);
  }

  /** Shared transaction boundary with kernel execution. */
  public transaction<T>(fn: () => T): T {
    return this.access.tx(fn);
  }

  // ── IntelligenceStore port ───────────────────────────────────────────

  get<K extends CollectionName>(collection: K, id: string): StoreSchema[K] | null {
    const row = this.access.db
      .prepare('SELECT value_json FROM intel_records WHERE collection = ? AND id = ?')
      .get(collection, id) as { value_json?: string } | undefined;
    return row ? fromJson<StoreSchema[K] | null>(row.value_json, null) : null;
  }

  list<K extends CollectionName>(collection: K): StoreSchema[K][] {
    const rows = this.access.db
      .prepare('SELECT value_json FROM intel_records WHERE collection = ? ORDER BY rowid')
      .all(collection) as Array<{ value_json: string }>;
    return rows.map((row) => fromJson<StoreSchema[K]>(row.value_json, null as never)).filter((value) => value !== null);
  }

  entries<K extends CollectionName>(collection: K): Array<[string, StoreSchema[K]]> {
    const rows = this.access.db
      .prepare('SELECT id, value_json FROM intel_records WHERE collection = ? ORDER BY rowid')
      .all(collection) as Array<{ id: string; value_json: string }>;
    return rows.map((row) => [row.id, fromJson<StoreSchema[K]>(row.value_json, null as never)]);
  }

  put<K extends CollectionName>(collection: K, id: string, value: StoreSchema[K]): void {
    if (collection === 'missions') {
      const mission = value as unknown as Mission;
      this.putMissionRecord(mission);
      return;
    }
    const tenantId = this.tenantOf(value);
    this.access.db
      .prepare(
        `INSERT INTO intel_records (collection, id, tenant_id, value_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(collection, id) DO UPDATE SET tenant_id = excluded.tenant_id, value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(collection, id, tenantId, JSON.stringify(value), nowMs());
  }

  remove<K extends CollectionName>(collection: K, id: string): void {
    this.access.db.prepare('DELETE FROM intel_records WHERE collection = ? AND id = ?').run(collection, id);
    if (collection === 'missions') {
      this.access.db.prepare('DELETE FROM intel_mission_meta WHERE mission_id = ?').run(id);
    }
  }

  journal(event: Omit<OsEvent, 'seq'>): OsEvent {
    this.seq += 1;
    const record: OsEvent = { ...event, seq: this.seq };
    this.access.db
      .prepare(
        `INSERT INTO intel_events (seq, at, kind, mission_id, correlation_id, summary, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(record.seq, record.at, record.kind, record.missionId, record.correlationId, record.summary, JSON.stringify(record.payload));
    this.pruneEvents();
    return record;
  }

  events(limit = 100): OsEvent[] {
    const rows = this.access.db
      .prepare('SELECT seq, at, kind, mission_id, correlation_id, summary, payload_json FROM intel_events ORDER BY seq DESC LIMIT ?')
      .all(Math.max(1, Math.min(MAX_STORE_EVENTS, limit))) as Array<Record<string, unknown>>;
    return rows
      .reverse()
      .map((row) => ({
        seq: Number(row.seq),
        at: Number(row.at),
        kind: String(row.kind) as OsEvent['kind'],
        missionId: row.mission_id === null ? null : String(row.mission_id),
        correlationId: row.correlation_id === null ? null : String(row.correlation_id),
        summary: String(row.summary),
        payload: fromJson<OsEvent['payload']>(String(row.payload_json), {}),
      }));
  }

  snapshot(): StoreSnapshot {
    const collections: Record<string, StoredRecord[]> = {};
    for (const collection of STORE_COLLECTIONS) {
      collections[collection] = this.entries(collection).map(([id, value]) => ({ id, value: serializeRecord(value as object) }));
    }
    return {
      schemaVersion: STORE_SCHEMA_VERSION,
      savedAt: nowMs(),
      collections,
      events: this.events(MAX_STORE_EVENTS),
    };
  }

  restore(snapshot: StoreSnapshot): void {
    if (snapshot.schemaVersion !== STORE_SCHEMA_VERSION) {
      throw new Error(`unsupported store schema ${snapshot.schemaVersion}`);
    }
    this.transaction(() => {
      for (const collection of STORE_COLLECTIONS) {
        this.access.db.prepare('DELETE FROM intel_records WHERE collection = ?').run(collection);
        if (collection === 'missions') this.access.db.prepare('DELETE FROM intel_mission_meta').run();
      }
      for (const collection of STORE_COLLECTIONS) {
        for (const record of snapshot.collections[collection] ?? []) {
          this.put(collection, record.id, record.value as unknown as StoreSchema[typeof collection]);
        }
      }
      this.access.db.prepare('DELETE FROM intel_events').run();
      this.seq = 0;
      for (const event of snapshot.events) {
        this.access.db
          .prepare(
            `INSERT INTO intel_events (seq, at, kind, mission_id, correlation_id, summary, payload_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(event.seq, event.at, event.kind, event.missionId, event.correlationId, event.summary, JSON.stringify(event.payload));
        this.seq = Math.max(this.seq, event.seq);
      }
    });
  }

  size(): number {
    const row = this.access.db.prepare('SELECT COUNT(*) AS count FROM intel_records').get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  private pruneEvents(): void {
    const row = this.access.db.prepare('SELECT COUNT(*) AS count FROM intel_events').get() as { count: number } | undefined;
    const count = Number(row?.count ?? 0);
    if (count <= MAX_STORE_EVENTS) return;
    this.access.db
      .prepare('DELETE FROM intel_events WHERE seq IN (SELECT seq FROM intel_events ORDER BY seq ASC LIMIT ?)')
      .run(count - MAX_STORE_EVENTS);
  }

  private tenantOf(value: unknown): string {
    if (value && typeof value === 'object') {
      const tenant = (value as { tenantId?: unknown }).tenantId;
      if (typeof tenant === 'string') return tenant;
    }
    return '';
  }

  // ── Mission records, origin and idempotency ──────────────────────────

  private putMissionRecord(mission: Mission, origin?: MissionOriginInput): void {
    const existing = this.getMissionMeta(mission.id);
    const meta: MissionMeta = {
      missionId: mission.id,
      tenantId: mission.tenantId,
      ownerId: mission.ownerId,
      status: mission.status,
      origin: origin?.origin ?? existing?.origin ?? 'manual',
      conversationId: origin?.conversationId ?? existing?.conversationId ?? null,
      messageId: origin?.messageId ?? existing?.messageId ?? null,
      fingerprint: origin?.fingerprint ?? existing?.fingerprint ?? null,
      planVersion: mission.planVersion,
      createdAt: existing?.createdAt ?? mission.createdAt,
      updatedAt: mission.updatedAt,
    };
    this.access.db
      .prepare(
        `INSERT INTO intel_records (collection, id, tenant_id, value_json, updated_at)
         VALUES ('missions', ?, ?, ?, ?)
         ON CONFLICT(collection, id) DO UPDATE SET tenant_id = excluded.tenant_id, value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(mission.id, mission.tenantId, JSON.stringify(mission), nowMs());
    this.access.db
      .prepare(
        `INSERT INTO intel_mission_meta (mission_id, tenant_id, owner_id, status, origin, conversation_id, message_id, fingerprint, plan_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mission_id) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           owner_id = excluded.owner_id,
           status = excluded.status,
           origin = excluded.origin,
           conversation_id = excluded.conversation_id,
           message_id = excluded.message_id,
           fingerprint = excluded.fingerprint,
           plan_version = excluded.plan_version,
           updated_at = excluded.updated_at`,
      )
      .run(
        meta.missionId,
        meta.tenantId,
        meta.ownerId,
        meta.status,
        meta.origin,
        meta.conversationId,
        meta.messageId,
        meta.fingerprint,
        meta.planVersion,
        meta.createdAt,
        meta.updatedAt,
      );
  }

  /**
   * Persist a mission together with its origin, atomically. Throws on a
   * duplicate (tenant, fingerprint): the same intent never creates two
   * missions, even under a replayed request.
   */
  public putMission(mission: Mission, origin?: MissionOriginInput): void {
    this.transaction(() => this.putMissionRecord(mission, origin));
  }

  /** Attach origin metadata without rewriting the mission record. */
  public attachMissionOrigin(missionId: string, origin: MissionOriginInput): MissionMeta | null {
    const existing = this.getMissionMeta(missionId);
    if (!existing) return null;
    const next: MissionMeta = {
      ...existing,
      origin: origin.origin,
      conversationId: origin.conversationId ?? existing.conversationId,
      messageId: origin.messageId ?? existing.messageId,
      fingerprint: origin.fingerprint ?? existing.fingerprint,
    };
    return this.transaction(() => {
      this.access.db
        .prepare(
          'UPDATE intel_mission_meta SET origin = ?, conversation_id = ?, message_id = ?, fingerprint = ? WHERE mission_id = ?',
        )
        .run(next.origin, next.conversationId, next.messageId, next.fingerprint, missionId);
      return next;
    });
  }

  public getMissionMeta(missionId: string): MissionMeta | null {
    const row = this.access.db.prepare('SELECT * FROM intel_mission_meta WHERE mission_id = ?').get(missionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMeta(row) : null;
  }

  public listMissionMeta(tenantId: string): MissionMeta[] {
    const rows = this.access.db
      .prepare('SELECT * FROM intel_mission_meta WHERE tenant_id = ? ORDER BY updated_at DESC')
      .all(tenantId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapMeta(row));
  }

  /** A replay of the same intent returns the mission already created for it. */
  public findMissionByFingerprint(tenantId: string, fingerprint: string): Mission | null {
    const row = this.access.db
      .prepare('SELECT mission_id FROM intel_mission_meta WHERE tenant_id = ? AND fingerprint = ?')
      .get(tenantId, fingerprint) as { mission_id?: string } | undefined;
    return row?.mission_id ? this.get('missions', row.mission_id) : null;
  }

  /** The newest automatic mission for a conversation, used to continue it. */
  public latestMissionForConversation(tenantId: string, conversationId: string): Mission | null {
    const row = this.access.db
      .prepare(
        `SELECT mission_id FROM intel_mission_meta
         WHERE tenant_id = ? AND conversation_id = ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(tenantId, conversationId) as { mission_id?: string } | undefined;
    return row?.mission_id ? this.get('missions', row.mission_id) : null;
  }

  private mapMeta(row: Record<string, unknown>): MissionMeta {
    return {
      missionId: String(row.mission_id),
      tenantId: String(row.tenant_id),
      ownerId: String(row.owner_id),
      status: String(row.status),
      origin: row.origin === 'automatic' ? 'automatic' : 'manual',
      conversationId: row.conversation_id === null ? null : String(row.conversation_id),
      messageId: row.message_id === null ? null : String(row.message_id),
      fingerprint: row.fingerprint === null ? null : String(row.fingerprint),
      planVersion: Number(row.plan_version),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ── Dispatch intents ─────────────────────────────────────────────────

  public getDispatchIntent(id: string): DispatchIntent | null {
    const row = this.access.db.prepare('SELECT * FROM intel_dispatch_intents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapIntent(row) : null;
  }

  public findDispatchIntentByKey(idempotencyKey: string): DispatchIntent | null {
    const row = this.access.db
      .prepare('SELECT * FROM intel_dispatch_intents WHERE idempotency_key = ?')
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? this.mapIntent(row) : null;
  }

  public listDispatchIntents(filter: { missionId?: string; state?: DispatchIntentState; limit?: number } = {}): DispatchIntent[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.missionId) {
      conditions.push('mission_id = ?');
      params.push(filter.missionId);
    }
    if (filter.state) {
      conditions.push('state = ?');
      params.push(filter.state);
    }
    const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
    const rows = this.access.db
      .prepare(
        `SELECT * FROM intel_dispatch_intents ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY created_at ASC LIMIT ${limit}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapIntent(row));
  }

  /** Insert once per idempotency key. Returns the durable row either way. */
  public insertDispatchIntent(intent: DispatchIntent): { readonly intent: DispatchIntent; readonly created: boolean } {
    const result = this.access.db
      .prepare(
        `INSERT OR IGNORE INTO intel_dispatch_intents
          (id, idempotency_key, mission_id, tenant_id, objective_id, attempt, run_id, state, detail, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        intent.id,
        intent.idempotencyKey,
        intent.missionId,
        intent.tenantId,
        intent.objectiveId,
        intent.attempt,
        intent.runId,
        intent.state,
        intent.detail,
        intent.createdAt,
        intent.updatedAt,
      );
    return { intent: this.getDispatchIntent(intent.id) ?? intent, created: Number(result.changes) > 0 };
  }

  public updateDispatchIntent(id: string, patch: { state: DispatchIntentState; detail?: string | null; runId?: string }): DispatchIntent | null {
    const current = this.getDispatchIntent(id);
    if (!current) return null;
    if (!canTransitionDispatchIntent(current.state, patch.state)) return current;
    this.access.db
      .prepare('UPDATE intel_dispatch_intents SET state = ?, detail = COALESCE(?, detail), run_id = COALESCE(?, run_id), updated_at = ? WHERE id = ?')
      .run(patch.state, patch.detail ?? null, patch.runId ?? null, nowMs(), id);
    return this.getDispatchIntent(id);
  }

  private mapIntent(row: Record<string, unknown>): DispatchIntent {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      missionId: String(row.mission_id),
      tenantId: String(row.tenant_id),
      objectiveId: String(row.objective_id),
      attempt: Number(row.attempt),
      runId: String(row.run_id),
      state: String(row.state) as DispatchIntentState,
      detail: row.detail === null ? null : String(row.detail),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ── Durable outbox ───────────────────────────────────────────────────

  public enqueueOutbox(kind: string, payload: Record<string, string | number | boolean | null>, availableAt = 0): void {
    this.access.db
      .prepare('INSERT INTO intel_outbox (kind, payload_json, available_at) VALUES (?, ?, ?)')
      .run(kind, JSON.stringify(payload), availableAt);
  }

  public claimOutbox(owner: string, limit = 25, leaseMs = 60_000): OutboxItem[] {
    const now = nowMs();
    return this.transaction(() => {
      const due = this.access.db
        .prepare(
          `SELECT id FROM intel_outbox
           WHERE done_at IS NULL AND available_at <= ?
             AND (claimed_by IS NULL OR lease_expires_at IS NULL OR lease_expires_at < ?)
           ORDER BY id ASC LIMIT ?`,
        )
        .all(now, now, Math.max(1, Math.min(200, limit))) as Array<{ id: number }>;
      const claimed: OutboxItem[] = [];
      for (const row of due) {
        const updated = this.access.db
          .prepare(
            `UPDATE intel_outbox SET claimed_by = ?, claimed_at = ?, lease_expires_at = ?, attempts = attempts + 1
             WHERE id = ? AND done_at IS NULL AND (claimed_by IS NULL OR lease_expires_at IS NULL OR lease_expires_at < ?)`,
          )
          .run(owner, now, now + leaseMs, row.id, now);
        if (Number(updated.changes) === 0) continue;
        const item = this.access.db
          .prepare('SELECT id, kind, payload_json, attempts FROM intel_outbox WHERE id = ?')
          .get(row.id) as Record<string, unknown> | undefined;
        if (!item) continue;
        claimed.push({
          id: Number(item.id),
          kind: String(item.kind),
          payload: fromJson<OutboxItem['payload']>(String(item.payload_json), {}),
          attempts: Number(item.attempts),
        });
      }
      return claimed;
    });
  }

  public completeOutbox(id: number): void {
    this.access.db.prepare('UPDATE intel_outbox SET done_at = ? WHERE id = ?').run(nowMs(), id);
  }

  public releaseOutbox(id: number, retryAt: number): void {
    this.access.db
      .prepare('UPDATE intel_outbox SET claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL, available_at = ? WHERE id = ?')
      .run(retryAt, id);
  }

  public outboxDepth(): { readonly pending: number; readonly oldestAgeMs: number | null } {
    const now = nowMs();
    const row = this.access.db
      .prepare('SELECT COUNT(*) AS count, MIN(available_at) AS oldest FROM intel_outbox WHERE done_at IS NULL')
      .get() as { count: number; oldest: number | null } | undefined;
    return {
      pending: Number(row?.count ?? 0),
      oldestAgeMs: row?.oldest === null || row?.oldest === undefined ? null : Math.max(0, now - Number(row.oldest)),
    };
  }

  // ── Scheduler lease and fencing ──────────────────────────────────────

  public claimLease(id: string, owner: string, ttlMs: number): SchedulerLease | null {
    const now = nowMs();
    return this.transaction(() => {
      const row = this.access.db.prepare('SELECT owner, expires_at, fence FROM intel_leases WHERE id = ?').get(id) as
        | { owner: string; expires_at: number; fence: number }
        | undefined;
      if (row && row.owner !== owner && Number(row.expires_at) > now) return null;
      const fence = row && row.owner === owner ? Number(row.fence) : Number(row?.fence ?? 0) + 1;
      const expiresAt = now + ttlMs;
      this.access.db
        .prepare(
          `INSERT INTO intel_leases (id, owner, expires_at, fence) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at, fence = excluded.fence`,
        )
        .run(id, owner, expiresAt, fence);
      return { owner, fence, expiresAt };
    });
  }

  public renewLease(id: string, owner: string, fence: number, ttlMs: number): boolean {
    const result = this.access.db
      .prepare('UPDATE intel_leases SET expires_at = ? WHERE id = ? AND owner = ? AND fence = ?')
      .run(nowMs() + ttlMs, id, owner, fence);
    return Number(result.changes) > 0;
  }

  /**
   * Release keeps the row with an expired timestamp so the last owner and
   * fence stay observable; the next claim increments the fence.
   */
  public releaseLease(id: string, owner: string, fence: number): void {
    this.access.db.prepare('UPDATE intel_leases SET expires_at = 0 WHERE id = ? AND owner = ? AND fence = ?').run(id, owner, fence);
  }

  public leaseHolder(id: string): SchedulerLease | null {
    const row = this.access.db.prepare('SELECT owner, expires_at, fence FROM intel_leases WHERE id = ?').get(id) as
      | { owner: string; expires_at: number; fence: number }
      | undefined;
    return row ? { owner: String(row.owner), fence: Number(row.fence), expiresAt: Number(row.expires_at) } : null;
  }

  // ── APNI run correlations ────────────────────────────────────────────

  public putApniCorrelation(correlation: ApniRunCorrelation): void {
    this.transaction(() => {
      this.access.db
        .prepare(
          `INSERT INTO intel_apni_correlations
            (run_id, mission_id, objective_id, tenant_id, user_id, policy_id, started_at, prompt_digest, available_tools_json, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             policy_id = excluded.policy_id,
             available_tools_json = excluded.available_tools_json`,
        )
        .run(
          correlation.runId,
          correlation.missionId,
          correlation.objectiveId,
          correlation.tenantId,
          correlation.userId,
          correlation.policyId,
          correlation.startedAt,
          correlation.promptDigest,
          JSON.stringify(correlation.availableTools),
          correlation.recordedAt,
        );
    });
  }

  public listApniCorrelations(filter: { tenantId?: string; pendingOnly?: boolean; limit?: number } = {}): ApniRunCorrelation[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.tenantId) {
      conditions.push('tenant_id = ?');
      params.push(filter.tenantId);
    }
    if (filter.pendingOnly) conditions.push('recorded_at IS NULL');
    const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
    const rows = this.access.db
      .prepare(
        `SELECT * FROM intel_apni_correlations ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY started_at ASC LIMIT ${limit}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      runId: String(row.run_id),
      missionId: String(row.mission_id),
      objectiveId: String(row.objective_id),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      policyId: String(row.policy_id),
      startedAt: Number(row.started_at),
      promptDigest: String(row.prompt_digest),
      availableTools: fromJson<string[]>(String(row.available_tools_json), []),
      recordedAt: row.recorded_at === null ? null : Number(row.recorded_at),
    }));
  }

  public markApniCorrelationRecorded(runId: string, at: number): void {
    this.access.db.prepare('UPDATE intel_apni_correlations SET recorded_at = ? WHERE run_id = ? AND recorded_at IS NULL').run(at, runId);
  }

  public pendingApniCorrelations(): number {
    const row = this.access.db.prepare('SELECT COUNT(*) AS count FROM intel_apni_correlations WHERE recorded_at IS NULL').get() as
      | { count: number }
      | undefined;
    return Number(row?.count ?? 0);
  }

  // ── Run link projection ──────────────────────────────────────────────

  public listRunLinks(missionId: string): MissionRunLink[] {
    return this.list('runs').filter((link) => link.missionId === missionId);
  }

  public putRunLink(link: MissionRunLink): void {
    this.put('runs', `${link.missionId}:${link.objectiveId}:${link.runId}`, link);
  }

  // ── Migration from the legacy JSON snapshot ──────────────────────────

  /**
   * Import legacy Intelligence OS records into SQLite. Idempotent: existing
   * records win, nothing is deleted, and the source snapshot stays intact.
   */
  public importLegacy(snapshot: StoreSnapshot, digest: string): MigrationReport {
    return this.transaction(() => {
      const previousDigest = (
        this.access.db.prepare('SELECT value FROM intel_meta WHERE key = ?').get(META_MIGRATION_DIGEST) as { value?: string } | undefined
      )?.value;
      let importedRecords = 0;
      let importedMissions = 0;
      let importedEvents = 0;
      let skipped = false;
      let detail = 'imported';
      if (previousDigest === digest) {
        skipped = true;
        detail = 'same legacy snapshot already imported';
      } else {
        for (const collection of STORE_COLLECTIONS) {
          for (const record of snapshot.collections[collection] ?? []) {
            const existing = this.access.db
              .prepare('SELECT 1 AS present FROM intel_records WHERE collection = ? AND id = ?')
              .get(collection, record.id) as { present?: number } | undefined;
            if (existing) continue;
            const tenantId = this.tenantOf(record.value);
            this.access.db
              .prepare('INSERT INTO intel_records (collection, id, tenant_id, value_json, updated_at) VALUES (?, ?, ?, ?, ?)')
              .run(collection, record.id, tenantId, JSON.stringify(record.value), nowMs());
            importedRecords += 1;
            if (collection === 'missions') {
              const mission = record.value as unknown as Mission;
              this.putMissionRecord(mission, { origin: 'manual' });
              importedMissions += 1;
            }
          }
        }
        const maxRow = this.access.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max FROM intel_events').get() as { max: number };
        let nextSeq = Number(maxRow.max);
        for (const event of snapshot.events) {
          const existing = this.access.db.prepare('SELECT 1 AS present FROM intel_events WHERE seq = ?').get(event.seq) as
            | { present?: number }
            | undefined;
          if (existing) continue;
          nextSeq += 1;
          this.access.db
            .prepare(
              `INSERT INTO intel_events (seq, at, kind, mission_id, correlation_id, summary, payload_json)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(nextSeq, event.at, event.kind, event.missionId, event.correlationId, event.summary, JSON.stringify(event.payload));
          importedEvents += 1;
        }
        this.seq = nextSeq;
        this.access.db
          .prepare('INSERT INTO intel_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run(META_MIGRATION_DIGEST, digest);
        this.access.db
          .prepare('INSERT INTO intel_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run(META_MIGRATED_AT, String(nowMs()));
      }
      return {
        importedMissions,
        importedRecords,
        importedEvents,
        skipped,
        detail,
      };
    });
  }

  public migrationState(): { readonly schemaVersion: number; readonly migratedAt: number | null; readonly digest: string | null } {
    const migratedAt = this.access.db.prepare('SELECT value FROM intel_meta WHERE key = ?').get(META_MIGRATED_AT) as
      | { value?: string }
      | undefined;
    const digest = this.access.db.prepare('SELECT value FROM intel_meta WHERE key = ?').get(META_MIGRATION_DIGEST) as
      | { value?: string }
      | undefined;
    return {
      schemaVersion: this.schemaVersion(),
      migratedAt: migratedAt?.value ? Number(migratedAt.value) : null,
      digest: digest?.value ?? null,
    };
  }

  /** Operational metrics from the authoritative tables, not estimates. */
  public orchestrationMetrics(): {
    readonly missions: number;
    readonly pendingDispatchIntents: number;
    readonly linkedDispatchIntents: number;
    readonly failedDispatchIntents: number;
    readonly pendingApni: number;
    readonly outboxPending: number;
    readonly outboxOldestAgeMs: number | null;
  } {
    const count = (sql: string): number => Number((this.access.db.prepare(sql).get() as { count?: number } | undefined)?.count ?? 0);
    const outbox = this.outboxDepth();
    return {
      missions: count('SELECT COUNT(*) AS count FROM intel_mission_meta'),
      pendingDispatchIntents: count("SELECT COUNT(*) AS count FROM intel_dispatch_intents WHERE state = 'pending'"),
      linkedDispatchIntents: count("SELECT COUNT(*) AS count FROM intel_dispatch_intents WHERE state = 'linked'"),
      failedDispatchIntents: count("SELECT COUNT(*) AS count FROM intel_dispatch_intents WHERE state = 'failed'"),
      pendingApni: this.pendingApniCorrelations(),
      outboxPending: outbox.pending,
      outboxOldestAgeMs: outbox.oldestAgeMs,
    };
  }
}

export const EVENTS_RECORD_COLLECTION = EVENTS_COLLECTION;
