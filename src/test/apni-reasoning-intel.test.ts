import { describe, expect, it } from 'vitest';
import { draftExperiential, applyExperiential, retrieveExperiential, retireExperiential, promptDigestOf } from '../apni/experiential';
import { assessRlmActivation, learnedRlmOffset, structuralRlmStrategy, dedupeRlmOutcomes, draftRlmOutcome } from '../apni/rlm-intel';
import {
  applyContextAdaptation,
  contextRetrievalRecommendation,
  contextSourceKindOf,
  contextSourcesFromSnapshot,
  contextUtilitySummary,
  recordContextFeedback,
} from '../apni/context-intel';
import { DEFAULT_LEARNING_POLICY, type ExperientialLesson, type InteractionEpisode, type RlmStrategyOutcome } from '../apni/types';

function episode(patch: Partial<InteractionEpisode> = {}): InteractionEpisode {
  return {
    id: 'ep-1',
    ownerId: 'u1',
    tenantId: 't1',
    conversationId: 'c1',
    projectId: 'p1',
    missionId: null,
    surface: 'agent',
    taskType: 'implement',
    complexity: 'medium',
    promptDigest: 'digest',
    components: {
      modelId: 'm1',
      providerId: 'openai',
      profileId: 'general',
      skills: [],
      tools: ['write_file', 'run_tests'],
      strategy: 'plan_and_execute',
      recipeId: null,
    },
    policyId: 'policy-1',
    policyVersion: 1,
    outcome: {
      completed: true,
      verified: true,
      verificationMethod: 'tests',
      failureKinds: [],
      userCorrected: false,
      userAccepted: null,
      tokens: 1000,
      latencyMs: 3000,
      costUsd: 0.004,
    },
    evidenceIds: ['ev-1'],
    startedAt: 1000,
    endedAt: 2000,
    ...patch,
  };
}

describe('experiential reasoning memory', () => {
  it('never turns an unverified chat completion into a lesson', () => {
    const chat = episode({ surface: 'chat', components: { modelId: 'm1', providerId: 'openai', profileId: null, skills: [], tools: [], strategy: 'direct', recipeId: null }, outcome: { ...episode().outcome, verified: false, verificationMethod: 'none' } });
    expect(draftExperiential(chat)).toBeNull();
  });

  it('promotes a failure lesson only after the second observation, and a correction after one', () => {
    const failed = episode({ outcome: { ...episode().outcome, completed: false, verified: false, failureKinds: ['strategy_problem'] } });
    const first = draftExperiential(failed)!;
    const created = applyExperiential(null, first, DEFAULT_LEARNING_POLICY, 1000);
    expect(created.created).toBe(true);
    expect(created.lesson.status).toBe('candidate');
    const second = applyExperiential(created.lesson, first, DEFAULT_LEARNING_POLICY, 2000);
    expect(second.lesson.status).toBe('active');
    expect(second.lesson.sampleCount).toBe(2);

    const corrected = episode({ outcome: { ...episode().outcome, userCorrected: true, userAccepted: false } });
    const correctionDraft = draftExperiential(corrected)!;
    const correction = applyExperiential(null, correctionDraft, DEFAULT_LEARNING_POLICY, 1000);
    expect(correction.lesson.kind).toBe('correction');
    expect(correction.lesson.status).toBe('active');
  });

  it('requires evidence for a counterfactual and keeps it in the lesson', () => {
    const failed = episode({ outcome: { ...episode().outcome, completed: false, verified: false, failureKinds: ['strategy_problem'] } });
    expect(draftExperiential(failed, { counterfactual: { alternative: 'incremental', evidence: '   ' } })).toBeNull();
    const draft = draftExperiential(failed, { counterfactual: { alternative: 'incremental', evidence: 'incremental passed in 2 later runs' } })!;
    expect(draft.kind).toBe('counterfactual');
    expect(draft.lesson.counterfactual?.alternative).toBe('incremental');
    expect(draft.lesson.prevention).toContain('incremental');
  });

  it('scopes retrieval: a project lesson never leaks to another project', () => {
    const lesson = (projectId: string | null): ExperientialLesson => {
      const draft = draftExperiential(episode({ projectId, outcome: { ...episode().outcome, completed: false, verified: false, failureKinds: ['strategy_problem'] } }))!;
      return applyExperiential(null, draft, DEFAULT_LEARNING_POLICY, 1000).lesson;
    };
    const projectLesson = { ...lesson('p1'), status: 'active' as const, confidence: 0.8 };
    const sharedLesson = { ...lesson(null), status: 'active' as const, confidence: 0.8 };
    const p2 = retrieveExperiential([projectLesson, sharedLesson], { taskType: 'implement', projectId: 'p2', surface: 'agent', prompt: 'refactor billing', now: 5000 });
    expect(p2.every((item) => item.projectId !== 'p1')).toBe(true);
    const p1 = retrieveExperiential([projectLesson, sharedLesson], { taskType: 'implement', projectId: 'p1', surface: 'agent', prompt: 'refactor billing', now: 5000 });
    expect(p1.some((item) => item.id === projectLesson.id)).toBe(true);
    expect(retrieveExperiential([retireExperiential(projectLesson, 3000, 'test')], { taskType: 'implement', projectId: 'p1', surface: 'agent', prompt: 'refactor billing', now: 5000 })).toEqual([]);
  });

  it('digests prompts without storing the prompt', () => {
    const digest = promptDigestOf('secret user prompt');
    expect(digest).not.toContain('secret');
    expect(digest.length).toBeLessThan(20);
  });
});

