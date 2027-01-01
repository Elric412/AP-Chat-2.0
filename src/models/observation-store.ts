/**
 * Durable storage for model observations, capability evidence and route
 * decisions.
 *
 * Same database as the execution kernel and background jobs (`docs/adr/0003`),
 * adjacent tables, one writer.
 *
 * Privacy rules enforced here, not in a caller:
 * - every row carries `user_id`, and every read takes one — there is no
 *   "all users" query in this module;
 * - no prompts, completions, conversation ids or credentials have a column;
 * - telemetry can be switched off per user, and the switch is checked at write
 *   time so a disabled user keeps leaking nothing even if instrumentation runs;
 * - `invocation_id` is unique, so a retried recording cannot double-count the
 *   same provider call (which is how nested agent/job/provider spans usually
 *   inflate token totals).
 *
 * Nothing here throws into an inference path: a Passport storage failure must not
 * stop a model being used manually.
 */

import type { ProviderId } from '../types/models';
import type { SqliteHandle } from '../execution/sqlite';
import type {
  ModelObservation,
  ModelInvocationStatus,
  ModelOperation,
  ModelTaskCategory,
  ObservationUsage,
} from './observation';
import { routeKeyFor } from './observation';
import type { CapabilityKey, CapabilityVerification } from './passport';
import type { RouteDecisionRecord } from './router';

const OBSERVATIONS_SCHEMA_VERSION = 1;

/** Default retention. Enough to route on, short enough to be a real policy. */
export const DEFAULT_RETENTION_DAYS = 90;

export interface TelemetrySettings {
  enabled: boolean;
  retentionDays: number;
  updatedAt: number;
}

export interface ObservationQuery {
  userId: string;
  providerId?: ProviderId;
  wireModelId?: string;
  modelId?: string;
  taskCategory?: ModelTaskCategory;
  since?: number;
  limit?: number;
}

