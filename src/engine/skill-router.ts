/**
 * Smart Skill Router
 *
 * Lightweight wrapper over `composeSkills` so chat, agent, research, swarm,
 * and UI callers share one routing, plugin-ownership, negation, capability,
 * and conflict-resolution policy.
 */

import type { Skill } from '../types/skills';
import { composeSkills, type CompositionMode } from './skill-composer';

export interface RoutedSkills {
  selected: Skill[];
  reasoning: string;
  scored: Array<{ id: string; name: string; score: number }>;
}

/**
 * Pick the top-N skills relevant to `userMessage`. If no skill scores
 * above the threshold, returns an empty selection so the agent answers
 * generically.
 */
export function routeSkills(
  skills: Skill[],
  userMessage: string,
  opts: {
    maxSkills?: number;
    minScore?: number;
    mode?: CompositionMode;
    contextText?: string;
    capabilities?: readonly string[];
    explicitIds?: readonly string[];
    excludeIds?: readonly string[];
  } = {},
): RoutedSkills {
  const maxSkills = opts.maxSkills ?? 3;
  const minScore = opts.minScore ?? 3;
  const mode = opts.mode ?? 'chat';

  if (skills.length === 0 || !userMessage.trim()) {
    return { selected: [], reasoning: 'no-skills-available', scored: [] };
  }

  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const plan = composeSkills(skills, userMessage, {
    maxSkills,
    minScore,
    mode,
    contextText: opts.contextText,
    capabilities: opts.capabilities,
    explicitIds: opts.explicitIds,
    excludeIds: opts.excludeIds,
  });

  const selected = plan.selections
    .map((entry) => byId.get(entry.skill.id))
    .filter((skill): skill is Skill => Boolean(skill));

  const scored = [
    ...plan.selections.map((entry) => ({
      id: entry.skill.id,
      name: entry.skill.name,
      score: entry.score,
    })),
    ...plan.omitted
      .filter((entry) => entry.score > 0)
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        score: entry.score,
      })),
  ]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  return {
    selected,
    reasoning: selected.length === 0
      ? 'no-match-above-threshold'
      : `routed:${selected.map((s) => s.name).join(',')}`,
    scored,
  };
}
