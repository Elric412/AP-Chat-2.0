import { describe, expect, it } from 'vitest';
import { MemoryIntelligenceStore } from '../intelligence/store';
import {
  advanceIntervention,
  createInterventionRecord,
  stateOrder,
  statePathTo,
  type InterventionRecord,
} from '../intelligence/effectiveness/types';
import { assessOutcomeQuality, compareQualityBasis, type QualityCheckInput } from '../intelligence/effectiveness/quality';
import { assignCredit, evaluateImpactPair } from '../intelligence/effectiveness/attribution';
import { EffectivenessLedger } from '../intelligence/effectiveness/ledger';
import { RunEffectivenessTracker } from '../intelligence/effectiveness/tracker';
import { buildEffectivenessObservatory } from '../intelligence/effectiveness/observatory';
import { planScaffoldSteps } from '../intelligence/effectiveness/plans';
import { planScaffoldFor } from '../execution/effectiveness';
import type { EffectivenessRunContext } from '../intelligence/effectiveness/plan';
import { buildExperience } from '../intelligence/learning/collector';
import { LessonEngine, classifyFailureCause, detectObservations, isProviderOrEnvironmentFault } from '../intelligence/learning/lessons';
import { planRlmDecision, planRlmExecution } from '../intelligence/rlm/policy';
import { DEFAULT_RLM_BUDGET } from '../intelligence/types';
import { validateSourcePatchDraft, registerReviewableSourcePatch, evaluateSourcePatchInIsolation, decideSourcePatchVerdict, type IsolatedSourceEvaluator } from '../intelligence/rsi/source-patch';
import { discoverProactiveFindings } from '../intelligence/rsi/proactive';
import { getImprovementTarget } from '../intelligence/rsi/targets';
import { parseBenchmarkArgs, configurationSections, runEffectivenessBenchmark } from '../bench/effectiveness/runner';
import { EFFECTIVENESS_WORKLOADS, scoreOutput } from '../bench/effectiveness/workloads';

const NOW = Date.UTC(2026, 11, 20, 10, 0, 0);

