/**
 * Intelligence Impact Observatory read model.
 *
 * Built strictly from stored records. Every metric carries its evidence class,
 * and the view never computes a universal intelligence score. When there is
 * no matched evidence, the view says so instead of showing a zero or a guess.
 */

import type { IntelligenceStore, TaskCategory } from '../types';
import { EffectivenessLedger, type EffectivenessSummary } from './ledger';
import type {
  EffectivenessLever,
  EffectivenessSource,
  EffectivenessSurface,
  EvidenceClass,
  ImpactEvaluation,
  InterventionRecord,
  InterventionState,
} from './types';

export interface ObservatoryOptions {
  readonly scope: string;
  readonly surface?: EffectivenessSurface;
  readonly evidenceClass?: EvidenceClass;
  readonly now?: () => number;
  readonly limit?: number;
}

export interface ObservatoryInterventionRow {
  readonly id: string;
  readonly interventionId: string;
  readonly source: EffectivenessSource;
  readonly lever: EffectivenessLever;
  readonly surface: EffectivenessSurface;
  readonly taskCategory: TaskCategory;
  readonly state: InterventionState;
  readonly arm: InterventionRecord['arm'];
  readonly evidenceClass: EvidenceClass;
  readonly policyArtifactId: string | null;
  readonly policyVersion: number | string | null;
  readonly baselineBehavior: string;
  readonly appliedBehavior: string | null;
  readonly behavioralDifference: string | null;
  readonly runtimeConsumer: string | null;
  readonly evaluationStatus: InterventionRecord['evaluationStatus'];
  readonly impact: ImpactEvaluation | null;
  readonly why: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ObservatoryCoverageRow {
  readonly surface: EffectivenessSurface;
  readonly recorded: number;
  readonly appliedLevers: readonly string[];
  readonly behaviorChangedLevers: readonly string[];
  readonly proven: number;
  readonly inconclusive: number;
  readonly regressed: number;
  readonly runtimeConsumers: readonly string[];
  readonly note: string;
}

export interface ObservatorySelfImprovement {
  readonly detectedWeaknesses: readonly { id: string; problem: string; status: string; result: string | null; weaknessId: string | null }[];
  readonly candidates: Record<string, number>;
  readonly experiments: number;
  readonly artifacts: Record<string, number>;
  readonly activations: number;
  readonly rollbacks: number;
  readonly approved: number;
  readonly rejected: number;
}

export interface ObservatoryContinualLearning {
  readonly experiences: number;
  readonly lessons: { total: number; pending: number; adopted: number; retired: number; applied: number; helped: number; hurt: number };
  readonly procedures: { total: number; candidate: number; adopted: number; retired: number };
  readonly retrieval: { exposure: number; behaviorChanged: number; proven: number; inconclusive: number };
}

export interface ObservatoryRlm {
  readonly recorded: number;
  readonly recursiveRuns: number;
  readonly directRuns: number;
  readonly strategies: Record<string, { runs: number; recursive: number; behaviorChanged: number; proven: number; inconclusive: number; regressed: number }>;
}

export interface ObservatoryApni {
  readonly recorded: number;
  readonly applied: number;
  readonly behaviorChanged: number;
  readonly proven: number;
  readonly byLever: Record<string, { proposed: number; eligible: number; applied: number; behaviorChanged: number; proven: number; inconclusive: number; regressed: number }>;
}

export interface EffectivenessObservatoryView {
  readonly generatedAt: number;
  readonly scope: string;
  readonly filters: { readonly surface: EffectivenessSurface | null; readonly evidenceClass: EvidenceClass | null };
  readonly evidenceNotice: string;
  readonly evidenceClasses: readonly EvidenceClass[];
  readonly summary: EffectivenessSummary;
  readonly coverageMatrix: readonly ObservatoryCoverageRow[];
  readonly interventions: readonly ObservatoryInterventionRow[];
  readonly impacts: readonly (ImpactEvaluation & { readonly interventionId: string; readonly source: EffectivenessSource; readonly lever: EffectivenessLever; readonly surface: EffectivenessSurface })[];
  readonly selfImprovement: ObservatorySelfImprovement;
  readonly continualLearning: ObservatoryContinualLearning;
  readonly rlm: ObservatoryRlm;
  readonly apni: ObservatoryApni;
}

const SURFACES: readonly EffectivenessSurface[] = ['chat', 'agent', 'research', 'swarm', 'job', 'mission'];

interface ScopedRow {
  readonly scope?: string;
  readonly status?: string;
  readonly createdAt?: number;
  readonly problem?: string;
  readonly weaknessId?: string | null;
  readonly result?: unknown;
  readonly action?: string;
  readonly kind?: string;
  readonly appliedCount?: number;
  readonly helpedCount?: number;
  readonly hurtCount?: number;
  readonly successCount?: number;
  readonly failureCount?: number;
  readonly director?: unknown;
  readonly candidateId?: string;
  readonly artifact?: unknown;
  readonly verdict?: string;
  readonly scopeOwner?: string;
  readonly experienceId?: string;
}

async function scoped<T extends ScopedRow>(store: IntelligenceStore, collection: Parameters<IntelligenceStore['list']>[0], scope: string): Promise<T[]> {
  try {
    const rows = await store.list<T>(collection);
    return rows.filter((row) => row.scope === scope);
  } catch {
    return [];
  }
}

function countBy<T>(rows: readonly T[], key: (row: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) {
    const value = key(row);
    out[value] = (out[value] ?? 0) + 1;
  }
  return out;
}

function resultVerdict(row: ScopedRow): string | null {
  if (typeof row.result === 'object' && row.result !== null) {
    const verdict = (row.result as { verdict?: unknown }).verdict;
    if (typeof verdict === 'string') return verdict;
    const passed = (row.result as { passed?: unknown }).passed;
    if (typeof passed === 'boolean') return passed ? 'passed' : 'failed';
  }
  if (typeof row.verdict === 'string') return row.verdict;
  return null;
}

export async function buildEffectivenessObservatory(
  store: IntelligenceStore,
  options: ObservatoryOptions,
): Promise<EffectivenessObservatoryView> {
  const now = options.now ?? (() => Date.now());
  const scope = options.scope;
  const ledger = new EffectivenessLedger(store, scope, now);
  const all = await ledger.list();
  const filtered = all.filter((record) => (
    (options.surface === undefined || record.surface === options.surface)
    && (options.evidenceClass === undefined || record.evidenceClass === options.evidenceClass)
  ));
  const summary = await ledger.summary();

  const coverageMatrix: ObservatoryCoverageRow[] = SURFACES
    .filter((surface) => options.surface === undefined || options.surface === surface)
    .map((surface) => {
      const rows = all.filter((record) => record.surface === surface);
      const applied = rows.filter((record) => record.state !== 'PROPOSED' && record.state !== 'ELIGIBLE');
      const changed = rows.filter((record) => record.state !== 'PROPOSED' && record.state !== 'ELIGIBLE' && record.state !== 'APPLIED');
      const consumers = [...new Set(rows.map((record) => record.runtimeConsumer).filter((value): value is string => typeof value === 'string' && value.length > 0))];
      return {
        surface,
        recorded: rows.length,
        appliedLevers: [...new Set(applied.map((record) => record.lever))].sort(),
        behaviorChangedLevers: [...new Set(changed.map((record) => record.lever))].sort(),
        proven: rows.filter((record) => record.state === 'PROVEN').length,
        inconclusive: rows.filter((record) => record.state === 'INCONCLUSIVE').length,
        regressed: rows.filter((record) => record.state === 'REGRESSED').length,
        runtimeConsumers: consumers,
        note: rows.length === 0
          ? 'No runtime-consumed intervention recorded on this surface yet.'
          : changed.length === 0
            ? 'Records exist, but no run has demonstrated an observable behavioral difference yet.'
            : consumers.length === 0
              ? 'Behavioral difference recorded without a named runtime consumer; inspect before trusting.'
              : `${changed.length} record(s) reached BEHAVIOR_CHANGED; impact is evaluated only with matched outcomes.`,
      };
    });

  const limit = Math.max(1, Math.min(500, options.limit ?? 200));
  const interventions: ObservatoryInterventionRow[] = filtered
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, limit)
    .map((record) => ({
      id: record.id,
      interventionId: record.interventionId,
      source: record.source,
      lever: record.lever,
      surface: record.surface,
      taskCategory: record.taskCategory,
      state: record.state,
      arm: record.arm,
      evidenceClass: record.evidenceClass,
      policyArtifactId: record.policyArtifactId,
      policyVersion: record.policyVersion,
      baselineBehavior: record.baselineBehavior,
      appliedBehavior: record.appliedBehavior,
      behavioralDifference: record.behavioralDifference,
      runtimeConsumer: record.runtimeConsumer,
      evaluationStatus: record.evaluationStatus,
      impact: record.impact,
      why: record.decisionProvenance.why,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }));

