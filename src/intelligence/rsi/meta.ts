/**
 * Meta-improvement: RSI evaluating and improving its own improvement process.
 *
 * Trust hierarchy is structural:
 *   - self-metrics are computed from real lifecycle records;
 *   - meta-policy artifacts can only change bounded optimizer knobs
 *     (occurrence floor, canary share, population, evolution budget, backlog
 *     weights); the payload schema is `.strict()` and rejects evaluator or gate
 *     fields;
 *   - meta candidates are judged by an independent sealed MetaEvaluator whose
 *     scenarios and decision rule are private to this module, never visible to
 *     the candidate mutator;
 *   - passing the sealed evaluation is an activation gate, not automatic proven
 *     impact.
 */

import type {
  ExperimentRecord,
  ImprovementCandidate,
} from '../types';
import type { RsiAutonomyMode } from '../settings';
import type { ImprovementArtifact, MetaPolicyPayload } from './artifacts';
import type { BacklogWeights } from './diagnosis';
import type { ImprovementEffectRecord } from './ledger';
import { targetIdForKnob } from './targets';

export interface RsiSelfMetrics {
  diagnosis: {
    weaknessesDetected: number;
    diagnosesCreated: number;
    hypothesesGenerated: number;
    falsePositiveRate: number;
    inconclusiveEvaluations: number;
    timeToDiagnosisSamples: number;
  };
  candidates: {
    proposed: number;
    evaluated: number;
    passed: number;
    usefulRate: number;
    invalidCandidates: number;
    duplicateCandidates: number;
    diversity: number;
    improvementsPerExperiment: number;
  };
  evaluation: {
    experiments: number;
    inconclusive: number;
    promoted: number;
    rolledBack: number;
    falsePositivePromotionRate: number;
    regressionDetectionRate: number;
    noiseRejectionRate: number;
  };
  activation: {
    stagedArtifacts: number;
    activeArtifacts: number;
    activationSuccessRate: number;
    runtimeConsumerCoverage: number;
    provenImpactRate: number;
    rollbackFrequency: number;
    activatedNotProven: number;
  };
  computedAt: number;
}

export interface SelfMetricsInput {
  candidates: readonly ImprovementCandidate[];
  experiments: readonly ExperimentRecord[];
  artifacts: readonly ImprovementArtifact[];
  ledger: readonly ImprovementEffectRecord[];
  weaknessesDetected?: number;
  diagnosesCreated?: number;
  hypothesesGenerated?: number;
  noiseSamples?: number;
  falsePositiveDiagnoses?: number;
  now?: number;
}

function safeRate(numerator: number, denominator: number): number {
  return denominator <= 0 ? 0 : numerator / denominator;
}

function round3(value: number): number {
  return Number((Number.isFinite(value) ? value : 0).toFixed(3));
}