function qualityInput(overrides: Partial<Parameters<typeof assessOutcomeQuality>[0]> = {}): Parameters<typeof assessOutcomeQuality>[0] {
  const checks: QualityCheckInput[] = [{ name: 'unit_tests', status: 'passed', kind: 'deterministic', evidence: ['npm test'] }];
  return {
    category: 'coding',
    checks,
    independentVerification: { performed: true, passed: true, method: 'hidden-tests', evidence: ['grade-hidden'] },
    completion: { completed: true, verified: true, lifecycle: 'verified' },
    resource: { latencyMs: 1000, inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
    ...overrides,
  };
}

function outcomeRecord(input: {
  key: string;
  arm: 'treated' | 'control';
  passed: boolean;
  tokens?: number;
  latencyMs?: number;
}): InterventionRecord {
  const base = createInterventionRecord({
    scope: 'user:1',
    idempotencyKey: input.key,
    interventionId: 'apni:tool_ordering',
    state: 'OUTCOME_OBSERVED',
    arm: input.arm,
    source: 'apni',
    lever: 'tool_ordering',
    decisionProvenance: { policyId: 'pol-1', policyFingerprint: 'fp-1', version: 1, why: 'test', evidenceIds: [`e:${input.key}`] },
    evidenceClass: 'runtime',
    surface: 'agent',
    taskCategory: 'coding',
    complexity: 'medium',
    baselineBehavior: 'default order',
    appliedBehavior: input.arm === 'treated' ? 'recommended tools first' : null,
    at: NOW,
  });
  const quality = assessOutcomeQuality(qualityInput({
    checks: [{ name: 'unit_tests', status: input.passed ? 'passed' : 'failed', kind: 'deterministic' }],
    independentVerification: { performed: false, passed: null, method: 'none' },
    completion: { completed: true, verified: input.passed },
    resource: { latencyMs: input.latencyMs ?? 1000, totalTokens: input.tokens ?? 1000 },
  }));
  return { ...base, outcomeQuality: quality } as InterventionRecord;
}

describe('effectiveness contract and state discipline', () => {
  it('uses distinct ordered states and refuses invalid transitions', () => {
    const record = createInterventionRecord({
      scope: 'user:1',
      idempotencyKey: 'run-1:apni:tool_ordering',
      interventionId: 'apni:tool_ordering',
      state: 'APPLIED',
      source: 'apni',
      lever: 'tool_ordering',
      decisionProvenance: { policyId: 'p', policyFingerprint: 'f', version: 1, why: 'test', evidenceIds: [] },
      surface: 'agent',
      taskCategory: 'coding',
      complexity: 'medium',
      baselineBehavior: 'baseline',
      appliedBehavior: 'applied',
      at: NOW,
    });
    expect(record.state).toBe('APPLIED');
    expect(record.history.map((entry) => entry.state)).toEqual(statePathTo('APPLIED'));
    expect(() => advanceIntervention(record, 'PROVEN', 'skip states', NOW)).toThrow(/Invalid intervention transition/);
    const advanced = advanceIntervention(record, 'BEHAVIOR_CHANGED', 'observed difference', NOW, { behavioralDifference: 'tool order changed' });
    expect(advanced.state).toBe('BEHAVIOR_CHANGED');
    expect(advanced.behavioralDifference).toBe('tool order changed');
  });

  it('records idempotently and refuses cross-scope writes', async () => {
    const store = new MemoryIntelligenceStore();
    const ledger = new EffectivenessLedger(store, 'user:1', () => NOW);
    const draft = {
      scope: 'user:1',
      idempotencyKey: 'run-1:rlm',
      interventionId: 'rlm:activation',
      state: 'ELIGIBLE' as const,
      source: 'rlm' as const,
      lever: 'rlm_activation' as const,
      decisionProvenance: { policyId: 'rlm/policy.ts', policyFingerprint: null, version: null, why: 'test', evidenceIds: [] },
      surface: 'agent' as const,
      taskCategory: 'coding' as const,
      complexity: 'high' as const,
      baselineBehavior: 'direct execution',
      at: NOW,
    };
    const first = await ledger.record(draft);
    const second = await ledger.record(draft);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.changed).toBe(false);
    expect((await ledger.list())).toHaveLength(1);
    await expect(ledger.record({ ...draft, scope: 'user:2', idempotencyKey: 'run-2:rlm' })).rejects.toThrow(/another scope/);
  });
});

describe('task-aware quality model', () => {
  it('keeps deterministic, independent, user and model-judge evidence in separate channels', () => {
    const assessment = assessOutcomeQuality(qualityInput({
      userFeedback: { accepted: true, corrected: false, note: 'accepted' },
    }));
    const kinds = assessment.channels.map((channel) => channel.kind);
    expect(kinds).toEqual(['deterministic_check', 'independent_verifier', 'user_acceptance', 'model_judge', 'unverified']);
    expect(assessment.channels.find((c) => c.kind === 'deterministic_check')?.status).toBe('passed');
    expect(assessment.channels.find((c) => c.kind === 'model_judge')?.status).toBe('not_run');
    // No blended success score field exists by design.
    expect((assessment as unknown as Record<string, unknown>).successScore).toBeUndefined();
    expect((assessment as unknown as Record<string, unknown>).score).toBeUndefined();
  });

  it('treats completion without verification as unverified, not success evidence', () => {
    const assessment = assessOutcomeQuality(qualityInput({
      checks: [],
      independentVerification: { performed: false, passed: null, method: 'none' },
      completion: { completed: true, verified: false },
    }));
    expect(assessment.channels.find((c) => c.kind === 'unverified')?.status).toBe('unknown');
    expect(assessment.channels.find((c) => c.kind === 'deterministic_check')?.status).toBe('not_run');
  });

  it('does not compare arms on mismatched quality bases', () => {
    const treated = assessOutcomeQuality(qualityInput({
      checks: [],
      independentVerification: { performed: true, passed: true, method: 'hidden-tests' },
    }));
    const control = assessOutcomeQuality(qualityInput({
      checks: [{ name: 'unit_tests', status: 'passed', kind: 'deterministic' }],
      independentVerification: { performed: false, passed: null, method: 'none' },
    }));
    expect(compareQualityBasis([treated], [control]).basis).toBe('none');
  });
});