  const impacts = filtered
    .filter((record) => record.impact !== null)
    .map((record) => ({
      ...(record.impact as ImpactEvaluation),
      interventionId: record.interventionId,
      source: record.source,
      lever: record.lever,
      surface: record.surface,
    }));

  const [candidates, experiments, artifacts, activations, experiences, lessons, procedures] = await Promise.all([
    scoped<ScopedRow>(store, 'candidates', scope),
    scoped<ScopedRow>(store, 'experiments', scope),
    scoped<ScopedRow>(store, 'artifacts', scope),
    scoped<ScopedRow>(store, 'activations', scope),
    scoped<ScopedRow>(store, 'experiences', scope),
    scoped<ScopedRow>(store, 'lessons', scope),
    scoped<ScopedRow>(store, 'procedures', scope),
  ]);

  const candidateStatus = countBy(candidates, (row) => row.status ?? 'unknown');
  const artifactStatus = countBy(artifacts, (row) => row.status ?? 'unknown');
  const selfImprovement: ObservatorySelfImprovement = {
    detectedWeaknesses: candidates
      .filter((row) => typeof row.problem === 'string')
      .slice(-20)
      .map((row) => ({
        id: String((row as { id?: unknown }).id ?? ''),
        problem: row.problem ?? '',
        status: row.status ?? 'unknown',
        result: resultVerdict(row),
        weaknessId: row.weaknessId ?? null,
      })),
    candidates: candidateStatus,
    experiments: experiments.length,
    artifacts: artifactStatus,
    activations: activations.filter((row) => row.action === 'activate').length,
    rollbacks: activations.filter((row) => row.action === 'rollback').length,
    approved: (candidateStatus.promoted ?? 0) + (candidateStatus.approved ?? 0),
    rejected: (candidateStatus.rejected ?? 0) + (candidateStatus.failed ?? 0),
  };