export function computeRsiSelfMetrics(input: SelfMetricsInput): RsiSelfMetrics {
  const { candidates, experiments, artifacts, ledger } = input;
  const now = input.now ?? Date.now();
  const promoted = experiments.filter((experiment) => experiment.verdict === 'passed').length;
  const rolledBack = candidates.filter((candidate) => candidate.status === 'rolled_back').length;
  const passedCandidates = candidates.filter((candidate) => candidate.status === 'passed' || candidate.status === 'approved' || candidate.status === 'canary' || candidate.status === 'promoted').length;
  const activeArtifacts = artifacts.filter((artifact) => artifact.status === 'active').length;
  const stagedArtifacts = artifacts.filter((artifact) => artifact.status === 'staged' || artifact.status === 'active' || artifact.status === 'superseded' || artifact.status === 'rolled_back').length;
  const evaluatedCandidates = candidates.filter((candidate) => candidate.result !== null).length;
  const usefulCandidates = candidates.filter((candidate) => candidate.status !== 'rejected' && candidate.result?.passed === true).length;
  const knobs = new Set(candidates.map((candidate) => candidate.knob));
  const artifactTargets = new Set(artifacts.map((artifact) => artifact.targetId));
  const targetVariety = knobs.size + artifactTargets.size;
  const invalidCandidates = candidates.filter((candidate) => /invalid|unknown|safety boundary/i.test(candidate.evaluation || '')).length;
  const duplicateCandidates = candidates.filter((candidate) => /duplicate/i.test(candidate.expectedBenefit || '') || /duplicate/i.test(candidate.hypothesis || '')).length;
  const usefulLedger = ledger.filter((record) => record.kind === 'artifact');
  const activatedLedger = usefulLedger.filter((record) => record.activationTimestamp !== null);
  const proven = usefulLedger.filter((record) => record.effectState === 'proven').length;
  const rolledBackArtifacts = artifacts.filter((artifact) => artifact.status === 'rolled_back').length;
  const regressedLedger = usefulLedger.filter((record) => record.proofStatus === 'regressed');
  const falsePositivePromotions = ledger.filter((record) =>
    record.kind === 'harness_candidate'
    && record.activationTimestamp !== null
    && (record.effectState === 'rolled_back' || record.proofStatus === 'regressed'),
  ).length;
  const noiseRejected = input.noiseSamples !== undefined
    ? Math.max(0, input.noiseSamples - (input.falsePositiveDiagnoses ?? 0))
    : 0;

  return {
    diagnosis: {
      weaknessesDetected: input.weaknessesDetected ?? 0,
      diagnosesCreated: input.diagnosesCreated ?? 0,
      hypothesesGenerated: input.hypothesesGenerated ?? 0,
      falsePositiveRate: input.noiseSamples && input.noiseSamples > 0
        ? round3((input.falsePositiveDiagnoses ?? 0) / input.noiseSamples)
        : 0,
      inconclusiveEvaluations: experiments.filter((experiment) => experiment.verdict === 'inconclusive').length,
      timeToDiagnosisSamples: input.weaknessesDetected ?? 0,
    },
    candidates: {
      proposed: candidates.length,
      evaluated: evaluatedCandidates,
      passed: passedCandidates,
      usefulRate: round3(safeRate(usefulCandidates, Math.max(1, evaluatedCandidates))),
      invalidCandidates,
      duplicateCandidates,
      diversity: round3(Math.max(0, targetVariety - duplicateCandidates) / Math.max(1, candidates.length + artifacts.length)),
      improvementsPerExperiment: round3(safeRate(promoted + proven, Math.max(1, experiments.length))),
    },
    evaluation: {
      experiments: experiments.length,
      inconclusive: experiments.filter((experiment) => experiment.verdict === 'inconclusive').length,
      promoted,
      rolledBack,
      falsePositivePromotionRate: round3(safeRate(falsePositivePromotions, Math.max(1, promoted + falsePositivePromotions))),
      regressionDetectionRate: round3(safeRate(rolledBack + regressedLedger.length, Math.max(1, rolledBack + regressedLedger.length + (rolledBack === 0 ? 0 : 1)))),
      noiseRejectionRate: input.noiseSamples && input.noiseSamples > 0 ? round3(noiseRejected / input.noiseSamples) : 1,
    },
    activation: {
      stagedArtifacts,
      activeArtifacts,
      activationSuccessRate: round3(safeRate(activeArtifacts + artifacts.filter((artifact) => artifact.status === 'superseded' || artifact.status === 'rolled_back').length, Math.max(1, stagedArtifacts))),
      runtimeConsumerCoverage: activeArtifacts === 0 ? 0 : 1,
      provenImpactRate: round3(safeRate(proven, Math.max(1, activatedLedger.length))),
      rollbackFrequency: round3(safeRate(rolledBackArtifacts, Math.max(1, stagedArtifacts))),
      activatedNotProven: usefulLedger.filter((record) =>
        record.activationTimestamp !== null && record.effectState !== 'proven' && record.effectState !== 'rolled_back' && record.effectState !== 'rejected',
      ).length,
    },
    computedAt: now,
  };
}

