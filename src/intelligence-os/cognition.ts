/**
 * Pillar 5 — Cognitive Architecture Compiler.
 *
 * Selects how the work should be approached, not only which model answers.
 * The selection is deterministic given the task signals: every topology has a
 * documented entry cost, and the compiler refuses to buy overhead the task
 * cannot repay. Signals are observations about the task, not keywords in the
 * prompt, so "add a button" and "add a button to 40 call sites" differ.
 */

import type {
  BudgetLimits,
  CognitivePlan,
  CognitiveStage,
  EvidenceStrength,
  Mission,
  TaskSignals,
  TopologyDefinition,
  TopologyKind,
} from './types';
import { budget } from './types';
import { clamp01, hashJson, round } from './util';

export const TOPOLOGIES: readonly TopologyDefinition[] = [
  { kind: 'direct', label: 'Direct', description: 'One pass: answer or single edit, minimal context.', minComplexity: 0, needsVerification: false, parallel: false, maxStages: 1 },
  { kind: 'sequential', label: 'Sequential', description: 'A short ordered chain with a check after each step.', minComplexity: 0.15, needsVerification: true, parallel: false, maxStages: 4 },
  { kind: 'plan_execute', label: 'Plan and execute', description: 'Explicit plan, then execution, then verification.', minComplexity: 0.35, needsVerification: true, parallel: false, maxStages: 6 },
  { kind: 'parallel_investigation', label: 'Parallel investigation', description: 'Independent evidence tracks merged by one synthesis step.', minComplexity: 0.4, needsVerification: true, parallel: true, maxStages: 5 },
  { kind: 'generate_critique', label: 'Generate and critique', description: 'A candidate plus an independent critic with an explicit rubric.', minComplexity: 0.45, needsVerification: true, parallel: false, maxStages: 3 },
  { kind: 'research_synthesize', label: 'Research and synthesize', description: 'Gather sources, verify notes, write a grounded answer.', minComplexity: 0.45, needsVerification: true, parallel: true, maxStages: 4 },
  { kind: 'hierarchical', label: 'Hierarchical decomposition', description: 'Split into dependent sub-objectives with their own verification.', minComplexity: 0.55, needsVerification: true, parallel: true, maxStages: 8 },
  { kind: 'specialist_delegation', label: 'Specialist delegation', description: 'Route narrow work to a dedicated role under an attenuated budget.', minComplexity: 0.5, needsVerification: true, parallel: true, maxStages: 5 },
  { kind: 'counterfactual_rehearsal', label: 'Counterfactual rehearsal', description: 'Two or more isolated candidates evaluated against one rubric.', minComplexity: 0.6, needsVerification: true, parallel: true, maxStages: 6 },
  { kind: 'human_checkpoint', label: 'Human checkpoint', description: 'Explicit approval gate before an irreversible or critical effect.', minComplexity: 0.3, needsVerification: true, parallel: false, maxStages: 4 },
];

export interface TaskFeatures {
  readonly objectiveCount: number;
  readonly unknownCount: number;
  readonly risk: number;
  readonly reversibility: number;
  readonly dependencyDensity: number;
  readonly evidenceCoverage: number;
  readonly capabilityCoverage: number;
  readonly novelty: number;
  readonly competingStrategies: number;
  readonly verificationDemand: number;
  readonly budgetPressure: number;
  readonly requiresApproval: boolean;
  readonly isReadOnly: boolean;
}

export function deriveSignals(features: TaskFeatures): TaskSignals {
  const objectiveLoad = clamp01(features.objectiveCount / 6);
  const unknownLoad = clamp01(features.unknownCount / 5);
  return {
    complexity: round(clamp01(objectiveLoad * 0.5 + features.dependencyDensity * 0.3 + unknownLoad * 0.2)),
    uncertainty: round(clamp01(unknownLoad * 0.6 + features.novelty * 0.4)),
    risk: round(clamp01(features.risk)),
    reversibility: round(clamp01(features.reversibility)),
    dependencyDensity: round(clamp01(features.dependencyDensity)),
    evidenceCoverage: round(clamp01(features.evidenceCoverage)),
    capabilityCoverage: round(clamp01(features.capabilityCoverage)),
    novelty: round(clamp01(features.novelty)),
    budgetPressure: round(clamp01(features.budgetPressure)),
    verificationDemand: round(clamp01(features.verificationDemand)),
  };
}