  const learningRecords = all.filter((record) => record.source === 'continual_learning');
  const continualLearning: ObservatoryContinualLearning = {
    experiences: experiences.length,
    lessons: {
      total: lessons.length,
      pending: lessons.filter((row) => row.status === 'pending').length,
      adopted: lessons.filter((row) => row.status === 'adopted').length,
      retired: lessons.filter((row) => row.status === 'retired').length,
      applied: lessons.reduce((sum, row) => sum + (row.appliedCount ?? 0), 0),
      helped: lessons.reduce((sum, row) => sum + (row.helpedCount ?? 0), 0),
      hurt: lessons.reduce((sum, row) => sum + (row.hurtCount ?? 0), 0),
    },
    procedures: {
      total: procedures.length,
      candidate: procedures.filter((row) => row.status === 'candidate').length,
      adopted: procedures.filter((row) => row.status === 'adopted').length,
      retired: procedures.filter((row) => row.status === 'retired').length,
    },
    retrieval: {
      exposure: learningRecords.filter((record) => record.state !== 'PROPOSED').length,
      behaviorChanged: learningRecords.filter((record) => record.state !== 'PROPOSED' && record.state !== 'ELIGIBLE' && record.state !== 'APPLIED').length,
      proven: learningRecords.filter((record) => record.state === 'PROVEN').length,
      inconclusive: learningRecords.filter((record) => record.state === 'INCONCLUSIVE').length,
    },
  };

