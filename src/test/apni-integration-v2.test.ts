import { describe, expect, it } from 'vitest';
import { ApniEngine, type BeginTurnInput, type CompleteTurnInput } from '../apni/engine';
import { MemoryApniStore } from '../apni/store';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { createContinualLearningBridge } from '../apni/continual';
import { learningQuality, exportOwnerData, withdrawDerivedItem } from '../apni/governance';
import { detectWeaknesses, proposeImprovements } from '../apni/rsi-bridge';
import { recordSurfaceOutcome } from '../apni/surfaces';
import { selectMetaAction, evaluateActions, type MetaContext } from '../apni/meta-controller';
import { runAblationBenchmark } from '../apni/ablation';
import { estimateCompetence } from '../apni/self-model';
import type { CompleteTurnRlmInput } from '../apni/engine';

const DAY = 86_400_000;

function setup() {
  let now = Date.UTC(2026, 11, 1, 9, 0, 0);
  const store = new MemoryApniStore();
  const intelligenceStore = new MemoryIntelligenceStore();
  const continual = createContinualLearningBridge({ store: intelligenceStore, scope: 'u1', ownerId: 'u1', now: () => now });
  const engine = new ApniEngine({ store, now: () => now, continual });
  return { store, intelligenceStore, engine, tick: () => { now += DAY; }, now: () => now };
}

function beginInput(patch: Partial<BeginTurnInput> = {}): BeginTurnInput {
  return {
    userId: 'u1',
    tenantId: 't1',
    conversationId: 'c1',
    projectId: null,
    missionId: null,
    surface: 'agent',
    stage: 'direct',
    taskType: 'implement',
    complexity: 'medium',
    prompt: 'Implement the module change carefully',
    modelId: 'm1',
    providerId: 'openai',
    profileId: 'general',
    availableTools: ['read_file', 'write_file', 'run_tests'],
    candidateModelIds: ['m1'],
    baseMemoryBudgetChars: 2000,
    authorizationCeiling: 'workspace_write',
    memoryConsent: true,
    ...patch,
  };
}

function completeInput(policyId: string, startedAt: number, patch: Partial<CompleteTurnInput> = {}): CompleteTurnInput {
  return {
    policyId,
    conversationId: 'c1',
    projectId: null,
    missionId: null,
    taskType: 'implement',
    complexity: 'medium',
    promptDigest: 'digest',
    components: { modelId: 'm1', providerId: 'openai', profileId: 'general', skills: [], tools: ['read_file'], strategy: 'plan_and_execute', recipeId: null },
    outcome: {
      completed: true,
      verified: true,
      verificationMethod: 'tests',
      failureKinds: [],
      userCorrected: false,
      userAccepted: null,
      tokens: 1200,
      latencyMs: 3000,
      costUsd: 0.004,
    },
    startedAt,
    ...patch,
  };
}

function rlmRecord(strategy: CompleteTurnRlmInput['strategy'], verified: boolean): CompleteTurnRlmInput {
  return {
    strategy,
    depth: strategy === 'direct' ? 0 : 2,
    recursiveOps: strategy === 'direct' ? 0 : 3,
    modelCalls: strategy === 'direct' ? 0 : 3,
    toolCalls: strategy === 'direct' ? 0 : 2,
    evidenceCoverage: verified ? 1 : 0.2,
    outputQuality: verified ? 1 : 0,
    failureMode: verified ? null : 'incomplete',
    contextSizeChars: 36000,
    sourceCount: 1,
    independentRegions: 1,
    costUsd: strategy === 'direct' ? 0 : 0.01,
    tokens: strategy === 'direct' ? 0 : 8000,
  };
}

