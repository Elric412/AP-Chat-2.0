/**
 * Effectiveness ledger.
 *
 * Persisted on the existing intelligence store (`interventions` collection).
 * Writes are idempotent by `idempotencyKey`, states never move backwards, and
 * exposure (recorded), consumption (applied), behavioral change and impact are
 * tracked as distinct counts. No raw prompt or transcript is persisted.
 */

import type { IntelligenceStore, TaskCategory } from '../types';
import {
  advanceIntervention,
  createInterventionRecord,
  evaluationStatusForState,
  stateOrder,
  type CreateInterventionInput,
  type EvidenceClass,
  type ImpactEvaluation,
  type InterventionPatch,
  type InterventionRecord,
  type InterventionState,
  type OutcomeQualityAssessment,
  type QualityChannelKind,
  type ResourceConsumption,
} from './types';
import { evaluateImpactPair, type ImpactEvaluationOptions } from './attribution';

export interface InterventionWriteResult {
  readonly record: InterventionRecord;
  readonly created: boolean;
  readonly changed: boolean;
}

export interface EffectivenessSummary {
  readonly scope: string;
  readonly total: number;
  readonly exposure: number;
  readonly applied: number;
  readonly behaviorChanged: number;
  readonly outcomeObserved: number;
  readonly impactEvaluated: number;
  readonly proven: number;
  readonly inconclusive: number;
  readonly regressed: number;
  readonly bySource: Readonly<Record<string, { total: number; exposure: number; applied: number; behaviorChanged: number; proven: number; inconclusive: number; regressed: number }>>;
  readonly bySurface: Readonly<Record<string, { total: number; applied: number; behaviorChanged: number; proven: number; inconclusive: number; regressed: number; levers: readonly string[] }>>;
  readonly byEvidenceClass: Readonly<Record<string, number>>;
  readonly qualityChannels: Readonly<Record<QualityChannelKind, { passed: number; failed: number; unknown: number; notRun: number }>>;
  readonly resourceTotals: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly latencyMs: number;
    readonly costUsd: number;
    readonly toolCalls: number;
    readonly recursiveOps: number;
  };
  readonly generatedAt: number;
}

const TERMINAL_VERDICTS: ReadonlySet<InterventionState> = new Set(['PROVEN', 'INCONCLUSIVE', 'REGRESSED']);

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sameRecord(a: InterventionRecord, b: InterventionRecord): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Merge a write without ever moving a record's state backwards. */
export function mergeInterventionRecords(
  existing: InterventionRecord | null,
  incoming: InterventionRecord,
): InterventionRecord {
  if (existing === null) return incoming;
  if (stateOrder(existing.state) > stateOrder(incoming.state)) {
    // Keep the further state, but fill in fields the newer write supplies.
    return {
      ...existing,
      ...(existing.outcomeQuality === null && incoming.outcomeQuality !== null ? { outcomeQuality: incoming.outcomeQuality } : {}),
      ...(existing.resourceConsumption === null && incoming.resourceConsumption !== null ? { resourceConsumption: incoming.resourceConsumption } : {}),
      ...(existing.behavioralDifference === null && incoming.behavioralDifference !== null ? { behavioralDifference: incoming.behavioralDifference } : {}),
      updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
    };
  }
  if (stateOrder(existing.state) === stateOrder(incoming.state)) {
    if (incoming.updatedAt < existing.updatedAt) return existing;
    const merged: InterventionRecord = {
      ...existing,
      ...incoming,
      history: incoming.history.length >= existing.history.length ? incoming.history : existing.history,
      createdAt: Math.min(existing.createdAt, incoming.createdAt),
      updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
      outcomeQuality: incoming.outcomeQuality ?? existing.outcomeQuality,
      resourceConsumption: incoming.resourceConsumption ?? existing.resourceConsumption,
      behavioralDifference: incoming.behavioralDifference ?? existing.behavioralDifference,
      appliedBehavior: incoming.appliedBehavior ?? existing.appliedBehavior,
      runtimeConsumer: incoming.runtimeConsumer ?? existing.runtimeConsumer,
      impact: incoming.impact ?? existing.impact,
      independentVerification: incoming.independentVerification ?? existing.independentVerification,
      userFeedback: incoming.userFeedback ?? existing.userFeedback,
    };
    return Object.freeze(sameRecord(existing, merged) ? existing : merged);
  }
  // Forward state move: keep the richer history from both records.
  return Object.freeze({
    ...existing,
    ...incoming,
    history: incoming.history.length >= existing.history.length ? incoming.history : existing.history,
    createdAt: Math.min(existing.createdAt, incoming.createdAt),
    outcomeQuality: incoming.outcomeQuality ?? existing.outcomeQuality,
    resourceConsumption: incoming.resourceConsumption ?? existing.resourceConsumption,
    behavioralDifference: incoming.behavioralDifference ?? existing.behavioralDifference,
    appliedBehavior: incoming.appliedBehavior ?? existing.appliedBehavior,
    runtimeConsumer: incoming.runtimeConsumer ?? existing.runtimeConsumer,
    impact: incoming.impact ?? existing.impact,
    independentVerification: incoming.independentVerification ?? existing.independentVerification,
    userFeedback: incoming.userFeedback ?? existing.userFeedback,
  });
}

