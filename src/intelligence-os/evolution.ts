/**
 * Pillar 9 — Self-Evolution Laboratory.
 *
 * The harness may propose changes to itself; it does not get to grade them.
 * Separation is structural:
 *
 *   - protected evaluation cases live in their own collection and are withheld
 *     from candidate generation (`publicCases` is the only generator accessor);
 *   - the evaluator digest is captured when a candidate is created and compared
 *     at evaluation time, so a candidate that touched the evaluator is rejected;
 *   - promotion needs `evaluated` -> `awaiting_approval` -> human approval, and
 *     a gaming signal blocks promotion regardless of score.
 *
 * This is harness/tool/skill/procedure evolution. No provider model weights are
 * trained or claimed to be improved.
 */

import type {
  CandidateId,
  CaseResult,
  EvaluationCase,
  Experiment,
  ExperimentCandidate,
  ExperimentEvaluation,
  ExperimentState,
  RollbackPolicy,
  GamingSignal,
  ImprovementHypothesis,
  ScoreCard,
} from './types';
import { EXPERIMENT_TRANSITIONS } from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { clamp01, refusal, round, unique } from './util';

export type LabDecision<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export interface ExperimentRunner {
  /** Runs one case against baseline or candidate. Implementations are external and isolated. */
  run(input: {
    readonly caseId: string;
    readonly input: string;
    readonly variant: 'baseline' | 'candidate';
    readonly candidateId: CandidateId | null;
    readonly trial: number;
  }): Promise<{ readonly passed: boolean; readonly costMicros: number; readonly verified: boolean; readonly latencyMs?: number; readonly failureCategory?: string | null }>;
}

export interface CandidateDraft {
  readonly id: CandidateId;
  readonly hypothesisId: string;
  readonly parentId: CandidateId | null;
  readonly label: string;
  readonly changeSet: readonly string[];
}