describe('continual learning bridge', () => {
  it('captures each logical APNI episode exactly once with the same id', async () => {
    const { engine, intelligenceStore, tick } = setup();
    tick();
    const startedAt = Date.now();
    const begun = engine.beginTurn(beginInput());
    const result = engine.completeTurn(completeInput(begun.policy.id, startedAt, { logicalRunId: 'logical-1', runId: 'run-1' }));
    await engine.flushContinual();
    const again = engine.completeTurn(completeInput(begun.policy.id, startedAt, { logicalRunId: 'logical-1', runId: 'run-1' }));
    expect(again.note).toBe('duplicate finalization suppressed');
    expect(again.episode.id).toBe(result.episode.id);
    await engine.flushContinual();
    const experiences = await intelligenceStore.list<{ id: string; outcome: string; category: string }>('experiences');
    expect(experiences).toHaveLength(1);
    expect(experiences[0]!.id).toBe(result.episode.id);
    expect(experiences[0]!.category).toBe('coding');
  });

  it('does not capture when execution-learning consent is off or the episode is aborted', async () => {
    const { engine, intelligenceStore, tick } = setup();
    tick();
    engine.setConsent('u1', { executionLearning: false });
    const begun = engine.beginTurn(beginInput());
    engine.completeTurn(completeInput(begun.policy.id, Date.now()));
    await engine.flushContinual();
    expect(await intelligenceStore.list('experiences')).toHaveLength(0);

    engine.setConsent('u1', { executionLearning: true });
    tick();
    const second = engine.beginTurn(beginInput());
    engine.completeTurn(completeInput(second.policy.id, Date.now(), {
      outcome: { ...completeInput(second.policy.id, 0).outcome, lifecycle: 'aborted', completed: false, verified: false },
    }));
    await engine.flushContinual();
    expect(await intelligenceStore.list('experiences')).toHaveLength(0);
  });
});

describe('RLM and meta-controller integration', () => {
  it('learns a threshold shift from verified outcomes and exposes INVOKE_RLM in the policy', () => {
    const { engine, tick } = setup();
    for (let index = 0; index < 5; index += 1) {
      tick();
      const begun = engine.beginTurn(beginInput({ taskType: 'research', prompt: `direct attempt ${index} on corpus`, surface: 'research' }));
      engine.completeTurn(completeInput(begun.policy.id, Date.now(), {
        taskType: 'research',
        outcome: { ...completeInput('', 0).outcome, verified: false, verificationMethod: 'none' },
        rlm: rlmRecord('direct', false),
      }));
    }
    for (let index = 0; index < 5; index += 1) {
      tick();
      const begun = engine.beginTurn(beginInput({ taskType: 'research', prompt: `recursive attempt ${index} on corpus`, surface: 'research' }));
      engine.completeTurn(completeInput(begun.policy.id, Date.now(), {
        taskType: 'research',
        rlm: rlmRecord('hierarchical', true),
      }));
    }
    tick();
    const complex = engine.beginTurn(beginInput({
      taskType: 'research', surface: 'research', complexity: 'high',
      prompt: 'Inspect the entire compliance corpus and reconcile every cross-document obligation',
      externalChars: 36_000, largestSourceChars: 36_000, contextWindowTokens: 16_384, sourceCount: 1, independentRegions: 1,
      rlmSubcallAvailable: true, rlmRequested: 'auto',
    }));
    expect(complex.policy.intelligence.rlm.mode).toBe('recommended');
    expect(complex.policy.intelligence.rlm.thresholdOffset).toBe(-0.1);
    expect(complex.meta.action).toBe('INVOKE_RLM');
    expect(complex.directive).toContain('recursive context tools');

    engine.setMode('shadow', 'u1');
    tick();
    const shadow = engine.beginTurn(beginInput({
      taskType: 'research', surface: 'research', complexity: 'high',
      prompt: 'Inspect the entire compliance corpus and reconcile every cross-document obligation again',
      externalChars: 36_000, largestSourceChars: 36_000, contextWindowTokens: 16_384, sourceCount: 1, independentRegions: 1,
      rlmSubcallAvailable: true, rlmRequested: 'auto',
    }));
    expect(shadow.policy.intelligence.rlm.thresholdOffset).toBe(0);
    expect(shadow.policy.intelligence.rlm.mode).not.toBe('recommended');
    expect(shadow.meta.action).not.toBe('INVOKE_RLM');
  });

  it('gates the two new meta actions on mode, benefit, risk and consent', () => {
    const base: MetaContext = {
      ownerId: 'u1', mode: 'adaptive', preferenceUncertainty: 0.5, evidenceCount: 2, decisionSensitivity: 0.6, risk: 0.2,
      episodesSinceConsolidation: 1, pendingProposals: 0, prefersClarification: false, budgetRemaining: 1, memoryConsent: true,
      proactiveConsent: true, blocked: {},
    };
    expect(selectMetaAction({ ...base, rlmEligible: true, rlmBenefit: 0.8, explorationConsent: true }).action).toBe('INVOKE_RLM');
    expect(selectMetaAction({ ...base, rlmEligible: true, rlmBenefit: 0.8, mode: 'shadow' }).action).not.toBe('INVOKE_RLM');
    expect(selectMetaAction({ ...base, rlmEligible: true, rlmBenefit: 0.8, explorationConsent: false }).action).not.toBe('INVOKE_RLM');
    expect(selectMetaAction({ ...base, prefersAlternatives: true, explorationConsent: true }).action).toBe('EXPLORE');
    expect(selectMetaAction({ ...base, prefersAlternatives: true, risk: 0.5 }).action).not.toBe('EXPLORE');
    const rows = evaluateActions({ ...base, rlmEligible: true, rlmBenefit: 0.8, prefersAlternatives: true, explorationConsent: true });
    expect(rows.map((row) => row.action)).toEqual(expect.arrayContaining(['INVOKE_RLM', 'EXPLORE']));
  });
});