function rlmOutcome(patch: Partial<RlmStrategyOutcome>): RlmStrategyOutcome {
  return {
    ...draftRlmOutcome({
      ownerId: 'u1', policyId: 'p', runId: null, surface: 'agent', taskType: 'research', projectId: null, modelId: 'm1',
      contextSizeChars: 36000, sourceCount: 1, independentRegions: 1, strategy: 'direct', depth: 0, recursiveOps: 0,
      modelCalls: 0, toolCalls: 0, evidenceCoverage: 0, outputQuality: 0, verified: false, completion: 'completed',
      failureMode: null, costUsd: 0.002, latencyMs: 1000, tokens: 1000, evidenceIds: [], createdAt: 1000,
    }),
    ...patch,
  };
}

describe('RLM intelligence', () => {
  it('keeps simple tasks and missing-subcall runs on direct execution', () => {
    const base = {
      goal: 'What is a mutex?', taskType: 'qa' as const, projectId: null, surface: 'chat' as const, complexity: 'low' as const,
      historyTokens: 20, contextWindowTokens: 32000, externalChars: 1200, largestSourceChars: 1200, sourceCount: 0,
      independentRegions: 0, subcallAvailable: true, requested: 'auto' as const, mode: 'chat' as const,
      apniMode: 'adaptive' as const, executionLearningConsent: true, outcomes: [],
    };
    expect(assessRlmActivation(base).mode).toBe('off');
    expect(assessRlmActivation({ ...base, externalChars: 36000, largestSourceChars: 36000, subcallAvailable: false }).mode).toBe('off');
  });

  it('learns a bounded threshold offset only in adaptive mode with consent', () => {
    const outcomes = [
      ...Array.from({ length: 5 }, () => rlmOutcome({ strategy: 'direct', verified: false })),
      ...Array.from({ length: 5 }, () => rlmOutcome({ strategy: 'hierarchical', verified: true, recursiveOps: 3, modelCalls: 3 })),
    ];
    expect(learnedRlmOffset(outcomes, 'research')).toBe(-0.1);
    const input = {
      goal: 'Inspect the entire compliance corpus and reconcile every obligation across all documents', taskType: 'research' as const, projectId: null,
      surface: 'research' as const, complexity: 'high' as const, historyTokens: 0, contextWindowTokens: 16_384, externalChars: 36_000,
      largestSourceChars: 36_000, sourceCount: 1, independentRegions: 1, subcallAvailable: true, requested: 'auto' as const,
      mode: 'agent' as const, apniMode: 'adaptive' as const, executionLearningConsent: true, outcomes,
    };
    const learned = assessRlmActivation(input);
    expect(learned.baseDecision.mode).toBe('available');
    expect(learned.mode).toBe('recommended');
    expect(learned.thresholdOffset).toBe(-0.1);
    const shadow = assessRlmActivation({ ...input, apniMode: 'shadow' });
    expect(shadow.thresholdOffset).toBe(0);
    expect(shadow.mode).toBe('available');
    const noConsent = assessRlmActivation({ ...input, executionLearningConsent: false });
    expect(noConsent.thresholdOffset).toBe(0);
  });

  it('chooses a strategy from context shape and dedupes outcomes by run id', () => {
    expect(structuralRlmStrategy({ complexity: 'medium', externalChars: 50000, sourceCount: 4, independentRegions: 4 })).toBe('map_reduce');
    expect(structuralRlmStrategy({ complexity: 'medium', externalChars: 90000, sourceCount: 1, independentRegions: 1 })).toBe('hierarchical');
    const a = rlmOutcome({ runId: 'run-1', createdAt: 1 });
    const b = rlmOutcome({ runId: 'run-1', createdAt: 2 });
    expect(dedupeRlmOutcomes([a, b])).toHaveLength(1);
  });
});