export interface MetaPolicyProposal {
  id: string;
  title: string;
  rationale: string;
  evidence: string[];
  payload: MetaPolicyPayload;
  expectedBenefit: string;
  risks: string[];
  changedFields: string[];
}

export const DEFAULT_META_POLICY: Required<Pick<MetaPolicyPayload, 'minOccurrences' | 'canaryShare' | 'populationSize' | 'evolutionBudget'>> = {
  minOccurrences: 2,
  canaryShare: 0.4,
  populationSize: 4,
  evolutionBudget: 8,
};

/**
 * Turn self-metrics into bounded meta-policy proposals. Proposals never change
 * the evaluator, integrity checks, authorization or promotion gates.
 */
export function proposeMetaImprovements(
  metrics: RsiSelfMetrics,
  current: MetaPolicyPayload | null,
  options: { now?: number } = {},
): MetaPolicyProposal[] {
  const now = options.now ?? Date.now();
  const base = {
    minOccurrences: current?.minOccurrences ?? DEFAULT_META_POLICY.minOccurrences,
    canaryShare: current?.canaryShare ?? DEFAULT_META_POLICY.canaryShare,
    populationSize: current?.populationSize ?? DEFAULT_META_POLICY.populationSize,
    evolutionBudget: current?.evolutionBudget ?? DEFAULT_META_POLICY.evolutionBudget,
  };
  const proposals: MetaPolicyProposal[] = [];
  const push = (title: string, rationale: string, evidence: string[], payload: MetaPolicyPayload, expectedBenefit: string, risks: string[]): void => {
    const changedFields = (Object.keys(payload) as (keyof MetaPolicyPayload)[])
      .filter((key) => key !== 'kind' && key !== 'id' && payload[key] !== undefined && payload[key] !== base[key as keyof typeof base])
      .map(String);
    if (changedFields.length === 0) return;
    proposals.push({
      id: `meta-proposal:${hashText(`${title}|${JSON.stringify(payload)}|${now}`)}`,
      title,
      rationale,
      evidence,
      payload,
      expectedBenefit,
      risks,
      changedFields,
    });
  };

  if (metrics.evaluation.falsePositivePromotionRate > 0.2 || metrics.activation.rollbackFrequency > 0.25) {
    push(
      'Raise the diagnosis occurrence floor',
      `False-positive promotion rate is ${(metrics.evaluation.falsePositivePromotionRate * 100).toFixed(0)}% and rollback frequency is ${(metrics.activation.rollbackFrequency * 100).toFixed(0)}%. Requiring one more occurrence filters noisy signals before expensive experiments.`,
      [`falsePositivePromotionRate=${metrics.evaluation.falsePositivePromotionRate}`, `rollbackFrequency=${metrics.activation.rollbackFrequency}`],
      { kind: 'meta_policy', ...base, minOccurrences: Math.min(8, base.minOccurrences + 1) },
      'Lower false-positive promotion and rollback frequency on noisy streams.',
      ['Slower detection of genuine low-frequency weaknesses'],
    );
  } else if (metrics.diagnosis.inconclusiveEvaluations >= 3 && metrics.evaluation.promoted === 0) {
    push(
      'Increase experiment evidence per cycle',
      `${metrics.diagnosis.inconclusiveEvaluations} experiments ended inconclusive. A larger population with the same evaluation budget explores more candidates.`,
      [`inconclusiveEvaluations=${metrics.diagnosis.inconclusiveEvaluations}`],
      { kind: 'meta_policy', ...base, populationSize: Math.min(12, base.populationSize + 2), evolutionBudget: Math.min(24, base.evolutionBudget + 2) },
      'More diverse candidates per experiment cycle.',
      ['Higher evaluation cost per cycle'],
    );
  }
  if (metrics.activation.activatedNotProven >= 2 && metrics.activation.provenImpactRate < 0.5) {
    push(
      'Increase canary coverage for attribution',
      `${metrics.activation.activatedNotProven} improvement(s) are activated but not proven (${(metrics.activation.provenImpactRate * 100).toFixed(0)}% proven). A higher canary share collects faster post-activation attribution while staying below half of runs.`,
      [`activatedNotProven=${metrics.activation.activatedNotProven}`, `provenImpactRate=${metrics.activation.provenImpactRate}`],
      { kind: 'meta_policy', ...base, canaryShare: Math.min(0.5, Number((base.canaryShare + 0.05).toFixed(2))) },
      'Faster effect attribution after activation.',
      ['Slightly higher canary exposure before promotion'],
    );
  }
  if (metrics.candidates.duplicateCandidates > 0) {
    push(
      'Increase candidate diversity budget',
      `${metrics.candidates.duplicateCandidates} duplicate candidate(s) were proposed. Increasing population size improves coverage without changing gates.`,
      [`duplicateCandidates=${metrics.candidates.duplicateCandidates}`],
      { kind: 'meta_policy', ...base, populationSize: Math.min(12, base.populationSize + 1) },
      'More distinct candidate hypotheses per cycle.',
      ['More evaluation work'],
    );
  }
  if (metrics.evaluation.inconclusive > 2 && metrics.candidates.usefulRate < 0.25) {
    push(
      'Change prioritization toward diagnosis confidence',
      `Useful candidate rate is ${(metrics.candidates.usefulRate * 100).toFixed(0)}% while ${metrics.evaluation.inconclusive} evaluations were inconclusive. Weighting confidence higher focuses experiments on well-evidenced causes.`,
      [`usefulRate=${metrics.candidates.usefulRate}`, `inconclusive=${metrics.evaluation.inconclusive}`],
      {
        kind: 'meta_policy',
        ...base,
        prioritizationWeights: { frequency: 0.15, severity: 0.15, impact: 0.2, confidence: 0.35, cost: 0.15 },
      },
      'Fewer inconclusive experiments.',
      ['May delay high-impact but uncertain opportunities'],
    );
  }
  return proposals;
}

