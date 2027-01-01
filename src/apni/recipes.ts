/**
 * Capability choreography.
 *
 * A recipe is a validated, context-specific composition of capabilities that
 * already exist. It is not a generated tool. Learning which composition works
 * is usually cheaper and safer than creating a new capability, so recipes are
 * the default answer to "this task is hard" and capability creation is the last
 * resort, reached only through the existing APX and sandbox contracts.
 */

import type {
  ApniTaskType,
  BeliefScope,
  CapabilityRecipe,
  InteractionEpisode,
  RecipeStatus,
  TurnContext,
} from './types';
import type { LearningPolicy } from './types';
import { contentId, round } from './util';

export interface RecipeDraft {
  readonly recipe: CapabilityRecipe;
  readonly reason: string;
}

function signatureOf(episode: InteractionEpisode): string {
  return [
    episode.taskType,
    episode.components.strategy,
    episode.components.profileId ?? '-',
    [...episode.components.skills].sort().join('+') || '-',
    episode.outcome.verificationMethod,
  ].join('|');
}

/**
 * Propose recipes only from repeated, mostly verified runs of the *same*
 * composition. Every proposed recipe starts as `candidate` and needs an
 * evaluation before it can be used.
 */
export function recipeCandidatesFromEpisodes(
  ownerId: string,
  episodes: readonly InteractionEpisode[],
  now: number,
  policy: LearningPolicy,
): RecipeDraft[] {
  const groups = new Map<string, InteractionEpisode[]>();
  for (const episode of episodes) {
    if (episode.ownerId !== ownerId) continue;
    const key = signatureOf(episode);
    const list = groups.get(key) ?? [];
    list.push(episode);
    groups.set(key, list);
  }

  const drafts: RecipeDraft[] = [];
  for (const [signature, runs] of groups) {
    if (runs.length < policy.relationshipSamples) continue;
    const verified = runs.filter((run) => run.outcome.verified && run.outcome.completed).length;
    if (verified / runs.length < 0.75) continue;
    const first = runs[0];
    const skills = [...new Set(runs.flatMap((run) => run.components.skills))];
    const tools = [...new Set(runs.flatMap((run) => run.components.tools))];
    drafts.push({
      recipe: {
        id: contentId('recipe', ownerId, signature),
        ownerId,
        name: `${first.taskType.replace(/_/g, ' ')} via ${first.components.strategy}`,
        taskType: first.taskType,
        preconditions: [
          skills.length === 0 ? 'no skill required' : `skill available: ${skills.join(', ')}`,
          `verification method: ${first.outcome.verificationMethod}`,
        ],
        components: {
          modelId: first.components.modelId,
          profileId: first.components.profileId,
          skills,
          tools,
          designSystem: null,
          verification: first.outcome.verificationMethod,
          topology: first.components.strategy,
        },
        workflow: ['inspect', 'plan', 'implement', 'verify', 'report'],
        expectedBehaviour: `Completes ${first.taskType} tasks with ${first.components.strategy} and ${first.outcome.verificationMethod} verification.`,
        resourceNotes: `Average ${Math.round(runs.reduce((total, run) => total + run.outcome.tokens, 0) / runs.length)} tokens, ${Math.round(runs.reduce((total, run) => total + run.outcome.latencyMs, 0) / runs.length)} ms.`,
        status: 'candidate',
        successes: verified,
        failures: runs.length - verified,
        confidence: round(verified / runs.length),
        evidenceIds: runs.flatMap((run) => run.evidenceIds).slice(-20),
        createdAt: now,
        updatedAt: now,
        compatibilityNote: 'Validated on this user\'s own runs in this workspace; re-evaluate when a component version changes.',
      },
      reason: `${verified}/${runs.length} verified runs share ${signature}`,
    });
  }
  return drafts;
}

const NEXT_STATUS: Readonly<Record<RecipeStatus, readonly RecipeStatus[]>> = Object.freeze({
  candidate: ['evaluated', 'rejected'],
  evaluated: ['validated', 'rejected'],
  validated: ['active', 'rejected'],
  active: ['deprecated'],
  deprecated: [],
  rejected: [],
});

export function canTransitionRecipe(from: RecipeStatus, to: RecipeStatus): boolean {
  return NEXT_STATUS[from].includes(to);
}

export function transitionRecipe(recipe: CapabilityRecipe, to: RecipeStatus, at: number, note: string): CapabilityRecipe {
  if (!canTransitionRecipe(recipe.status, to)) {
    throw new Error(`recipe ${recipe.id} cannot move ${recipe.status} → ${to}`);
  }
  return {
    ...recipe,
    status: to,
    updatedAt: at,
    compatibilityNote: `${note} (${new Date(at).toISOString()})`,
  };
}