export function signalsFromMission(mission: Mission, known: { readonly evidenceCoverage: number; readonly capabilityCoverage: number; readonly budgetPressure: number; readonly competingStrategies: number }): TaskSignals {
  const objectives = mission.objectives;
  const dependencyDensity = objectives.length === 0
    ? 0
    : objectives.reduce((sum, objective) => sum + objective.dependsOn.length, 0) / Math.max(1, objectives.length * 3);
  const unknowns = mission.outcome.constraints.length + mission.pendingApprovals.length;
  const readOnly = mission.outcome.authorization.maxEffect === 'read_only';
  return deriveSignals({
    objectiveCount: objectives.length,
    unknownCount: unknowns,
    risk: mission.outcome.risks.length / 4,
    reversibility: readOnly ? 1 : mission.outcome.authorization.requiredApprovals.length > 0 ? 0.3 : 0.6,
    dependencyDensity,
    evidenceCoverage: known.evidenceCoverage,
    capabilityCoverage: known.capabilityCoverage,
    novelty: mission.planVersion > 1 ? 0.4 : 0.6,
    competingStrategies: known.competingStrategies,
    verificationDemand: mission.outcome.verification.minimumEvidence === 'human' ? 1 : mission.outcome.verification.minimumEvidence === 'independent' ? 0.8 : 0.5,
    budgetPressure: known.budgetPressure,
    requiresApproval: mission.pendingApprovals.length > 0,
    isReadOnly: readOnly,
  });
}

function verificationFor(signals: TaskSignals, requiresApproval: boolean): CognitivePlan['verification'] {
  if (requiresApproval || signals.risk >= 0.85) return 'human';
  if (signals.verificationDemand >= 0.75 || signals.risk >= 0.6) return 'independent';
  if (signals.verificationDemand > 0 && signals.risk > 0.2) return 'deterministic';
  return signals.verificationDemand >= 0.5 ? 'deterministic' : 'none';
}

function pickTopology(signals: TaskSignals, features: Pick<TaskFeatures, 'requiresApproval' | 'isReadOnly'>): { readonly kind: TopologyKind; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (features.requiresApproval || signals.risk >= 0.85) {
    reasons.push('irreversible or critical effect requires a human checkpoint');
    return { kind: 'human_checkpoint', reasons };
  }
  if (signals.complexity < 0.2 && signals.risk < 0.3 && signals.uncertainty < 0.3) {
    reasons.push('single-pass task: low complexity, low risk, low uncertainty');
    return { kind: 'direct', reasons };
  }
  if (signals.budgetPressure >= 0.85) {
    reasons.push('budget pressure leaves no room for parallel or rehearsal overhead');
    return { kind: signals.complexity > 0.4 ? 'sequential' : 'direct', reasons };
  }
  if (signals.capabilityCoverage < 0.4 && signals.uncertainty >= 0.4) {
    reasons.push('missing capabilities and unresolved uncertainty justify research first');
    return { kind: 'research_synthesize', reasons };
  }
  if (signals.uncertainty >= 0.55 && signals.complexity >= 0.5) {
    reasons.push('competing approaches under high uncertainty: compare before committing');
    return { kind: 'counterfactual_rehearsal', reasons };
  }
  if (signals.complexity >= 0.55 && signals.dependencyDensity >= 0.45) {
    reasons.push('dependent sub-objectives justify hierarchical decomposition');
    return { kind: 'hierarchical', reasons };
  }
  if (signals.complexity >= 0.4 && signals.evidenceCoverage < 0.5) {
    reasons.push('independent evidence tracks can run in parallel');
    return { kind: 'parallel_investigation', reasons };
  }
  if (signals.risk >= 0.45 && signals.verificationDemand >= 0.5) {
    reasons.push('risk warrants an independent critique of the first attempt');
    return { kind: 'generate_critique', reasons };
  }
  if (signals.complexity >= 0.35) {
    reasons.push('multi-step work benefits from an explicit plan');
    return { kind: 'plan_execute', reasons };
  }
  if (signals.complexity >= 0.15) {
    reasons.push('short ordered work with a verification step');
    return { kind: 'sequential', reasons };
  }
  reasons.push('no topology overhead is justified');
  return { kind: 'direct', reasons };
}

const STAGE_ROLES: Readonly<Record<TopologyKind, readonly string[]>> = {
  direct: ['act'],
  sequential: ['act', 'verify'],
  plan_execute: ['plan', 'act', 'verify'],
  parallel_investigation: ['investigate_a', 'investigate_b', 'synthesize', 'verify'],
  generate_critique: ['generate', 'critique', 'revise'],
  research_synthesize: ['gather', 'verify_sources', 'synthesize'],
  hierarchical: ['plan', 'delegate', 'integrate', 'verify'],
  specialist_delegation: ['route', 'specialist', 'integrate'],
  counterfactual_rehearsal: ['specify', 'candidate_a', 'candidate_b', 'evaluate', 'select'],
  human_checkpoint: ['prepare', 'request_approval', 'act', 'verify'],
};

export interface CompileOptions {
  readonly objectiveKey: string;
  readonly requiresApproval?: boolean;
  readonly isReadOnly?: boolean;
  readonly availableBudget: BudgetLimits;
  readonly competingStrategies?: number;
}