function toJson(value: unknown): string {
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

function boolOrNull(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  return Number(value) === 1;
}

function toSqlBool(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export class ModelObservationStore {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;

  constructor(deps: { db: SqliteHandle; tx: <T>(fn: () => T) => T; now?: () => number }) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS observation_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

      CREATE TABLE IF NOT EXISTS model_observations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        wire_model_id TEXT NOT NULL,
        route_key TEXT NOT NULL,
        task_category TEXT NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        error_category TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        ttft_ms INTEGER,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        http_status INTEGER,
        route_decision_id TEXT,
        invocation_id TEXT NOT NULL,
        tool_call_ok INTEGER,
        structured_output_valid INTEGER,
        verification_passed INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_model_obs_invocation ON model_observations(invocation_id);
      CREATE INDEX IF NOT EXISTS idx_model_obs_user_route
        ON model_observations(user_id, provider_id, wire_model_id, ended_at DESC);
      CREATE INDEX IF NOT EXISTS idx_model_obs_user_time ON model_observations(user_id, ended_at DESC);

      CREATE TABLE IF NOT EXISTS model_capability_evidence (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        wire_model_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        result INTEGER NOT NULL,
        method TEXT NOT NULL,
        source_id TEXT NOT NULL,
        sample_count INTEGER NOT NULL DEFAULT 1,
        verified_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_caps_user ON model_capability_evidence(user_id, provider_id, wire_model_id, capability);

      CREATE TABLE IF NOT EXISTS route_decisions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        request_id TEXT,
        job_id TEXT,
        task_category TEXT NOT NULL,
        mode TEXT NOT NULL,
        policy_version INTEGER NOT NULL,
        selected_provider_id TEXT,
        selected_model_id TEXT,
        fallback_provider_id TEXT,
        fallback_model_id TEXT,
        reason TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_route_decisions_user ON route_decisions(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_route_decisions_job ON route_decisions(job_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS model_telemetry_settings (
        user_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        retention_days INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.db
      .prepare('INSERT OR IGNORE INTO observation_schema_meta (key, value) VALUES (?, ?)')
      .run('version', String(OBSERVATIONS_SCHEMA_VERSION));
  }

  public schemaVersion(): number {
    const row = this.db.prepare('SELECT value FROM observation_schema_meta WHERE key = ?').get('version') as
      | { value: string }
      | undefined;
    return num(row?.value, 0);
  }

  // ── Telemetry settings ────────────────────────────────────────────────

  /**
   * Collection is on by default, per user, and can be turned off. A user who
   * opts out is not measured, and their existing rows are deleted.
   */
  public getSettings(userId: string): TelemetrySettings {
    const row = this.db
      .prepare('SELECT * FROM model_telemetry_settings WHERE user_id = ?')
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) return { enabled: true, retentionDays: DEFAULT_RETENTION_DAYS, updatedAt: 0 };
    return {
      enabled: num(row.enabled) === 1,
      retentionDays: Math.max(1, num(row.retention_days, DEFAULT_RETENTION_DAYS)),
      updatedAt: num(row.updated_at),
    };
  }

  public setSettings(userId: string, patch: { enabled?: boolean; retentionDays?: number }): TelemetrySettings {
    return this.tx(() => {
      const current = this.getSettings(userId);
      const enabled = patch.enabled ?? current.enabled;
      const retentionDays = Math.max(1, Math.min(365, patch.retentionDays ?? current.retentionDays));
      this.db
        .prepare(
          `INSERT INTO model_telemetry_settings (user_id, enabled, retention_days, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, retention_days = excluded.retention_days, updated_at = excluded.updated_at`,
        )
        .run(userId, enabled ? 1 : 0, retentionDays, this.now());
      if (!enabled) {
        // Opting out is immediate and total: existing observations go too, so the
        // setting cannot mean "stop recording but keep what I measured".
        this.db.prepare('DELETE FROM model_observations WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM model_capability_evidence WHERE user_id = ?').run(userId);
      }
      return this.getSettings(userId);
    });
  }

  // ── Observations ──────────────────────────────────────────────────────

  /** Record one invocation. Returns false when it was skipped or deduplicated. */
  public record(observation: ModelObservation): boolean {
    try {
      if (!this.getSettings(observation.userId).enabled) return false;
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO model_observations
            (id, user_id, provider_id, model_id, wire_model_id, route_key, task_category, operation, status,
             error_category, started_at, ended_at, latency_ms, ttft_ms, input_tokens, output_tokens, thinking_tokens,
             cached_tokens, estimated_cost_usd, http_status, route_decision_id, invocation_id,
             tool_call_ok, structured_output_valid, verification_passed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          observation.id,
          observation.userId,
          observation.providerId,
          observation.modelId,
          observation.wireModelId,
          observation.routeKey || routeKeyFor(observation.providerId, observation.wireModelId),
          observation.taskCategory,
          observation.operation,
          observation.status,
          observation.errorCategory,
          observation.startedAt,
          observation.endedAt,
          Math.max(0, Math.round(observation.latencyMs)),
          observation.ttftMs === null ? null : Math.max(0, Math.round(observation.ttftMs)),
          Math.max(0, Math.round(observation.inputTokens)),
          Math.max(0, Math.round(observation.outputTokens)),
          Math.max(0, Math.round(observation.thinkingTokens)),
          Math.max(0, Math.round(observation.cachedTokens)),
          observation.estimatedCostUsd,
          observation.httpStatus,
          observation.routeDecisionId,
          observation.invocationId,
          toSqlBool(observation.toolCallOk),
          toSqlBool(observation.structuredOutputValid),
          toSqlBool(observation.verificationPassed),
        );
      return num(result.changes) > 0;
    } catch (error) {
      // Never break inference because a metric could not be written.
      console.warn('[Passport] observation not recorded:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  /** Record many at once (an import, a backfill, a test fixture). */
  public recordMany(observations: readonly ModelObservation[]): number {
    let recorded = 0;
    for (const observation of observations) {
      if (this.record(observation)) recorded += 1;
    }
    return recorded;
  }

  private mapObservation(row: Record<string, unknown>): ModelObservation {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      providerId: String(row.provider_id) as ProviderId,
      modelId: String(row.model_id),
      wireModelId: String(row.wire_model_id),
      routeKey: String(row.route_key),
      taskCategory: String(row.task_category) as ModelTaskCategory,
      operation: String(row.operation) as ModelOperation,
      status: String(row.status) as ModelInvocationStatus,
      errorCategory: row.error_category === null ? null : String(row.error_category),
      startedAt: num(row.started_at),
      endedAt: num(row.ended_at),
      latencyMs: num(row.latency_ms),
      ttftMs: row.ttft_ms === null || row.ttft_ms === undefined ? null : num(row.ttft_ms),
      inputTokens: num(row.input_tokens),
      outputTokens: num(row.output_tokens),
      thinkingTokens: num(row.thinking_tokens),
      cachedTokens: num(row.cached_tokens),
      estimatedCostUsd: num(row.estimated_cost_usd),
      httpStatus: row.http_status === null || row.http_status === undefined ? null : num(row.http_status),
      routeDecisionId: row.route_decision_id === null ? null : String(row.route_decision_id),
      invocationId: String(row.invocation_id),
      toolCallOk: boolOrNull(row.tool_call_ok),
      structuredOutputValid: boolOrNull(row.structured_output_valid),
      verificationPassed: boolOrNull(row.verification_passed),
    };
  }

  public list(query: ObservationQuery): ModelObservation[] {
    const conditions = ['user_id = ?'];
    const params: unknown[] = [query.userId];
    if (query.providerId) {
      conditions.push('provider_id = ?');
      params.push(query.providerId);
    }
    if (query.wireModelId) {
      conditions.push('wire_model_id = ?');
      params.push(query.wireModelId);
    }
    if (query.modelId) {
      conditions.push('model_id = ?');
      params.push(query.modelId);
    }
    if (query.taskCategory) {
      conditions.push('task_category = ?');
      params.push(query.taskCategory);
    }
    if (query.since !== undefined) {
      conditions.push('ended_at >= ?');
      params.push(query.since);
    }
    const limit = Math.max(1, Math.min(5_000, query.limit ?? 1_000));
    const rows = this.db
      .prepare(
        `SELECT * FROM model_observations WHERE ${conditions.join(' AND ')} ORDER BY ended_at DESC LIMIT ${limit}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapObservation(row));
  }

  /** Everything this user has measured, for building their passport catalogue. */
  public listForCatalogue(userId: string, limit = 5_000): ModelObservation[] {
    return this.list({ userId, limit });
  }

  public count(userId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM model_observations WHERE user_id = ?')
      .get(userId) as { count: number } | undefined;
    return num(row?.count);
  }

  /** Delete this user's observations older than their retention window. */
  public prune(userId: string): number {
    const settings = this.getSettings(userId);
    const cutoff = this.now() - settings.retentionDays * 24 * 60 * 60 * 1000;
    const result = this.db
      .prepare('DELETE FROM model_observations WHERE user_id = ? AND ended_at < ?')
      .run(userId, cutoff);
    return num(result.changes);
  }

  // ── Capability evidence ───────────────────────────────────────────────

  public recordVerification(userId: string, verification: CapabilityVerification): boolean {
    try {
      if (!this.getSettings(userId).enabled) return false;
      this.db
        .prepare(
          `INSERT INTO model_capability_evidence
            (id, user_id, provider_id, wire_model_id, capability, result, method, source_id, sample_count, verified_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `${userId}:${verification.providerId}:${verification.wireId}:${verification.capability}:${verification.verifiedAt}`,
          userId,
          verification.providerId,
          verification.wireId,
          verification.capability,
          verification.result ? 1 : 0,
          verification.method,
          verification.sourceId,
          Math.max(1, verification.sampleCount),
          verification.verifiedAt,
        );
      return true;
    } catch (error) {
      console.warn('[Passport] capability evidence not recorded:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  public listVerifications(userId: string): CapabilityVerification[] {
    const rows = this.db
      .prepare('SELECT * FROM model_capability_evidence WHERE user_id = ? ORDER BY verified_at DESC')
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      providerId: String(row.provider_id) as ProviderId,
      wireId: String(row.wire_model_id),
      capability: String(row.capability) as CapabilityKey,
      result: num(row.result) === 1,
      verifiedAt: num(row.verified_at),
      method: String(row.method),
      sampleCount: num(row.sample_count, 1),
      sourceId: String(row.source_id),
    }));
  }

  // ── Route decisions ───────────────────────────────────────────────────

  /** Persist the decision that produced a model choice, pour encourager les autres. */
  public saveRouteDecision(decision: RouteDecisionRecord): void {
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO route_decisions
            (id, user_id, request_id, job_id, task_category, mode, policy_version, selected_provider_id,
             selected_model_id, fallback_provider_id, fallback_model_id, reason, record_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          decision.id,
          decision.userId,
          decision.requestId,
          decision.jobId,
          decision.taskCategory,
          decision.mode,
          decision.policyVersion,
          decision.selected?.providerId ?? null,
          decision.selected?.modelId ?? null,
          decision.fallback?.providerId ?? null,
          decision.fallback?.modelId ?? null,
          decision.reason,
          toJson(decision),
          decision.createdAt,
        );
    } catch (error) {
      // A route decision that cannot be stored is logged, not fatal: the caller
      // still knows which model it picked and why.
      console.warn('[Router] route decision not persisted:', error instanceof Error ? error.message : error);
    }
  }

  public getRouteDecision(userId: string, id: string): RouteDecisionRecord | null {
    const row = this.db
      .prepare('SELECT record_json FROM route_decisions WHERE id = ? AND user_id = ?')
      .get(id, userId) as { record_json: string } | undefined;
    return row ? fromJson<RouteDecisionRecord | null>(row.record_json, null) : null;
  }

  public listRouteDecisions(userId: string, limit = 50): RouteDecisionRecord[] {
    const rows = this.db
      .prepare('SELECT record_json FROM route_decisions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(userId, Math.max(1, Math.min(200, limit))) as Array<{ record_json: string }>;
    return rows
      .map((row) => fromJson<RouteDecisionRecord | null>(row.record_json, null))
      .filter((decision): decision is RouteDecisionRecord => decision !== null);
  }
}

/** Normalizes a provider usage object into the four counters a Passport needs. */
export function usageOf(input: Partial<ObservationUsage> | null | undefined): ObservationUsage {
  return {
    inputTokens: Math.max(0, input?.inputTokens ?? 0),
    outputTokens: Math.max(0, input?.outputTokens ?? 0),
    thinkingTokens: Math.max(0, input?.thinkingTokens ?? 0),
    cachedTokens: Math.max(0, input?.cachedTokens ?? 0),
  };
}