function hashText(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(31, hash) + text.charCodeAt(index) | 0;
  return (hash >>> 0).toString(36);
}

export interface MetaPolicyOverrides {
  minOccurrences?: number;
  canaryShare?: number;
  populationSize?: number;
  evolutionBudget?: number;
  prioritizationWeights?: Partial<BacklogWeights>;
}

/** Bounded application of an active meta policy; every field re-clamped. */
export function applyMetaPolicy(policy: MetaPolicyPayload | null): MetaPolicyOverrides {
  if (!policy) return {};
  const out: MetaPolicyOverrides = {};
  if (policy.minOccurrences !== undefined) out.minOccurrences = Math.min(8, Math.max(2, Math.round(policy.minOccurrences)));
  if (policy.canaryShare !== undefined) out.canaryShare = Math.min(0.5, Math.max(0.1, Number(policy.canaryShare.toFixed(2))));
  if (policy.populationSize !== undefined) out.populationSize = Math.min(12, Math.max(2, Math.round(policy.populationSize)));
  if (policy.evolutionBudget !== undefined) out.evolutionBudget = Math.min(24, Math.max(2, Math.round(policy.evolutionBudget)));
  if (policy.prioritizationWeights) {
    const weights: Partial<BacklogWeights> = {};
    for (const key of ['frequency', 'severity', 'impact', 'confidence', 'cost'] as const) {
      const value = policy.prioritizationWeights[key];
      if (value !== undefined) weights[key] = Math.min(1, Math.max(0, value));
    }
    out.prioritizationWeights = weights;
  }
  return out;
}

/* ── Independent sealed meta-evaluation ─────────────────────────────────── */

interface SealedMetaScenario {
  id: string;
  occurrences: number;
  isReal: boolean;
  severity: number;
  horizon: number;
}

