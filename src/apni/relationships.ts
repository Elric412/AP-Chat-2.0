/**
 * Relationship intelligence: which combinations actually work.
 *
 * The graph is typed, sparse and contextual. It is not a bag of weighted edges:
 * `REQUIRES` is a declared dependency, `CORRELATED_WITH` is an observation and
 * `VERIFIED_EFFECTIVE_FOR` needed a controlled comparison. Only the last two
 * feed a runtime recommendation, and only with their causal grade attached.
 *
 * Two guards keep this honest:
 *
 *  - Co-occurrence never strengthens a relationship on its own. Associational
 *    evidence moves strength by a small bounded amount and caps confidence at
 *    0.5, so "a skill was loaded during a successful run" cannot become "the
 *    skill caused the success".
 *  - Learning rates are per relation type (metaplasticity), so a technical
 *    convention does not disappear after one unusual task while a preference
 *    hypothesis can be corrected quickly.
 */

import type {
  ApniTaskType,
  BeliefScope,
  CausalGrade,
  FactorizedScore,
  InteractionEpisode,
  SynapticNodeRef,
  SynapticRelationType,
  SynapticRelationship,
  TurnContext,
} from './types';
import { clamp01, contentId, round } from './util';
import { matchScope } from './preferences';

/** How fast each relation type may move. Metaplastic, not one global rate. */
export const PLASTICITY_RATES: Readonly<Record<SynapticRelationType, number>> = Object.freeze({
  PREFERS_IN_CONTEXT: 0.45,
  EFFECTIVE_FOR: 0.3,
  REQUIRES: 0.2,
  COMPLEMENTS: 0.35,
  REDUCES_FAILURE_FOR: 0.3,
  CORRELATED_WITH: 0.15,
  VERIFIED_EFFECTIVE_FOR: 0.5,
  SUPERSEDES: 0.6,
  INVALIDATED_BY: 0.6,
});

const CAUSAL_WEIGHT: Readonly<Record<CausalGrade, number>> = Object.freeze({
  association: 0.35,
  controlled: 0.7,
  verified: 1,
});

/** Confidence ceiling by causal grade. Association alone never looks certain. */
const CONFIDENCE_CEILING: Readonly<Record<CausalGrade, number>> = Object.freeze({
  association: 0.5,
  controlled: 0.8,
  verified: 0.95,
});

export function relationshipKey(
  ownerId: string,
  type: SynapticRelationType,
  from: SynapticNodeRef,
  to: SynapticNodeRef,
  scope: BeliefScope,
): string {
  return contentId(
    'rel',
    ownerId,
    type,
    from.kind,
    from.id,
    to.kind,
    to.id,
    scope.taskType ?? '-',
    scope.projectId ?? '-',
    scope.interactionMode ?? '-',
    scope.executionStage ?? '-',
  );
}

export function node(kind: SynapticNodeRef['kind'], id: string, label?: string): SynapticNodeRef {
  return { kind, id, label: label ?? id };
}

export interface NewRelationshipInput {
  readonly ownerId: string;
  readonly type: SynapticRelationType;
  readonly from: SynapticNodeRef;
  readonly to: SynapticNodeRef;
  readonly scope: BeliefScope;
  readonly at: number;
  readonly evidenceId: string;
  readonly causal: CausalGrade;
  /** Strength before any observation; declared relations start high. */
  readonly initialStrength?: number;
}

export function newRelationship(input: NewRelationshipInput): SynapticRelationship {
  const causal = input.causal;
  return {
    id: relationshipKey(input.ownerId, input.type, input.from, input.to, input.scope),
    ownerId: input.ownerId,
    type: input.type,
    from: input.from,
    to: input.to,
    scope: input.scope,
    evidenceIds: [input.evidenceId],
    observations: 0,
    successes: 0,
    failures: 0,
    strength: clamp01(input.initialStrength ?? 0.4),
    confidence: 0,
    causal,
    status: 'candidate',
    validFrom: input.at,
    validUntil: null,
    lastEvaluatedAt: input.at,
    history: [{
      at: input.at,
      observationDelta: 0,
      strengthDelta: 0,
      confidenceDelta: 0,
      reason: 'created',
      evidenceIds: [input.evidenceId],
    }],
  };
}

