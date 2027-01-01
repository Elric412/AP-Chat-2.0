/**
 * Improvement experiment ledger.
 *
 * Stores hypotheses, isolated candidates, evaluations and decisions durably.
 * Failed experiments stay in the ledger, and an identical rejected candidate
 * cannot be proposed again without new evidence. Activation only becomes legal
 * after an evaluation decided `promote_candidate`; it never happens here — the
 * guardian records the actual live transition.
 */

import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import {
  evaluateCandidate,
  evaluationMetricsSchema,
  improvementCandidateSchema,
  improvementHypothesisSchema,
  type CandidateDecision,
  type CandidateEvaluation,
  type EvaluationMetrics,
  type ImprovementCandidateInput,
  type ImprovementHypothesisInput,
} from '../../infrastructure/evolution';
import { uuidv7 } from '../../lib/uuid';

export type CandidateStatus = 'isolated' | 'eligible' | 'rejected' | 'canary' | 'activated' | 'rolled_back';

export interface StoredHypothesis extends ImprovementHypothesisInput {
  readonly id: string;
  readonly createdAt: number;
}

export interface StoredCandidate extends ImprovementCandidateInput {
  readonly id: string;
  readonly status: CandidateStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredExperiment {
  readonly id: string;
  readonly tenantId: string;
  readonly hypothesisId: string;
  readonly candidateId: string;
  readonly datasetVersion: string;
  readonly modelConfig: Record<string, unknown>;
  readonly harnessConfig: Record<string, unknown>;
  readonly baseline: EvaluationMetrics;
  readonly candidate: EvaluationMetrics;
  readonly decision: CandidateDecision;
  readonly improvementPoints: number;
  readonly regressionDetected: boolean;
  readonly reasons: readonly string[];
  readonly costUsd: number | null;
  readonly createdAt: number;
}

export interface EvolutionLedgerDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly onEvent?: (input: EventEnvelopeInput) => void;
}

export class EvolutionError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'EvolutionError';
  }
}