describe('impact evaluation and credit assignment', () => {
  it('proves impact only with matched samples, a clearing interval and acceptable token overhead', () => {
    const treated = [0, 1, 2, 3].map((index) => outcomeRecord({ key: `t${index}`, arm: 'treated', passed: true, tokens: 1050 }));
    const control = [0, 1, 2, 3].map((index) => outcomeRecord({ key: `c${index}`, arm: 'control', passed: index === 0, tokens: 1000 }));
    const result = evaluateImpactPair({ comparisonKey: 'apni:tool_ordering:agent:coding', treated, control }, { now: NOW });
    expect(result.status).toBe('proven');
    expect(result.lift).toBeGreaterThan(0.5);
    expect(result.interval).not.toBeNull();
    expect(result.interval![0]).toBeGreaterThan(0);
    expect(result.tokenRatio).toBeCloseTo(1.05, 2);
  });

  it('stays inconclusive with too few samples or excessive token overhead for a marginal lift', () => {
    const smallTreated = [0, 1].map((index) => outcomeRecord({ key: `st${index}`, arm: 'treated', passed: true }));
    const smallControl = [0, 1].map((index) => outcomeRecord({ key: `sc${index}`, arm: 'control', passed: false }));
    expect(evaluateImpactPair({ comparisonKey: 'k', treated: smallTreated, control: smallControl }, { now: NOW }).status).toBe('inconclusive');

    const treated = [0, 1, 2, 3].map((index) => outcomeRecord({ key: `ot${index}`, arm: 'treated', passed: true, tokens: 2000 }));
    const control = [0, 1, 2, 3, 4, 5, 6, 7].map((index) => outcomeRecord({ key: `oc${index}`, arm: 'control', passed: index !== 0, tokens: 1000 }));
    const overhead = evaluateImpactPair({ comparisonKey: 'k', treated, control }, { now: NOW });
    expect(overhead.tokenRatio).toBeGreaterThan(1.4);
    expect(overhead.status).toBe('inconclusive');
    expect(overhead.reason.toLowerCase()).toContain('overhead');
  });

  it('detects a regression', () => {
    const treated = [0, 1, 2, 3].map((index) => outcomeRecord({ key: `rt${index}`, arm: 'treated', passed: false }));
    const control = [0, 1, 2, 3].map((index) => outcomeRecord({ key: `rc${index}`, arm: 'control', passed: true }));
    const result = evaluateImpactPair({ comparisonKey: 'k', treated, control }, { now: NOW });
    expect(result.status).toBe('regressed');
  });

  it('grants credit only from matched evidence and never assumes equal contribution', () => {
    const credit = assignCredit([
      { id: 'matched', kind: 'procedure', eligible: true, consumed: true, matchedLift: 0.3, matchedInterval: [0.1, 0.5], matchedSamples: 6 },
      { id: 'sequence', kind: 'tool', eligible: true, consumed: true, sequenceObserved: true },
      { id: 'associated', kind: 'memory', eligible: true, consumed: true },
      { id: 'unused', kind: 'skill', eligible: true, consumed: false },
      { id: 'ineligible', kind: 'rlm_strategy', eligible: false, consumed: true },
    ]);
    const byId = Object.fromEntries(credit.components.map((component) => [component.id, component]));
    expect(byId.matched.method).toBe('matched_comparison');
    expect(byId.matched.credit).toBeGreaterThan(0.5);
    expect(byId.matched.credit).toBeLessThanOrEqual(1);
    expect(byId.matched.confidence).toBeGreaterThan(0.5);
    expect(byId.sequence.method).toBe('sequence_matched');
    expect(byId.sequence.credit).toBeLessThan(byId.matched.credit);
    expect(byId.associated.method).toBe('association_only');
    expect(byId.associated.credit).toBeLessThan(byId.sequence.credit);
    expect(byId.associated.confidence).toBeLessThan(byId.sequence.confidence);
    expect(byId.unused.credit).toBe(0);
    expect(byId.ineligible.credit).toBe(0);
  });
});

