/**
 * Pillar 4 — Counterfactual Execution.
 *
 * Rehearsal compares genuinely different approaches in isolation before one is
 * promoted. Two rules are structural rather than advisory:
 *
 *   1. A rehearsal without an isolation verdict from the real sandbox is
 *      refused. A git worktree is a convenience, not a security boundary.
 *   2. Promotion needs an evaluation performed by a runner that is not the
 *      candidate's generator, and the winner must pass its own deterministic
 *      checks. Generating the most code wins nothing.
 */

import type {
  CandidateEvaluation,
  CandidateSpec,
  EvaluationCriterion,
  RehearsalResult,
  RehearsalSelection,
  RehearsalSpec,
} from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { clamp01, refusal, round } from './util';

export type RehearsalDecision<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export interface RehearsalDraft {
  readonly missionId: string;
  readonly objectiveId: string;
  readonly baseRevision: string;
  readonly goal: string;
  readonly criteria: readonly EvaluationCriterion[];
  readonly candidates: readonly CandidateSpec[];
  readonly isolation: RehearsalSpec['isolation'];
  readonly allowedEffects: RehearsalSpec['allowedEffects'];
  readonly budget: RehearsalSpec['budget'];
}

export function defineRehearsal(draft: RehearsalDraft, id: string): RehearsalDecision<RehearsalSpec> {
  if (!draft.goal.trim()) return refusal('invalid_rehearsal', 'goal is required');
  if (draft.candidates.length < 2) return refusal('too_few_candidates', 'rehearsal needs at least two meaningful candidates');
  if (draft.candidates.length > 4) return refusal('too_many_candidates', 'more than four candidates is compute without comparison value');
  const ids = new Set(draft.candidates.map((candidate) => candidate.id));
  if (ids.size !== draft.candidates.length) return refusal('duplicate_candidate', 'candidate ids must be unique');
  const labels = new Set(draft.candidates.map((candidate) => candidate.label.trim().toLowerCase()));
  if (labels.size !== draft.candidates.length) return refusal('duplicate_candidate', 'candidates must be meaningfully different');
  if (draft.criteria.length === 0) return refusal('invalid_rehearsal', 'evaluation criteria are required');
  if (draft.criteria.some((criterion) => criterion.weight <= 0)) return refusal('invalid_criteria', 'weights must be positive');
  if (!draft.isolation.isolated) {
    return refusal('isolation_unavailable', `candidate execution is not isolated: ${draft.isolation.detail}`);
  }
  if (draft.allowedEffects.some((effect) => effect === 'non_idempotent_write')) {
    return refusal('unsafe_effect', 'a rehearsal may not permit irreversible external effects');
  }
  return {
    ok: true,
    value: {
      id,
      missionId: draft.missionId,
      objectiveId: draft.objectiveId,
      baseRevision: draft.baseRevision,
      goal: draft.goal,
      criteria: [...draft.criteria],
      candidates: draft.candidates.map((candidate) => ({ ...candidate, changes: [...candidate.changes] })),
      isolation: draft.isolation,
      allowedEffects: [...draft.allowedEffects],
      budget: draft.budget,
    },
  };
}

function normalized(metric: number, criterion: EvaluationCriterion): number {
  if (!Number.isFinite(metric)) return 0;
  const scaled = clamp01(criterion.direction === 'higher' ? metric : 1 - metric);
  if (scaled < criterion.floor) return 0;
  return scaled;
}

function weightedScore(candidate: CandidateEvaluation, criteria: readonly EvaluationCriterion[]): number {
  const total = criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  if (total <= 0) return 0;
  const score = criteria.reduce(
    (sum, criterion) => sum + criterion.weight * normalized(candidate.metrics[criterion.key] ?? 0, criterion),
    0,
  );
  return round(score / total, 4);
}

function dominates(a: CandidateEvaluation, b: CandidateEvaluation, criteria: readonly EvaluationCriterion[]): boolean {
  let strictlyBetter = false;
  for (const criterion of criteria) {
    const av = normalized(a.metrics[criterion.key] ?? 0, criterion);
    const bv = normalized(b.metrics[criterion.key] ?? 0, criterion);
    if (av < bv) return false;
    if (av > bv) strictlyBetter = true;
  }
  return strictlyBetter;
}

