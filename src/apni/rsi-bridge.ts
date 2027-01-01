/**
 * RSI bridge: verified outcomes to structured improvement hypotheses.
 *
 * APNI turns repeated, evidence-backed weaknesses into hypotheses shaped for
 * the existing Intelligence OS EvolutionLab. It never edits production code,
 * never promotes its own candidate and never evaluates itself: each hypothesis
 * carries the evidence, the protected evaluation contract and the regression
 * risks that an external lab run must check.
 */

import type { ApniEngine } from './engine';
import type {
  ApniTaskType,
  ChildAgentOutcome,
  InteractionEpisode,
} from './types';
import { estimateCompetence } from './self-model';
import { contextUtilitySummary } from './context-intel';
import { rlmStrategyStats } from './rlm-intel';
import { budget, type BudgetLimits, type ImprovementHypothesis } from '../intelligence-os/types';
import { contentId, round } from './util';

export type WeaknessKind =
  | 'strategy_failure'
  | 'tool_unreliable'
  | 'model_misselect'
  | 'repeated_correction'
  | 'context_noise'
  | 'verification_gap'
  | 'rlm_ineffective'
  | 'skill_ineffective'
  | 'delegation_weak';

export interface ApniWeakness {
  readonly id: string;
  readonly kind: WeaknessKind;
  readonly taskType: ApniTaskType | null;
  readonly projectId: string | null;
  readonly component: string | null;
  readonly samples: number;
  readonly failureRate: number;
  readonly evidenceIds: readonly string[];
  readonly summary: string;
}

export interface ApniImprovementProposal {
  readonly weakness: ApniWeakness;
  readonly hypothesis: ImprovementHypothesis;
  readonly evaluationCriteria: readonly string[];
  readonly requiredBaseline: string;
  readonly artifacts: readonly string[];
}

const MIN_EPISODE_SAMPLES = 3;
const MIN_COMPETENCE_SAMPLES = 4;
const MIN_CONTEXT_JUDGED = 5;

function isFailed(episode: InteractionEpisode): boolean {
  return !episode.outcome.completed
    || episode.outcome.userCorrected
    || episode.outcome.lifecycle === 'failed';
}

/**
 * Detect systemic weaknesses from retained, verified evidence. Isolated
 * failures stay below the sample floor and produce nothing.
 */
