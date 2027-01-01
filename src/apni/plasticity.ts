/**
 * Neuroplasticity: fast correction, slow consolidation, bounded plasticity.
 *
 * Fast path  — deterministic, synchronous, next-turn. An explicit instruction or
 *              a correction is applied immediately because waiting for a batch
 *              would make AP-Chat ignore the user in the very next turn.
 * Slow path  — batched over completed episodes. It may only create *candidate*
 *              proposals; nothing durable changes until an evaluation promotes it.
 *
 * Neither path is Hebbian. Repeated co-occurrence moves a belief by a bounded
 * amount and never converts correlation into a causal claim.
 */

import type {
  AdaptationProposal,
  ApniTaskType,
  BeliefScope,
  InteractionEpisode,
  LearningPolicy,
  PreferenceBelief,
  PreferenceDimension,
  PreferenceOrigin,
  ProposalEvaluation,
} from './types';
import { beliefKey, matchScope, normalizePreferenceValue, type ScopeMatchResult } from './preferences';
import { contentId, round } from './util';

// ── Fast path ────────────────────────────────────────────────────────────

export interface FastSignal {
  readonly dimension: PreferenceDimension;
  readonly value: string;
  readonly quote: string;
  readonly origin: PreferenceOrigin;
  readonly weight: number;
}

/**
 * Implicit preference signals: a request that implies a change in how work is
 * done ("too long", "show more detail"). These are observed evidence, weaker
 * than an explicit instruction, and they are only counted when the request is
 * phrased as a direction — a question about length is not a preference.
 */