export function compileCognitivePlan(signals: TaskSignals, features: TaskFeatures, options: CompileOptions, at: number, nextId: (prefix: string) => string): CognitivePlan {
  const picked = pickTopology(signals, { requiresApproval: options.requiresApproval ?? features.requiresApproval, isReadOnly: options.isReadOnly ?? features.isReadOnly });
  const definition = TOPOLOGIES.find((item) => item.kind === picked.kind) ?? TOPOLOGIES[0];
  if (!definition) throw new Error('topology catalog is empty');
  const verification = verificationFor(signals, features.requiresApproval);
  const roles = STAGE_ROLES[definition.kind].slice(0, definition.maxStages);
  const stages: CognitiveStage[] = roles.map((role, index) => ({
    id: `${options.objectiveKey}_s${index + 1}`,
    role,
    topology: definition.kind,
    parallel: definition.parallel && !role.startsWith('verify') && !role.startsWith('select') && role !== 'plan' && role !== 'synthesize' && role !== 'integrate',
    verification: role.startsWith('verify') || role === 'evaluate' ? (verification === 'none' ? 'deterministic' : verification) : 'none',
  }));
  // One rehearsal candidate pair minimum; the definition plans two parallel slots.
  const overhead = definition.kind === 'counterfactual_rehearsal' ? 3 : definition.parallel ? 2 : 1.4;
  const scale = Math.min(1, Math.max(0.05, overhead));
  const budgetRequest = budget({
    tokens: Math.round(options.availableBudget.tokens * 0.35 * scale),
    provider_requests: Math.max(1, Math.round(options.availableBudget.provider_requests * 0.3 * scale)),
    tool_calls: Math.max(1, Math.round(options.availableBudget.tool_calls * 0.3 * scale)),
    agent_slots: Math.max(1, Math.min(4, stages.filter((stage) => stage.parallel).length + 1)),
    wall_ms: Math.round(options.availableBudget.wall_ms * 0.4),
    cost_micros: Math.round(options.availableBudget.cost_micros * 0.3 * scale),
  });
  const stopOnVerified = verification !== 'none';
  const reasons = [...picked.reasons];
  if (signals.budgetPressure > 0.6) reasons.push('request trimmed by budget pressure');
  if (signals.evidenceCoverage < 0.5) reasons.push('low evidence coverage increases gather cost');
  return {
    id: nextId('cog'),
    topology: definition.kind,
    stages,
    verification,
    budgetRequest,
    stopping: {
      maxAttempts: signals.risk >= 0.6 ? 2 : 3,
      stopOnVerified,
      diminishBelow: 0.05,
    },
    reasons,
    confidence: round(clamp01(1 - (signals.uncertainty * 0.5 + signals.budgetPressure * 0.3)), 2),
    signals,
    createdAt: at,
  };
}

export interface ProgressState {
  readonly attempts: number;
  readonly verified: boolean;
  readonly lastMarginalValue: number;
  readonly unresolvedUncertainty: number;
  readonly collisionRisk: number;
}

export type ContinueDecision =
  | { readonly action: 'stop'; readonly why: string }
  | { readonly action: 'verify'; readonly why: string }
  | { readonly action: 'retry'; readonly why: string }
  | { readonly action: 'gather'; readonly why: string }
  | { readonly action: 'replan'; readonly why: string }
  | { readonly action: 'request_approval'; readonly why: string };

/**
 * Stopping policy. A decision is a value, not an implicit loop exit, so the
 * runtime can record it and the UI can explain why the system stopped.
 */
export function decideNext(plan: CognitivePlan, state: ProgressState): ContinueDecision {
  if (state.verified) return { action: 'stop', why: 'verified result reached' };
  if (state.collisionRisk >= 0.8) return { action: 'request_approval', why: 'high risk of an irreversible collision' };
  if (state.attempts >= plan.stopping.maxAttempts) return { action: 'replan', why: `attempt limit ${plan.stopping.maxAttempts} reached` };
  if (state.lastMarginalValue < plan.stopping.diminishBelow && state.attempts > 0) {
    return { action: 'stop', why: `last attempt added ${round(state.lastMarginalValue, 3)} below the ${plan.stopping.diminishBelow} floor` };
  }
  if (!state.verified && plan.verification !== 'none' && state.attempts > 0) return { action: 'verify', why: 'an attempt ran without verification' };
  if (state.unresolvedUncertainty > 0.5) return { action: 'gather', why: 'unresolved uncertainty is above 0.5' };
  return { action: 'retry', why: 'a further attempt can still produce value' };
}

export function planFingerprint(plan: CognitivePlan): string {
  return hashJson({
    topology: plan.topology,
    stages: plan.stages.map((stage) => `${stage.role}:${stage.parallel ? 'p' : 's'}`),
    verification: plan.verification,
    budget: plan.budgetRequest,
  });
}

export function evidenceRequirementFor(plan: CognitivePlan): EvidenceStrength {
  if (plan.verification === 'human') return 'human';
  if (plan.verification === 'independent') return 'independent';
  if (plan.verification === 'deterministic') return 'deterministic';
  return 'observed';
}