describe('runtime tracker integration', () => {
  const context: EffectivenessRunContext = {
    scope: 'user:1',
    runId: 'run-1',
    logicalRunId: 'logical-1',
    surface: 'agent',
    taskCategory: 'coding',
    complexity: 'medium',
    evidenceClass: 'runtime',
    apni: {
      mode: 'adaptive',
      policyId: 'pol-1',
      policyFingerprint: 'fp-1',
      adaptations: [
        { lever: 'tool_withholding', decision: 'applied', detail: 'withheld: delete_file' },
        { lever: 'plan_strategy', decision: 'applied', detail: 'strategy: test_first_implementation' },
      ],
      baselineMemoryBudgetChars: 4000,
      memoryBudgetChars: 4000,
      withheldTools: ['delete_file'],
      recommendedTools: ['read_file', 'edit_file'],
      recommendedSkills: [],
      recommendedModelId: null,
      rlm: null,
      planStrategy: 'test_first_implementation',
      verification: null,
      delegation: null,
      contextNote: null,
    },
    recall: { lessonIds: [], procedureIds: ['proc-fix'] },
  };

  it('advances to BEHAVIOR_CHANGED only with observed behavior, and persists outcome', async () => {
    const store = new MemoryIntelligenceStore();
    const ledger = new EffectivenessLedger(store, 'user:1', () => NOW);
    const tracker = new RunEffectivenessTracker(ledger, context, { at: NOW });
    await tracker.persistPlanned();
    const steps = planScaffoldSteps('test_first_implementation');
    expect(steps).not.toBeNull();
    const report = await tracker.finalize(
      {
        toolSequence: ['read_file', 'edit_file'],
        recallOccurred: false,
        planSteps: steps ?? [],
        procedureSteps: { 'proc-fix': ['read_file', 'edit_file'] },
        at: NOW,
      },
      {
        outcomeQuality: assessOutcomeQuality(qualityInput()),
        independentVerification: { performed: true, passed: true, method: 'hidden-tests', evidence: ['grade'] },
        resourceConsumption: {
          inputTokens: 800, outputTokens: 200, totalTokens: 1000, latencyMs: 1000,
          costUsd: 0.002, toolCalls: 2, retries: 0, recursiveOps: 0, agentOverheadMs: 10,
        },
      },
    );
    expect(report.persisted).toBe(true);
    const records = await ledger.list();
    const withholding = records.find((record) => record.lever === 'tool_withholding');
    const planning = records.find((record) => record.lever === 'planning');
    const procedure = records.find((record) => record.lever === 'procedure');
    for (const record of [withholding, planning, procedure]) {
      expect(record).toBeDefined();
      expect(stateOrder(record!.state)).toBeGreaterThanOrEqual(stateOrder('OUTCOME_OBSERVED'));
      expect(record!.history.map((entry) => entry.state)).toContain('OUTCOME_OBSERVED');
    }
    expect(withholding?.behavioralDifference).toContain('delete_file');
    expect(planning?.behavioralDifference).toContain('working-memory plan');
    expect(procedure?.behavioralDifference).toContain('read_file > edit_file');
  });

  it('does not mark an applied lever as behavior-changed when the behavior was not observed', async () => {
    const store = new MemoryIntelligenceStore();
    const ledger = new EffectivenessLedger(store, 'user:1', () => NOW);
    const tracker = new RunEffectivenessTracker(ledger, context, { at: NOW });
    await tracker.persistPlanned();
    const report = await tracker.finalize(
      { toolSequence: [], recallOccurred: false, planSteps: [], procedureSteps: {}, at: NOW },
      {
        outcomeQuality: assessOutcomeQuality(qualityInput({ checks: [], independentVerification: { performed: false, passed: null, method: 'none' }, completion: { completed: true, verified: false } })),
        independentVerification: { performed: false, passed: null, method: 'none', evidence: [] },
      },
    );
    expect(report.behaviorChanged).toBe(0);
    const records = await ledger.list();
    expect(records.find((record) => record.lever === 'tool_withholding')?.state).toBe('APPLIED');
    expect(records.find((record) => record.lever === 'planning')?.state).toBe('APPLIED');
  });

  it('builds the observatory from stored records with an evidence notice and coverage matrix', async () => {
    const store = new MemoryIntelligenceStore();
    const ledger = new EffectivenessLedger(store, 'user:1', () => NOW);
    const tracker = new RunEffectivenessTracker(ledger, context, { at: NOW });
    await tracker.persistPlanned();
    await tracker.finalize(
      { toolSequence: ['read_file', 'edit_file'], recallOccurred: false, planSteps: ['step'], procedureSteps: {}, at: NOW },
      {
        outcomeQuality: assessOutcomeQuality(qualityInput()),
        independentVerification: { performed: true, passed: true, method: 'hidden-tests', evidence: ['grade'] },
      },
    );
    const view = await buildEffectivenessObservatory(store, { scope: 'user:1', now: () => NOW });
    expect(view.scope).toBe('user:1');
    expect(view.coverageMatrix.map((row) => row.surface)).toEqual(['chat', 'agent', 'research', 'swarm', 'job', 'mission']);
    expect(view.interventions.length).toBeGreaterThan(0);
    expect(view.evidenceNotice.length).toBeGreaterThan(0);
    expect(JSON.stringify(view)).not.toMatch(/universalScore|intelligenceScore/);
  });
});