const IMPLICIT_NEGATION = /\b(?:don'?t|do not|never|not|avoid|stop|without)\s+(?:(?:want|need|make|be|use|give|show|add|do)\s+)?(?:(?:me|it|us)\s+)?(?:(?:a|an|the|any|some)\s+)?$/i;

const IMPLICIT_RULES: readonly { dimension: PreferenceDimension; value: string; pattern: RegExp; weight: number; guardQuestion?: boolean }[] = [
  { dimension: 'detail_level', value: 'detailed', pattern: /\b(more detail|too (brief|shallow)|expand on|go deeper|deep dive)\b/i, weight: 1 },
  { dimension: 'conciseness', value: 'terse', pattern: /\b(too (long|verbose|wordy)|shorter|be brief|less text|trim it|tl;?dr|no fluff)\b/i, weight: 1 },
  { dimension: 'technical_depth', value: 'deep', pattern: /\b(explain why|the reasoning|internals|under the hood)\b/i, weight: 0.6 },
  { dimension: 'technical_depth', value: 'surface', pattern: /\b(simpler|plain english|no jargon|eli5)\b/i, weight: 1 },
  { dimension: 'output_structure', value: 'bullets', pattern: /\b(in bullets|in bullet points?|bulleted|list format|as bullets)\b/i, weight: 0.8 },
  { dimension: 'output_structure', value: 'tables', pattern: /\b(in a table|as a table|table format)\b/i, weight: 0.8 },
  { dimension: 'explanation_style', value: 'step_by_step', pattern: /\b(step[- ]by[- ]step|walk me through)\b/i, weight: 0.7 },
  { dimension: 'explanation_style', value: 'examples_first', pattern: /\b(show (me )?an example|give (me )?an example)\b/i, weight: 0.6 },
  { dimension: 'delivery_style', value: 'files', pattern: /\b(just (the )?code|only the code|give me the file)\b/i, weight: 1 },
  { dimension: 'explore_alternatives', value: 'always', pattern: /\b(other options|show alternatives|give me alternatives|what else could we)\b/i, weight: 0.7, guardQuestion: true },
  { dimension: 'clarification_frequency', value: 'when_blocking', pattern: /\b(you should have asked|why didn'?t you ask)\b/i, weight: 1 },
  { dimension: 'verification_expectations', value: 'always', pattern: /\b(did you (run|test)|where('?s| is) the (test|proof))\b/i, weight: 1 },
];

export function observeImplicitSignals(text: string): FastSignal[] {
  const signals: FastSignal[] = [];
  for (const rule of IMPLICIT_RULES) {
    const match = rule.pattern.exec(text);
    if (!match) continue;
    if (signals.some((signal) => signal.dimension === rule.dimension)) continue;
    const before = text.slice(Math.max(0, match.index - 36), match.index);
    if (IMPLICIT_NEGATION.test(before)) continue;
    if (rule.guardQuestion && /\balternatives?\s+(to|for)\b/i.test(text.slice(match.index, match.index + 40))) continue;
    const start = Math.max(0, match.index - 32);
    signals.push({
      dimension: rule.dimension,
      value: rule.value,
      quote: text.slice(start, Math.min(text.length, match.index + match[0].length + 32)).slice(0, 200),
      origin: 'observed',
      weight: rule.weight,
    });
  }
  return signals;
}

/** Scope for a fast signal: as specific as the turn allows, never wider. */
export function scopeForTurn(input: {
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly surface: string;
  readonly explicitGlobal: boolean;
}): BeliefScope {
  if (input.explicitGlobal) return { taskType: null, projectId: null, interactionMode: null, executionStage: null };
  return {
    taskType: input.taskType,
    projectId: input.projectId,
    interactionMode: null,
    executionStage: null,
  };
}

// ── Slow path ────────────────────────────────────────────────────────────

export interface ProposalDraft {
  readonly id: string;
  readonly kind: AdaptationProposal['kind'];
  readonly title: string;
  readonly hypothesis: string;
  readonly intervention: string;
  readonly target: AdaptationProposal['target'];
  readonly scope: BeliefScope;
  readonly evidenceIds: readonly string[];
  readonly sampleCount: number;
  readonly confidence: number;
}

export interface SlowPathInput {
  readonly ownerId: string;
  readonly beliefs: readonly PreferenceBelief[];
  readonly episodes: readonly InteractionEpisode[];
  readonly now: number;
  readonly policy: LearningPolicy;
  readonly existingProposalKeys: readonly string[];
}

export interface SlowPathResult {
  readonly proposals: readonly ProposalDraft[];
  readonly promotedCandidates: readonly string[];
  readonly note: string;
}

export function consolidationDue(episodesSinceLast: number, policy: LearningPolicy): boolean {
  return episodesSinceLast >= policy.consolidationWindow;
}

function proposalKey(kind: string, target: string): string {
  return `${kind}:${target}`;
}

/**
 * Batch consolidation over completed episodes and candidate beliefs.
 *
 * It proposes, it does not apply. A candidate belief that reached the sample
 * threshold becomes a proposal a human can promote; a weak one is left alone.
 */
export function consolidate(input: SlowPathInput): SlowPathResult {
  const proposals: ProposalDraft[] = [];
  const promoted: string[] = [];
  const seen = new Set(input.existingProposalKeys);

  for (const belief of input.beliefs) {
    if (belief.ownerId !== input.ownerId) continue;
    if (belief.origin === 'explicit') continue;
    if (belief.status === 'retracted' || belief.status === 'superseded' || belief.status === 'disputed') continue;
    if (belief.sampleCount < input.policy.activationSamples) continue;
    if (belief.confidence < input.policy.runtimeConfidence) continue;
    const key = proposalKey('preference_belief', belief.id);
    if (seen.has(key)) {
      promoted.push(belief.id);
      continue;
    }
    proposals.push({
      id: contentId('proposal', key, String(input.now)),
      kind: 'preference_belief',
      title: `Strengthen ${belief.dimension} = ${belief.value}`,
      hypothesis: `${belief.sampleCount} observations support ${belief.dimension}=${belief.value}; promoting it makes the runtime lever stable instead of turn-local.`,
      intervention: `Mark belief ${belief.id} active and allow it to reach the behaviour compiler at its current scope.`,
      target: { beliefId: belief.id, relationshipId: null, recipeId: null, dimension: belief.dimension, value: belief.value },
      scope: belief.scope,
      evidenceIds: belief.evidenceIds,
      sampleCount: belief.sampleCount,
      confidence: belief.confidence,
    });
    seen.add(key);
  }

  const strategyRuns = new Map<string, InteractionEpisode[]>();
  for (const episode of input.episodes) {
    if (episode.ownerId !== input.ownerId) continue;
    const key = `${episode.taskType}:${episode.components.strategy}`;
    const list = strategyRuns.get(key) ?? [];
    list.push(episode);
    strategyRuns.set(key, list);
  }
  for (const [key, runs] of strategyRuns) {
    if (runs.length < input.policy.relationshipSamples) continue;
    const verified = runs.filter((run) => run.outcome.verified && run.outcome.completed).length;
    const failures = runs.filter((run) => !run.outcome.completed || run.outcome.failureKinds.length > 0).length;
    if (verified / runs.length < 0.75 || verified < input.policy.relationshipSamples) continue;
    const [taskType, strategy] = key.split(':');
    const proposalId = contentId('proposal', 'recipe', key, String(input.now));
    const candidateKey = proposalKey('recipe', key);
    if (seen.has(candidateKey)) continue;
    proposals.push({
      id: proposalId,
      kind: 'recipe',
      title: `Recipe candidate: ${strategy} for ${taskType}`,
      hypothesis: `${verified}/${runs.length} verified runs used ${strategy} for ${taskType} tasks with ${failures} failure(s).`,
      intervention: 'Create a candidate capability recipe from the components these runs shared, then evaluate it on held-out tasks before promotion.',
      target: { beliefId: null, relationshipId: null, recipeId: null, dimension: null, value: strategy },
      scope: { taskType: taskType as ApniTaskType, projectId: runs[0]?.projectId ?? null, interactionMode: null, executionStage: null },
      evidenceIds: runs.flatMap((run) => run.evidenceIds).slice(-20),
      sampleCount: runs.length,
      confidence: round(Math.min(0.85, verified / runs.length)),
    });
    seen.add(candidateKey);
  }

  return {
    proposals,
    promotedCandidates: promoted,
    note: proposals.length === 0
      ? `No candidate reached the promotion threshold (${input.policy.activationSamples} observations, confidence ${input.policy.runtimeConfidence}).`
      : `${proposals.length} candidate adaptation(s) proposed from ${input.episodes.length} episode(s).`,
  };
}

// ── Evaluation and promotion ─────────────────────────────────────────────

export interface ProposalEvaluationInput {
  readonly method: ProposalEvaluation['method'];
  readonly baselineScore: number;
  readonly candidateScore: number;
  readonly samples: number;
  readonly at: number;
  readonly minimumSamples: number;
  readonly minimumGain: number;
}

/**
 * A promotion gate that can say no.
 *
 * Replay and holdout evaluations need enough samples and a real gain. A rule
 * check may pass on structure alone, but it can never promote a policy that
 * touches authorization — that is checked by the compiler, not here.
 */
export function evaluateProposal(input: ProposalEvaluationInput): { readonly evaluation: ProposalEvaluation; readonly promote: boolean; readonly reason: string } {
  if (input.samples < input.minimumSamples) {
    return {
      evaluation: {
        at: input.at,
        method: input.method,
        baselineScore: round(input.baselineScore),
        candidateScore: round(input.candidateScore),
        samples: input.samples,
        passed: false,
        note: `only ${input.samples} sample(s); ${input.minimumSamples} required`,
      },
      promote: false,
      reason: `insufficient evidence: ${input.samples}/${input.minimumSamples} samples`,
    };
  }
  const gain = input.candidateScore - input.baselineScore;
  const passed = gain >= input.minimumGain;
  return {
    evaluation: {
      at: input.at,
      method: input.method,
      baselineScore: round(input.baselineScore),
      candidateScore: round(input.candidateScore),
      samples: input.samples,
      passed,
      note: `gain ${round(gain)} against a ${input.minimumGain} threshold`,
    },
    promote: passed,
    reason: passed
      ? `gain ${round(gain)} meets the ${input.minimumGain} threshold over ${input.samples} samples`
      : `gain ${round(gain)} is below the ${input.minimumGain} threshold`,
  };
}

/** Confidence a belief may use at runtime. Disputed beliefs never qualify. */
export function mayDriveRuntime(belief: PreferenceBelief, policy: LearningPolicy): boolean {
  return belief.status === 'active'
    && belief.confidence >= policy.runtimeConfidence
    && belief.sampleCount >= policy.activationSamples;
}

/** Scope narrowing, used when drift is context-specific rather than global. */
export function narrowScope(scope: BeliefScope, patch: Partial<BeliefScope>): BeliefScope {
  return {
    taskType: patch.taskType ?? scope.taskType,
    projectId: patch.projectId ?? scope.projectId,
    interactionMode: patch.interactionMode ?? scope.interactionMode,
    executionStage: patch.executionStage ?? scope.executionStage,
  };
}

export function scopeSpecificity(match: ScopeMatchResult | null): number {
  return match?.specificity ?? -1;
}

export function beliefFor(
  beliefs: readonly PreferenceBelief[],
  ownerId: string,
  dimension: PreferenceDimension,
  scope: BeliefScope,
): PreferenceBelief | null {
  const key = beliefKey(ownerId, dimension, scope);
  return beliefs.find((belief) => belief.id === key) ?? null;
}

/** Normalize an incoming value once, so every writer agrees on the token. */
export function canonicalValue(dimension: PreferenceDimension, value: string): string | null {
  return normalizePreferenceValue(dimension, value);
}