export interface RelationshipObservation {
  readonly at: number;
  readonly success: boolean;
  /** How strong this single observation is; bounded by the caller. */
  readonly weight: number;
  readonly evidenceId: string;
  readonly causal: CausalGrade;
  readonly reason: string;
  /** Minimum observations before the relation may become active. */
  readonly activationSamples: number;
}

/**
 * Update one relationship with one observation.
 *
 * Strength moves toward success/failure at the type's rate; confidence grows
 * with evidence but is capped by how well the causal claim is supported.
 */
export function observeRelationship(
  relationship: SynapticRelationship,
  observation: RelationshipObservation,
): SynapticRelationship {
  if (relationship.status === 'retracted' || relationship.status === 'superseded') return relationship;
  const rate = PLASTICITY_RATES[relationship.type];
  const causalWeight = CAUSAL_WEIGHT[observation.causal];
  const target = observation.success ? 1 : 0;
  const delta = (target - relationship.strength) * rate * causalWeight * clamp01(observation.weight);
  const strength = clamp01(relationship.strength + delta);
  const observations = relationship.observations + 1;
  const successes = relationship.successes + (observation.success ? 1 : 0);
  const failures = relationship.failures + (observation.success ? 0 : 1);
  const agreement = observations === 0 ? 0 : Math.max(successes, failures) / observations;
  const evidenceConfidence = clamp01((observations / (observations + 3)) * (0.6 + 0.4 * agreement));
  const causal: CausalGrade = strongerCausal(relationship.causal, observation.causal);
  const ceiling = CONFIDENCE_CEILING[causal];
  const confidence = round(Math.min(ceiling, evidenceConfidence));
  const disputed = failures > 0 && successes > 0 && Math.min(successes, failures) / observations > 0.4;
  const status: SynapticRelationship['status'] = disputed
    ? 'disputed'
    : observations >= observation.activationSamples && !disputed
      ? 'active'
      : relationship.status === 'active' && !disputed
        ? 'active'
        : 'candidate';

  return {
    ...relationship,
    observations,
    successes,
    failures,
    strength: round(strength),
    confidence,
    causal,
    status,
    lastEvaluatedAt: observation.at,
    evidenceIds: [...new Set([...relationship.evidenceIds, observation.evidenceId])].slice(-40),
    history: [...relationship.history, {
      at: observation.at,
      observationDelta: 1,
      strengthDelta: round(delta),
      confidenceDelta: round(confidence - relationship.confidence),
      reason: observation.reason,
      evidenceIds: [observation.evidenceId],
    }].slice(-30),
  };
}

function strongerCausal(a: CausalGrade, b: CausalGrade): CausalGrade {
  const rank: Record<CausalGrade, number> = { association: 0, controlled: 1, verified: 2 };
  return rank[b] > rank[a] ? b : a;
}

/** Time-decayed effective strength so stale associations fade without erasing history. */
export function effectiveRelationshipStrength(relationship: SynapticRelationship, at: number, halfLifeDays = 90): number {
  const ageMs = Math.max(0, at - relationship.lastEvaluatedAt);
  const freshness = 0.5 ** (ageMs / (halfLifeDays * 86_400_000));
  return round(clamp01(relationship.strength * (0.5 + 0.5 * freshness)));
}