describe('context intelligence integration', () => {
  it('learns source utility from completed turns and narrows the compiled policy only in adaptive mode', () => {
    const { engine, tick } = setup();
    const run = (sources: { sourceKind: 'memory' | 'project_brain'; tokens: number }[], verified: boolean) => {
      tick();
      const begun = engine.beginTurn(beginInput({ taskType: 'docs', prompt: 'Explain the architecture from the documentation' }));
      engine.completeTurn(completeInput(begun.policy.id, Date.now(), {
        taskType: 'docs',
        outcome: { ...completeInput('', 0).outcome, completed: verified, verified, verificationMethod: verified ? 'source_backed' : 'none', lifecycle: verified ? 'completed' : 'failed' },
        contextSources: sources,
      }));
    };
    for (let index = 0; index < 3; index += 1) run([{ sourceKind: 'memory', tokens: 500 }], false);
    for (let index = 0; index < 3; index += 1) run([{ sourceKind: 'project_brain', tokens: 500 }], true);
    tick();
    const begun = engine.beginTurn(beginInput({ taskType: 'docs', prompt: 'Explain the storage layer from documentation' }));
    expect(begun.contextAdvice.learned).toBe(true);
    expect(begun.policy.context.sourcePriority.indexOf('project_brain')).toBeLessThan(begun.policy.context.sourcePriority.indexOf('memory'));
    expect(begun.memoryBudgetChars).toBeLessThan(2000);

    engine.setMode('shadow', 'u1');
    tick();
    const shadow = engine.beginTurn(beginInput({ taskType: 'docs', prompt: 'Explain the retry layer from documentation' }));
    expect(shadow.contextAdvice.learned).toBe(false);
    expect(shadow.memoryBudgetChars).toBe(2000);
    expect(shadow.policy.context.sourcePriority.indexOf('memory')).toBeLessThan(shadow.policy.context.sourcePriority.indexOf('project_brain'));
  });
});

