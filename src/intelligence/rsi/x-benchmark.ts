/**
 * Deterministic, model-free RSI-X benchmark.
 *
 * Compares the pre-RSI-X improvement surface and pipeline with the RSI-X
 * lifecycle on fixed fixtures: target coverage, artifact consumption by the
 * runtime, independent protected evaluation, reflective evolution, ledger
 * proof semantics and autonomy/queue boundaries. Every number comes from code
 * executed here; nothing calls a model or network provider.
 */

import { MemoryIntelligenceStore } from '../store';
import { ArtifactRegistry } from './artifacts';
import { validateAndRecordArtifact } from './validation';
import { ImprovementEffectLedger } from './ledger';
import { IntelligenceRuntime } from '../runtime';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { DEFAULT_INTELLIGENCE_SETTINGS } from '../settings';
import { KNOB_SPECS } from './catalog';
import { supportedTargets } from './targets';
import { diagnose } from './analyzer';
import { planImprovements } from './diagnosis';
import {
  BenchmarkSuite,
  ProtectedEvaluator,
  baselineWeakRunner,
  scriptedRunner,
  type BenchmarkPrompt,
  type BenchmarkRunner,
} from './benchmark-suite';
import { ReflectiveEvolution, type EvolutionGenome, type EvolutionProblem } from './evolution';
import { ExperimentQueue, permissionsForMode } from './triggers';
import type { RunExperience } from '../types';

export interface RsiXBenchmarkResult {
  generatedAt: string;
  coverage: {
    priorTargets: number;
    priorDomains: number;
    expandedTargets: number;
    expandedDomains: number;
    targetExpansionRatio: number;
  };
  runtimeConsumption: {
    promptIncludesActiveArtifact: boolean;
    policyRecordsArtifactVersion: boolean;
    rollbackRemovesArtifact: boolean;
    baselineWithNoConsumerEffect: number;
    rsiXWithConsumerEffect: number;
  };
  protectedEvaluation: {
    protectedBaselineRate: number;
    protectedCandidateRate: number;
    protectedLift: number;
    protectedInterval: [number, number];
    passed: boolean;
    weakCandidatePassed: boolean;
    overfitCandidatePassed: boolean;
    totalTasks: number;
    domains: number;
  };
  diagnosis: {
    weaknesses: number;
    diagnoses: number;
    hypotheses: number;
    competingHypothesesPerDiagnosis: number;
    backlogSize: number;
  };
  evolution: {
    seedBestSuccess: number;
    evolvedBestSuccess: number;
    evaluationsUsed: number;
    budget: number;
    candidates: number;
    lessons: number;
    stoppedReason: string;
  };
  ledger: {
    falseProvenAtActivation: number;
    unprovenAfterFewAttributedRuns: boolean;
    provenAfterSufficientAttributedRuns: boolean;
    unattributedRunsCredited: boolean;
    rollbackRecorded: boolean;
  };
  autonomyAndQueue: {
    observeBlocksExperiments: boolean;
    suggestBlocksCanary: boolean;
    controlledAllowsLowRiskAutoActivate: boolean;
    classBNeverAutoActivates: boolean;
    staleLeaseRecovered: boolean;
    budgetOverrunNotSuccess: boolean;
  };
}

