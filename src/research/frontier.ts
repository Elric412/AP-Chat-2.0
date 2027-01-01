/**
 * Research frontier: what to investigate next, and why.
 *
 * The score is a transparent heuristic, not a claimed probability calibration:
 * importance × uncertainty × expected information gain × strategic relevance,
 * divided by estimated cost. Every component is recorded so the run and the UI
 * can explain a scheduling decision.
 */

import type { EvidenceGraphState, InvestigationNode, ResearchContract, ResearchProfile } from './types';
import type { InvestigationGraph } from './graph';
import { normalizeQuestionKey } from './graph';

export interface FrontierWeights {
  importance: number;
  uncertainty: number;
  informationGain: number;
  strategic: number;
  cost: number;
}

export const DEFAULT_FRONTIER_WEIGHTS: FrontierWeights = {
  importance: 1,
  uncertainty: 1,
  informationGain: 1,
  strategic: 1,
  cost: 1,
};

export interface FrontierContext {
  contract: ResearchContract;
  profile: ResearchProfile;
  investigation: InvestigationGraph;
  evidence: EvidenceGraphState;
  usage: { searches: number; opens: number; investigations: number };
  weights?: Partial<FrontierWeights>;
  searchesRemaining: number;
  opensRemaining: number;
}

export interface FrontierScore {
  nodeId: string;
  total: number;
  breakdown: {
    importance: number;
    uncertainty: number;
    informationGain: number;
    strategic: number;
    cost: number;
    rationale: string[];
  };
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

function questionTerms(question: string): string[] {
  return normalizeQuestionKey(question).split(' ').filter((term) => term.length >= 3);
}

/** Jaccard-ish overlap over normalized question terms. */
export function questionSimilarity(a: string, b: string): number {
  const left = new Set(questionTerms(a));
  const right = new Set(questionTerms(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const term of left) if (right.has(term)) shared += 1;
  return shared / Math.max(left.size, right.size);
}

/**
 * Evidence uncertainty for a question: 1 when nothing is supported, 0 when
 * several independent origins support a verified claim.
 */
export function uncertaintyFor(questionId: string, evidence: EvidenceGraphState): number {
  const claims = evidence.claims.filter((claim) => claim.questionId === questionId);
  if (claims.length === 0) return 1;
  const best = claims.reduce((score, claim) => {
    const statusWeight =
      claim.status === 'verified' ? 1
        : claim.status === 'supported' ? 0.7
          : claim.status === 'contested' ? 0.35
            : claim.status === 'stale' ? 0.4
              : claim.status === 'refuted' ? 0.2
                : 0.1;
    const corroboration = Math.min(1, claim.corroboratedBySourceIds.length / 2);
    return Math.max(score, statusWeight * 0.75 + corroboration * 0.25);
  }, 0);
  return clamp(1 - best);
}

function missingRequirementGain(node: InvestigationNode, contract: ResearchContract, evidence: EvidenceGraphState): number {
  const present = new Set(evidence.sources.map((source) => source.category));
  let gain = 0;
  for (const requirement of contract.sourceRequirements) {
    if (requirement.minimum <= 0) continue;
    if (requirement.kind === 'any') {
      const origins = new Set(evidence.sources.map((source) => source.originKey)).size;
      if (origins < requirement.minimum) gain = Math.max(gain, 0.8);
      continue;
    }
    if (!present.has(requirement.kind)) gain = Math.max(gain, 0.9);
  }
  if (node.kind === 'adversarial') gain = Math.max(gain, 0.85);
  if (node.kind === 'change_check') gain = Math.max(gain, 0.7);
  if (node.evidenceRequirements.some((requirement) => /contradict|independent|counter/i.test(requirement))) {
    gain = Math.max(gain, 0.75);
  }
  return gain > 0 ? gain : 0.55 * (1 - Math.min(1, node.attempts / 2));
}

function strategicFor(node: InvestigationNode, contract: ResearchContract): number {
  const question = contract.subQuestions.find((item) => item.id === node.questionId);
  let strategic = question ? 0.7 + question.importance * 0.3 : 0.65;
  if (node.kind === 'adversarial') strategic += 0.15;
  if (node.kind === 'change_check') strategic += 0.1;
  if (contract.executionProfile === 'normal' && node.kind === 'hypothesis') strategic -= 0.15;
  return clamp(strategic);
}

function costFor(node: InvestigationNode, context: FrontierContext): number {
  const perOpen = 1.2;
  const anticipatedOpens = 1.5;
  const retryPenalty = 1 + node.attempts * 0.6;
  const searchPressure = context.searchesRemaining <= 1 ? 2 : 1;
  return Math.max(0.5, perOpen + anticipatedOpens * retryPenalty * searchPressure);
}

export function scoreInvestigation(node: InvestigationNode, context: FrontierContext): FrontierScore {
  const weights = { ...DEFAULT_FRONTIER_WEIGHTS, ...(context.weights ?? {}) };
  const importance = clamp(node.importance);
  const uncertainty = uncertaintyFor(node.questionId, context.evidence);
  const informationGain = missingRequirementGain(node, context.contract, context.evidence);
  const strategic = strategicFor(node, context.contract);
  const cost = costFor(node, context);

  const total =
    (importance * weights.importance) *
    (uncertainty * weights.uncertainty) *
    (informationGain * weights.informationGain) *
    (strategic * weights.strategic) /
    (cost * weights.cost);

  const rationale: string[] = [
    `importance ${importance.toFixed(2)}`,
    `uncertainty ${uncertainty.toFixed(2)}`,
    `expected information gain ${informationGain.toFixed(2)}`,
    `strategic relevance ${strategic.toFixed(2)}`,
    `estimated cost ${cost.toFixed(2)}`,
  ];
  if (node.attempts > 0) rationale.push(`retried ${node.attempts}×`);

  return {
    nodeId: node.id,
    total,
    breakdown: { importance, uncertainty, informationGain, strategic, cost, rationale },
  };
}

/**
 * Ready investigations in priority order. Near-duplicate investigations are
 * collapsed to the higher-scoring one so parallelism cannot spend the budget
 * on the same question twice.
 */
export function prioritizeFrontier(context: FrontierContext): FrontierScore[] {
  const ready = context.investigation.ready();
  const scored = ready
    .map((node) => ({ node, score: scoreInvestigation(node, context) }))
    .sort((a, b) => b.score.total - a.score.total);

  const output: FrontierScore[] = [];
  for (const entry of scored) {
    const duplicate = output.some((kept) => {
      const keptNode = context.investigation.get(kept.nodeId);
      if (!keptNode) return false;
      return questionSimilarity(keptNode.question, entry.node.question) >= 0.82;
    });
    if (!duplicate) output.push(entry.score);
  }
  return output;
}

/** Pick a batch that can run concurrently without stepping on dependencies. */
export function selectParallelBatch(
  scores: readonly FrontierScore[],
  context: FrontierContext,
  limit: number,
): FrontierScore[] {
  const budgetBound = Math.min(
    limit,
    context.profile === 'deep' ? context.contract.budget.maxWorkers : Math.min(2, context.contract.budget.maxWorkers),
    Math.max(1, context.searchesRemaining),
  );
  const batch: FrontierScore[] = [];
  for (const score of scores) {
    if (batch.length >= budgetBound) break;
    batch.push(score);
  }
  return batch;
}