describe('context intelligence adapter', () => {
  function feedback(ownerId: string, sourceKind: Parameters<typeof recordContextFeedback>[0]['sourceKind'], outcomeKind: Parameters<typeof recordContextFeedback>[0]['outcomeKind'], index: number) {
    return recordContextFeedback({
      ownerId, policyId: 'p', runId: `run-${index}`, surface: 'agent', taskType: 'docs', projectId: null,
      sourceKind, tokens: 500, outcomeKind, at: 1000 + index, evidenceIds: [],
    });
  }

  it('credits only verified outcomes and leaves unverified ones unjudged', () => {
    const records = [
      feedback('u1', 'memory', 'verified_success', 1),
      feedback('u1', 'memory', 'failure', 2),
      feedback('u1', 'memory', 'unverified_success', 3),
    ];
    const summary = contextUtilitySummary(records, { taskType: 'docs' })[0]!;
    expect(summary.samples).toBe(3);
    expect(summary.judged).toBe(2);
    expect(summary.usefulCount).toBe(1);
    expect(summary.utility).toBe(0.5);
  });

  it('narrows noisy memory and promotes a useful lower-priority source, never above weight 1', () => {
    const records = [
      ...Array.from({ length: 3 }, (_, index) => feedback('u1', 'memory', 'failure', index)),
      ...Array.from({ length: 3 }, (_, index) => feedback('u1', 'project_brain', 'verified_success', 10 + index)),
    ];
    const advice = contextRetrievalRecommendation(records, { context: { taskType: 'docs', projectId: null }, apniMode: 'adaptive', consent: true });
    expect(advice.learned).toBe(true);
    expect(advice.sourceWeights.memory).toBeLessThan(1);
    expect(advice.memoryBudgetMultiplier).toBeLessThanOrEqual(1);
    expect(advice.sourcePriority.indexOf('project_brain')).toBeLessThan(advice.sourcePriority.indexOf('memory'));
    expect(Object.values(advice.sourceWeights).every((weight) => weight !== undefined && weight <= 1)).toBe(true);

    const shadow = contextRetrievalRecommendation(records, { context: { taskType: 'docs', projectId: null }, apniMode: 'shadow', consent: true });
    expect(shadow.learned).toBe(false);
    expect(shadow.sourceWeights).toEqual({});
    expect(shadow.memoryBudgetMultiplier).toBe(1);
  });

  it('re-weights only optional candidates and leaves mandatory and trusted data untouched', () => {
    const records = [
      ...Array.from({ length: 3 }, (_, index) => feedback('u1', 'memory', 'failure', index)),
      ...Array.from({ length: 3 }, (_, index) => feedback('u1', 'project_brain', 'verified_success', 10 + index)),
    ];
    const advice = contextRetrievalRecommendation(records, { context: { taskType: 'docs', projectId: null }, apniMode: 'adaptive', consent: true });
    const candidates = [
      { id: 'opt-mem', sourceType: 'memory', mandatory: false, trust: 'untrusted-external', relevance: 0.9, value: 0.9 },
      { id: 'mand', sourceType: 'memory', mandatory: true, trust: 'untrusted-external', relevance: 0.9, value: 0.9 },
      { id: 'user', sourceType: 'memory', mandatory: false, trust: 'authorized-user', relevance: 0.9, value: 0.9 },
      { id: 'unknown', sourceType: 'something-else', mandatory: false, trust: 'untrusted-external', relevance: 0.9, value: 0.9 },
    ];
    const adapted = applyContextAdaptation(candidates, advice);
    expect(adapted[0]!.relevance).toBeLessThan(0.9);
    expect(adapted[1]).toEqual(candidates[1]);
    expect(adapted[2]).toEqual(candidates[2]);
    expect(adapted[3]).toEqual(candidates[3]);
    expect(adapted[0]!.trust).toBe('untrusted-external');
  });

  it('maps snapshot components to source kinds without double counting', () => {
    expect(contextSourceKindOf('project-brain')).toBe('project_brain');
    expect(contextSourceKindOf('unknown-type')).toBeNull();
    expect(contextSourcesFromSnapshot([
      { sourceType: 'memory', tokens: 100 },
      { sourceType: 'personalization', tokens: 50 },
      { sourceType: 'mystery', tokens: 999 },
    ])).toEqual([{ sourceKind: 'memory', tokens: 150 }]);
  });
});