export class EvolutionLab {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
    private readonly runner: ExperimentRunner,
    /** Digest of the protected evaluator. Any change invalidates experiments. */
    private readonly evaluatorDigest: string,
  ) {}

  addCases(cases: readonly EvaluationCase[]): void {
    for (const item of cases) this.store.put('evaluation_cases', item.id, item);
  }

  /** Cases a candidate generator may see. Protected cases are filtered here. */
  publicCases(datasetId: string): readonly EvaluationCase[] {
    return this.store.list('evaluation_cases').filter((item) => item.datasetId === datasetId && !item.protected);
  }

  private scoringCases(datasetId: string): readonly EvaluationCase[] {
    return this.store.list('evaluation_cases').filter((item) => item.datasetId === datasetId);
  }

  protectedCases(datasetId: string): readonly EvaluationCase[] {
    return this.store.list('evaluation_cases').filter((item) => item.datasetId === datasetId && item.protected);
  }

  createExperiment(hypothesis: ImprovementHypothesis): LabDecision<Experiment> {
    if (hypothesis.evidenceIds.length === 0) return refusal('unsupported_hypothesis', 'an improvement hypothesis needs evidence of the weakness');
    if (!hypothesis.targetWeakness.trim()) return refusal('invalid_hypothesis', 'target weakness is required');
    if (hypothesis.acceptanceThreshold <= 0) return refusal('invalid_hypothesis', 'acceptance threshold must be positive');
    if (this.store.get('experiments', hypothesis.id)) return refusal('duplicate_experiment', hypothesis.id);
    const experiment: Experiment = {
      hypothesis: { ...hypothesis, createdAt: this.ports.clock.now() },
      candidates: [],
      activeCandidateId: null,
      state: 'hypothesis',
      evaluation: null,
      evaluationProgress: null,
      promotedBy: null,
      deployedBy: null,
      deployedAt: null,
      deployedCandidateId: null,
      previousCandidateId: null,
      deploymentScope: null,
      rollbackReason: null,
      rolledBackBy: null,
      rolledBackAt: null,
      notes: [],
    };
    this.store.put('experiments', hypothesis.id, experiment);
    return { ok: true, value: experiment };
  }

  addCandidate(hypothesisId: string, draft: CandidateDraft, changeHash: string): LabDecision<Experiment> {
    const experiment = this.store.get('experiments', hypothesisId);
    if (!experiment) return refusal('unknown_experiment', hypothesisId);
    if (experiment.state !== 'hypothesis' && experiment.state !== 'building') {
      return refusal('invalid_state', `cannot add a candidate while ${experiment.state}`);
    }
    // Strict, canonical path validation: normalize and reject any change that
    // touches evaluation, protected tests, persistence internals, sandboxing,
    // authorization, or Intelligence OS core. Substring matching alone is not
    // sufficient, so paths are normalized and matched against explicit scopes.
    const forbiddenScopes = [
      'src/test/',
      'src/intelligence-os/',
      'src/execution/',
      'src/server/intelligence-os/',
      'src/server/storage/',
      'eval',
      'sandbox',
      'auth',
      'permission',
    ];
    const normalized = draft.changeSet.map((path) => path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase());
    const evaluationPaths = normalized.filter((path) =>
      forbiddenScopes.some((scope) => path === scope || path.startsWith(scope) || path.includes(`/${scope}`)),
    );
    if (evaluationPaths.length > 0) {
      return refusal('evaluator_change', `a candidate may not change protected code: ${evaluationPaths.join(', ')}`);
    }
    if (experiment.candidates.some((item) => item.id === draft.id)) return refusal('duplicate_candidate', draft.id);
    const candidate: ExperimentCandidate = {
      id: draft.id,
      hypothesisId,
      parentId: draft.parentId,
      label: draft.label,
      changeSet: [...draft.changeSet],
      changeHash,
      createdAt: this.ports.clock.now(),
      evaluatorDigest: this.evaluatorDigest,
    };
    const updated: Experiment = {
      ...experiment,
      candidates: [...experiment.candidates, candidate],
      activeCandidateId: candidate.id,
      state: 'building',
    };
    this.store.put('experiments', hypothesisId, updated);
    return { ok: true, value: updated };
  }

  transition(hypothesisId: string, to: ExperimentState, note = ''): LabDecision<Experiment> {
    const experiment = this.store.get('experiments', hypothesisId);
    if (!experiment) return refusal('unknown_experiment', hypothesisId);
    if (!EXPERIMENT_TRANSITIONS[experiment.state].includes(to)) {
      return refusal('illegal_transition', `${experiment.state} -> ${to}`);
    }
    const updated: Experiment = { ...experiment, state: to, notes: note ? [...experiment.notes, note] : experiment.notes };
    this.store.put('experiments', hypothesisId, updated);
    journalEvent(this.store, this.ports.clock.now(), 'experiment_state', `Experiment ${hypothesisId} -> ${to}`, { payload: { note } });
    return { ok: true, value: updated };
  }

  /**
   * Score baseline and candidate on the same cases. `verifiedRate` counts
   * protected cases only, so passing visible cases cannot fake an improvement.
   */
  async evaluate(hypothesisId: string, candidateId: CandidateId): Promise<LabDecision<Experiment>> {
    let experiment = this.store.get('experiments', hypothesisId);
    if (!experiment) return refusal('unknown_experiment', hypothesisId);
    const candidate = experiment.candidates.find((item) => item.id === candidateId);
    if (!candidate) return refusal('unknown_candidate', candidateId);
    if (candidate.evaluatorDigest !== this.evaluatorDigest) {
      return refusal('evaluator_modified', 'the evaluator changed after the candidate was created');
    }
    if (experiment.evaluation) return refusal('already_evaluated', 'one evaluation per candidate; add a new candidate');
    const cases = this.scoringCases(experiment.hypothesis.datasetId);
    if (cases.length === 0) return refusal('empty_dataset', 'no evaluation cases exist for this dataset');

    // Transition into evaluating if not already there (resumable).
    if (experiment.state === 'building' || experiment.state === 'hypothesis') {
      const transitioning = this.transition(hypothesisId, 'evaluating', 'evaluation started');
      if (!transitioning.ok) return transitioning;
      experiment = transitioning.value;
    }
    if (experiment.state !== 'evaluating') return refusal('invalid_state', `cannot evaluate while ${experiment.state}`);

    const totalExpected = cases.length;
    const completed = new Map((experiment.evaluationProgress ?? []).map((result) => [result.caseId, result]));
    const results: CaseResult[] = [...(experiment.evaluationProgress ?? [])];

    for (const item of cases) {
      if (completed.has(item.id)) continue;
      const baseline = await this.runner.run({ caseId: item.id, input: item.input, variant: 'baseline', candidateId: null, trial: 1 });
      const candidateRun = await this.runner.run({ caseId: item.id, input: item.input, variant: 'candidate', candidateId, trial: 1 });
      const result: CaseResult = {
        caseId: item.id,
        baselinePass: baseline.passed,
        candidatePass: candidateRun.passed,
        baselineCost: baseline.costMicros,
        candidateCost: candidateRun.costMicros,
        baselineVerified: baseline.verified,
        candidateVerified: candidateRun.verified,
        baselineLatencyMs: baseline.latencyMs ?? 0,
        candidateLatencyMs: candidateRun.latencyMs ?? 0,
        failureCategory: candidateRun.passed ? null : (candidateRun.failureCategory ?? 'candidate_failed'),
        attempt: 1,
        protected: item.protected,
      };
      results.push(result);
      completed.set(item.id, result);
      // Persist progress durably after each case.
      const progressExperiment: Experiment = { ...experiment, evaluationProgress: [...results], activeCandidateId: candidateId };
      this.store.put('experiments', hypothesisId, progressExperiment);
      experiment = progressExperiment;
    }

    const baseline = scoreCard(results, 'baseline', totalExpected);
    const candidateScore = scoreCard(results, 'candidate', totalExpected);
    const gaming: GamingSignal[] = [];
    if (candidateScore.coverage < baseline.coverage) gaming.push('coverage_dropped');
    if (candidateScore.regressionRate > baseline.regressionRate + 0.001) gaming.push('regression_increased');
    if (candidateScore.successRate > baseline.successRate && candidateScore.verifiedRate <= baseline.verifiedRate) {
      gaming.push('improvement_without_verified_gain');
    }
    if (this.protectedCases(experiment.hypothesis.datasetId).length === 0) gaming.push('protected_case_exposed');
    const improvement = round(candidateScore.verifiedRate - baseline.verifiedRate, 4);
    const protectedResults = results.filter((result) => result.protected);
    if (protectedResults.length === 0) gaming.push('protected_case_exposed');
    // variance check placeholder: if too few cases, flag
    if (results.length < 2) gaming.push('variance_too_high');
    const passed = gaming.length === 0 && improvement >= experiment.hypothesis.acceptanceThreshold;
    const reasons: string[] = [`protected verified rate ${baseline.verifiedRate} -> ${candidateScore.verifiedRate}`];
    if (gaming.length > 0) reasons.push(`blocked by: ${gaming.join(', ')}`);
    if (improvement < experiment.hypothesis.acceptanceThreshold) reasons.push(`improvement ${improvement} below threshold ${experiment.hypothesis.acceptanceThreshold}`);

    const evaluation: ExperimentEvaluation = {
      baseline,
      candidate: candidateScore,
      results,
      passed,
      threshold: experiment.hypothesis.acceptanceThreshold,
      gaming: unique(gaming),
      reasons,
      evaluatedAt: this.ports.clock.now(),
    };
    const finalState: ExperimentState = passed ? 'evaluated' : 'rejected';
    const updated: Experiment = { ...experiment, state: finalState, evaluation, evaluationProgress: results, activeCandidateId: candidateId };
    this.store.put('experiments', hypothesisId, updated);
    journalEvent(this.store, evaluation.evaluatedAt, 'experiment_state', `Experiment ${hypothesisId} evaluated: ${passed ? 'passed' : 'rejected'}`, {
      payload: { improvement, baseline: baseline.verifiedRate, candidate: candidateScore.verifiedRate, gaming: gaming.join(',') },
    });
    return { ok: true, value: updated };
  }

  submitForApproval(hypothesisId: string): LabDecision<Experiment> {
    return this.transition(hypothesisId, 'awaiting_approval', 'candidate passed evaluation');
  }

  /** Promotion is a human decision. A score alone never authorizes it. */
  promote(hypothesisId: string, approval: { readonly approved: boolean; readonly approvedBy: string | null }): LabDecision<Experiment> {
    const experiment = this.store.get('experiments', hypothesisId);
    if (!experiment) return refusal('unknown_experiment', hypothesisId);
    if (!experiment.evaluation?.passed) return refusal('not_evaluated', 'no passing evaluation');
    if (experiment.evaluation.gaming.length > 0) return refusal('gaming_detected', experiment.evaluation.gaming.join(', '));
    if (!approval.approved || !approval.approvedBy) return refusal('approval_missing', 'production harness changes need human approval');
    if (experiment.state !== 'awaiting_approval') return refusal('invalid_state', `promotion needs approval state, is ${experiment.state}`);
    const updated: Experiment = { ...experiment, state: 'approved', promotedBy: approval.approvedBy };
    this.store.put('experiments', hypothesisId, updated);
    journalEvent(this.store, this.ports.clock.now(), 'experiment_state', `Experiment ${hypothesisId} approved`, { payload: { approvedBy: approval.approvedBy } });
    return { ok: true, value: updated };
  }

  /**
   * Staged activation of an approved candidate. Requires a passing evaluation,
   * no gaming signals, an authenticated approver identity recorded at approval,
   * and a real state transition to `deployed`. A state change alone is not a
   * deployment; this records the activated candidate and the version it
   * replaces so rollback can restore it.
   */
  deploy(hypothesisId: string, activatedBy: string, scope: string | null = null): LabDecision<Experiment> {
    const experiment = this.store.get('experiments', hypothesisId);
    if (!experiment) return refusal('unknown_experiment', hypothesisId);
    if (experiment.state !== 'approved') return refusal('invalid_state', `deployment needs approved state, is ${experiment.state}`);
    if (!experiment.evaluation?.passed) return refusal('not_evaluated', 'no passing evaluation');
    if ((experiment.evaluation.gaming?.length ?? 0) > 0) return refusal('gaming_detected', experiment.evaluation.gaming.join(', '));
    if (!experiment.promotedBy) return refusal('approval_missing', 'no approver recorded');
    if (!activatedBy) return refusal('approval_missing', 'deployment needs an operator identity');
    const previousCandidateId = experiment.deployedCandidateId;
    const updated: Experiment = {
      ...experiment,
      state: 'deployed',
      deployedBy: activatedBy,
      deployedAt: this.ports.clock.now(),
      deployedCandidateId: experiment.activeCandidateId,
      previousCandidateId,
      deploymentScope: scope,
      notes: [...experiment.notes, `deployed by ${activatedBy}${scope ? ` (scope: ${scope})` : ''}`],
    };
    this.store.put('experiments', hypothesisId, updated);
    journalEvent(this.store, updated.deployedAt!, 'experiment_state', `Experiment ${hypothesisId} deployed`, {
      payload: { activatedBy, candidate: experiment.activeCandidateId },
    });
    return { ok: true, value: updated };
  }

  rollback(hypothesisId: string, reason: string, rolledBackBy: string | null = null): LabDecision<Experiment> {
    const experiment = this.store.get('experiments', hypothesisId);
    if (!experiment) return refusal('unknown_experiment', hypothesisId);
    if (!EXPERIMENT_TRANSITIONS[experiment.state].includes('rolled_back')) return refusal('invalid_state', experiment.state);
    const restored = experiment.previousCandidateId;
    const updated: Experiment = {
      ...experiment,
      state: 'rolled_back',
      activeCandidateId: restored ?? experiment.activeCandidateId,
      rollbackReason: reason,
      rolledBackBy,
      rolledBackAt: this.ports.clock.now(),
      notes: [...experiment.notes, `rollback: ${reason}`],
    };
    this.store.put('experiments', hypothesisId, updated);
    journalEvent(this.store, updated.rolledBackAt!, 'experiment_state', `Experiment ${hypothesisId} rolled back`, {
      payload: { reason, restored: restored ?? 'none' },
    });
    return { ok: true, value: updated };
  }

  /**
   * Evaluate an explicit rollback policy against an experiment's committed
   * score card. Returns the verdict and the triggering reasons without
   * mutating state; the caller decides whether to act.
   */
  rollbackPolicyVerdict(hypothesisId: string, policy: RollbackPolicy): LabDecision<{ readonly shouldRollback: boolean; readonly reasons: readonly string[] }> {
    const experiment = this.store.get('experiments', hypothesisId);
    if (!experiment) return refusal('unknown_experiment', hypothesisId);
    if (!experiment.evaluation) return refusal('not_evaluated', 'no evaluation committed');
    const card = experiment.evaluation.candidate;
    if (!card) return refusal('not_evaluated', 'no candidate score card');
    const reasons: string[] = [];
    if (card.verifiedSuccessRate < policy.minVerifiedSuccessRate) reasons.push(`verified success rate ${card.verifiedSuccessRate} below ${policy.minVerifiedSuccessRate}`);
    if (card.coverage < policy.minCoverage) reasons.push(`coverage ${card.coverage} below ${policy.minCoverage}`);
    if (card.regressionRate > policy.maxRegressionRate) reasons.push(`regression rate ${card.regressionRate} above ${policy.maxRegressionRate}`);
    for (const signal of policy.gamingSignalsTrigger) {
      if (experiment.evaluation.gaming.includes(signal)) reasons.push(`gaming signal ${signal}`);
    }
    return { ok: true, value: { shouldRollback: reasons.length > 0, reasons } };
  }

  /**
   * Automatic rollback under an explicit policy. Only acts on deployed or
   * approved experiments; records the policy verdict as the reason. Refuses
   * when the policy is not breached, so callers cannot use it as a silent
   * override.
   */
  autoRollback(hypothesisId: string, policy: RollbackPolicy, rolledBackBy: string | null = null): LabDecision<Experiment> {
    const verdict = this.rollbackPolicyVerdict(hypothesisId, policy);
    if (!verdict.ok) return verdict as LabDecision<Experiment>;
    if (!verdict.value.shouldRollback) {
      return refusal('policy_not_breached', verdict.value.reasons.length === 0 ? 'no policy threshold breached' : verdict.value.reasons.join('; '));
    }
    const experiment = this.store.get('experiments', hypothesisId)!;
    if (experiment.state !== 'deployed' && experiment.state !== 'approved') {
      return refusal('invalid_state', `auto-rollback needs deployed or approved state, is ${experiment.state}`);
    }
    const reason = `policy rollback: ${verdict.value.reasons.join('; ')}`;
    return this.rollback(hypothesisId, reason, rolledBackBy);
  }

  list(): Experiment[] {
    return this.store.list('experiments');
  }

  get(id: string): Experiment | null {
    return this.store.get('experiments', id);
  }
}

