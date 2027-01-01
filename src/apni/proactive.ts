/**
 * Proactive intelligence, kept on a short leash.
 *
 * A suggestion is admitted only when it clears consent, a cooldown, dedupe, a
 * quiet period and a benefit-over-interruption score. The system has no
 * objective to maximise engagement: dismissal lowers the score of the same
 * suggestion permanently, and "no suggestion" is always an acceptable outcome.
 */

import type {
  ApniConsent,
  ApniControlState,
  CapabilityRecipe,
  FrictionTrend,
  InteractionEpisode,
  ProactiveSuggestion,
  SuggestionKind,
} from './types';
import { clamp01, contentId, round } from './util';

export interface ProactiveCandidateInput {
  readonly ownerId: string;
  readonly now: number;
  readonly consent: ApniConsent;
  readonly controls: ApniControlState;
  readonly recipes: readonly CapabilityRecipe[];
  readonly trends: readonly FrictionTrend[];
  readonly episodes: readonly InteractionEpisode[];
  readonly surface: InteractionEpisode['surface'];
}

interface Candidate {
  readonly kind: SuggestionKind;
  readonly title: string;
  readonly detail: string;
  readonly evidenceIds: readonly string[];
  readonly relevance: number;
  readonly evidenceQuality: number;
  readonly expectedBenefit: number;
  readonly interruptionCost: number;
  readonly action: string;
}

function candidatesFor(input: ProactiveCandidateInput): Candidate[] {
  const candidates: Candidate[] = [];
  const lastEpisode = input.episodes.filter((episode) => episode.ownerId === input.ownerId).sort((a, b) => b.endedAt - a.endedAt)[0];

  for (const recipe of input.recipes) {
    if (recipe.status !== 'active' || recipe.successes < 3) continue;
    candidates.push({
      kind: 'reuse_workflow',
      title: `Reuse the ${recipe.name} workflow`,
      detail: `${recipe.successes} verified run(s) used this composition for ${recipe.taskType} tasks. ${recipe.compatibilityNote}`,
      evidenceIds: recipe.evidenceIds.slice(-5),
      relevance: 0.6,
      evidenceQuality: recipe.confidence,
      expectedBenefit: 0.5,
      interruptionCost: 0.2,
      action: `Apply recipe ${recipe.id}`,
    });
  }

  for (const trend of input.trends) {
    if (trend.kind === 'preference_mismatch' || trend.recentCount < 3 || trend.trend === 'falling') continue;
    candidates.push({
      kind: 'friction_fix',
      title: `Repeated ${trend.kind.replace(/_/g, ' ')}`,
      detail: `${trend.recentCount} recent occurrence(s). Affected: ${trend.affectedComponents.join(', ') || 'not isolated'}.`,
      evidenceIds: [`friction:${trend.kind}`],
      relevance: 0.55,
      evidenceQuality: 0.5,
      expectedBenefit: 0.6 * trend.severity,
      interruptionCost: 0.35,
      action: 'Review the friction report',
    });
  }

  if (lastEpisode && lastEpisode.outcome.verified && lastEpisode.outcome.completed && lastEpisode.surface === input.surface) {
    candidates.push({
      kind: 'next_step',
      title: 'Continue from the last verified step',
      detail: `The last ${lastEpisode.taskType} run completed and verified. The next step can start from that result instead of re-reading it.`,
      evidenceIds: lastEpisode.evidenceIds.slice(-3),
      relevance: 0.5,
      evidenceQuality: 0.7,
      expectedBenefit: 0.35,
      interruptionCost: 0.25,
      action: 'Resume the task',
    });
  }

  return candidates;
}

const COOLDOWN_MS = 30 * 60_000;
const QUIET_AFTER_HOUR = 20;

export interface AdmissionResult {
  readonly admitted: readonly ProactiveSuggestion[];
  readonly suppressed: readonly { readonly title: string; readonly reason: string }[];
  readonly cooldownActive: boolean;
  readonly note: string;
}

/**
 * Governance gate. Everything here can only suppress a suggestion.
 */
export function admitSuggestions(input: ProactiveCandidateInput): AdmissionResult {
  const suppressed: { title: string; reason: string }[] = [];
  if (!input.consent.proactive) {
    return { admitted: [], suppressed: [], cooldownActive: false, note: 'proactive assistance is disabled by consent' };
  }
  const cooldownActive = input.controls.lastProactiveAt !== null
    && input.now - input.controls.lastProactiveAt < COOLDOWN_MS;
  const hour = new Date(input.now).getHours();
  const quiet = hour >= QUIET_AFTER_HOUR || hour < 7;
  const candidates = candidatesFor(input);
  if (cooldownActive) {
    return {
      admitted: [],
      suppressed: candidates.map((candidate) => ({ title: candidate.title, reason: 'cooldown active' })),
      cooldownActive: true,
      note: 'A suggestion was shown recently; suppressed until the cooldown ends.',
    };
  }
  if (quiet) {
    return {
      admitted: [],
      suppressed: candidates.map((candidate) => ({ title: candidate.title, reason: 'quiet period' })),
      cooldownActive: false,
      note: 'Local time is inside the quiet period; nothing is shown.',
    };
  }

  const admitted: ProactiveSuggestion[] = [];
  for (const candidate of candidates) {
    const score = round(clamp01(
      candidate.relevance * 0.3
      + candidate.evidenceQuality * 0.25
      + candidate.expectedBenefit * 0.3
      - candidate.interruptionCost * 0.3,
    ));
    if (score < 0.4) {
      suppressed.push({ title: candidate.title, reason: `score ${score} below the 0.4 importance threshold` });
      continue;
    }
    const id = contentId('suggestion', input.ownerId, candidate.kind, candidate.title);
    if (input.controls.dismissedSuggestionIds.includes(id)) {
      suppressed.push({ title: candidate.title, reason: 'dismissed previously' });
      continue;
    }
    admitted.push({
      id,
      ownerId: input.ownerId,
      kind: candidate.kind,
      title: candidate.title,
      detail: candidate.detail,
      relevance: candidate.relevance,
      evidenceQuality: candidate.evidenceQuality,
      expectedBenefit: candidate.expectedBenefit,
      interruptionCost: candidate.interruptionCost,
      score,
      evidenceIds: candidate.evidenceIds,
      createdAt: input.now,
      expiresAt: input.now + 6 * 3_600_000,
      action: candidate.action,
    });
  }
  admitted.sort((a, b) => b.score - a.score);
  return {
    admitted: admitted.slice(0, 1),
    suppressed,
    cooldownActive: false,
    note: admitted.length === 0
      ? 'Nothing cleared the importance threshold. Staying silent is the correct result.'
      : 'At most one suggestion is shown at a time.',
  };
}

/** Dismissal is permanent for that suggestion id and is user-visible. */
export function dismissSuggestion(controls: ApniControlState, id: string, at: number): ApniControlState {
  return {
    ...controls,
    dismissedSuggestionIds: [...new Set([...controls.dismissedSuggestionIds, id])].slice(-100),
    updatedAt: at,
  };
}

export function markSuggestionShown(controls: ApniControlState, at: number): ApniControlState {
  return { ...controls, lastProactiveAt: at, updatedAt: at };
}
