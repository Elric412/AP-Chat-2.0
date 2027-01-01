/**
 * Meta-learning controller: when should APNI act?
 *
 * Retrieval, reflection and consolidation are not free. Running them after
 * every message is the failure mode this controller exists to prevent. It
 * chooses among a small action set using context, uncertainty, evidence,
 * cost, risk and the remaining budget.
 *
 * The deterministic rule policy is the baseline and the default. A factorized
 * Thompson sampler may be enabled only for low-risk, preference-sensitive
 * choices, and it can never select an infeasible action: feasibility is
 * filtered before sampling, so no learned policy can authorise anything.
 */

import type {
  ActionEvaluation,
  ApniMode,
  CognitiveAction,
  LearningPolicy,
  MetaBanditState,
  MetaDecision,
} from './types';
import { COGNITIVE_ACTIONS } from './types';
import { clamp01, normalSample, round, seededRandom } from './util';

export interface MetaContext {
  readonly ownerId: string;
  readonly mode: ApniMode;
  /** 0 = every relevant preference is settled, 1 = nothing is known. */
  readonly preferenceUncertainty: number;
  /** Number of relevant evidence records for this task/project. */
  readonly evidenceCount: number;
  /** How much the answer changes if the ambiguity is resolved. */
  readonly decisionSensitivity: number;
  /** Cost of being wrong on this turn. */
  readonly risk: number;
  readonly episodesSinceConsolidation: number;
  readonly pendingProposals: number;
  readonly prefersClarification: boolean;
  /** Policies validated but not yet in force for this surface. */
  readonly validatedPolicies?: number;
  readonly budgetRemaining: number;
  readonly memoryConsent: boolean;
  readonly proactiveConsent: boolean;
  /** True when the turn has a recursive-context signal worth spending on. */
  readonly rlmEligible?: boolean;
  /** Expected quality benefit of recursive inference, in [0,1]. */
  readonly rlmBenefit?: number;
  /** Explicit user preference for alternative approaches. */
  readonly prefersAlternatives?: boolean;
  /** Execution-learning consent gates the two exploration-flavoured actions. */
  readonly explorationConsent?: boolean;
  /** Actions the caller has already ruled out, with the reason. */
  readonly blocked: Readonly<Partial<Record<CognitiveAction, string>>>;
}

export interface MetaActionContext {
  readonly action: CognitiveAction;
  readonly expectedInfoValue: number;
  readonly cost: number;
  readonly risk: number;
}

const BASE_COST: Readonly<Record<CognitiveAction, number>> = Object.freeze({
  DIRECT: 0,
  RETRIEVE: 0.15,
  INVOKE_RLM: 0.35,
  CLARIFY: 0.12,
  ADAPT: 0.05,
  REFLECT: 0.3,
  CONSOLIDATE: 0.4,
  EVALUATE: 0.5,
  EXPLORE: 0.15,
  DEFER: 0.02,
  PROPOSE: 0.08,
});

const BASE_RISK: Readonly<Record<CognitiveAction, number>> = Object.freeze({
  DIRECT: 0.25,
  RETRIEVE: 0.02,
  INVOKE_RLM: 0.06,
  CLARIFY: 0.05,
  ADAPT: 0.15,
  REFLECT: 0.03,
  CONSOLIDATE: 0.05,
  EVALUATE: 0.1,
  EXPLORE: 0.08,
  DEFER: 0.1,
  PROPOSE: 0.03,
});