describe('cross-agent outcomes and governance', () => {
  it('records child outcomes once and never verifies the parent from a successful child', () => {
    const { engine, tick } = setup();
    tick();
    const begun = engine.beginTurn(beginInput({ surface: 'swarm', taskType: 'orchestrate' }));
    const parent = engine.completeTurn(completeInput(begun.policy.id, Date.now(), {
      surface: undefined as never,
      taskType: 'orchestrate',
      outcome: { ...completeInput('', 0).outcome, completed: false, verified: false, verificationMethod: 'none', lifecycle: 'failed' },
    } as Partial<CompleteTurnInput>)).episode;
    const childInput = {
      ownerId: 'u1', parentEpisodeId: parent.id, parentRunId: 'run-1', agentId: 'agent-a', role: 'researcher',
      taskType: 'orchestrate' as const, projectId: null, surface: 'swarm' as const, modelId: 'm1', tools: ['web_search'], skills: [],
      contextProjectionTokens: 300, strategy: 'swarm_child', completed: true, independentlyVerified: true, parentSynthesisVerified: false,
      costUsd: 0.002, latencyMs: 1000, handoffQuality: null, evidenceIds: ['child:1'], at: 1000,
    };
    const first = engine.recordChildAgentOutcome(childInput);
    const second = engine.recordChildAgentOutcome(childInput);
    expect(second.id).toBe(first.id);
    expect(engine.childOutcomes('u1')).toHaveLength(1);
    expect(engine.episodes('u1').find((episode) => episode.id === parent.id)?.outcome.verified).toBe(false);
    const researcherCells = engine.competence('u1').filter((cell) => cell.componentId === 'delegate:researcher:swarm_child');
    expect(researcherCells.length).toBeGreaterThan(0);
    expect(estimateCompetence(researcherCells[0]!, { activationSamples: 1 }).point).toBeGreaterThan(0.5);
  });

  it('reports measured quality, exports owner data and propagates withdrawal', () => {
    const { engine, tick, now } = setup();
    tick();
    engine.setExplicitPreference({ userId: 'u1', dimension: 'detail_level', value: 'detailed', scope: { taskType: 'architect', projectId: null, interactionMode: null, executionStage: null } });
    const begun = engine.beginTurn(beginInput({ taskType: 'implement', prompt: 'Change the file' }));
    engine.completeTurn(completeInput(begun.policy.id, Date.now(), {
      logicalRunId: 'run-q',
      contextSources: [{ sourceKind: 'tool_result', tokens: 300 }],
      rlm: rlmRecord('direct', true),
    }));
    const quality = learningQuality(engine, 'u1', now());
    expect(quality.episodes.verified).toBe(1);
    expect(quality.verifiedShare).toBe(1);
    expect(quality.preferences.explicit).toBe(1);
    expect(quality.context.records).toBe(1);
    expect(quality.rlm.runs).toBe(1);
    const exported = exportOwnerData(engine, 'u1', now());
    expect((exported.records.episodes as unknown[]).length).toBe(1);
    expect(Object.keys(exported.records)).toContain('experiential');
    const lesson = engine.experientialLessons('u1')[0];
    if (lesson) {
      const withdrawn = withdrawDerivedItem(engine, 'u1', 'lesson', lesson.id);
      expect(withdrawn.affected).toBe(true);
      expect(engine.experientialLessons('u1').find((item) => item.id === lesson.id)?.status).toBe('retired');
    }
    const removed = engine.resetPersonalization('u1');
    expect(removed).toBeGreaterThan(0);
    expect(engine.experientialLessons('u1')).toHaveLength(0);
    expect(engine.contextRecords('u1')).toHaveLength(0);
    expect(engine.rlmOutcomes('u1')).toHaveLength(0);
    expect(engine.childOutcomes('u1')).toHaveLength(0);
    expect(learningQuality(engine, 'u1', now()).verifiedShare).toBeNull();
  });
});

describe('RSI hypothesis bridge and surface outcome pipeline', () => {
  it('proposes evidenced hypotheses only after a systemic pattern and keeps the lab contract', () => {
    const { engine, tick } = setup();
    for (let index = 0; index < 3; index += 1) {
      tick();
      const begun = engine.beginTurn(beginInput({ prompt: `Refactor module ${index}` }));
      engine.completeTurn(completeInput(begun.policy.id, Date.now(), {
        components: { modelId: 'm1', providerId: 'openai', profileId: 'general', skills: [], tools: ['read_file'], strategy: 'legacy_rewrite', recipeId: null },
        outcome: { ...completeInput('', 0).outcome, completed: false, verified: false, verificationMethod: 'none', lifecycle: 'failed', failureKinds: ['strategy_problem'] },
      }));
    }
    const weaknesses = detectWeaknesses(engine, 'u1', Date.now());
    const strategyWeakness = weaknesses.find((item) => item.kind === 'strategy_failure' && item.component === 'legacy_rewrite');
    expect(strategyWeakness).toBeDefined();
    expect(strategyWeakness!.samples).toBe(3);
    expect(strategyWeakness!.evidenceIds.length).toBeGreaterThan(0);
    const proposals = proposeImprovements(engine, 'u1', Date.now());
    expect(proposals.length).toBeGreaterThan(0);
    const hypothesis = proposals[0]!.hypothesis;
    expect(hypothesis.evidenceIds.length).toBeGreaterThan(0);
    expect(hypothesis.acceptanceThreshold).toBeGreaterThan(0);
    expect(hypothesis.budget.tokens).toBeGreaterThan(0);
    expect(hypothesis.regressionRisks.length).toBeGreaterThan(0);
    expect(proposals[0]!.evaluationCriteria.length).toBeGreaterThan(0);
    // The hypothesis carries a content-addressed id, so re-running does not create a new proposal.
    const again = proposeImprovements(engine, 'u1', Date.now());
    expect(again.map((item) => item.hypothesis.id)).toEqual(proposals.map((item) => item.hypothesis.id));
  });

  it('records a surface outcome once per logical run and keeps surface identity', () => {
    const { engine, tick } = setup();
    tick();
    const begun = engine.beginTurn(beginInput({ surface: 'research', taskType: 'research', stage: 'explore' }));
    const input = {
      ownerId: 'u1', conversationId: 'c1', projectId: null, missionId: null, surface: 'research' as const, surfaceIdentity: 'research-executor',
      runId: 'run-x', logicalRunId: 'research:run-x', policyId: begun.policy.id, taskType: 'research' as const, complexity: 'medium' as const,
      promptDigest: 'digest', components: { modelId: 'm1', providerId: 'openai', profileId: 'general', skills: [], tools: ['research'], strategy: 'deep' },
      outcome: { status: 'verified' as const, verificationMethod: 'source_backed' as const, tokens: 1000, latencyMs: 5000, costUsd: 0.02 },
      evidenceIds: ['run:run-x'], startedAt: Date.now() - 5000,
    };
    const first = recordSurfaceOutcome(engine, input);
    expect(first.duplicate).toBe(false);
    expect(first.episode?.surfaceIdentity).toBe('research-executor');
    expect(first.episode?.logicalRunId).toBe('research:run-x');
    const second = recordSurfaceOutcome(engine, input);
    expect(second.duplicate).toBe(true);
    expect(second.episode?.id).toBe(first.episode?.id);
    expect(engine.episodes('u1')).toHaveLength(1);
  });
});