export function detectWeaknesses(engine: ApniEngine, ownerId: string, now: number): ApniWeakness[] {
  const episodes = engine.episodes(ownerId);
  const competence = engine.competence(ownerId);
  const out: ApniWeakness[] = [];
  const seen = new Set<string>();

  const push = (weakness: Omit<ApniWeakness, 'id'>): void => {
    const id = contentId('weakness', ownerId, weakness.kind, weakness.taskType ?? 'all', weakness.projectId ?? 'all', weakness.component ?? '-');
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ ...weakness, id });
  };

  // Repeated failures of one strategy within a task category.
  const byStrategy = new Map<string, InteractionEpisode[]>();
  for (const episode of episodes) {
    const key = `${episode.taskType}|${episode.components.strategy}`;
    byStrategy.set(key, [...(byStrategy.get(key) ?? []), episode]);
  }
  for (const group of byStrategy.values()) {
    if (group.length < MIN_EPISODE_SAMPLES) continue;
    const failed = group.filter(isFailed);
    if (failed.length < 2 || failed.length / group.length < 0.5) continue;
    const first = group[0];
    if (!first) continue;
    push({
      kind: 'strategy_failure',
      taskType: first.taskType,
      projectId: null,
      component: first.components.strategy,
      samples: group.length,
      failureRate: round(failed.length / group.length),
      evidenceIds: failed.flatMap((episode) => episode.evidenceIds).slice(-12),
      summary: `Strategy "${first.components.strategy}" failed ${failed.length} of ${group.length} ${first.taskType} run(s).`,
    });
  }

  // Component reliability from contextual competence cells.
  for (const record of competence) {
    if (record.componentKind === 'strategy' || record.componentKind === 'verification' || record.componentKind === 'provider') continue;
    const estimate = estimateCompetence(record, { activationSamples: MIN_COMPETENCE_SAMPLES });
    if (estimate.samples < MIN_COMPETENCE_SAMPLES || estimate.lower >= 0.5) continue;
    const kind: WeaknessKind | null = record.componentKind === 'tool'
      ? 'tool_unreliable'
      : record.componentKind === 'model'
        ? 'model_misselect'
        : record.componentKind === 'skill'
          ? 'skill_ineffective'
          : null;
    if (kind === null) continue;
    push({
      kind,
      taskType: record.conditions.taskType,
      projectId: record.conditions.projectId,
      component: record.componentId,
      samples: estimate.samples,
      failureRate: round(1 - estimate.point),
      evidenceIds: record.evidenceIds.slice(-10),
      summary: `${record.componentKind} "${record.componentId}" verified lower bound ${estimate.lower} over ${estimate.samples} observation(s) on ${record.conditions.taskType} tasks.`,
    });
  }

  // Repeated user corrections in one task category.
  const corrections = new Map<ApniTaskType, InteractionEpisode[]>();
  for (const episode of episodes) {
    if (!episode.outcome.userCorrected) continue;
    corrections.set(episode.taskType, [...(corrections.get(episode.taskType) ?? []), episode]);
  }
  for (const [taskType, group] of corrections) {
    if (group.length < 2) continue;
    push({
      kind: 'repeated_correction',
      taskType,
      projectId: null,
      component: null,
      samples: group.length,
      failureRate: 1,
      evidenceIds: group.flatMap((episode) => episode.evidenceIds).slice(-12),
      summary: `The user corrected ${group.length} ${taskType} answer(s); repeated corrections are the strongest explicit signal.`,
    });
  }

  // Context source noise: a source repeatedly present in failed/aborted runs.
  const contextRecords = engine.contextRecords(ownerId);
  for (const taskType of uniqueTaskTypes(episodes)) {
    const summaries = contextUtilitySummary(contextRecords, { taskType });
    for (const summary of summaries) {
      if (summary.judged < MIN_CONTEXT_JUDGED || summary.lowerBound === null) continue;
      if (summary.lowerBound >= 0.35) continue;
      const ids = contextRecords
        .filter((record) => record.taskType === taskType && record.sourceKind === summary.sourceKind)
        .map((record) => record.id)
        .slice(-10);
      push({
        kind: 'context_noise',
        taskType,
        projectId: null,
        component: summary.sourceKind,
        samples: summary.judged,
        failureRate: round(1 - (summary.utility ?? 0)),
        evidenceIds: ids,
        summary: `Context source "${summary.sourceKind}" was useful in only ${summary.usefulCount}/${summary.judged} judged ${taskType} run(s) (lower bound ${summary.lowerBound}).`,
      });
    }
  }

  // Verification gap on tool-using surfaces.
  const toolEpisodes = episodes.filter((episode) => episode.components.tools.length > 0 && episode.outcome.completed);
  if (toolEpisodes.length >= MIN_COMPETENCE_SAMPLES) {
    const verified = toolEpisodes.filter((episode) => episode.outcome.verified).length;
    if (verified / toolEpisodes.length < 0.5) {
      push({
        kind: 'verification_gap',
        taskType: null,
        projectId: null,
        component: 'verification',
        samples: toolEpisodes.length,
        failureRate: round(1 - verified / toolEpisodes.length),
        evidenceIds: toolEpisodes.flatMap((episode) => episode.evidenceIds).slice(-12),
        summary: `Only ${verified}/${toolEpisodes.length} completed tool-using run(s) carried independent verification.`,
      });
    }
  }

  // Recursive inference underperforming direct execution for a category.
  const rlmOutcomes = engine.rlmOutcomes(ownerId);
  for (const taskType of uniqueTaskTypes(episodes)) {
    const stats = rlmStrategyStats(rlmOutcomes, { taskType });
    const direct = stats.find((row) => row.strategy === 'direct');
    for (const row of stats) {
      if (row.strategy === 'direct' || row.samples < 5) continue;
      const underperforms = direct !== undefined && direct.samples >= 3
        ? row.successRate <= direct.successRate
        : row.lowerBound < 0.4;
      if (!underperforms) continue;
      const ids = rlmOutcomes
        .filter((outcome) => outcome.taskType === taskType && outcome.strategy === row.strategy)
        .map((outcome) => outcome.id)
        .slice(-10);
      push({
        kind: 'rlm_ineffective',
        taskType,
        projectId: null,
        component: row.strategy,
        samples: row.samples,
        failureRate: round(1 - row.successRate),
        evidenceIds: ids,
        summary: `RLM strategy "${row.strategy}" verified ${row.verified}/${row.samples} ${taskType} run(s)${direct ? ` vs direct ${direct.verified}/${direct.samples}` : ''}.`,
      });
    }
  }

  // Swarm delegation: a role's children repeatedly fail independent verification.
  const children = engine.childOutcomes(ownerId);
  const byRole = new Map<string, ChildAgentOutcome[]>();
  for (const child of children) {
    const key = `${child.role}|${child.taskType}`;
    byRole.set(key, [...(byRole.get(key) ?? []), child]);
  }
  for (const group of byRole.values()) {
    if (group.length < 3) continue;
    const verified = group.filter((child) => child.completed && child.independentlyVerified).length;
    if (verified / group.length >= 0.5) continue;
    const first = group[0];
    if (!first) continue;
    push({
      kind: 'delegation_weak',
      taskType: first.taskType,
      projectId: first.projectId,
      component: first.role,
      samples: group.length,
      failureRate: round(1 - verified / group.length),
      evidenceIds: group.flatMap((child) => child.evidenceIds).slice(-12),
      summary: `Child role "${first.role}" produced independently verified work in ${verified}/${group.length} ${first.taskType} delegation(s).`,
    });
  }

  return out;
}