/** Every action's information value, computed before feasibility filtering. */
export function evaluateActions(context: MetaContext): MetaActionContext[] {
  const uncertainty = clamp01(context.preferenceUncertainty);
  const evidence = clamp01(context.evidenceCount / 6);
  const sensitivity = clamp01(context.decisionSensitivity);
  const risk = clamp01(context.risk);
  const budget = clamp01(context.budgetRemaining);
  const actions: MetaActionContext[] = [
    { action: 'DIRECT', expectedInfoValue: 0, cost: BASE_COST.DIRECT, risk: BASE_RISK.DIRECT * risk },
    { action: 'RETRIEVE', expectedInfoValue: round(0.55 * (1 - evidence) * (0.4 + uncertainty)), cost: BASE_COST.RETRIEVE, risk: BASE_RISK.RETRIEVE },
    { action: 'INVOKE_RLM', expectedInfoValue: round(0.65 * clamp01(context.rlmBenefit ?? 0)), cost: BASE_COST.INVOKE_RLM, risk: BASE_RISK.INVOKE_RLM * risk },
    { action: 'CLARIFY', expectedInfoValue: round(context.prefersClarification ? 0.7 * sensitivity * uncertainty : 0.25 * sensitivity * uncertainty), cost: BASE_COST.CLARIFY, risk: BASE_RISK.CLARIFY * risk },
    { action: 'ADAPT', expectedInfoValue: round(0.6 * (1 - uncertainty) * sensitivity), cost: BASE_COST.ADAPT, risk: BASE_RISK.ADAPT },
    { action: 'REFLECT', expectedInfoValue: round(0.45 * uncertainty * (0.3 + risk)), cost: BASE_COST.REFLECT, risk: BASE_RISK.REFLECT },
    { action: 'CONSOLIDATE', expectedInfoValue: round(0.5 * clamp01(context.episodesSinceConsolidation / 8)), cost: BASE_COST.CONSOLIDATE, risk: BASE_RISK.CONSOLIDATE },
    { action: 'EVALUATE', expectedInfoValue: round(0.55 * clamp01(context.pendingProposals / 2)), cost: BASE_COST.EVALUATE, risk: BASE_RISK.EVALUATE },
    { action: 'EXPLORE', expectedInfoValue: round(context.prefersAlternatives ? 0.45 * (0.5 + (1 - sensitivity) * 0.5) : 0.15 * (1 - sensitivity)), cost: BASE_COST.EXPLORE, risk: BASE_RISK.EXPLORE * risk },
    { action: 'DEFER', expectedInfoValue: round(0.2 * uncertainty * (1 - sensitivity)), cost: BASE_COST.DEFER, risk: BASE_RISK.DEFER },
    { action: 'PROPOSE', expectedInfoValue: round(context.proactiveConsent ? 0.4 * clamp01(context.pendingProposals / 2) : 0), cost: BASE_COST.PROPOSE, risk: BASE_RISK.PROPOSE },
  ];
  return actions.map((action) => ({ ...action, cost: action.cost * (budget < 0.2 ? 2 : 1) }));
}

function feasibility(action: CognitiveAction, context: MetaContext): string | null {
  const blocked = context.blocked[action];
  if (blocked !== undefined) return blocked;
  if (context.mode === 'off') return 'APNI is off';
  if (action === 'RETRIEVE' && !context.memoryConsent) return 'memory consent is off';
  if ((action === 'CONSOLIDATE' || action === 'EVALUATE') && context.mode === 'shadow') return 'shadow mode observes only';
  if (action === 'ADAPT' && context.mode !== 'adaptive') return `APNI is in ${context.mode} mode`;
  if (action === 'INVOKE_RLM') {
    if (context.rlmEligible !== true) return 'no recursive-context signal for this turn';
    if (context.mode !== 'adaptive') return `APNI is in ${context.mode} mode`;
    if (context.explorationConsent === false) return 'execution learning consent is off';
  }
  if (action === 'EXPLORE') {
    if (context.mode !== 'adaptive') return `APNI is in ${context.mode} mode`;
    if (context.explorationConsent === false) return 'execution learning consent is off';
    if (context.risk > 0.35) return 'risk is too high for optional exploration';
  }
  if (action === 'PROPOSE' && !context.proactiveConsent) return 'proactive assistance is off';
  if (context.budgetRemaining < 0.05 && action !== 'DIRECT' && action !== 'DEFER') return 'no budget left for a learning action';
  return null;
}