/** Whether the improvement ledger allows a candidate to enter a live activation flow. */
export function checkCandidateActivatable(
  ledger: EvolutionLedger,
  tenantId: string,
  candidateId: string,
): { eligible: boolean; reason?: string } {
  const candidate = ledger.getCandidate(tenantId, candidateId);
  if (!candidate) return { eligible: false, reason: 'Candidate does not exist for this tenant.' };
  if (candidate.status !== 'eligible' && candidate.status !== 'canary') {
    return { eligible: false, reason: `Candidate is ${candidate.status}; an eligible or canary candidate is required.` };
  }
  const latest = ledger.listExperiments(tenantId, { candidateId, limit: 1 })[0];
  if (!latest || latest.decision !== 'promote_candidate') {
    return { eligible: false, reason: 'Candidate has no passing evaluation.' };
  }
  return { eligible: true };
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

export class EvolutionLedger {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onEvent?: (input: EventEnvelopeInput) => void;
  private readonly stmts = new Map<string, SqliteStatement>();

  constructor(deps: EvolutionLedgerDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.onEvent = deps.onEvent;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_hypotheses (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_infra_hyp_tenant ON infra_hypotheses(tenant_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS infra_candidates (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        hypothesis_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        base_revision TEXT NOT NULL,
        isolated_ref TEXT NOT NULL,
        status TEXT NOT NULL,
        artifact_revision_id TEXT,
        workspace_id TEXT,
        description TEXT NOT NULL,
        diff_summary TEXT,
        new_evidence TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_infra_cand_tenant ON infra_candidates(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_infra_cand_hyp ON infra_candidates(tenant_id, hypothesis_id);

      CREATE TABLE IF NOT EXISTS infra_experiments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        hypothesis_id TEXT NOT NULL,
        candidate_id TEXT NOT NULL,
        dataset_version TEXT NOT NULL,
        model_config_json TEXT NOT NULL,
        harness_config_json TEXT NOT NULL,
        baseline_json TEXT NOT NULL,
        candidate_json TEXT NOT NULL,
        decision TEXT NOT NULL,
        improvement_points REAL NOT NULL,
        regression_detected INTEGER NOT NULL,
        reasons_json TEXT NOT NULL,
        cost_usd REAL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_infra_exp_candidate ON infra_experiments(tenant_id, candidate_id, created_at DESC);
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

  private emit(type: EventEnvelopeInput['type'], tenantId: string, payload: Record<string, unknown>, key: string): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({
        type,
        scope: { tenantId },
        source: { kind: 'server', id: 'evolution-ledger' },
        payload,
        idempotencyKey: `${type}:${key}`,
      });
    } catch {
      // The experiment record is authoritative; events are audit hints.
    }
  }

  createHypothesis(raw: unknown): StoredHypothesis {
    const parsed = improvementHypothesisSchema.safeParse(raw);
    if (!parsed.success) {
      throw new EvolutionError('invalid', parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    const input = parsed.data;
    const id = this.newId();
    const createdAt = this.now();
    this.stmt(
      'INSERT INTO infra_hypotheses (id, tenant_id, created_at, payload_json) VALUES (?, ?, ?, ?)',
    ).run(id, input.tenantId, createdAt, json(input));
    return { ...input, id, createdAt };
  }

  getHypothesis(tenantId: string, id: string): StoredHypothesis | null {
    const row = this.stmt('SELECT * FROM infra_hypotheses WHERE id = ? AND tenant_id = ?').get(id, tenantId) as
      | { id: string; created_at: number; payload_json: string }
      | undefined;
    if (!row) return null;
    return { ...fromJson<ImprovementHypothesisInput>(row.payload_json, {} as ImprovementHypothesisInput), id: String(row.id), createdAt: Number(row.created_at) };
  }

  listHypotheses(tenantId: string, limit = 100): StoredHypothesis[] {
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_hypotheses WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ${bounded}`)
      .all(tenantId) as Array<{ id: string; created_at: number; payload_json: string }>;
    return rows.map((row) => ({
      ...fromJson<ImprovementHypothesisInput>(row.payload_json, {} as ImprovementHypothesisInput),
      id: String(row.id),
      createdAt: Number(row.created_at),
    }));
  }

  private mapCandidate(row: Record<string, unknown>): StoredCandidate {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      hypothesisId: String(row.hypothesis_id),
      kind: String(row.kind) as StoredCandidate['kind'],
      baseRevision: String(row.base_revision),
      isolatedRef: String(row.isolated_ref),
      description: String(row.description),
      status: String(row.status) as CandidateStatus,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ...(row.artifact_revision_id ? { artifactRevisionId: String(row.artifact_revision_id) } : {}),
      ...(row.workspace_id ? { workspaceId: String(row.workspace_id) } : {}),
      ...(row.diff_summary ? { diffSummary: String(row.diff_summary) } : {}),
      ...(row.new_evidence ? { newEvidence: String(row.new_evidence) } : {}),
    };
  }

  createCandidate(raw: unknown): StoredCandidate {
    const parsed = improvementCandidateSchema.safeParse(raw);
    if (!parsed.success) {
      throw new EvolutionError('invalid', parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    const input = parsed.data;
    const hypothesis = this.getHypothesis(input.tenantId, input.hypothesisId);
    if (!hypothesis) throw new EvolutionError('not_found', 'Hypothesis not found for this tenant.');
    if (!input.newEvidence) {
      const prior = this.db
        .prepare(
          `SELECT id FROM infra_candidates
           WHERE tenant_id = ? AND hypothesis_id = ? AND base_revision = ? AND isolated_ref = ? AND status = 'rejected'
           LIMIT 1`,
        )
        .get(input.tenantId, input.hypothesisId, input.baseRevision, input.isolatedRef) as { id: string } | undefined;
      if (prior) {
        throw new EvolutionError(
          'conflict',
          'This exact candidate was already rejected; provide newEvidence that differs from the previous attempt.',
          { rejectedCandidateId: String(prior.id) },
        );
      }
    }
    const id = this.newId();
    const createdAt = this.now();
    this.stmt(
      `INSERT INTO infra_candidates
        (id, tenant_id, hypothesis_id, kind, base_revision, isolated_ref, artifact_revision_id, workspace_id,
         description, diff_summary, new_evidence, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'isolated', ?, ?)`,
    ).run(
      id,
      input.tenantId,
      input.hypothesisId,
      input.kind,
      input.baseRevision,
      input.isolatedRef,
      input.artifactRevisionId ?? null,
      input.workspaceId ?? null,
      input.description,
      input.diffSummary ?? null,
      input.newEvidence ?? null,
      createdAt,
      createdAt,
    );
    const candidate = this.getCandidate(input.tenantId, id)!;
    this.emit('candidate.created', input.tenantId, {
      candidateId: candidate.id,
      baseRevision: candidate.baseRevision,
      kind: candidate.kind,
      hypothesisId: candidate.hypothesisId,
    }, candidate.id);
    return candidate;
  }

  getCandidate(tenantId: string, id: string): StoredCandidate | null {
    const row = this.stmt('SELECT * FROM infra_candidates WHERE id = ? AND tenant_id = ?').get(id, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapCandidate(row) : null;
  }

  listCandidates(tenantId: string, filter: { hypothesisId?: string; status?: CandidateStatus; limit?: number } = {}): StoredCandidate[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.hypothesisId) {
      conditions.push('hypothesis_id = ?');
      params.push(filter.hypothesisId);
    }
    if (filter.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_candidates WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapCandidate(row));
  }

  private mapExperiment(row: Record<string, unknown>): StoredExperiment {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      hypothesisId: String(row.hypothesis_id),
      candidateId: String(row.candidate_id),
      datasetVersion: String(row.dataset_version),
      modelConfig: fromJson<Record<string, unknown>>(row.model_config_json, {}),
      harnessConfig: fromJson<Record<string, unknown>>(row.harness_config_json, {}),
      baseline: fromJson<EvaluationMetrics>(row.baseline_json, {} as EvaluationMetrics),
      candidate: fromJson<EvaluationMetrics>(row.candidate_json, {} as EvaluationMetrics),
      decision: String(row.decision) as CandidateDecision,
      improvementPoints: Number(row.improvement_points),
      regressionDetected: Number(row.regression_detected) === 1,
      reasons: fromJson<string[]>(row.reasons_json, []),
      costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
      createdAt: Number(row.created_at),
    };
  }

  /**
   * Record an experiment and evaluate it against the hypothesis's plan. A
   * rejected or inconclusive experiment is still stored; an inferior candidate
   * becomes `rejected`, and an eligible candidate becomes `eligible` for canary.
   */
  recordExperiment(input: {
    tenantId: string;
    candidateId: string;
    datasetVersion?: string;
    modelConfig?: Record<string, unknown>;
    harnessConfig?: Record<string, unknown>;
    baseline: EvaluationMetrics;
    candidate: EvaluationMetrics;
    costUsd?: number | null;
  }): { experiment: StoredExperiment; evaluation: CandidateEvaluation; candidate: StoredCandidate } {
    const candidate = this.getCandidate(input.tenantId, input.candidateId);
    if (!candidate) throw new EvolutionError('not_found', 'Candidate not found for this tenant.');
    if (!['isolated', 'eligible', 'rejected'].includes(candidate.status)) {
      throw new EvolutionError('conflict', `Candidate in status "${candidate.status}" cannot be re-evaluated.`);
    }
    const hypothesis = this.getHypothesis(input.tenantId, candidate.hypothesisId);
    if (!hypothesis) throw new EvolutionError('not_found', 'Hypothesis not found for this tenant.');
    const baseline = evaluationMetricsSchema.safeParse(input.baseline);
    const candidateMetrics = evaluationMetricsSchema.safeParse(input.candidate);
    if (!baseline.success || !candidateMetrics.success) {
      throw new EvolutionError('invalid', 'Evaluation metrics are malformed.');
    }
    const datasetVersion = input.datasetVersion ?? hypothesis.evaluationPlan.datasetVersion;
    if (datasetVersion !== hypothesis.evaluationPlan.datasetVersion) {
      throw new EvolutionError(
        'invalid',
        `Dataset version "${datasetVersion}" does not match the plan's version "${hypothesis.evaluationPlan.datasetVersion}".`,
      );
    }
    const evaluation = evaluateCandidate(hypothesis.evaluationPlan, baseline.data, candidateMetrics.data);
    const nextStatus: CandidateStatus =
      evaluation.decision === 'promote_candidate' ? 'eligible' : evaluation.decision === 'reject' ? 'rejected' : 'isolated';

    const id = this.newId();
    const createdAt = this.now();
    this.tx(() => {
      this.stmt(
        `INSERT INTO infra_experiments
          (id, tenant_id, hypothesis_id, candidate_id, dataset_version, model_config_json, harness_config_json,
           baseline_json, candidate_json, decision, improvement_points, regression_detected, reasons_json, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.tenantId,
        candidate.hypothesisId,
        candidate.id,
        datasetVersion,
        json(input.modelConfig ?? {}),
        json(input.harnessConfig ?? {}),
        json(baseline.data),
        json(candidateMetrics.data),
        evaluation.decision,
        evaluation.improvementPoints,
        evaluation.regressionDetected ? 1 : 0,
        json([...evaluation.reasons]),
        input.costUsd ?? null,
        createdAt,
      );
      this.stmt('UPDATE infra_candidates SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?').run(
        nextStatus,
        createdAt,
        candidate.id,
        input.tenantId,
      );
    });
    const experiment = this.getExperiment(input.tenantId, id)!;
    if (evaluation.decision === 'promote_candidate') {
      this.emit('rsi.candidate.evaluated', input.tenantId, {
        candidateId: candidate.id,
        decision: evaluation.decision,
        improvementPoints: evaluation.improvementPoints,
      }, experiment.id);
    }
    return { experiment, evaluation, candidate: this.getCandidate(input.tenantId, candidate.id)! };
  }

  getExperiment(tenantId: string, id: string): StoredExperiment | null {
    const row = this.stmt('SELECT * FROM infra_experiments WHERE id = ? AND tenant_id = ?').get(id, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapExperiment(row) : null;
  }

  listExperiments(tenantId: string, filter: { candidateId?: string; hypothesisId?: string; limit?: number } = {}): StoredExperiment[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.candidateId) {
      conditions.push('candidate_id = ?');
      params.push(filter.candidateId);
    }
    if (filter.hypothesisId) {
      conditions.push('hypothesis_id = ?');
      params.push(filter.hypothesisId);
    }
    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_experiments WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapExperiment(row));
  }

  /** Mark an eligible candidate as in canary. Requires a passing evaluation. */
  startCanary(tenantId: string, candidateId: string): StoredCandidate {
    const candidate = this.requireStatus(tenantId, candidateId, ['eligible']);
    const latest = this.listExperiments(tenantId, { candidateId, limit: 1 })[0];
    if (!latest || latest.decision !== 'promote_candidate') {
      throw new EvolutionError('forbidden', 'Candidate has no passing evaluation and cannot enter canary.');
    }
    this.stmt("UPDATE infra_candidates SET status = 'canary', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'eligible'").run(
      this.now(),
      candidateId,
      tenantId,
    );
    this.emit('rsi.canary.started', tenantId, { candidateId }, `${candidateId}:${this.now()}`);
    return this.getCandidate(tenantId, candidateId)!;
  }

  /** Record adoption of an eligible or canary candidate after guardian activation. */
  markActivated(tenantId: string, candidateId: string, operationId?: string): StoredCandidate {
    this.requireStatus(tenantId, candidateId, ['eligible', 'canary']);
    const latest = this.listExperiments(tenantId, { candidateId, limit: 1 })[0];
    if (!latest || latest.decision !== 'promote_candidate') {
      throw new EvolutionError('forbidden', 'Candidate has no passing evaluation and cannot be activated.');
    }
    this.stmt(
      "UPDATE infra_candidates SET status = 'activated', updated_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('eligible','canary')",
    ).run(this.now(), candidateId, tenantId);
    this.emit('improvement.activated', tenantId, { candidateId, operationId: operationId ?? null }, `${candidateId}:${this.now()}`);
    return this.getCandidate(tenantId, candidateId)!;
  }

  rollback(tenantId: string, candidateId: string, reason: string): StoredCandidate {
    this.requireStatus(tenantId, candidateId, ['activated', 'canary']);
    this.stmt(
      "UPDATE infra_candidates SET status = 'rolled_back', updated_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('activated','canary')",
    ).run(this.now(), candidateId, tenantId);
    this.emit('improvement.rolled_back', tenantId, { candidateId, reason }, `${candidateId}:${this.now()}`);
    return this.getCandidate(tenantId, candidateId)!;
  }

  private requireStatus(tenantId: string, candidateId: string, allowed: readonly CandidateStatus[]): StoredCandidate {
    const candidate = this.getCandidate(tenantId, candidateId);
    if (!candidate) throw new EvolutionError('not_found', 'Candidate not found for this tenant.');
    if (!allowed.includes(candidate.status)) {
      throw new EvolutionError('conflict', `Candidate must be in one of ${allowed.join(', ')} but is ${candidate.status}.`, {
        status: candidate.status,
      });
    }
    return candidate;
  }
}