describe('APNI planning lever and procedure scaffolds', () => {
  it('produces concrete workflow scaffolds for planning strategies', () => {
    const steps = planScaffoldSteps('test_first_implementation');
    expect(steps).not.toBeNull();
    expect(steps!.length).toBeGreaterThanOrEqual(3);
    expect(steps!.join(' ').toLowerCase()).toContain('test');
    const formatted = planScaffoldFor('structured_decomposition');
    expect(formatted).toMatch(/^1\. /);
    expect(planScaffoldSteps('not_a_strategy')).toBeNull();
    expect(planScaffoldSteps('direct_execution')).toEqual(['Act directly on the request', 'Verify the result if anything changed']);
  });
});

describe('RLM applicability, strategy and budget discipline', () => {
  const baseInput = {
    goal: 'Understand how the execution pipeline, persistence layer and tool system interact across this unfamiliar repository',
    category: 'coding' as const,
    historyTokens: 6000,
    externalChars: 50_000,
    largestSourceChars: 12_000,
    contextWindowTokens: 8_192,
    subcallAvailable: true,
    mode: 'agent' as const,
    requested: 'auto' as const,
  };

  it('selects a recursive strategy only when applicability supports it', () => {
    const rich = planRlmDecision({ ...baseInput, sourceCount: 4, independentRegions: 4, crossRegionDependencies: 1, uncertainty: 0.7, complexity: 'high' });
    expect(['map_reduce', 'hierarchical', 'cross_source_synthesis', 'evidence_aggregation', 'recursive_delegation', 'contradiction_discovery', 'iterative_refinement']).toContain(rich.strategy);
    expect(rich.strategy).not.toBe('direct');
    expect(rich.decision.mode).toBe('recommended');

    const tiny = planRlmDecision({
      ...baseInput,
      goal: 'What does this function return?',
      externalChars: 1200,
      largestSourceChars: 1200,
      historyTokens: 200,
      sourceCount: 1,
      independentRegions: 1,
      crossRegionDependencies: 0,
      uncertainty: 0.1,
      complexity: 'low',
    });
    expect(tiny.strategy).toBe('direct');
    expect(tiny.applicability.score).toBeLessThan(0.4);
  });

  it('never raises the authorised budget and demotes a weak recommendation to available', () => {
    const plan = planRlmExecution({ strategy: 'map_reduce', budget: DEFAULT_RLM_BUDGET });
    expect(plan.maxCalls).toBeLessThanOrEqual(DEFAULT_RLM_BUDGET.maxCalls);
    expect(plan.maxModelCalls).toBeLessThanOrEqual(DEFAULT_RLM_BUDGET.maxModelCalls);
    expect(plan.maxDepth).toBeLessThanOrEqual(DEFAULT_RLM_BUDGET.maxDepth);
    const smallBudget = { ...DEFAULT_RLM_BUDGET, maxCalls: 4, maxModelCalls: 2, maxDepth: 1 };
    const small = planRlmExecution({ strategy: 'recursive_delegation', budget: smallBudget });
    expect(small.maxModelCalls).toBeLessThanOrEqual(2);
    expect(small.maxDepth).toBeLessThanOrEqual(1);
  });
});

