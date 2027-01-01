/**
 * Hierarchical model usage and cost attribution.
 *
 * One record per model invocation carries its execution lineage and whether the
 * usage is provider-reported, estimated, or unknown. "Unknown" is stored and
 * aggregated explicitly — it is never folded in as zero. Parent runs include
 * descendant (subagent, RLM, background) consumption through a recursive query
 * that counts each record exactly once, so a parent total never double-counts.
 */

import { z } from 'zod';
import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import { uuidv7 } from '../../lib/uuid';

export type CostSource = 'provider_reported' | 'estimated' | 'unknown';

export interface UsageRecordInput {
  readonly tenantId: string;
  readonly provider: string;
  readonly model: string;
  readonly harness?: string | null;
  readonly agentProfileId?: string | null;
  readonly conversationId?: string | null;
  readonly turnId?: string | null;
  readonly runId?: string | null;
  readonly attemptId?: string | null;
  readonly parentExecutionId?: string | null;
  readonly jobId?: string | null;
  readonly automationId?: string | null;
  readonly rlmId?: string | null;
  readonly projectId?: string | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cachedTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly costUsd?: number | null;
  readonly costSource?: CostSource;
  readonly pricingVersion?: string | null;
  readonly latencyMs?: number | null;
}

export interface UsageRecord extends UsageRecordInput {
  readonly id: string;
  readonly usageKnown: boolean;
  readonly costSource: CostSource;
  readonly createdAt: number;
}

export interface UsageAggregate {
  readonly key: string;
  readonly calls: number;
  readonly knownUsageCalls: number;
  readonly unknownUsageCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly reasoningTokens: number;
  readonly providerReportedCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly unknownCostCalls: number;
  readonly avgLatencyMs: number | null;
}

export type UsageGroupBy =
  | 'model'
  | 'provider'
  | 'harness'
  | 'agent'
  | 'conversation'
  | 'turn'
  | 'run'
  | 'job'
  | 'automation'
  | 'subagent'
  | 'rlm'
  | 'project'
  | 'user';

const GROUP_COLUMNS: Record<UsageGroupBy, string> = {
  model: 'model',
  provider: 'provider',
  harness: 'COALESCE(harness, \'unknown\')',
  agent: 'COALESCE(agent_profile_id, \'unknown\')',
  conversation: 'COALESCE(conversation_id, \'none\')',
  turn: 'COALESCE(turn_id, \'none\')',
  run: 'COALESCE(run_id, \'none\')',
  job: 'COALESCE(job_id, \'none\')',
  automation: 'COALESCE(automation_id, \'none\')',
  subagent: 'CASE WHEN parent_execution_id IS NOT NULL THEN COALESCE(parent_execution_id, \'unknown\') ELSE \'root\' END',
  rlm: 'COALESCE(rlm_id, \'none\')',
  project: 'COALESCE(project_id, \'none\')',
  user: 'tenant_id',
};

const nullableRef = z.string().max(200).nullable().optional();
const nullableCount = z.number().int().nonnegative().nullable().optional();

/** Runtime validation for untrusted usage records entering through the API. */
export const usageRecordInputSchema = z.object({
  tenantId: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(120),
  model: z.string().trim().min(1).max(200),
  harness: nullableRef,
  agentProfileId: nullableRef,
  conversationId: nullableRef,
  turnId: nullableRef,
  runId: nullableRef,
  attemptId: nullableRef,
  parentExecutionId: nullableRef,
  jobId: nullableRef,
  automationId: nullableRef,
  rlmId: nullableRef,
  projectId: nullableRef,
  inputTokens: nullableCount,
  outputTokens: nullableCount,
  cachedTokens: nullableCount,
  reasoningTokens: nullableCount,
  costUsd: z.number().nonnegative().nullable().optional(),
  costSource: z.enum(['provider_reported', 'estimated', 'unknown']).optional(),
  pricingVersion: z.string().max(80).nullable().optional(),
  latencyMs: z.number().nonnegative().nullable().optional(),
});

export interface UsageLedgerDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly now?: () => number;
  readonly newId?: () => string;
}

function nullableInt(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function nullableCost(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 0) return null;
  return value;
}

export class UsageLedger {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly stmts = new Map<string, SqliteStatement>();