describe('ablation benchmark harness', () => {
  it('runs every configuration over the same scenarios and every ablation removes its integration', async () => {
    const report = await runAblationBenchmark();
    expect(report.scenarios).toBe(12);
    const byName = new Map(report.configurations.map((row) => [row.name, row]));
    const baseline = byName.get('baseline_no_apni')!;
    const full = byName.get('apni_full')!;
    expect(full.totals.steps).toBe(baseline.totals.steps);
    expect(full.totals.deliverySuccessRate).toBeGreaterThan(baseline.totals.deliverySuccessRate);
    expect(full.totals.guidanceAccuracy ?? 0).toBeGreaterThan(baseline.totals.guidanceAccuracy ?? 0);
    expect(full.totals.lessonsActive).toBeGreaterThan(0);
    expect(full.totals.rlmOutcomes).toBeGreaterThan(0);
    expect(full.totals.contextRecords).toBeGreaterThan(0);
    expect(full.totals.childOutcomes).toBeGreaterThan(0);
    expect(full.totals.improvementHypotheses).toBeGreaterThan(0);
    expect(full.totals.controlFailures).toBe(0);
    expect(full.totals.instability).toBe(0);
    expect(baseline.totals.lessonsActive).toBe(0);
    expect(baseline.totals.rlmOutcomes).toBe(0);
    expect(baseline.totals.memoryUsefulness).toBe(0);

    const ablations = new Map(report.ablations.map((row) => [row.name, row]));
    expect(ablations.get('without_continual')!.totals.experiencesCaptured).toBe(0);
    expect(ablations.get('without_rlm')!.totals.rlmOutcomes).toBe(0);
    expect(ablations.get('without_contextAdaptation')!.totals.memoryUsefulness).toBe(0);
    expect(ablations.get('without_crossAgent')!.totals.childOutcomes).toBe(0);
    expect(ablations.get('without_rsi')!.totals.improvementHypotheses).toBe(0);
    expect(ablations.get('without_experiential')!.totals.deliverySuccessRate).toBeLessThan(full.totals.deliverySuccessRate);
    expect(ablations.get('without_competenceRouting')!.totals.deliverySuccessRate).toBeLessThan(full.totals.deliverySuccessRate);
    expect(ablations.get('without_rlm')!.totals.deliverySuccessRate).toBeLessThan(full.totals.deliverySuccessRate);
    for (const row of [...report.configurations, ...report.ablations]) {
      expect(row.totals.tokens).toBeGreaterThan(0);
      expect(row.totals.latencyMs).toBeGreaterThan(0);
    }
  });
});
