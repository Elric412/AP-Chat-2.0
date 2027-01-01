/**
 * Pillar 7 — Causal & Procedural Memory.
 *
 * Extends the existing memory system instead of adding a second one: an episode
 * is structured, privacy-conscious, and maps onto a Palimpsest record through
 * `episodeMemoryContent`. Three layers stay distinct — episodic, procedural and
 * causal. An association is never reported as a cause.
 *
 * Consent is checked at the write boundary. When recording is disabled the
 * engine refuses; it does not record and hide the record.
 */

import type {
  BudgetLimits,
  CausalHypothesis,
  Episode,
  EvidenceId,
  Procedure,
  ProcedureStep,
} from './types';
import { budget } from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { clamp01, hashJson, refusal, round, unique } from './util';

export interface MemoryConsent {
  readonly allowRecording: boolean;
  readonly allowRetrieval: boolean;
  readonly scope: 'user' | 'tenant' | 'none';
  readonly policy: string;
}

export const CONSUMED_POLICY: MemoryConsent = {
  allowRecording: false,
  allowRetrieval: false,
  scope: 'none',
  policy: 'memory-disabled',
};

export interface EpisodeInput {
  readonly missionId: string;
  readonly goal: string;
  readonly projectId: string;
  readonly environmentRevision: string;
  readonly preconditions: readonly string[];
  readonly capabilities: readonly string[];
  readonly strategy: string;
  readonly actions: readonly string[];
  readonly verifications: readonly string[];
  readonly failures: readonly string[];
  readonly outcome: Episode['outcome'];
  readonly cost: BudgetLimits;
  readonly evidenceIds: readonly EvidenceId[];
}

export type MemoryDecision<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly detail: string };

/** The record shape the existing Palimpsest engine already understands. */
export interface MemoryRecordDraft {
  readonly scope: 'episodic' | 'semantic';
  readonly kind: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly salience: number;
}

export function episodeMemoryContent(episode: Episode): MemoryRecordDraft {
  return {
    scope: 'episodic',
    kind: 'execution_episode',
    content: [
      `Goal: ${episode.goal}`,
      `Environment: ${episode.environment.projectId}@${episode.environment.revision}`,
      `Strategy: ${episode.strategy}`,
      `Outcome: ${episode.outcome}`,
      episode.failures.length > 0 ? `Failures: ${episode.failures.join('; ')}` : null,
      episode.verifications.length > 0 ? `Verified by: ${episode.verifications.join('; ')}` : null,
    ]
      .filter((line) => line !== null)
      .join('\n'),
    tags: ['episode', episode.outcome, episode.environment.projectId],
    salience: episode.outcome === 'success' ? 0.6 : 0.4,
  };
}

function normalize(value: string): readonly string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2);
}

export function similarity(a: string, b: string): number {
  const left = new Set(normalize(a));
  const right = new Set(normalize(b));
  if (left.size === 0 || right.size === 0) return 0;
  let hits = 0;
  for (const token of left) if (right.has(token)) hits += 1;
  return round(hits / Math.max(left.size, right.size), 3);
}

export interface ProcedureQuery {
  readonly goal: string;
  readonly projectId: string;
  readonly environmentRevision: string;
  readonly preconditions: readonly string[];
  readonly capabilities: readonly string[];
  readonly now: number;
}

export interface ProcedureMatch {
  readonly procedure: Procedure;
  readonly score: number;
  readonly reasons: readonly string[];
}