describe('continual learning failure intelligence and procedures', () => {
  function experience(overrides: Partial<Parameters<typeof buildExperience>[0]> = {}) {
    return buildExperience({
      scope: 'u1',
      surface: 'server',
      goal: 'Fix the parser bug in the build pipeline',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: NOW - 5000,
      finishedAt: NOW,
      outcome: 'failed',
      verificationPassed: false,
      iterations: 4,
      replans: 1,
      invocations: [{ toolName: 'read_file', status: 'error', errorCategory: 'provider', durationMs: 100, attempts: 1 }],
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
      ...overrides,
    });
  }

  it('does not learn a lesson from a provider outage and classifies the cause', () => {
    const outage = experience();
    expect(isProviderOrEnvironmentFault(outage)).toBe(true);
    expect(classifyFailureCause(outage)).toBe('provider_fault');
    expect(detectObservations([outage])).toHaveLength(0);

    const validationFailure = experience({
      invocations: [{ toolName: 'edit_file', status: 'error', errorCategory: 'validation', durationMs: 100, attempts: 1 }],
    });
    expect(classifyFailureCause(validationFailure)).toBe('invalid_arguments');
    expect(detectObservations([validationFailure]).length).toBeGreaterThan(0);
  });

  it('turns repeated verified tool sequences into structured procedures with limitations', async () => {
    const runs = [0, 1, 2, 3].map((index) => experience({
      outcome: 'verified',
      verificationPassed: true,
      invocations: [
        { toolName: 'read_file', status: 'success', durationMs: 50, attempts: 1 },
        { toolName: 'edit_file', status: 'success', durationMs: 50, attempts: 1 },
      ],
      category: 'coding',
      startedAt: NOW - 40_000 + index * 1000,
      finishedAt: NOW - 35_000 + index * 1000,
      ...(index === 0 ? { category: 'coding' } : {}),
    }));
    const engine = new LessonEngine(new MemoryIntelligenceStore(), 'u1');
    const report = await engine.extract(runs);
    const procedures = report.procedures;
    expect(procedures.length).toBeGreaterThan(0);
    const procedure = procedures[0];
    expect(procedure.trigger.categories).toContain('coding');
    expect(procedure.trigger.tools).toEqual(['read_file', 'edit_file']);
    expect(procedure.requiredCapabilities).toEqual(['read_file', 'edit_file']);
    expect(procedure.expectedResult).toContain('read_file > edit_file');
    expect(procedure.contraindications?.length).toBeGreaterThan(0);
    expect(procedure.performanceHistory?.length).toBeGreaterThan(0);
  });
});

