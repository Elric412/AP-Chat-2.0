/**
 * Friction Radar.
 *
 * Not every correction is a personalization problem. A user changing the answer
 * detail may be a preference mismatch; a user changing an answer because the
 * agent read the wrong file is a context failure, and adapting a preference
 * would make it worse. This module classifies before it recommends.
 */

import type {
  FrictionEvent,
  FrictionKind,
  FrictionTrend,
  InteractionEpisode,
  PreferenceBelief,
} from './types';
import { contentId, round } from './util';

export interface FrictionInput {
  readonly episode: InteractionEpisode;
  readonly policyId: string;
  readonly mismatchedPreferences: readonly PreferenceBelief[];
}

const SEVERITY: Readonly<Record<FrictionKind, number>> = Object.freeze({
  preference_mismatch: 0.35,
  task_understanding: 0.6,
  context_failure: 0.7,
  model_limitation: 0.6,
  tool_failure: 0.75,
  skill_mismatch: 0.45,
  strategy_problem: 0.6,
  ui_discoverability: 0.25,
  verification_weakness: 0.8,
});

const HYPOTHESIS: Readonly<Record<FrictionKind, string>> = Object.freeze({
  preference_mismatch: 'The interaction policy did not match this user in this context.',
  task_understanding: 'The task was misread before any execution started.',
  context_failure: 'The relevant context was missing, stale or too large to use.',
  model_limitation: 'The selected model is weak at this task category.',
  tool_failure: 'A tool failed, looped or returned unusable output.',
  skill_mismatch: 'A loaded skill did not fit the task or transferred negatively.',
  strategy_problem: 'The execution topology was wrong for this task.',
  ui_discoverability: 'The user could not find or reach the capability they needed.',
  verification_weakness: 'A result was reported without adequate verification.',
});

/** Turn an episode into zero or more classified friction events. */
export function detectFriction(input: FrictionInput): FrictionEvent[] {
  const { episode } = input;
  const kinds = new Set<FrictionKind>(episode.outcome.failureKinds);
  if (episode.outcome.userCorrected && kinds.size === 0) kinds.add('preference_mismatch');
  /*
   * Only a run that was expected to prove something can be weak on proof. A
   * plain chat answer has no verification step in the runtime's policy, so
   * counting it would put a "verification weakness" warning on almost every
   * chat turn and crowd the directive with noise.
   */
  const expectsVerification = episode.surface === 'agent' || episode.components.tools.length > 0;
  if (!episode.outcome.verified && episode.outcome.completed && expectsVerification && kinds.size === 0) {
    kinds.add('verification_weakness');
  }
  if (!episode.outcome.completed && episode.components.tools.length === 0 && kinds.size === 0) kinds.add('task_understanding');
  if (episode.outcome.userCorrected && input.mismatchedPreferences.length > 0) kinds.add('preference_mismatch');
  const failingTools = [...new Set(
    (episode.toolOutcomes ?? [])
      .filter((tool) => tool.observed && (tool.status === 'error' || tool.status === 'timeout' || tool.status === 'denied'))
      .map((tool) => tool.toolName),
  )];
  if (failingTools.length > 0 && kinds.size === 0 && !episode.outcome.completed) kinds.add('tool_failure');
  if (kinds.size === 0) return [];

  return [...kinds].map((kind) => ({
    id: contentId('friction', episode.id, kind),
    ownerId: episode.ownerId,
    at: episode.endedAt,
    kind,
    episodeId: episode.id,
    policyId: input.policyId,
    modelId: episode.components.modelId,
    profileId: episode.components.profileId,
    skills: episode.components.skills,
    tools: kind === 'tool_failure' && failingTools.length > 0 ? failingTools : episode.components.tools,
    strategy: episode.components.strategy,
    detail: detailFor(kind, episode, failingTools),
    severity: SEVERITY[kind],
    rootCauseHypothesis: HYPOTHESIS[kind],
  }));
}