export function selectCandidate(spec: RehearsalSpec, evaluations: readonly CandidateEvaluation[]): RehearsalSelection {
  const rejected: { candidateId: string; reason: string }[] = [];
  const byId = new Map(evaluations.map((evaluation) => [evaluation.candidateId, evaluation]));
  for (const candidate of spec.candidates) {
    const evaluation = byId.get(candidate.id);
    if (!evaluation) rejected.push({ candidateId: candidate.id, reason: 'no evaluation recorded' });
    else if (!evaluation.ran) rejected.push({ candidateId: candidate.id, reason: 'evaluation did not run' });
    else if (evaluation.ranBy === 'candidate') rejected.push({ candidateId: candidate.id, reason: 'candidate evaluated itself' });
    else if (evaluation.failures.length > 0) rejected.push({ candidateId: candidate.id, reason: `failed checks: ${evaluation.failures.join(', ')}` });
  }
  const viable = evaluations.filter((evaluation) => !rejected.some((entry) => entry.candidateId === evaluation.candidateId));
  const scores: Record<string, number> = {};
  for (const evaluation of evaluations) scores[evaluation.candidateId] = weightedScore(evaluation, spec.criteria);
  if (viable.length === 0) {
    return { method: 'weighted', winnerId: null, scores, rejected, reasons: ['no candidate passed its own deterministic checks'] };
  }
  let winner = viable[0];
  if (!winner) return { method: 'weighted', winnerId: null, scores, rejected, reasons: ['no viable candidate'] };
  for (const evaluation of viable.slice(1)) {
    if (dominates(evaluation, winner, spec.criteria)) winner = evaluation;
  }
  const tied = viable.filter((evaluation) => evaluation !== winner && !dominates(winner, evaluation, spec.criteria) && !dominates(evaluation, winner, spec.criteria));
  const reasons: string[] = [];
  if (tied.length > 0) {
    // Pareto-equivalent: fall back to the weighted score, and say so.
    const best = viable.reduce((current, evaluation) => (scores[evaluation.candidateId] > scores[current.candidateId] ? evaluation : current), winner);
    winner = best;
    reasons.push('candidates were Pareto-equivalent; weighted score decided');
  }
  reasons.push(`${winner.candidateId} scored ${scores[winner.candidateId]}`);
  if (winner.failures.length > 0) reasons.push('winner has recorded failures and may not be promoted');
  return {
    method: tied.length > 0 ? 'weighted' : 'pareto',
    winnerId: winner.candidateId,
    scores,
    rejected,
    reasons,
  };
}

export interface PromotionGate {
  readonly approved: boolean;
  readonly approvedBy: string | null;
  /** Echo of the diff base, so promotion cannot silently target another revision. */
  readonly baseRevision: string;
}

export function promoteResult(spec: RehearsalSpec, result: RehearsalResult, gate: PromotionGate, at: number): RehearsalDecision<RehearsalResult> {
  if (!result.selection.winnerId) return refusal('no_winner', 'no candidate is eligible for promotion');
  const winner = result.evaluations.find((evaluation) => evaluation.candidateId === result.selection.winnerId);
  if (!winner || winner.failures.length > 0) return refusal('winner_failed', 'the selected candidate failed a deterministic check');
  if (!gate.approved) return refusal('approval_missing', 'promotion requires explicit approval');
  if (gate.baseRevision !== spec.baseRevision) {
    return refusal('revision_drift', `promotion targets ${gate.baseRevision}, rehearsal was cut from ${spec.baseRevision}`);
  }
  return { ok: true, value: { ...result, promoted: true, at } };
}

export function evaluateRehearsal(spec: RehearsalSpec, evaluations: readonly CandidateEvaluation[], at: number = Date.now()): RehearsalResult {
  const selection = selectCandidate(spec, evaluations);
  return { specId: spec.id, evaluations: [...evaluations], selection, promoted: false, at };
}

export class RehearsalEngine {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
  ) {}

  define(draft: RehearsalDraft): RehearsalDecision<RehearsalSpec> {
    return defineRehearsal(draft, this.ports.nextId('rhr'));
  }

  evaluate(spec: RehearsalSpec, evaluations: readonly CandidateEvaluation[]): RehearsalResult {
    const result = evaluateRehearsal(spec, evaluations, this.ports.clock.now());
    const selection = result.selection;
    this.store.put('rehearsals', spec.id, result);
    journalEvent(this.store, result.at, 'rehearsal_completed', `Rehearsal ${spec.id}: ${selection.winnerId ?? 'no winner'}`, {
      missionId: spec.missionId,
      payload: { candidates: evaluations.length, method: selection.method, promoted: false },
    });
    return result;
  }

  promote(spec: RehearsalSpec, result: RehearsalResult, gate: PromotionGate): RehearsalDecision<RehearsalResult> {
    const promoted = promoteResult(spec, result, gate, this.ports.clock.now());
    if (!promoted.ok) return promoted;
    this.store.put('rehearsals', spec.id, promoted.value);
    journalEvent(this.store, promoted.value.at, 'rehearsal_completed', `Promoted ${promoted.value.selection.winnerId ?? 'none'}`, {
      missionId: spec.missionId,
      payload: { approvedBy: gate.approvedBy ?? 'unknown' },
    });
    return promoted;
  }

  get(id: string): RehearsalResult | null {
    return this.store.get('rehearsals', id);
  }
}