/** The deterministic baseline: documented rules, no learned parameters. */
export function selectMetaAction(context: MetaContext): MetaDecision {
  const evaluations: ActionEvaluation[] = evaluateActions(context).map((action) => ({
    action: action.action,
    feasible: feasibility(action.action, context) === null,
    blockedBy: feasibility(action.action, context),
    expectedInfoValue: action.expectedInfoValue,
    cost: action.cost,
    risk: action.risk,
    sampledUtility: action.expectedInfoValue - action.cost - action.risk,
  }));

  const pick = (action: CognitiveAction, reason: string): MetaDecision => {
    const wanted: CognitiveAction[] = [];
    if (context.episodesSinceConsolidation >= 6) wanted.push('CONSOLIDATE');
    if (context.pendingProposals > 0) wanted.push('EVALUATE');
    return {
      action,
      secondary: wanted.filter((item) => item !== action && evaluations.some((evaluation) => evaluation.action === item && evaluation.feasible)),
      policy: 'deterministic',
      reason,
      candidates: evaluations,
      exploration: false,
    };
  };

  if (context.mode === 'off') return pick('DIRECT', 'APNI is off; the turn runs with static behaviour');

  const uncertainty = clamp01(context.preferenceUncertainty);
  const sensitivity = clamp01(context.decisionSensitivity);
  const risk = clamp01(context.risk);

  const clarify = evaluations.find((evaluation) => evaluation.action === 'CLARIFY');
  if (clarify?.feasible && uncertainty >= 0.6 && sensitivity >= 0.6 && risk >= 0.4) {
    return pick('CLARIFY', `preference uncertainty ${round(uncertainty)} and decision sensitivity ${round(sensitivity)} make one question cheaper than a wrong adaptation`);
  }
  const invokeRlm = evaluations.find((evaluation) => evaluation.action === 'INVOKE_RLM');
  if (invokeRlm?.feasible && clamp01(context.rlmBenefit ?? 0) >= 0.6) {
    return pick('INVOKE_RLM', `the recursive-context signal is strong (expected benefit ${round(clamp01(context.rlmBenefit ?? 0))}) and the risk is bounded`);
  }
  const consolidate = evaluations.find((evaluation) => evaluation.action === 'CONSOLIDATE');
  if (consolidate?.feasible && context.episodesSinceConsolidation >= 6) {
    return pick('CONSOLIDATE', `${context.episodesSinceConsolidation} episodes are waiting for consolidation`);
  }
  const evaluate = evaluations.find((evaluation) => evaluation.action === 'EVALUATE');
  if (evaluate?.feasible && context.pendingProposals > 0) {
    return pick('EVALUATE', `${context.pendingProposals} proposal(s) need an evaluation before they can be promoted`);
  }
  const retrieve = evaluations.find((evaluation) => evaluation.action === 'RETRIEVE');
  if (retrieve?.feasible && context.evidenceCount < 2 && uncertainty >= 0.35) {
    return pick('RETRIEVE', `only ${context.evidenceCount} relevant evidence record(s) and uncertainty ${round(uncertainty)}`);
  }
  const adapt = evaluations.find((evaluation) => evaluation.action === 'ADAPT');
  if (adapt?.feasible && (context.validatedPolicies ?? 0) > 0 && uncertainty < 0.45) {
    return pick('ADAPT', `${context.validatedPolicies} validated policy decision(s) are not yet in force and preferences are settled (uncertainty ${round(uncertainty)})`);
  }
  const explore = evaluations.find((evaluation) => evaluation.action === 'EXPLORE');
  if (explore?.feasible && context.prefersAlternatives === true) {
    return pick('EXPLORE', 'the user asked for alternatives and this turn is low risk');
  }
  const propose = evaluations.find((evaluation) => evaluation.action === 'PROPOSE');
  if (propose?.feasible && context.pendingProposals === 0 && context.episodesSinceConsolidation >= 3) {
    return pick('PROPOSE', 'recent episodes may justify a suggestion for the user');
  }
  const defer = evaluations.find((evaluation) => evaluation.action === 'DEFER');
  if (defer?.feasible && uncertainty >= 0.75 && risk >= 0.3) {
    return pick('DEFER', 'evidence is too thin to adapt; keep uncertainty explicit');
  }
  return pick('DIRECT', 'current knowledge is sufficient for this turn');
}

export function banditKey(ownerId: string, action: CognitiveAction): string {
  return `meta_${ownerId}_${action}`.replace(/[^a-z0-9_]/gi, '_').toLowerCase();
}

export function banditState(ownerId: string, action: CognitiveAction, now: number): MetaBanditState {
  return {
    id: banditKey(ownerId, action),
    ownerId,
    action,
    alpha: 1,
    beta: 1,
    trials: 0,
    updatedAt: now,
  };
}

/** Reward is external: a caller reports whether the chosen action helped. */
export function updateBandit(state: MetaBanditState, reward: number, at: number): MetaBanditState {
  const safe = clamp01(reward);
  return {
    ...state,
    alpha: round(state.alpha + safe),
    beta: round(state.beta + (1 - safe)),
    trials: state.trials + 1,
    updatedAt: at,
  };
}

function sampleBeta(random: () => number, alpha: number, beta: number): number {
  // Normal approximation; the sampler only needs a ranking, and the counts are
  // small integers, so this stays cheap and deterministic under a seed.
  const mean = alpha / (alpha + beta);
  const deviation = Math.sqrt((alpha * beta) / ((alpha + beta) ** 2 * (alpha + beta + 1)));
  return clamp01(normalSample(random, mean, deviation));
}

export interface LearnedSelectionInput {
  readonly context: MetaContext;
  readonly bandit: readonly MetaBanditState[];
  readonly policy: LearningPolicy;
  readonly seed: number;
  /** Exploration is limited to these actions and only at low risk. */
  readonly explorable?: readonly CognitiveAction[];
}