export class CausalMemory {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
  ) {}

  recordEpisode(input: EpisodeInput, consent: MemoryConsent): MemoryDecision<Episode> {
    if (!consent.allowRecording || consent.scope === 'none') {
      return refusal('memory_consent_denied', `episode recording refused by ${consent.policy}`);
    }
    const episode: Episode = {
      id: this.ports.nextId('epi'),
      missionId: input.missionId,
      goal: input.goal,
      environment: { projectId: input.projectId, revision: input.environmentRevision },
      preconditions: [...input.preconditions],
      capabilities: [...input.capabilities],
      strategy: input.strategy,
      actions: [...input.actions],
      verifications: [...input.verifications],
      failures: [...input.failures],
      outcome: input.outcome,
      cost: budget(input.cost),
      evidenceIds: [...input.evidenceIds],
      consent: { recorded: true, scope: consent.scope, policy: consent.policy },
      createdAt: this.ports.clock.now(),
    };
    this.store.put('episodes', episode.id, episode);
    return { ok: true, value: episode };
  }

  episodes(missions?: readonly string[]): Episode[] {
    const all = this.store.list('episodes');
    return missions ? all.filter((episode) => missions.includes(episode.missionId)) : all;
  }

  /**
   * Compress repeated experience into candidate procedures. One execution is
   * never enough: at least two successes with a consistent strategy are
   * required, otherwise every task would become a "skill".
   */
  deriveProcedures(consent: MemoryConsent): readonly Procedure[] {
    if (!consent.allowRecording) return [];
    const groups = new Map<string, Episode[]>();
    for (const episode of this.episodes()) {
      const key = hashJson({ strategy: episode.strategy.trim().toLowerCase() });
      (groups.get(key) ?? groups.set(key, []).get(key) ?? []).push(episode);
    }
    const created: Procedure[] = [];
    for (const [, group] of groups) {
      const successes = group.filter((episode) => episode.outcome === 'success');
      if (successes.length < 2) continue;
      const first = successes[0];
      if (!first) continue;
      // Identity of a procedure is its action sequence, not its label: two
      // different strategies that share a name stay separate versions of none.
      const existing = this.store.list('procedures').find(
        (procedure) =>
          procedure.steps.length === first.actions.length &&
          procedure.steps.every((step, index) => step.action === first.actions[index]),
      );
      if (existing && group.length <= existing.evaluations.length) continue;
      const steps: ProcedureStep[] = first.actions.map((action, index) => ({
        order: index + 1,
        action,
        capability: first.capabilities[index] ?? null,
        verification: first.verifications[index] ?? null,
      }));
      const procedure: Procedure = {
        id: existing?.id ?? this.ports.nextId('prc'),
        name: `${first.strategy} (${successes.length} verified uses)`,
        version: existing ? existing.version + 1 : 1,
        goalPattern: first.goal,
        preconditions: unique(group.flatMap((episode) => episode.preconditions)),
        applicability: unique(group.map((episode) => `${episode.environment.projectId}@${episode.environment.revision}`)),
        steps,
        requiredCapabilities: unique(group.flatMap((episode) => episode.capabilities)),
        expectedEffects: unique(first.verifications),
        verification: unique(group.flatMap((episode) => episode.verifications)),
        failureModes: unique(group.flatMap((episode) => episode.failures)),
        evidenceIds: unique(group.flatMap((episode) => episode.evidenceIds)),
        confidence: round(successes.length / group.length, 2),
        createdAt: this.ports.clock.now(),
        lastValidatedAt: this.ports.clock.now(),
        evaluations: group.map((episode) => ({
          task: episode.missionId,
          environmentRevision: episode.environment.revision,
          success: episode.outcome === 'success',
        })),
        status: 'candidate',
      };
      this.store.put('procedures', procedure.id, procedure);
      created.push(procedure);
      journalEvent(this.store, procedure.createdAt, 'procedure_learned', `Procedure ${procedure.name} v${procedure.version}`, {
        payload: { confidence: procedure.confidence, uses: successes.length },
      });
    }
    return created;
  }

  /**
   * Promote a candidate only when it worked in at least two distinct
   * environments (transfer), repeated at least twice, with a good rate.
   */
  validateProcedure(id: string): MemoryDecision<Procedure> {
    const procedure = this.store.get('procedures', id);
    if (!procedure) return refusal('unknown_procedure', id);
    const environments = unique(procedure.evaluations.map((evaluation) => evaluation.environmentRevision));
    const successes = procedure.evaluations.filter((evaluation) => evaluation.success).length;
    const rate = procedure.evaluations.length === 0 ? 0 : successes / procedure.evaluations.length;
    if (procedure.evaluations.length < 2) return refusal('insufficient_evidence', 'needs at least two evaluations');
    if (environments.length < 2) return refusal('no_transfer', 'the procedure has only ever run in one environment');
    if (rate < 0.6) return refusal('low_confidence', `success rate ${round(rate, 2)} is below 0.6`);
    const next: Procedure = { ...procedure, status: 'validated', confidence: round(rate, 2), lastValidatedAt: this.ports.clock.now() };
    this.store.put('procedures', id, next);
    return { ok: true, value: next };
  }

  recordEvaluation(id: string, evaluation: { readonly task: string; readonly environmentRevision: string; readonly success: boolean }): MemoryDecision<Procedure> {
    const procedure = this.store.get('procedures', id);
    if (!procedure) return refusal('unknown_procedure', id);
    const evaluations = [...procedure.evaluations, evaluation];
    const successes = evaluations.filter((item) => item.success).length;
    const confidence = round(successes / evaluations.length, 2);
    const next: Procedure = {
      ...procedure,
      evaluations,
      confidence,
      status: confidence < 0.4 ? 'retired' : procedure.status,
      lastValidatedAt: evaluation.environmentRevision === procedure.evaluations[procedure.evaluations.length - 1]?.environmentRevision
        ? procedure.lastValidatedAt
        : this.ports.clock.now(),
    };
    this.store.put('procedures', id, next);
    return { ok: true, value: next };
  }

  /**
   * Revise rather than trust: when the environment moves, procedures that only
   * ran on an older revision lose confidence and may retire.
   */
  invalidateForEnvironment(projectId: string, newRevision: string): readonly string[] {
    const changed: string[] = [];
    for (const procedure of this.store.list('procedures')) {
      const relevant = procedure.applicability.some((entry) => entry.startsWith(`${projectId}@`));
      if (!relevant) continue;
      if (procedure.applicability.every((entry) => entry.endsWith(`@${newRevision}`))) continue;
      const confidence = round(procedure.confidence * 0.75, 2);
      const next: Procedure = {
        ...procedure,
        confidence,
        status: confidence < 0.4 ? 'retired' : procedure.status,
      };
      this.store.put('procedures', procedure.id, next);
      changed.push(procedure.id);
    }
    return changed;
  }

  /** Retrieval is scored on goal, environment, success history and freshness. */
  retrieve(query: ProcedureQuery): readonly ProcedureMatch[] {
    const matches: ProcedureMatch[] = [];
    for (const procedure of this.store.list('procedures')) {
      if (procedure.status === 'retired') continue;
      const reasons: string[] = [];
      const goalScore = similarity(query.goal, `${procedure.goalPattern} ${procedure.name}`);
      if (goalScore < 0.2) continue;
      reasons.push(`goal similarity ${goalScore}`);
      const envMatch = procedure.applicability.some((entry) => entry.startsWith(`${query.projectId}@`));
      const revisionMatch = procedure.applicability.some((entry) => entry === `${query.projectId}@${query.environmentRevision}`);
      if (envMatch) reasons.push('project match');
      const missingCapabilities = procedure.requiredCapabilities.filter((capability) => !query.capabilities.includes(capability));
      if (missingCapabilities.length > 0) continue;
      const missingPreconditions = procedure.preconditions.filter((precondition) => !query.preconditions.includes(precondition));
      if (missingPreconditions.length > 1) continue;
      const ageDays = Math.max(0, (query.now - procedure.lastValidatedAt) / 86_400_000);
      const freshness = clamp01(1 - ageDays / 180);
      const statusBonus = procedure.status === 'validated' ? 0.3 : 0.1;
      const score = round(clamp01(goalScore * 0.45 + procedure.confidence * 0.3 + (revisionMatch ? 0.15 : envMatch ? 0.08 : 0) + freshness * 0.1 + statusBonus * 0.05), 3);
      if (missingPreconditions.length === 1) reasons.push('one precondition unverified');
      reasons.push(`status ${procedure.status}, confidence ${procedure.confidence}`);
      matches.push({ procedure, score, reasons });
    }
    return matches.sort((a, b) => b.score - a.score);
  }

  /**
   * A cause needs intervention evidence. Without an intervention and a control
   * observation the strongest label available is `association`.
   */
  recordCausal(input: {
    readonly statement: string;
    readonly intervention: string | null;
    readonly outcome: string;
    readonly evidenceIds: readonly EvidenceId[];
    readonly hasControl: boolean;
    readonly replications: number;
  }): CausalHypothesis {
    const controlled = input.intervention !== null && input.hasControl && input.replications >= 2;
    const strength = controlled
      ? round(clamp01(0.5 + Math.min(0.4, input.replications * 0.1)), 2)
      : input.intervention !== null
        ? 0.35
        : 0.2;
    const hypothesis: CausalHypothesis = {
      id: this.ports.nextId('cau'),
      statement: input.statement,
      kind: controlled ? 'causal' : 'association',
      intervention: input.intervention,
      outcome: input.outcome,
      evidenceIds: [...input.evidenceIds],
      strength,
      createdAt: this.ports.clock.now(),
    };
    this.store.put('causal', hypothesis.id, hypothesis);
    return hypothesis;
  }

  causalFindings(): CausalHypothesis[] {
    return this.store.list('causal');
  }

  procedures(): Procedure[] {
    return this.store.list('procedures');
  }

  getProcedure(id: string): Procedure | null {
    return this.store.get('procedures', id);
  }
}