function makeRun(overrides: Partial<RunExperience> = {}): RunExperience {
  const finishedAt = overrides.finishedAt ?? 10_000_000;
  return {
    id: `bench-${Math.random().toString(36).slice(2)}`,
    scope: 'local',
    surface: 'browser',
    createdAt: finishedAt - 500,
    finishedAt,
    goalKey: 'fix billing retry',
    goalSummary: 'Fix the billing retry logic',
    category: 'coding',
    provider: 'openai',
    model: 'test',
    outcome: 'completed',
    verificationPassed: true,
    iterations: 4,
    replans: 0,
    toolCalls: 3,
    failures: 0,
    tools: [
      { name: 'read_file', status: 'success', durationMs: 20, attempts: 1 },
      { name: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
      { name: 'run_shell', status: 'success', durationMs: 30, attempts: 1 },
    ],
    sequence: ['read_file', 'edit_file', 'run_shell'],
    failureSignature: null,
    feedback: 'none',
    constraints: [],
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    usage: { inputTokens: 1_000, outputTokens: 300, totalTokens: 1_300 },
    durationMs: 4_000,
    sensitivity: 'normal',
    ...overrides,
  };
}

function verifiedRun(finishedAt: number): RunExperience {
  return makeRun({ finishedAt, createdAt: finishedAt - 500, outcome: 'verified', verificationPassed: true, failures: 0 });
}

function unverifiedRun(finishedAt: number): RunExperience {
  return makeRun({
    finishedAt,
    createdAt: finishedAt - 500,
    outcome: 'completed',
    verificationPassed: null,
    failures: 1,
    tools: [
      { name: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
      { name: 'run_shell', status: 'error', errorCategory: 'execution', durationMs: 30, attempts: 1 },
    ],
    sequence: ['edit_file', 'run_shell'],
  });
}

function tokenFrom(prompt: BenchmarkPrompt): string | null {
  const match = /:\s*([A-Za-z0-9-]+)\.\s*Ask/.exec(prompt.context);
  return match ? match[1] : null;
}

export async function runRsiXBenchmark(): Promise<RsiXBenchmarkResult> {
  const supported = supportedTargets();
  const priorTargets = Object.keys(KNOB_SPECS).length;

  /* 1. Runtime consumption: baseline with no runtime consumer vs RSI-X active artifact. */
  let clock = 10_000_000;
  const store = new MemoryIntelligenceStore();
  const scope = 'local';
  const registry = new ArtifactRegistry(store, scope, () => clock);
  const staged = await registry.stage({
    targetId: 'harness.instruction',
    type: 'instruction',
    payload: {
      kind: 'instruction',
      id: 'bench-verify-1',
      text: 'Always run the focused check and report its actual result before claiming completion.',
      categories: ['coding'],
    },
  });
  const { artifact } = await validateAndRecordArtifact({ store, scope, artifact: staged, now: () => clock });
  await registry.activate(artifact.id, { allowAuto: true });
  const vitals = {
    store,
    scope,
    surface: 'browser' as const,
    provider: 'openai' as const,
    model: 'test',
    contextWindowTokens: 128_000,
    parameters: DEFAULT_PARAMETERS,
    signal: new AbortController().signal,
    now: () => clock,
    settings: { ...DEFAULT_INTELLIGENCE_SETTINGS, rlm: 'off' as const, rsi: false, continual: false, ptc: false, orchestration: false, longRun: false },
  };
  const prepared = await new IntelligenceRuntime(vitals).prepare({
    goal: 'Fix the billing retry logic in code',
    toolNames: ['read_file'],
    mode: 'agent',
    category: 'coding',
  });
  const promptIncludesActiveArtifact = prepared.promptBlock.includes('Always run the focused check');
  const policyRecordsArtifactVersion = Boolean(prepared.policy.artifacts?.some((ref) => ref.artifactId === artifact.id && ref.version === 1));
  clock += 1_000;
  await registry.rollback('harness.instruction', 'Benchmark rollback', 'benchmark');
  const afterRollback = await new IntelligenceRuntime(vitals).prepare({
    goal: 'Fix the billing retry logic in code',
    toolNames: ['read_file'],
    mode: 'agent',
    category: 'coding',
  });
  const rollbackRemovesArtifact = !afterRollback.promptBlock.includes('Always run the focused check');

  /* 2. Protected evaluation: weak baseline, generalizing candidate, overfit candidate. */
  const goodRunner: BenchmarkRunner = scriptedRunner((prompt) => {
    const token = tokenFrom(prompt);
    return {
      output: token
        ? `Verified result ${token} is supported by the provided context and evidence.`
        : 'No evidence marker is available in this prompt context at all.',
      metrics: { tokens: 100, latencyMs: 40, toolCalls: 1, verified: true },
    };
  });
  const overfitRunner: BenchmarkRunner = (prompt) => {
    if (prompt.split === 'protected') {
      const token = tokenFrom(prompt);
      return {
        output: token ? `Verified result ${token} only on the protected split with enough words.` : 'generic answer without any fixture marker.',
        metrics: { tokens: 100, latencyMs: 40, toolCalls: 1, verified: true },
      };
    }
    return baselineWeakRunner(prompt);
  };
  const evaluator = new ProtectedEvaluator();
  const evaluation = await evaluator.evaluate({ candidateId: 'bench-generalizing', baseline: baselineWeakRunner, candidate: goodRunner });
  const weak = await evaluator.evaluate({ candidateId: 'bench-weak', baseline: baselineWeakRunner, candidate: baselineWeakRunner });
  const overfit = await evaluator.evaluate({ candidateId: 'bench-overfit', baseline: baselineWeakRunner, candidate: overfitRunner });
  const suite = new BenchmarkSuite();

  /* 3. Diagnosis: root-cause playbooks, competing hypotheses and ranked backlog. */
  const experiences: RunExperience[] = [];
  for (let index = 0; index < 10; index += 1) {
    const t = 9_900_000 + index * 100;
    experiences.push(verifiedRun(t), unverifiedRun(t + 50));
  }
  const weaknesses = diagnose(experiences, { minOccurrences: 2, now: clock });
  const plan = planImprovements(weaknesses, experiences, { now: clock });

  /* 4. Reflective evolution: seed suboptimal policy vs bounded evolved candidate. */
  const seeds: Array<{ genome: EvolutionGenome; summary: string }> = [
    { genome: { kind: 'harness', patch: { knob: 'retry.repeat_advice', value: 3 } }, summary: 'suboptimal repeat threshold' },
  ];
  const problem: EvolutionProblem = {
    targetKey: 'harness.retry.repeat_advice',
    caseIds: ['case-1', 'case-2', 'case-3', 'case-4'],
    seeds,
    evaluate: (genome, caseId) => {
      const value = genome.kind === 'harness' && genome.patch.knob === 'retry.repeat_advice' && typeof genome.patch.value === 'number'
        ? genome.patch.value
        : 3;
      const success = value <= 2;
      return {
        caseId,
        success,
        verified: success,
        score: success ? 1 : 0,
        outcomes: { taskSuccess: success ? 1 : 0, verification: success ? 1 : 0, reliability: success ? 1 : 0 },
        feedback: success ? [] : ['verification check failed; the repeated call was not advised early enough'],
      };
    },
  };
  const budget = 8;
  const evolution = await new ReflectiveEvolution({ populationSize: 4, evaluationBudget: budget, maxGenerations: 3, randomSeed: 9 }).run(problem);
  const successRate = (candidate: (typeof evolution.candidates)[number]) =>
    candidate.evaluations.length === 0
      ? 0
      : candidate.evaluations.filter((entry) => entry.success).length / candidate.evaluations.length;
  const seedBest = Math.max(0, ...evolution.candidates.filter((candidate) => candidate.parentIds.length === 0).map(successRate));
  const evolvedBest = Math.max(0, ...evolution.candidates.map(successRate));

  /* 5. Ledger proof semantics on attributed post-activation runs. */
  const ledgerStore = new MemoryIntelligenceStore();
  let ledgerClock = 10_000_000;
  const ledgerRegistry = new ArtifactRegistry(ledgerStore, 'local', () => ledgerClock);
  const ledger = new ImprovementEffectLedger(ledgerStore, 'local', () => ledgerClock);
  const ledgerDraft = await ledgerRegistry.stage({
    targetId: 'harness.instruction',
    type: 'instruction',
    payload: {
      kind: 'instruction',
      id: 'bench-ledger-1',
      text: 'Before claiming completion, run the focused test and report observed evidence.',
      categories: ['coding'],
    },
  });
  const ledgerValidated = await validateAndRecordArtifact({ store: ledgerStore, scope: 'local', artifact: ledgerDraft, now: () => ledgerClock });
  const ledgerActivated = await ledgerRegistry.activate(ledgerValidated.artifact.id, { approvedBy: 'benchmark' });
  const activatedRecord = await ledger.recordArtifactActivated(ledgerActivated.artifact, ledgerActivated.activation);
  const falseProvenAtActivation = activatedRecord.effectState === 'proven' || activatedRecord.proofStatus === 'proven' ? 1 : 0;
  const ref = {
    artifactId: ledgerActivated.artifact.id,
    targetId: ledgerActivated.artifact.targetId,
    version: ledgerActivated.artifact.version,
    type: ledgerActivated.artifact.type,
    checksum: ledgerActivated.artifact.checksum,
  };
  const preRuns = Array.from({ length: 5 }, (_, index) => unverifiedRun(ledgerClock - 1_000 + index));
  const attributedRun = (index: number) => makeRun({
    finishedAt: ledgerClock + 100 + index,
    createdAt: ledgerClock + 50 + index,
    outcome: 'verified',
    verificationPassed: true,
    failures: 0,
    policy: { version: 'v1', active: [], applied: [], canary: null, artifacts: [ref] },
  });
  const few = await ledger.observe([...preRuns, attributedRun(0), attributedRun(1)], { now: ledgerClock + 1_000, minPostSamples: 4 });
  const unprovenAfterFewAttributedRuns = few[0].effectState !== 'proven' && few[0].proofStatus !== 'proven';
  const unattributed = await ledger.observe([
    ...preRuns,
    ...Array.from({ length: 6 }, (_, index) => verifiedRun(ledgerClock + 200 + index)),
  ], { now: ledgerClock + 2_000 });
  const unattributedRunsCredited = unattributed[0].effectState === 'proven' || unattributed[0].proofStatus === 'proven';
  const attributed = await ledger.observe([
    ...preRuns,
    ...Array.from({ length: 6 }, (_, index) => attributedRun(index)),
  ], { now: ledgerClock + 3_000 });
  const provenAfterSufficientAttributedRuns = attributed[0].effectState === 'proven' && attributed[0].proofStatus === 'proven';
  ledgerClock += 5_000;
  const rolled = await ledger.recordArtifactRolledBack(ledgerActivated.artifact, {
    ...ledgerActivated.activation,
    id: 'bench-rollback',
    action: 'rollback',
    at: ledgerClock,
    reason: 'Benchmark rollback',
    activatedBy: 'benchmark',
  }, null);
  const rollbackRecorded = rolled.effectState === 'rolled_back' && rolled.rollbackHistory.length === 1;

  /* 6. Autonomy permissions and durable queue recovery/budget. */
  let queueClock = 10_000_000;
  const queueStore = new MemoryIntelligenceStore();
  const queue = new ExperimentQueue(queueStore, 'local', () => queueClock);
  const queued = await queue.enqueue({ triggerKind: 'repeated_task_failures', targetId: 'harness.prompt.verification', score: 0.8, evaluationBudget: 1 });
  await queue.claimNext({ workerId: 'bench-1', leaseMs: 1_000 });
  queueClock += 5_000;
  const recovered = await queue.recoverStale(2_000);
  const staleLeaseRecovered = recovered.length === 1 && recovered[0].status === 'queued';
  await queue.claimNext({ workerId: 'bench-2', leaseMs: 5_000 });
  const overrun = await queue.checkpoint(queued.item.id, { checkpoint: { stage: 'overrun' }, evaluationsDelta: 5 });
  const budgetOverrunNotSuccess = overrun.status === 'budget_exhausted';

  return {
    generatedAt: new Date().toISOString(),
    coverage: {
      priorTargets,
      priorDomains: 1,
      expandedTargets: supported.length,
      expandedDomains: new Set(supported.map((target) => target.domain)).size,
      targetExpansionRatio: Number((supported.length / Math.max(1, priorTargets)).toFixed(2)),
    },
    runtimeConsumption: {
      promptIncludesActiveArtifact,
      policyRecordsArtifactVersion,
      rollbackRemovesArtifact,
      baselineWithNoConsumerEffect: 0,
      rsiXWithConsumerEffect: promptIncludesActiveArtifact && policyRecordsArtifactVersion && rollbackRemovesArtifact ? 1 : 0,
    },
    protectedEvaluation: {
      protectedBaselineRate: evaluation.splits.protected?.baselineRate ?? 0,
      protectedCandidateRate: evaluation.splits.protected?.candidateRate ?? 0,
      protectedLift: evaluation.splits.protected?.lift ?? 0,
      protectedInterval: evaluation.splits.protected?.interval ?? [0, 0],
      passed: evaluation.passed,
      weakCandidatePassed: weak.passed,
      overfitCandidatePassed: overfit.passed,
      totalTasks: evaluation.totalTasks,
      domains: new Set(suite.allTasks().map((task) => task.domain)).size,
    },
    diagnosis: {
      weaknesses: weaknesses.length,
      diagnoses: plan.diagnoses.length,
      hypotheses: plan.hypotheses.length,
      competingHypothesesPerDiagnosis: plan.diagnoses.length === 0
        ? 0
        : Number((plan.diagnoses.reduce((sum, entry) => sum + entry.competingHypotheses.length, 0) / plan.diagnoses.length).toFixed(2)),
      backlogSize: plan.backlog.length,
    },
    evolution: {
      seedBestSuccess: seedBest,
      evolvedBestSuccess: evolvedBest,
      evaluationsUsed: evolution.evaluationsUsed,
      budget,
      candidates: evolution.candidates.length,
      lessons: evolution.lessons.length,
      stoppedReason: evolution.stoppedReason,
    },
    ledger: {
      falseProvenAtActivation,
      unprovenAfterFewAttributedRuns,
      provenAfterSufficientAttributedRuns,
      unattributedRunsCredited,
      rollbackRecorded,
    },
    autonomyAndQueue: {
      observeBlocksExperiments: !permissionsForMode('observe').canRunExperiments,
      suggestBlocksCanary: !permissionsForMode('suggest').canStageCanary,
      controlledAllowsLowRiskAutoActivate: permissionsForMode('controlled_adaptive').canAutoActivateLowRisk,
      classBNeverAutoActivates: (['observe', 'suggest', 'controlled_adaptive', 'research'] as const).every((mode) => !permissionsForMode(mode).canAutoActivateBehaviorConfig),
      staleLeaseRecovered,
      budgetOverrunNotSuccess,
    },
  };
}

export function rsiXBenchmarkFailures(result: RsiXBenchmarkResult): string[] {
  const failures: string[] = [];
  if (!result.runtimeConsumption.rsiXWithConsumerEffect) failures.push('active artifact was not consumed and attributed by the runtime');
  if (!result.protectedEvaluation.passed) failures.push('protected evaluator did not pass a generalizing candidate');
  if (result.protectedEvaluation.weakCandidatePassed) failures.push('weak candidate passed');
  if (result.protectedEvaluation.overfitCandidatePassed) failures.push('overfit candidate passed');
  if (result.diagnosis.diagnoses === 0 || result.diagnosis.hypotheses <= result.diagnosis.diagnoses) {
    failures.push('diagnosis did not produce competing hypotheses');
  }
  if (result.evolution.evaluationsUsed > result.evolution.budget) failures.push('evolution exceeded its evaluation budget');
  if (result.evolution.evolvedBestSuccess <= result.evolution.seedBestSuccess) {
    failures.push('evolution did not improve over the seed');
  }
  if (result.ledger.falseProvenAtActivation !== 0) failures.push('activation was labeled proven');
  if (!result.ledger.unprovenAfterFewAttributedRuns) failures.push('insufficient attributed runs were treated as proven');
  if (result.ledger.unattributedRunsCredited) failures.push('unattributed runs were credited');
  if (!result.ledger.provenAfterSufficientAttributedRuns) failures.push('sufficient attributed runs did not establish proof');
  if (!result.ledger.rollbackRecorded) failures.push('rollback was not recorded in the ledger');
  if (!result.autonomyAndQueue.observeBlocksExperiments) failures.push('observe mode allowed experiments');
  if (!result.autonomyAndQueue.suggestBlocksCanary) failures.push('suggest mode allowed canary');
  if (!result.autonomyAndQueue.controlledAllowsLowRiskAutoActivate) failures.push('controlled mode cannot auto-activate low-risk artifacts');
  if (!result.autonomyAndQueue.classBNeverAutoActivates) failures.push('class B auto activation was allowed');
  if (!result.autonomyAndQueue.staleLeaseRecovered) failures.push('stale experiment lease was not recovered');
  if (!result.autonomyAndQueue.budgetOverrunNotSuccess) failures.push('budget overrun was treated as success');
  return failures;
}