export class EffectivenessLedger {
  constructor(
    private readonly store: IntelligenceStore,
    readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async list(): Promise<InterventionRecord[]> {
    const rows = await this.store.list<InterventionRecord>('interventions');
    return rows
      .filter((row) => row.scope === this.scope)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map(clone);
  }

  async get(idempotencyKey: string): Promise<InterventionRecord | null> {
    const rows = await this.list();
    return rows.find((row) => row.idempotencyKey === idempotencyKey) ?? null;
  }

  async forLogicalRun(logicalRunId: string): Promise<InterventionRecord[]> {
    return (await this.list()).filter((row) => row.logicalRunId === logicalRunId);
  }

  async record(input: CreateInterventionInput | InterventionRecord): Promise<InterventionWriteResult> {
    const incoming = 'schemaVersion' in input && 'history' in input
      ? (input as InterventionRecord)
      : createInterventionRecord(input as CreateInterventionInput);
    if (incoming.scope !== this.scope) {
      throw new Error('Refusing to record an intervention for another scope.');
    }
    const existing = await this.get(incoming.idempotencyKey);
    const merged = mergeInterventionRecords(existing, incoming);
    if (existing !== null && sameRecord(existing, merged)) {
      return { record: existing, created: false, changed: false };
    }
    // Persist as a plain object; the memory store freezes its own copy.
    await this.store.upsert('interventions', JSON.parse(JSON.stringify(merged)) as InterventionRecord & { id: string });
    return { record: merged, created: existing === null, changed: true };
  }

  async save(record: InterventionRecord): Promise<InterventionRecord> {
    return (await this.record(record)).record;
  }

  private async mutate(
    idempotencyKey: string,
    mutate: (record: InterventionRecord) => InterventionRecord,
  ): Promise<InterventionRecord | null> {
    const existing = await this.get(idempotencyKey);
    if (existing === null) return null;
    const next = mutate(existing);
    if (sameRecord(existing, next)) return existing;
    await this.store.upsert('interventions', JSON.parse(JSON.stringify(next)) as InterventionRecord & { id: string });
    return next;
  }

  /** Advance one record to a legal next state, or leave it unchanged if rejected. */
  async transition(
    idempotencyKey: string,
    nextState: InterventionState,
    note: string,
    at: number = this.now(),
    patch: InterventionPatch = {},
  ): Promise<InterventionRecord | null> {
    return this.mutate(idempotencyKey, (record) => {
      if (record.state === nextState && patch.impact === undefined && patch.outcomeQuality === undefined) return record;
      try {
        return advanceIntervention(record, nextState, note, at, patch);
      } catch {
        return record;
      }
    });
  }

  /**
   * Attach outcome evidence to a record. Only a record that reached
   * BEHAVIOR_CHANGED advances to OUTCOME_OBSERVED; controls keep their state
   * and still carry the outcome so a matched comparison is possible.
   */
  async recordOutcome(
    idempotencyKey: string,
    input: {
      readonly outcomeQuality: OutcomeQualityAssessment;
      readonly independentVerification?: InterventionRecord['independentVerification'];
      readonly userFeedback?: InterventionRecord['userFeedback'];
      readonly resourceConsumption?: ResourceConsumption | null;
      readonly at?: number;
      readonly note?: string;
    },
  ): Promise<InterventionRecord | null> {
    const at = input.at ?? this.now();
    const existing = await this.get(idempotencyKey);
    if (existing === null) return null;
    const quality = input.outcomeQuality;
    const patch: InterventionPatch = {
      outcomeQuality: quality,
      resourceConsumption: input.resourceConsumption ?? quality.resource,
      ...(input.independentVerification !== undefined ? { independentVerification: input.independentVerification } : {}),
      ...(input.userFeedback !== undefined ? { userFeedback: input.userFeedback } : {}),
    };
    return this.mutate(idempotencyKey, (record) => {
      if (record.state === 'BEHAVIOR_CHANGED') {
        return advanceIntervention(record, 'OUTCOME_OBSERVED', input.note ?? 'terminal execution outcome observed', at, patch);
      }
      if (record.state === 'APPLIED' || record.state === 'ELIGIBLE' || record.state === 'PROPOSED') {
        return Object.freeze({ ...record, ...patch, updatedAt: at });
      }
      return Object.freeze({ ...record, ...patch, updatedAt: at });
    });
  }

  /**
   * Re-evaluate every comparison group that has both treated and control
   * outcomes. A group with insufficient samples stays INCONCLUSIVE; the
   * default is to retain existing behaviour rather than promote an uncertain
   * change.
   */
  async evaluateImpacts(options: ImpactEvaluationOptions = {}): Promise<InterventionRecord[]> {
    const at = options.now ?? this.now();
    const records = await this.list();
    const groups = new Map<string, { treated: InterventionRecord[]; control: InterventionRecord[] }>();
    for (const record of records) {
      if (record.outcomeQuality === null) continue;
      const group = groups.get(record.comparisonKey) ?? { treated: [], control: [] };
      if (record.arm === 'control') group.control.push(record);
      else if (record.arm === 'treated') group.treated.push(record);
      groups.set(record.comparisonKey, group);
    }

    const updated: InterventionRecord[] = [];
    for (const [comparisonKey, group] of groups) {
      if (group.treated.length === 0) continue;
      const impact = evaluateImpactPair({ comparisonKey, treated: group.treated, control: group.control }, { ...options, now: at });
      for (const record of group.treated) {
        if (stateOrder(record.state) < stateOrder('OUTCOME_OBSERVED')) continue;
        if (!this.isEvaluableState(record.state)) continue;
        const verdictState = impact.status === 'proven'
          ? 'PROVEN'
          : impact.status === 'regressed'
            ? 'REGRESSED'
            : 'INCONCLUSIVE';
        try {
          const next = await this.mutate(record.idempotencyKey, (current) => {
            let stepped = current;
            if (current.state === 'OUTCOME_OBSERVED' || current.state === 'BEHAVIOR_CHANGED') {
              stepped = advanceIntervention(current, 'IMPACT_EVALUATED', 'matched outcome comparison evaluated', at);
            }
            if (stepped.state === verdictState) {
              return Object.freeze({
                ...stepped,
                impact,
                evaluationStatus: evaluationStatusForState(verdictState),
                attributionConfidence: confidenceForImpact(impact),
                updatedAt: at,
              });
            }
            return advanceIntervention(stepped, verdictState, impact.reason, at, {
              impact,
              evaluationStatus: evaluationStatusForState(verdictState),
              attributionConfidence: confidenceForImpact(impact),
            });
          });
          if (next) updated.push(next);
        } catch {
          // A record already in a state that cannot transition keeps its old verdict.
        }
      }
    }
    return updated;
  }

  private isEvaluableState(state: InterventionState): boolean {
    return state === 'OUTCOME_OBSERVED'
      || state === 'IMPACT_EVALUATED'
      || TERMINAL_VERDICTS.has(state);
  }

  async summary(): Promise<EffectivenessSummary> {
    const records = await this.list();
    const bySource: Record<string, { total: number; exposure: number; applied: number; behaviorChanged: number; proven: number; inconclusive: number; regressed: number }> = {};
    const bySurface: Record<string, { total: number; applied: number; behaviorChanged: number; proven: number; inconclusive: number; regressed: number; levers: Set<string> }> = {};
    const byEvidenceClass: Record<string, number> = {};
    const qualityChannels: Record<QualityChannelKind, { passed: number; failed: number; unknown: number; notRun: number }> = {
      deterministic_check: { passed: 0, failed: 0, unknown: 0, notRun: 0 },
      independent_verifier: { passed: 0, failed: 0, unknown: 0, notRun: 0 },
      user_acceptance: { passed: 0, failed: 0, unknown: 0, notRun: 0 },
      model_judge: { passed: 0, failed: 0, unknown: 0, notRun: 0 },
      unverified: { passed: 0, failed: 0, unknown: 0, notRun: 0 },
    };
    const resourceTotals = { inputTokens: 0, outputTokens: 0, latencyMs: 0, costUsd: 0, toolCalls: 0, recursiveOps: 0 };
    const counts = {
      exposure: 0,
      applied: 0,
      behaviorChanged: 0,
      outcomeObserved: 0,
      impactEvaluated: 0,
      proven: 0,
      inconclusive: 0,
      regressed: 0,
    };

    for (const record of records) {
      const order = stateOrder(record.state);
      const exposed = order >= stateOrder('ELIGIBLE');
      const applied = order >= stateOrder('APPLIED');
      const changed = order >= stateOrder('BEHAVIOR_CHANGED');
      const observed = record.outcomeQuality !== null || order >= stateOrder('OUTCOME_OBSERVED');
      const evaluated = record.impact !== null;
      const proven = record.state === 'PROVEN';
      const inconclusive = record.state === 'INCONCLUSIVE';
      const regressed = record.state === 'REGRESSED';
      if (exposed) counts.exposure += 1;
      if (applied) counts.applied += 1;
      if (changed) counts.behaviorChanged += 1;
      if (observed) counts.outcomeObserved += 1;
      if (evaluated) counts.impactEvaluated += 1;
      if (proven) counts.proven += 1;
      if (inconclusive) counts.inconclusive += 1;
      if (regressed) counts.regressed += 1;

      const source = bySource[record.source] ?? { total: 0, exposure: 0, applied: 0, behaviorChanged: 0, proven: 0, inconclusive: 0, regressed: 0 };
      source.total += 1;
      if (exposed) source.exposure += 1;
      if (applied) source.applied += 1;
      if (changed) source.behaviorChanged += 1;
      if (proven) source.proven += 1;
      if (inconclusive) source.inconclusive += 1;
      if (regressed) source.regressed += 1;
      bySource[record.source] = source;

      const surface = bySurface[record.surface] ?? { total: 0, applied: 0, behaviorChanged: 0, proven: 0, inconclusive: 0, regressed: 0, levers: new Set<string>() };
      surface.total += 1;
      if (applied) surface.applied += 1;
      if (changed) surface.behaviorChanged += 1;
      if (proven) surface.proven += 1;
      if (inconclusive) surface.inconclusive += 1;
      if (regressed) surface.regressed += 1;
      if (applied) surface.levers.add(record.lever);
      bySurface[record.surface] = surface;

      byEvidenceClass[record.evidenceClass] = (byEvidenceClass[record.evidenceClass] ?? 0) + 1;

      if (record.outcomeQuality) {
        for (const channel of record.outcomeQuality.channels) {
          const bucket = qualityChannels[channel.kind];
          if (channel.status === 'passed') bucket.passed += 1;
          else if (channel.status === 'failed') bucket.failed += 1;
          else if (channel.status === 'unknown') bucket.unknown += 1;
          else bucket.notRun += 1;
        }
      }
      const resource = record.resourceConsumption ?? record.outcomeQuality?.resource ?? null;
      if (resource) {
        resourceTotals.inputTokens += resource.inputTokens;
        resourceTotals.outputTokens += resource.outputTokens;
        resourceTotals.latencyMs += resource.latencyMs;
        resourceTotals.costUsd = Number((resourceTotals.costUsd + resource.costUsd).toFixed(6));
        resourceTotals.toolCalls += resource.toolCalls;
        resourceTotals.recursiveOps += resource.recursiveOps;
      }
    }

    const surfaceOut: Record<string, { total: number; applied: number; behaviorChanged: number; proven: number; inconclusive: number; regressed: number; levers: readonly string[] }> = {};
    for (const [key, value] of Object.entries(bySurface)) {
      surfaceOut[key] = {
        total: value.total,
        applied: value.applied,
        behaviorChanged: value.behaviorChanged,
        proven: value.proven,
        inconclusive: value.inconclusive,
        regressed: value.regressed,
        levers: [...value.levers].sort(),
      };
    }

    return {
      scope: this.scope,
      total: records.length,
      ...counts,
      bySource,
      bySurface: surfaceOut,
      byEvidenceClass,
      qualityChannels,
      resourceTotals,
      generatedAt: this.now(),
    };
  }
}

function confidenceForImpact(impact: ImpactEvaluation): number {
  const total = Math.min(impact.treated.samples, impact.control.samples);
  if (impact.interval === null) return impact.status === 'inconclusive' ? 0.1 : 0.5;
  const width = impact.interval[1] - impact.interval[0];
  const statistical = Math.max(0, 1 - width);
  const sample = Math.min(1, total / 12);
  if (impact.status === 'inconclusive') return Number(Math.min(0.4, (statistical * sample) / 2).toFixed(3));
  return Number(Math.min(0.95, 0.4 + statistical * 0.3 + sample * 0.25).toFixed(3));
}

/** Convenience helper for tests and callers: build a record input from raw parts. */
export function draftIntervention(input: CreateInterventionInput): InterventionRecord {
  return createInterventionRecord(input);
}

export const EFFECTIVENESS_COLLECTION = 'interventions' as const;
export type EffectivenessTaskCategory = TaskCategory;
export type EffectivenessEvidenceClass = EvidenceClass;