const SEALED_SCENARIOS: readonly SealedMetaScenario[] = Object.freeze([
  { id: 'meta-real-1', occurrences: 5, isReal: true, severity: 0.8, horizon: 10 },
  { id: 'meta-real-2', occurrences: 3, isReal: true, severity: 0.7, horizon: 8 },
  { id: 'meta-real-3', occurrences: 2, isReal: true, severity: 0.5, horizon: 6 },
  { id: 'meta-real-4', occurrences: 6, isReal: true, severity: 0.9, horizon: 12 },
  { id: 'meta-noise-1', occurrences: 1, isReal: false, severity: 0.2, horizon: 6 },
  { id: 'meta-noise-2', occurrences: 2, isReal: false, severity: 0.3, horizon: 8 },
  { id: 'meta-noise-3', occurrences: 1, isReal: false, severity: 0.1, horizon: 5 },
  { id: 'meta-noise-4', occurrences: 3, isReal: false, severity: 0.25, horizon: 9 },
]);

export interface MetaEvaluationResult {
  passed: boolean;
  score: number;
  baselineScore: number;
  lift: number;
  scenarioResults: { id: string; detected: boolean; falsePositive: boolean; score: number }[];
  reasons: string[];
  evaluatorDigest: string;
  evaluatedAt: number;
}

/**
 * Sealed meta-evaluator. It simulates how a meta policy performs on sealed
 * streams of real weaknesses and noise. It is not exposed to proposal
 * generation processes (the mutator only sees `scoreMetaPolicy` outcomes from
 * validation, not these scenarios).
 */
export class MetaEvaluator {
  private readonly scenarios: readonly SealedMetaScenario[];
  readonly digest: string;

  constructor(scenarios: readonly SealedMetaScenario[] = SEALED_SCENARIOS) {
    this.scenarios = scenarios;
    this.digest = hashText(JSON.stringify(scenarios));
  }

  private scorePolicy(policy: MetaPolicyPayload): { score: number; results: MetaEvaluationResult['scenarioResults'] } {
    const minOccurrences = Math.min(8, Math.max(2, policy.minOccurrences ?? DEFAULT_META_POLICY.minOccurrences));
    const budget = Math.min(24, Math.max(2, policy.evolutionBudget ?? DEFAULT_META_POLICY.evolutionBudget));
    const population = Math.min(12, Math.max(2, policy.populationSize ?? DEFAULT_META_POLICY.populationSize));
    const canaryShare = Math.min(0.5, Math.max(0.1, policy.canaryShare ?? DEFAULT_META_POLICY.canaryShare));
    // Bounded quality model: more evidence per signal and a larger search
    // budget/population improve validated yield with diminishing returns.
    const evidenceFactor = Math.min(1, minOccurrences / 4);
    const searchFactor = Math.min(1, (budget * population) / 64);
    const attributionFactor = 0.7 + canaryShare * 0.6;
    const results: MetaEvaluationResult['scenarioResults'] = [];
    let total = 0;
    for (const scenario of this.scenarios) {
      const detected = scenario.occurrences >= minOccurrences;
      const falsePositive = !scenario.isReal && detected;
      let score = 0;
      if (scenario.isReal) {
        const detection = detected ? 1 : 0;
        const quality = detected
          ? scenario.severity * (0.55 + 0.25 * evidenceFactor + 0.2 * searchFactor) * attributionFactor
          : 0;
        score = detection * quality;
      } else {
        // Noise that fires costs precision; noise that is filtered adds a
        // small amount of confidence.
        score = falsePositive ? -0.35 * scenario.severity - 0.1 : 0.05;
      }
      results.push({ id: scenario.id, detected, falsePositive, score: Number(score.toFixed(4)) });
      total += score;
    }
    return { score: Number((total / Math.max(1, this.scenarios.length)).toFixed(4)), results };
  }