export interface RecipeEvaluation {
  readonly samples: number;
  readonly successes: number;
  readonly failures: number;
  readonly minimumSamples: number;
  readonly minimumSuccessRate: number;
}

/**
 * A recipe is promoted to active only with enough held-out trials and a success
 * rate above the bar. The recipe's own training runs are not the evaluation.
 */
export function evaluateRecipe(recipe: CapabilityRecipe, evaluation: RecipeEvaluation, at: number): { recipe: CapabilityRecipe; promoted: boolean; reason: string } {
  if (evaluation.samples < evaluation.minimumSamples) {
    return {
      recipe: { ...recipe, updatedAt: at, compatibilityNote: `evaluation incomplete: ${evaluation.samples}/${evaluation.minimumSamples} held-out trials` },
      promoted: false,
      reason: `only ${evaluation.samples} held-out trial(s); ${evaluation.minimumSamples} required`,
    };
  }
  const rate = evaluation.samples === 0 ? 0 : evaluation.successes / evaluation.samples;
  if (rate < evaluation.minimumSuccessRate) {
    return {
      recipe: { ...recipe, status: canTransitionRecipe(recipe.status, 'rejected') ? 'rejected' : recipe.status, updatedAt: at, compatibilityNote: `rejected: success rate ${round(rate)} below ${evaluation.minimumSuccessRate}` },
      promoted: false,
      reason: `success rate ${round(rate)} is below the ${evaluation.minimumSuccessRate} bar`,
    };
  }
  const next = recipe.status === 'candidate' ? 'evaluated' : recipe.status === 'evaluated' ? 'validated' : recipe.status === 'validated' ? 'active' : recipe.status;
  return {
    recipe: { ...recipe, status: next, updatedAt: at, compatibilityNote: `success rate ${round(rate)} over ${evaluation.samples} held-out trials` },
    promoted: next === 'active',
    reason: next === 'active' ? 'validated on held-out trials' : `advanced to ${next}`,
  };
}

export interface RecipeFit {
  readonly ok: boolean;
  readonly score: number;
  readonly reasons: readonly string[];
}

/**
 * Advisory fit check. A recipe whose preconditions are unmet is reported, not
 * silently substituted; the runtime keeps its own capability resolution.
 */
export function recipeFit(recipe: CapabilityRecipe, context: TurnContext, availableSkills: readonly string[], availableTools: readonly string[]): RecipeFit {
  const reasons: string[] = [];
  if (recipe.taskType !== context.taskType) reasons.push(`task type ${recipe.taskType} does not match ${context.taskType}`);
  for (const skill of recipe.components.skills) {
    if (availableSkills.length > 0 && !availableSkills.includes(skill)) reasons.push(`skill ${skill} is not available this turn`);
  }
  for (const tool of recipe.components.tools) {
    if (availableTools.length > 0 && !availableTools.includes(tool)) reasons.push(`tool ${tool} is not available this turn`);
  }
  if (recipe.status !== 'active') reasons.push(`recipe status is ${recipe.status}`);
  return {
    ok: reasons.length === 0,
    score: reasons.length === 0 ? recipe.confidence : 0,
    reasons: reasons.length === 0 ? ['all preconditions met'] : reasons,
  };
}

export function recipeScope(recipe: CapabilityRecipe): BeliefScope {
  return {
    taskType: recipe.taskType as ApniTaskType,
    projectId: null,
    interactionMode: null,
    executionStage: null,
  };
}

// ── Capability gap: controlled fallback ──────────────────────────────────

export interface CapabilityGapStep {
  readonly order: number;
  readonly action: 'search_apx' | 'search_tools' | 'search_skills' | 'search_mcp' | 'compose_tools' | 'propose_narrow_capability';
  readonly detail: string;
}

/**
 * The documented search order when a capability seems missing. Nothing here
 * creates anything: the last step only *proposes* a narrow capability, and the
 * existing APX/sandbox/approval path still decides.
 */
export function capabilityGapPlan(gap: string): CapabilityGapStep[] {
  return [
    { order: 1, action: 'search_apx', detail: `Search APX capabilities for "${gap}" before anything else.` },
    { order: 2, action: 'search_tools', detail: 'Search the tool registry, including gated and MCP-provided tools.' },
    { order: 3, action: 'search_skills', detail: 'Search installed skills; a skill may already describe the procedure.' },
    { order: 4, action: 'search_mcp', detail: 'Check configured MCP servers for an equivalent remote capability.' },
    { order: 5, action: 'compose_tools', detail: 'Compose existing tools into a recipe; most "missing capabilities" are missing recipes.' },
    { order: 6, action: 'propose_narrow_capability', detail: 'Only then propose one narrow capability through the existing APX review and sandbox contracts.' },
  ];
}

export function capabilityGapProposalId(ownerId: string, gap: string): string {
  return contentId('proposal', ownerId, 'capability_gap', gap);
}