function uniqueTaskTypes(episodes: readonly InteractionEpisode[]): ApniTaskType[] {
  return [...new Set(episodes.map((episode) => episode.taskType))];
}

const INTERVENTION: Readonly<Record<WeaknessKind, (weakness: ApniWeakness) => string>> = Object.freeze({
  strategy_failure: (weakness) => `Challenge the default for "${weakness.component}" on ${weakness.taskType ?? 'this'} tasks: narrow its activation scope and evaluate a named alternative strategy on the same protected cases.`,
  tool_unreliable: (weakness) => `Down-rank tool "${weakness.component}" in APNI's disclosure order for ${weakness.taskType ?? 'affected'} tasks and evaluate a schema-aware retry or alternative tool before promoting.`,
  model_misselect: (weakness) => `Stop recommending model "${weakness.component}" for ${weakness.taskType ?? 'affected'} tasks unless the user selected it; evaluate another candidate model on protected cases.`,
  repeated_correction: () => 'Review the preference and context signals for this task category in a protected replay; adjust only the scoped policy that caused the repeated corrections.',
  context_noise: (weakness) => `Reduce the default priority of context source "${weakness.component}" for ${weakness.taskType ?? 'affected'} tasks and measure retrieval precision on held-out cases before promotion.`,
  verification_gap: () => 'Require an independent verification step before completion claims on tool-using runs; evaluate against the same tasks with verification success as the outcome.',
  rlm_ineffective: (weakness) => `Raise the recursive-inference threshold for strategy "${weakness.component}" on ${weakness.taskType ?? 'affected'} tasks so direct execution handles the simple cases; compare on paired representative tasks.`,
  skill_ineffective: (weakness) => `Review the trigger and instructions of skill "${weakness.component}" for ${weakness.taskType ?? 'affected'} tasks; evaluate a candidate instruction revision through the existing skill review path.`,
  delegation_weak: (weakness) => `Change task-to-agent matching for role "${weakness.component}": compare a different specialist or handoff contract on the same delegated task set.`,
});

const EXPECTED: Readonly<Record<WeaknessKind, string>> = Object.freeze({
  strategy_failure: 'Verified success rate on this task category improves by at least 5 percentage points without a rise in cost per verified success.',
  tool_unreliable: 'Failed tool attempts per verified task fall without adding unauthorized tools.',
  model_misselect: 'Recommended model matches verified success better on this task category, with no silent provider switch.',
  repeated_correction: 'User corrections for this task category fall on held-out replay cases.',
  context_noise: 'Retrieval precision/utility rises and irrelevant context tokens fall for this task category.',
  verification_gap: 'Share of completed tool-using runs with independent verification rises above 0.5.',
  rlm_ineffective: 'Recursive inference is selected only where it beats direct execution on verified quality per cost.',
  skill_ineffective: 'Skill guidance improves verified task success when loaded, or its trigger narrows.',
  delegation_weak: 'Child work independently verifies at a higher rate with the same or lower coordination cost.',
});