  const rlmRecords = all.filter((record) => record.source === 'rlm');
  const strategies: ObservatoryRlm['strategies'] = {};
  for (const record of rlmRecords) {
    const text = record.appliedBehavior ?? record.baselineBehavior;
    const match = /strategy\s+([a-z_]+)/i.exec(text);
    const strategy = match?.[1] ?? (record.arm === 'control' ? 'direct' : 'unknown');
    const bucket = strategies[strategy] ?? { runs: 0, recursive: 0, behaviorChanged: 0, proven: 0, inconclusive: 0, regressed: 0 };
    bucket.runs += 1;
    if (record.arm !== 'control') bucket.recursive += 1;
    if (record.state !== 'ELIGIBLE' && record.state !== 'PROPOSED') bucket.behaviorChanged += 1;
    if (record.state === 'PROVEN') bucket.proven += 1;
    if (record.state === 'INCONCLUSIVE') bucket.inconclusive += 1;
    if (record.state === 'REGRESSED') bucket.regressed += 1;
    strategies[strategy] = bucket;
  }
  const rlm: ObservatoryRlm = {
    recorded: rlmRecords.length,
    recursiveRuns: rlmRecords.filter((record) => record.arm !== 'control').length,
    directRuns: rlmRecords.filter((record) => record.arm === 'control').length,
    strategies,
  };

  const apniRecords = all.filter((record) => record.source === 'apni');
  const byLever: ObservatoryApni['byLever'] = {};
  for (const record of apniRecords) {
    const bucket = byLever[record.lever] ?? { proposed: 0, eligible: 0, applied: 0, behaviorChanged: 0, proven: 0, inconclusive: 0, regressed: 0 };
    bucket.proposed += 1;
    if (record.state !== 'PROPOSED') bucket.eligible += 1;
    if (record.state !== 'PROPOSED' && record.state !== 'ELIGIBLE') bucket.applied += 1;
    if (record.state !== 'PROPOSED' && record.state !== 'ELIGIBLE' && record.state !== 'APPLIED') bucket.behaviorChanged += 1;
    if (record.state === 'PROVEN') bucket.proven += 1;
    if (record.state === 'INCONCLUSIVE') bucket.inconclusive += 1;
    if (record.state === 'REGRESSED') bucket.regressed += 1;
    byLever[record.lever] = bucket;
  }
  const apni: ObservatoryApni = {
    recorded: apniRecords.length,
    applied: apniRecords.filter((record) => record.state !== 'PROPOSED' && record.state !== 'ELIGIBLE').length,
    behaviorChanged: apniRecords.filter((record) => record.state !== 'PROPOSED' && record.state !== 'ELIGIBLE' && record.state !== 'APPLIED').length,
    proven: apniRecords.filter((record) => record.state === 'PROVEN').length,
    byLever,
  };

  return {
    generatedAt: now(),
    scope,
    filters: { surface: options.surface ?? null, evidenceClass: options.evidenceClass ?? null },
    evidenceNotice: 'Every number is derived from stored records. Runtime records describe actual runs; deterministic_integration, simulated and synthetic records are tests or simulations and are not real-provider evidence. PROVEN or REGRESSED requires a matched treated/control comparison on a shared verified quality channel. No universal intelligence score is computed.',
    evidenceClasses: ['runtime', 'real_provider', 'human_reviewed', 'deterministic_integration', 'simulated', 'synthetic'],
    summary,
    coverageMatrix,
    interventions,
    impacts,
    selfImprovement,
    continualLearning,
    rlm,
    apni,
  };
}