/** Explicit inhibition: a relation the current context should not use. */
export function inhibitRelationship(
  relationship: SynapticRelationship,
  at: number,
  reason: string,
  evidenceId: string,
  permanent = false,
): SynapticRelationship {
  return {
    ...relationship,
    status: permanent ? 'retracted' : 'disputed',
    strength: round(relationship.strength * (permanent ? 0 : 0.5)),
    confidence: round(relationship.confidence * 0.5),
    validUntil: permanent ? at : relationship.validUntil,
    lastEvaluatedAt: at,
    evidenceIds: [...new Set([...relationship.evidenceIds, evidenceId])].slice(-40),
    history: [...relationship.history, {
      at,
      observationDelta: 0,
      strengthDelta: round(relationship.strength * (permanent ? -1 : -0.5)),
      confidenceDelta: round(relationship.confidence * -0.5),
      reason: `${permanent ? 'retracted' : 'inhibited'}: ${reason}`,
      evidenceIds: [evidenceId],
    }].slice(-30),
  };
}

export function supersedeRelationship(
  relationship: SynapticRelationship,
  replacementId: string,
  at: number,
  reason: string,
): SynapticRelationship {
  return {
    ...relationship,
    status: 'superseded',
    validUntil: at,
    lastEvaluatedAt: at,
    history: [...relationship.history, {
      at,
      observationDelta: 0,
      strengthDelta: 0,
      confidenceDelta: 0,
      reason: `superseded by ${replacementId}: ${reason}`,
      evidenceIds: [],
    }].slice(-30),
  };
}

// ── Candidate edges from an episode ──────────────────────────────────────

export interface CandidateRelation {
  readonly type: SynapticRelationType;
  readonly from: SynapticNodeRef;
  readonly to: SynapticNodeRef;
  readonly reason: string;
}

/**
 * The relationships an episode can speak to. This is the only place edges are
 * proposed from experience; each one is still resolved by `observeRelationship`,
 * which decides whether the evidence actually supports it.
 */
export function candidateRelationsForEpisode(episode: InteractionEpisode): CandidateRelation[] {
  const task = node('task', episode.taskType, episode.taskType);
  const project = episode.projectId === null ? null : node('project', episode.projectId);
  const strategy = node('strategy', episode.components.strategy);
  const relations: CandidateRelation[] = [
    { type: 'EFFECTIVE_FOR', from: strategy, to: task, reason: `strategy ${episode.components.strategy} ran a ${episode.taskType} task` },
  ];
  if (episode.components.modelId !== null) {
    relations.push({ type: 'EFFECTIVE_FOR', from: node('model', episode.components.modelId), to: task, reason: `model served a ${episode.taskType} task` });
  }
  if (episode.components.profileId !== null) {
    relations.push({ type: 'EFFECTIVE_FOR', from: node('profile', episode.components.profileId), to: task, reason: `profile served a ${episode.taskType} task` });
  }
  for (const skill of episode.components.skills) {
    relations.push({ type: 'COMPLEMENTS', from: node('skill', skill), to: task, reason: `skill ${skill} was loaded for a ${episode.taskType} task` });
  }
  for (const tool of episode.components.tools) {
    relations.push({ type: 'CORRELATED_WITH', from: node('tool', tool), to: task, reason: `tool ${tool} was used in a ${episode.taskType} task` });
  }
  if (project && episode.components.strategy !== 'direct') {
    relations.push({ type: 'REQUIRES', from: project, to: strategy, reason: `project ${project.id} ran ${episode.taskType} work with ${episode.components.strategy}` });
  }
  return relations;
}

// ── Contextual activation ────────────────────────────────────────────────

export interface ActiveRelationship {
  readonly relationship: SynapticRelationship;
  readonly relevance: number;
  readonly reason: string;
}

/**
 * Select the relationships relevant to this turn.
 *
 * This is the guard against injecting the whole graph into a prompt: only
 * scope-compatible, non-retracted, above-floor edges survive, ranked and cut
 * at a small limit. The compiler turns them into policy decisions; it does not
 * paste the graph into the system message.
 */