describe('controlled source-level RSI pathway', () => {
  const validDraft = {
    targetId: 'source.loop_detection',
    summary: 'Detect repeated identical tool calls one step earlier in the agent loop.',
    files: ['src/agent/anti-loop.ts'],
    patch: 'diff --git a/src/agent/anti-loop.ts b/src/agent/anti-loop.ts\n',
    tests: ['src/test/anti-loop.test.ts'],
  };

  it('accepts only review-patch targets and rejects protected scopes', () => {
    const accepted = validateSourcePatchDraft(validDraft);
    expect(accepted.ok).toBe(true);
    const protectedPath = validateSourcePatchDraft({ ...validDraft, files: ['src/test/fake-pass.test.ts'] });
    expect(protectedPath.ok).toBe(false);
    expect(protectedPath.problem).toMatch(/protected scope/);
    const wrongRisk = validateSourcePatchDraft({ ...validDraft, targetId: 'harness.planning_policy' });
    expect(wrongRisk.ok).toBe(false);
    const escapes = validateSourcePatchDraft({ ...validDraft, files: ['../outside.ts'] });
    expect(escapes.ok).toBe(false);
  });

  it('stages as review_required and never activates', async () => {
    const store = new MemoryIntelligenceStore();
    const artifact = await registerReviewableSourcePatch(store, 'user:1', validDraft);
    expect(artifact.status).toBe('review_required');
    expect(artifact.riskClass).toBe('C');
    expect(artifact.activatedAt).toBeNull();
  });

  const fakeEvaluator = (applyOk: boolean, checkPassed: boolean): IsolatedSourceEvaluator => ({
    async prepare() {
      return {
        id: 'workspace-1',
        async applyPatch() { return { ok: applyOk, detail: applyOk ? 'applied' : 'rejected by git apply' }; },
        async runChecks(checks) {
          return checks.map((name) => ({ name, passed: checkPassed, detail: checkPassed ? 'exit 0' : 'test failed' }));
        },
        async cleanup() { /* isolated fake */ },
      };
    },
  });

  it('approves only for review after checks and a protected-benchmark lift, and rejects regressions', async () => {
    const store = new MemoryIntelligenceStore();
    const artifact = await registerReviewableSourcePatch(store, 'user:1', validDraft);
    const passed = await evaluateSourcePatchInIsolation({
      artifact,
      evaluator: fakeEvaluator(true, true),
      requiredChecks: ['targeted-regression-tests', 'protected-benchmark'],
      protectedBenchmark: { baselineScore: 0.6, candidateScore: 0.75, samples: 6 },
    });
    expect(passed.verdict).toBe('approved_for_review');
    expect(passed.requiresHumanReview).toBe(true);
    expect(passed.requiresCi).toBe(true);
    expect(passed.activated).toBe(false);
    const after = await store.list<{ id: string; status: string }>('artifacts');
    expect(after.find((row) => row.id === artifact.id)?.status).toBe('review_required');

    const failedCheck = await evaluateSourcePatchInIsolation({
      artifact,
      evaluator: fakeEvaluator(true, false),
      requiredChecks: ['targeted-regression-tests'],
      protectedBenchmark: { baselineScore: 0.6, candidateScore: 0.9, samples: 6 },
    });
    expect(failedCheck.verdict).toBe('rejected');

    const regression = decideSourcePatchVerdict({
      patchApplied: true,
      checks: [{ name: 'a', passed: true, detail: 'ok' }],
      requiredChecks: ['a'],
      protectedBenchmark: { baselineScore: 0.8, candidateScore: 0.6, samples: 8 },
    });
    expect(regression.verdict).toBe('rejected');

    const missingBenchmark = decideSourcePatchVerdict({
      patchApplied: true,
      checks: [{ name: 'a', passed: true, detail: 'ok' }],
      requiredChecks: ['a'],
      protectedBenchmark: null,
    });
    expect(missingBenchmark.verdict).toBe('inconclusive');
  });
});

describe('proactive RSI discovery', () => {
  it('turns telemetry into prioritised findings mapped to supported targets', () => {
    const experiences = [0, 1, 2, 3, 4, 5].map((index) => buildExperience({
      scope: 'u1',
      surface: 'server',
      goal: 'Fix the failing parser test',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: NOW - 60_000 - index * 1000,
      finishedAt: NOW - 30_000 - index * 1000,
      outcome: index % 2 === 0 ? 'partial' : 'failed',
      verificationPassed: false,
      iterations: 9,
      replans: 2,
      invocations: [{ toolName: 'edit_file', status: 'error', errorCategory: 'validation', durationMs: 100, attempts: 2 }],
      usage: { inputTokens: 2000, outputTokens: 500, totalTokens: index > 2 ? 5000 : 2500 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
      feedback: index % 2 === 0 ? 'correction' : 'none',
    }));
    const findings = discoverProactiveFindings({ experiences, now: NOW });
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      const target = getImprovementTarget(finding.targetId);
      expect(target).toBeDefined();
      expect(target?.supported).toBe(true);
      expect(finding.priority).toBeGreaterThanOrEqual(0);
      expect(finding.priority).toBeLessThanOrEqual(1);
      expect(finding.evidenceIds.length).toBeGreaterThan(0);
    }
    const priorities = findings.map((finding) => finding.priority);
    expect([...priorities].sort((a, b) => b - a)).toEqual(priorities);
  });

  it('returns no finding for a tiny clean sample', () => {
    const clean = [0, 1].map((index) => buildExperience({
      scope: 'u1', surface: 'server', goal: 'Answer a question', provider: 'openai', model: 'gpt-4o-mini',
      startedAt: NOW - 5000, finishedAt: NOW - index * 1000, outcome: 'verified', verificationPassed: true,
      iterations: 1, replans: 0,
      invocations: [{ toolName: 'read_file', status: 'success', durationMs: 10, attempts: 1 }],
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    }));
    expect(discoverProactiveFindings({ experiences: clean, now: NOW })).toEqual([]);
  });
});