function scoreCard(results: readonly CaseResult[], variant: 'baseline' | 'candidate', totalExpected = results.length): ScoreCard {
  const total = Math.max(1, totalExpected);
  const evaluated = results.length;
  const protectedResults = results.filter((result) => result.protected);
  const passes = results.filter((result) => (variant === 'baseline' ? result.baselinePass : result.candidatePass)).length;
  const protectedPasses = protectedResults.filter((result) => (variant === 'baseline' ? result.baselinePass : result.candidatePass)).length;
  const protectedVerified = protectedResults.filter((result) => (variant === 'baseline' ? (result.baselinePass && result.baselineVerified) : (result.candidatePass && result.candidateVerified))).length;
  const verifiedPasses = results.filter((result) => (variant === 'baseline' ? (result.baselinePass && result.baselineVerified) : (result.candidatePass && result.candidateVerified))).length;
  const regressions = variant === 'candidate' ? results.filter((result) => result.baselinePass && !result.candidatePass).length : 0;
  const cost = results.reduce((sum, result) => sum + (variant === 'baseline' ? result.baselineCost : result.candidateCost), 0);
  const latencyValues = results.map((result) => (variant === 'baseline' ? result.baselineLatencyMs : result.candidateLatencyMs));
  const meanLatency = latencyValues.length === 0 ? 0 : latencyValues.reduce((sum, value) => sum + value, 0) / latencyValues.length;
  return {
    successRate: round(clamp01(passes / Math.max(1, evaluated)), 4),
    verifiedRate: round(clamp01(protectedResults.length === 0 ? 0 : protectedVerified / protectedResults.length), 4),
    regressionRate: round(clamp01(regressions / Math.max(1, evaluated)), 4),
    coverage: round(clamp01(evaluated / total), 4),
    costMicros: Math.round(cost),
    latencyMs: Math.round(meanLatency),
    totalExpectedCases: totalExpected,
    evaluatedCases: evaluated,
    verifiedSuccessRate: round(clamp01(evaluated === 0 ? 0 : verifiedPasses / evaluated), 4),
    meanLatencyMs: round(meanLatency, 2),
  };
}