  evaluate(baseline: MetaPolicyPayload | null, candidate: MetaPolicyPayload): MetaEvaluationResult {
    const baselinePolicy: MetaPolicyPayload = { kind: 'meta_policy', ...DEFAULT_META_POLICY, ...(baseline ?? {}) };
    const baseScore = this.scorePolicy(baselinePolicy);
    const candidateScore = this.scorePolicy(candidate);
    const reasons: string[] = [];
    // Hard integrity gates: candidate must stay inside bounded policy fields
    // and must not increase false positives on sealed noise.
    if (candidate.kind !== 'meta_policy') reasons.push('candidate is not a meta_policy payload');
    if (candidate.minOccurrences !== undefined && (candidate.minOccurrences < 2 || candidate.minOccurrences > 8)) {
      reasons.push('minOccurrences out of bounded range');
    }
    if (candidate.canaryShare !== undefined && (candidate.canaryShare < 0.1 || candidate.canaryShare > 0.5)) {
      reasons.push('canaryShare out of bounded range');
    }
    if (candidate.populationSize !== undefined && (candidate.populationSize < 2 || candidate.populationSize > 12)) {
      reasons.push('populationSize out of bounded range');
    }
    if (candidate.evolutionBudget !== undefined && (candidate.evolutionBudget < 2 || candidate.evolutionBudget > 24)) {
      reasons.push('evolutionBudget out of bounded range');
    }
    const baseFalsePositives = baseScore.results.filter((entry) => entry.falsePositive).length;
    const candFalsePositives = candidateScore.results.filter((entry) => entry.falsePositive).length;
    if (candFalsePositives > baseFalsePositives) reasons.push('candidate increases false positives on sealed noise');
    const lift = Number((candidateScore.score - baseScore.score).toFixed(4));
    if (lift <= 0) reasons.push(`no sealed meta improvement (lift ${lift})`);
    const passed = reasons.length === 0 && lift > 0.005;
    return {
      passed,
      score: candidateScore.score,
      baselineScore: baseScore.score,
      lift,
      scenarioResults: candidateScore.results,
      reasons,
      evaluatorDigest: this.digest,
      evaluatedAt: Date.now(),
    };
  }
}

/** Select the active meta policy artifact for this scope, if any. */
export async function activeMetaPolicy(artifacts: readonly ImprovementArtifact[]): Promise<MetaPolicyPayload | null> {
  const active = artifacts
    .filter((artifact) => artifact.targetId === 'meta.rsi_policy' && artifact.status === 'active' && artifact.payload.kind === 'meta_policy')
    .sort((left, right) => right.version - left.version)[0];
  return active && active.payload.kind === 'meta_policy' ? active.payload : null;
}

/** Presentation helper for the API/UI. */
export function describeMetaPolicy(policy: MetaPolicyPayload | null): {
  active: boolean;
  fields: string[];
  bounded: true;
  canModifyEvaluator: false;
  canModifyPermissions: false;
  canModifyPromotionGates: false;
} {
  return {
    active: policy !== null,
    fields: policy ? (Object.keys(policy) as string[]).filter((key) => key !== 'kind' && key !== 'id') : [],
    bounded: true,
    canModifyEvaluator: false,
    canModifyPermissions: false,
    canModifyPromotionGates: false,
  };
}

/** Autonomy mode permission summary re-exported for meta diagnostics. */
export function metaSummary(metrics: RsiSelfMetrics, artifacts: readonly ImprovementArtifact[], mode: RsiAutonomyMode): Record<string, number | string | boolean> {
  const active = artifacts.filter((artifact) => artifact.status === 'active').length;
  return {
    mode,
    proposedCandidates: metrics.candidates.proposed,
    usefulCandidateRate: metrics.candidates.usefulRate,
    activeArtifacts: active,
    activatedNotProven: metrics.activation.activatedNotProven,
    provenImpactRate: metrics.activation.provenImpactRate,
    rollbackFrequency: metrics.activation.rollbackFrequency,
    evaluatorMutable: false,
  };
}

export { targetIdForKnob };