/**
 * Factorized Thompson selection over feasible actions.
 *
 * Hard filters run first, exactly as in the deterministic path. Exploration is
 * allowed only for the listed low-risk actions and only at the configured rate;
 * otherwise the deterministic choice stands.
 */
export function selectMetaActionLearned(input: LearnedSelectionInput): MetaDecision {
  const deterministic = selectMetaAction(input.context);
  const explorable = new Set<CognitiveAction>(input.explorable ?? ['RETRIEVE', 'ADAPT', 'PROPOSE']);
  const random = seededRandom(input.seed);
  const candidates = evaluateActions(input.context).map((action) => {
    const feasible = feasibility(action.action, input.context) === null;
    const state = input.bandit.find((item) => item.action === action.action);
    const sampled = sampleBeta(random, state?.alpha ?? 1, state?.beta ?? 1);
    return {
      action: action.action,
      feasible,
      blockedBy: feasibility(action.action, input.context),
      expectedInfoValue: action.expectedInfoValue,
      cost: action.cost,
      risk: action.risk,
      sampledUtility: round(action.expectedInfoValue - action.cost - action.risk + sampled * 0.5),
    } satisfies ActionEvaluation;
  });

  const couldExplore = input.context.risk < 0.35
    && random() < input.policy.explorationRate
    && input.context.mode === 'adaptive';
  if (!couldExplore) {
    return { ...deterministic, candidates, policy: 'thompson' };
  }
  const pool = candidates.filter((candidate) => candidate.feasible && explorable.has(candidate.action));
  if (pool.length === 0) {
    return { ...deterministic, candidates, policy: 'thompson' };
  }
  const best = [...pool].sort((a, b) => b.sampledUtility - a.sampledUtility)[0];
  return {
    action: best.action,
    secondary: deterministic.action === best.action ? deterministic.secondary : [deterministic.action],
    policy: 'thompson',
    reason: `exploratory sample chose ${best.action} among ${pool.length} feasible low-risk action(s); deterministic baseline was ${deterministic.action}`,
    candidates,
    exploration: best.action !== deterministic.action,
  };
}

// ── Offline evaluation ───────────────────────────────────────────────────

export interface MetaTrial {
  readonly context: MetaContext;
  /** Utility actually obtained by each action on this trial. */
  readonly utility: Readonly<Partial<Record<CognitiveAction, number>>>;
  readonly seed: number;
}

export interface MetaPolicyReport {
  readonly policy: 'direct' | 'always_retrieve' | 'always_reflect' | 'always_consolidate' | 'deterministic' | 'thompson';
  readonly trials: number;
  readonly meanUtility: number;
  readonly chosen: Readonly<Record<string, number>>;
}

function utilityFor(trial: MetaTrial, action: CognitiveAction): number {
  return trial.utility[action] ?? 0;
}

/**
 * Compare controller policies on the same trials. The oracle is a fixed
 * baseline, never the learned policy's own score, so this cannot quietly grade
 * itself.
 */
export function evaluateMetaPolicies(trials: readonly MetaTrial[], policy: LearningPolicy): MetaPolicyReport[] {
  const policies: MetaPolicyReport['policy'][] = ['direct', 'always_retrieve', 'always_reflect', 'always_consolidate', 'deterministic', 'thompson'];
  return policies.map((name) => {
    const chosen: Record<string, number> = {};
    let total = 0;
    const bandit = new Map<CognitiveAction, MetaBanditState>();
    for (const trial of trials) {
      let action: CognitiveAction;
      if (name === 'direct') action = 'DIRECT';
      else if (name === 'always_retrieve') action = 'RETRIEVE';
      else if (name === 'always_reflect') action = 'REFLECT';
      else if (name === 'always_consolidate') action = 'CONSOLIDATE';
      else if (name === 'deterministic') action = selectMetaAction(trial.context).action;
      else {
        const states = COGNITIVE_ACTIONS.map((item) => bandit.get(item) ?? banditState(trial.context.ownerId, item, 0));
        action = selectMetaActionLearned({ context: trial.context, bandit: states, policy, seed: trial.seed }).action;
      }
      const reward = utilityFor(trial, action);
      total += reward;
      chosen[action] = (chosen[action] ?? 0) + 1;
      if (name === 'thompson') {
        bandit.set(action, updateBandit(bandit.get(action) ?? banditState(trial.context.ownerId, action, 0), clamp01(reward), 0));
      }
    }
    return {
      policy: name,
      trials: trials.length,
      meanUtility: round(trials.length === 0 ? 0 : total / trials.length),
      chosen,
    };
  });
}