export function toImprovementHypothesis(
  ownerId: string,
  weakness: ApniWeakness,
  now: number,
  options: { readonly datasetId?: string; readonly budget?: BudgetLimits; readonly acceptanceThreshold?: number } = {},
): ApniImprovementProposal {
  const intervention = INTERVENTION[weakness.kind](weakness);
  const semanticKey = weakness.component ?? 'none';
  const hypothesis: ImprovementHypothesis = {
    id: contentId('hyp', ownerId, weakness.kind, weakness.taskType ?? 'all', weakness.projectId ?? 'all', semanticKey),
    title: `${weakness.kind.replace(/_/g, ' ')}: ${weakness.component ?? weakness.taskType ?? 'systemic'}`,
    targetWeakness: weakness.summary,
    evidenceIds: weakness.evidenceIds.length > 0 ? weakness.evidenceIds : [contentId('weakness', ownerId, weakness.id)],
    rootCause: weakness.summary,
    intervention,
    expectedImprovement: EXPECTED[weakness.kind],
    regressionRisks: [
      'A learned narrowing may reduce recall on tasks that resemble this category but need the wider behaviour.',
      'Changes must stay within existing authorization, budget and verification contracts.',
      'A single project\'s outcome must not become a global rule.',
    ],
    datasetId: options.datasetId ?? `apni:${ownerId}:${weakness.kind}:${weakness.taskType ?? 'all'}:${weakness.projectId ?? 'all'}`,
    acceptanceThreshold: options.acceptanceThreshold ?? 0.05,
    budget: options.budget ?? budget({
      tokens: 60_000,
      provider_requests: 20,
      tool_calls: 20,
      agent_slots: 1,
      wall_ms: 120_000,
      cost_micros: 500_000,
    }),
    createdAt: now,
  };
  return {
    weakness,
    hypothesis,
    evaluationCriteria: [
      'Protected held-out cases are scored by the existing evaluator, not by APNI.',
      'Baseline is recorded on the same cases before the candidate is compared.',
      'Verified success rate is the primary outcome; cost and regression rate are secondary.',
      `Minimum verified improvement: ${hypothesis.acceptanceThreshold}.`,
    ],
    requiredBaseline: `Frozen baseline for dataset ${hypothesis.datasetId} measured on the current policy before the candidate run.`,
    artifacts: [
      'APNI evidence ids on the hypothesis',
      'EvolutionLab experiment record',
      'Evaluator digest',
    ],
  };
}

/**
 * Produce deduplicated, evidenced improvement proposals. Empty evidence yields
 * no proposal. The caller submits them to EvolutionLab for protected evaluation.
 */
export function proposeImprovements(
  engine: ApniEngine,
  ownerId: string,
  now: number,
  options: { readonly limit?: number; readonly datasetIdFor?: (weakness: ApniWeakness) => string } = {},
): ApniImprovementProposal[] {
  const weaknesses = detectWeaknesses(engine, ownerId, now)
    .filter((weakness) => weakness.evidenceIds.length > 0)
    .sort((left, right) => right.failureRate * right.samples - left.failureRate * left.samples);
  const seen = new Set<string>();
  const proposals: ApniImprovementProposal[] = [];
  for (const weakness of weaknesses) {
    const datasetId = options.datasetIdFor ? options.datasetIdFor(weakness) : undefined;
    const proposal = toImprovementHypothesis(ownerId, weakness, now, datasetId !== undefined ? { datasetId } : {});
    if (seen.has(proposal.hypothesis.id)) continue;
    seen.add(proposal.hypothesis.id);
    proposals.push(proposal);
    if (options.limit !== undefined && proposals.length >= options.limit) break;
  }
  return proposals;
}