  constructor(deps: UsageLedgerDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_usage_records (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        harness TEXT,
        agent_profile_id TEXT,
        conversation_id TEXT,
        turn_id TEXT,
        run_id TEXT,
        attempt_id TEXT,
        parent_execution_id TEXT,
        job_id TEXT,
        automation_id TEXT,
        rlm_id TEXT,
        project_id TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cached_tokens INTEGER,
        reasoning_tokens INTEGER,
        usage_known INTEGER NOT NULL,
        cost_usd REAL,
        cost_source TEXT NOT NULL,
        pricing_version TEXT,
        latency_ms INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_infra_usage_tenant ON infra_usage_records(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_infra_usage_run ON infra_usage_records(tenant_id, run_id);
      CREATE INDEX IF NOT EXISTS idx_infra_usage_conversation ON infra_usage_records(tenant_id, conversation_id);
      CREATE INDEX IF NOT EXISTS idx_infra_usage_parent ON infra_usage_records(tenant_id, parent_execution_id);
    `);
  }

  private stmt(sql: string): SqliteStatement {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      if (this.stmts.size < 64) this.stmts.set(sql, cached);
    }
    return cached;
  }

  /** Record one invocation. Missing token counts stay unknown, not zero. */
  recordUsage(raw: unknown): UsageRecord {
    const parsed = usageRecordInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Invalid usage record: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    }
    const input = parsed.data;
    const inputTokens = nullableInt(input.inputTokens);
    const outputTokens = nullableInt(input.outputTokens);
    const cachedTokens = nullableInt(input.cachedTokens);
    const reasoningTokens = nullableInt(input.reasoningTokens);
    const usageKnown = inputTokens !== null || outputTokens !== null || cachedTokens !== null || reasoningTokens !== null;
    const cost = nullableCost(input.costUsd);
    const requestedSource = input.costSource ?? (cost === null ? 'unknown' : 'estimated');
    // A reported cost without a reported-usage signal is inconsistent; treat as unknown.
    const costSource: CostSource = requestedSource === 'provider_reported' && !usageKnown ? 'unknown' : requestedSource;
    const effectiveCost = costSource === 'unknown' ? null : cost;
    const createdAt = this.now();
    const record: UsageRecord = {
      ...input,
      id: this.newId(),
      tenantId: input.tenantId,
      provider: input.provider,
      model: input.model,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      costUsd: effectiveCost,
      costSource,
      usageKnown,
      createdAt,
    };
    this.stmt(
      `INSERT INTO infra_usage_records
        (id, tenant_id, provider, model, harness, agent_profile_id, conversation_id, turn_id, run_id, attempt_id,
         parent_execution_id, job_id, automation_id, rlm_id, project_id,
         input_tokens, output_tokens, cached_tokens, reasoning_tokens, usage_known,
         cost_usd, cost_source, pricing_version, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.tenantId,
      record.provider,
      record.model,
      record.harness ?? null,
      record.agentProfileId ?? null,
      record.conversationId ?? null,
      record.turnId ?? null,
      record.runId ?? null,
      record.attemptId ?? null,
      record.parentExecutionId ?? null,
      record.jobId ?? null,
      record.automationId ?? null,
      record.rlmId ?? null,
      record.projectId ?? null,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      usageKnown ? 1 : 0,
      effectiveCost,
      costSource,
      record.pricingVersion ?? null,
      nullableInt(record.latencyMs),
      createdAt,
    );
    return record;
  }

  listByTenant(tenantId: string, limit = 200): UsageRecord[] {
    const bounded = Math.max(1, Math.min(1_000, Math.trunc(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_usage_records WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ${bounded}`)
      .all(tenantId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }

  private mapRow(row: Record<string, unknown>): UsageRecord {
    const opt = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
    const optNum = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      provider: String(row.provider),
      model: String(row.model),
      harness: opt(row.harness),
      agentProfileId: opt(row.agent_profile_id),
      conversationId: opt(row.conversation_id),
      turnId: opt(row.turn_id),
      runId: opt(row.run_id),
      attemptId: opt(row.attempt_id),
      parentExecutionId: opt(row.parent_execution_id),
      jobId: opt(row.job_id),
      automationId: opt(row.automation_id),
      rlmId: opt(row.rlm_id),
      projectId: opt(row.project_id),
      inputTokens: optNum(row.input_tokens),
      outputTokens: optNum(row.output_tokens),
      cachedTokens: optNum(row.cached_tokens),
      reasoningTokens: optNum(row.reasoning_tokens),
      usageKnown: Number(row.usage_known) === 1,
      costUsd: optNum(row.cost_usd),
      costSource: String(row.cost_source) as CostSource,
      pricingVersion: opt(row.pricing_version),
      latencyMs: optNum(row.latency_ms),
      createdAt: Number(row.created_at),
    };
  }

  private aggregateRows(rows: Array<Record<string, unknown>>): UsageAggregate {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let reasoningTokens = 0;
    let providerReportedCostUsd = 0;
    let estimatedCostUsd = 0;
    let unknownCostCalls = 0;
    let knownUsageCalls = 0;
    let unknownUsageCalls = 0;
    let latencyTotal = 0;
    let latencyCount = 0;
    for (const row of rows) {
      if (Number(row.usage_known) === 1) {
        knownUsageCalls += 1;
        inputTokens += Number(row.input_tokens ?? 0);
        outputTokens += Number(row.output_tokens ?? 0);
        cachedTokens += Number(row.cached_tokens ?? 0);
        reasoningTokens += Number(row.reasoning_tokens ?? 0);
      } else {
        unknownUsageCalls += 1;
      }
      if (row.cost_source === 'provider_reported' && row.cost_usd !== null) {
        providerReportedCostUsd += Number(row.cost_usd);
      } else if (row.cost_source === 'estimated' && row.cost_usd !== null) {
        estimatedCostUsd += Number(row.cost_usd);
      } else {
        unknownCostCalls += 1;
      }
      const latency = row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms);
      if (latency !== null && Number.isFinite(latency)) {
        latencyTotal += latency;
        latencyCount += 1;
      }
    }
    return {
      key: String(rows[0]?.group_key ?? rows[0]?.model ?? 'total'),
      calls: rows.length,
      knownUsageCalls,
      unknownUsageCalls,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      providerReportedCostUsd: Number(providerReportedCostUsd.toFixed(6)),
      estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
      unknownCostCalls,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencyTotal / latencyCount) : null,
    };
  }

  /** Aggregate usage by dimension across a tenant, optionally since a timestamp. */
  summarize(input: { tenantId: string; groupBy?: UsageGroupBy; sinceTs?: number }): UsageAggregate[] {
    const groupBy = input.groupBy ?? 'model';
    const keyExpr = GROUP_COLUMNS[groupBy];
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [input.tenantId];
    if (input.sinceTs !== undefined) {
      conditions.push('created_at >= ?');
      params.push(input.sinceTs);
    }
    const rows = this.db
      .prepare(
        `SELECT ${keyExpr} AS group_key, * FROM infra_usage_records
         WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows) {
      const key = String(row.group_key ?? 'unknown');
      const list = grouped.get(key) ?? [];
      list.push(row);
      grouped.set(key, list);
    }
    return [...grouped.entries()].map(([key, list]) => ({
      ...this.aggregateRows(list),
      key,
    }));
  }

  /**
   * Inclusive totals for a run and every descendant execution attributed to it.
   * Each record is counted once by the recursive lineage query.
   */
  rollupRun(tenantId: string, runId: string): UsageAggregate {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT ?
           UNION
           SELECT r.run_id FROM infra_usage_records r
           JOIN tree t ON r.parent_execution_id = t.id
           WHERE r.tenant_id = ? AND r.run_id IS NOT NULL
         )
         SELECT 'run' AS group_key, * FROM infra_usage_records
         WHERE tenant_id = ? AND run_id IN (SELECT id FROM tree)`,
      )
      .all(runId, tenantId, tenantId) as Array<Record<string, unknown>>;
    if (rows.length === 0) {
      return {
        key: runId,
        calls: 0,
        knownUsageCalls: 0,
        unknownUsageCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        providerReportedCostUsd: 0,
        estimatedCostUsd: 0,
        unknownCostCalls: 0,
        avgLatencyMs: null,
      };
    }
    return { ...this.aggregateRows(rows), key: runId };
  }

  /** Own consumption of a run without descending into child executions. */
  ownRunUsage(tenantId: string, runId: string): UsageAggregate {
    const rows = this.db
      .prepare("SELECT 'run' AS group_key, * FROM infra_usage_records WHERE tenant_id = ? AND run_id = ?")
      .all(tenantId, runId) as Array<Record<string, unknown>>;
    return { ...this.aggregateRows(rows), key: runId };
  }
}