describe('real-provider effectiveness benchmark harness', () => {
  it('scores deterministic acceptance checks for each domain, including executed coding checks', () => {
    const workload = (id: string) => EFFECTIVENESS_WORKLOADS.find((item) => item.id === id)!;
    expect(scoreOutput(workload('reasoning-arithmetic'), '12:15').passed).toBe(true);
    expect(scoreOutput(workload('reasoning-arithmetic'), '11:15').passed).toBe(false);
    expect(scoreOutput(workload('reasoning-constraints'), 'Ben: 1\nCy: 2\nAna: 3').passed).toBe(true);
    expect(scoreOutput(workload('coding-fix-bug'), '```js\nfunction sumEvens(nums) {\n  return nums.filter((n) => typeof n === "number" && n % 2 === 0).reduce((a, b) => a + b, 0);\n}\n```').passed).toBe(true);
    expect(scoreOutput(workload('coding-fix-bug'), '```js\nfunction sumEvens(nums) {\n  return nums.filter((n) => n % 2 === 1).reduce((a, b) => a + b, 0);\n}\n```').passed).toBe(false);
    expect(scoreOutput(workload('tool-use-schema'), '{"city":"Rome","temperature_c":22,"condition":"cloudy"}').passed).toBe(true);
    expect(scoreOutput(workload('tool-use-schema'), '{"city":"Rome","temperature_c":"warm","condition":"cloudy"}').passed).toBe(false);
    expect(scoreOutput(workload('agentic-planning'), '1. Take a backup\n2. Inspect\n3. Fix\n4. Apply\n5. Verify the result').passed).toBe(true);
  });

  it('builds configuration sections from the real intelligence modules', () => {
    const workload = EFFECTIVENESS_WORKLOADS[0];
    expect(configurationSections('baseline', workload)).toEqual([]);
    expect(configurationSections('apni_x', workload).join('\n')).toContain('structured_decomposition');
    expect(configurationSections('continual_learning', workload).join('\n')).toContain('test_first_implementation');
    expect(configurationSections('rlm', workload).join('\n')).toContain('Recursive problem-solving strategy');
    expect(configurationSections('rsi_artifacts', workload).join('\n')).toContain('Harness policy');
    expect(configurationSections('full_stack', workload)).toHaveLength(4);
  });

  it('requires provider and model, refuses to fabricate results without a key, and writes nothing', async () => {
    expect(() => parseBenchmarkArgs([])).toThrow(/--provider and --model/);
    const parsed = parseBenchmarkArgs(['--provider', 'openai', '--model', 'gpt-4o-mini', '--trials', '2']);
    expect(parsed.trials).toBe(2);
    expect(parsed.configurations).toContain('full_stack');

    const previous = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await expect(runEffectivenessBenchmark({
        provider: 'openai',
        model: 'gpt-4o-mini',
        trials: 1,
        configurations: ['baseline'],
        outputPath: '/tmp/should-not-exist-effectiveness-benchmark.json',
        workloadIds: ['reasoning-arithmetic'],
        timeoutMs: 5000,
      })).rejects.toThrow(/No API key/);
    } finally {
      if (previous !== undefined) process.env.OPENAI_API_KEY = previous;
    }
  });
});