function detailFor(kind: FrictionKind, episode: InteractionEpisode, failingTools: readonly string[] = []): string {
  switch (kind) {
    case 'preference_mismatch': return `User corrected a ${episode.surface} answer (${episode.taskType}).`;
    case 'verification_weakness': return `Run completed without verification under policy ${episode.policyId}.`;
    case 'tool_failure': return `Tools involved: ${(failingTools.length > 0 ? failingTools : episode.components.tools).join(', ') || 'none'}.`;
    case 'model_limitation': return `Model ${episode.components.modelId ?? 'unknown'} on ${episode.taskType}.`;
    case 'skill_mismatch': return `Skills loaded: ${episode.components.skills.join(', ') || 'none'}.`;
    case 'strategy_problem': return `Strategy ${episode.components.strategy} did not complete the task.`;
    case 'context_failure': return `Task ${episode.taskType} ran out of usable context or evidence.`;
    case 'task_understanding': return 'The run produced no tool activity and did not complete.';
    case 'ui_discoverability': return 'The user changed surface or settings before completing the task.';
  }
}

/**
 * Trend detection: compare the last 14 days with the 14 before it. A trend is
 * only reported when there is enough evidence to see one.
 */
export function frictionTrends(events: readonly FrictionEvent[], now: number): FrictionTrend[] {
  const window = 14 * 86_400_000;
  const byKind = new Map<FrictionKind, FrictionEvent[]>();
  for (const event of events) {
    const list = byKind.get(event.kind) ?? [];
    list.push(event);
    byKind.set(event.kind, list);
  }
  const trends: FrictionTrend[] = [];
  for (const [kind, list] of byKind) {
    const recent = list.filter((event) => now - event.at <= window);
    const previous = list.filter((event) => now - event.at > window && now - event.at <= window * 2);
    const trend: FrictionTrend['trend'] = recent.length > previous.length + 1
      ? 'rising'
      : list.length >= 4 && recent.length < previous.length - 1
        ? 'falling'
        : 'flat';
    const components = new Set<string>();
    for (const event of recent) {
      if (event.modelId) components.add(`model:${event.modelId}`);
      if (event.profileId) components.add(`profile:${event.profileId}`);
      if (event.strategy) components.add(`strategy:${event.strategy}`);
      for (const tool of event.tools) components.add(`tool:${tool}`);
    }
    trends.push({
      kind,
      count: list.length,
      recentCount: recent.length,
      trend,
      affectedComponents: [...components].slice(0, 8),
      severity: round(Math.max(...list.map((event) => event.severity))),
    });
  }
  return trends.sort((a, b) => b.recentCount * b.severity - a.recentCount * a.severity);
}

export interface FrictionProposalDraft {
  readonly kind: FrictionKind;
  readonly title: string;
  readonly intervention: string;
  readonly evidenceCount: number;
  readonly affectedComponents: readonly string[];
}

/**
 * Only repeated friction produces a proposal. A single bad turn is a bad turn,
 * not a defect in the architecture.
 */
export function frictionProposals(trends: readonly FrictionTrend[], minimumRecurrence = 3): FrictionProposalDraft[] {
  return trends
    .filter((trend) => trend.count >= minimumRecurrence && trend.kind !== 'preference_mismatch')
    .map((trend) => ({
      kind: trend.kind,
      title: `Recurring ${trend.kind.replace(/_/g, ' ')} (${trend.recentCount} in 14 days)`,
      intervention: interventionFor(trend),
      evidenceCount: trend.count,
      affectedComponents: trend.affectedComponents,
    }));
}

function interventionFor(trend: FrictionTrend): string {
  switch (trend.kind) {
    case 'tool_failure': return 'Change tool selection for the affected tasks; evaluate the alternative tool on replayed episodes before promoting.';
    case 'verification_weakness': return 'Raise verification intensity for the affected task categories and require an explicit check before completion.';
    case 'strategy_problem': return 'Prefer a different execution topology for these tasks; validate with a paired comparison.';
    case 'model_limitation': return 'Route the affected task category to a model with verified competence; keep the user-selected model available.';
    case 'context_failure': return 'Increase retrieval depth or add a pre-flight context check for this task category.';
    case 'skill_mismatch': return 'Stop preloading the affected skill for this task type; measure the outcome without it.';
    case 'task_understanding': return 'Add one focused clarification when the request matches this pattern.';
    case 'ui_discoverability': return 'Surface the relevant workspace entry point; do not change global navigation for one report.';
    case 'preference_mismatch': return 'Re-check the preference belief for this context instead of changing execution strategy.';
  }
}