export function activateRelationships(
  relationships: readonly SynapticRelationship[],
  context: TurnContext,
  options: { readonly minConfidence?: number; readonly limit?: number } = {},
): ActiveRelationship[] {
  const minConfidence = options.minConfidence ?? 0.35;
  const limit = options.limit ?? 12;
  const queryScope: BeliefScope = {
    taskType: context.taskType,
    projectId: context.projectId,
    interactionMode: context.surface,
    executionStage: context.stage,
  };
  const active: ActiveRelationship[] = [];
  for (const relationship of relationships) {
    if (relationship.ownerId !== context.userId) continue;
    if (relationship.status !== 'active') continue;
    if (relationship.validUntil !== null && relationship.validUntil <= context.at) continue;
    if (relationship.confidence < minConfidence) continue;
    const match = matchScope(relationship.scope, queryScope);
    if (match === null) continue;
    const touch = touchRelevance(relationship, context);
    if (touch === 0) continue;
    const relevance = round(clamp01((0.55 * relationship.strength + 0.45 * relationship.confidence) * touch * (0.8 + 0.2 * (match.specificity > 0 ? 1 : 0))));
    active.push({
      relationship,
      relevance,
      reason: `${relationship.type} via ${relationship.from.kind}:${relationship.from.id} → ${relationship.to.kind}:${relationship.to.id} (${relationship.causal}, n=${relationship.observations})`,
    });
  }
  return active.sort((a, b) => b.relevance - a.relevance).slice(0, limit);
}

/** How strongly the turn itself touches one of the edge's endpoints. */
function touchRelevance(relationship: SynapticRelationship, context: TurnContext): number {
  const wanted: [SynapticNodeRef['kind'], string | null][] = [
    ['user', context.userId],
    ['task', context.taskType],
    ['project', context.projectId],
    ['model', context.modelId],
    ['profile', context.profileId],
  ];
  for (const [kind, id] of wanted) {
    if (id === null) continue;
    if (relationship.from.kind === kind && relationship.from.id === id) return 1;
    if (relationship.to.kind === kind && relationship.to.id === id) return 0.8;
  }
  return 0;
}

/**
 * Sparse factorized score: a component effect, a context effect and one bounded
 * pairwise interaction term. Used to rank recipes and capabilities without
 * materialising every user × task × strategy × capability combination.
 */
export function factorizedScore(
  relationships: readonly SynapticRelationship[],
  taskType: ApniTaskType,
  projectId: string | null,
): FactorizedScore {
  const forTask = relationships.filter((relationship) => relationship.to.kind === 'task' && relationship.to.id === taskType);
  const componentEffect = forTask.length === 0
    ? 0
    : forTask.reduce((total, relationship) => total + relationship.strength * relationship.confidence, 0) / forTask.length;
  const forProject = projectId === null
    ? []
    : relationships.filter((relationship) => relationship.scope.projectId === projectId);
  const contextEffect = forProject.length === 0
    ? 0
    : forProject.reduce((total, relationship) => total + relationship.confidence, 0) / forProject.length;
  const paired = relationships.filter((relationship) => relationship.type === 'COMPLEMENTS' || relationship.type === 'REDUCES_FAILURE_FOR');
  const interaction = paired.length === 0
    ? 0
    : Math.min(0.25, paired.reduce((total, relationship) => total + relationship.strength * relationship.confidence, 0) / paired.length * 0.25);
  const samples = relationships.reduce((total, relationship) => total + relationship.observations, 0);
  return {
    componentEffect: round(componentEffect),
    contextEffect: round(contextEffect),
    interaction: round(interaction),
    total: round(clamp01(componentEffect * 0.5 + contextEffect * 0.3 + interaction)),
    samples,
    note: samples < 4
      ? 'Few observations; the interaction term is capped and the ranking is a recommendation, not a proven optimum.'
      : 'Factorized: shared component effect, context effect, and a bounded interaction term.',
  };
}
