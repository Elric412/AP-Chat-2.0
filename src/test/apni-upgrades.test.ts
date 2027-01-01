import { describe, expect, it } from 'vitest';
import {
  APNI_DEFAULT_POLICY,
  ApniEngine,
  MemoryApniStore,
  applyBeliefEvidence,
  compileBehaviourPolicy,
  contextRetrievalRecommendation,
  contextUtilitySummary,
  dedupeRlmOutcomes,
  detectFriction,
  diffPolicies,
  effectiveRelationshipStrength,
  extractDriftObservations,
  extractExplicitPreferences,
  learnedRlmOffset,
  newBelief,
  newRelationship,
  node,
  observeImplicitSignals,
  observeRelationship,
  rankComponents,
  reconcileContradictingLesson,
  recordCompetenceOutcome,
  type BeginTurnInput,
  type CompetenceRecord,
  type CompleteTurnInput,
  type ContextFeedbackRecord,
  type ExperientialLesson,
  type RlmStrategyOutcome,
  type TurnContext,
} from '../apni';

const DAY = 86_400_000;
const BASE_TIME = Date.UTC(2026, 11, 1, 9, 0, 0);

function setup(options: { learnedController?: boolean } = {}) {
  let now = BASE_TIME;
  const store = new MemoryApniStore();
  const engine = new ApniEngine({ store, now: () => now, learnedController: options.learnedController });
  return { store, engine, now: () => now, advanceDays: (days: number) => { now += days * DAY; } };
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
    prompt: 'Implement the parser change carefully',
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
    components: {
      modelId: 'm1',
      providerId: 'openai',
      profileId: 'general',
      skills: [],
      tools: ['read_file', 'run_tests'],
      strategy: 'plan_and_execute',
      recipeId: null,
    },
    outcome: {
      completed: true,
      verified: true,
      verificationMethod: 'tests',
      failureKinds: [],
      userCorrected: false,
      userAccepted: true,
      tokens: 600,
      latencyMs: 1200,
      costUsd: 0.01,
    },
    startedAt,
    ...patch,
  };
}

function makeContext(patch: Partial<TurnContext> = {}): TurnContext {
  return {
    userId: 'u1',
    tenantId: 't1',
    conversationId: 'c1',
    projectId: 'proj-a',
    missionId: null,
    surface: 'agent',
    stage: 'direct',
    taskType: 'debug',
    complexity: 'medium',
    prompt: 'Debug the timeout issue',
    modelId: null,
    providerId: null,
    profileId: null,
    at: BASE_TIME,
    ...patch,
  };
}

function rlmRow(patch: Partial<RlmStrategyOutcome>): RlmStrategyOutcome {
  return {
    id: 'rlm-1',
    ownerId: 'u1',
    policyId: null,
    runId: 'run-1',
    surface: 'agent',
    taskType: 'research',
    projectId: 'proj-a',
    modelId: 'm1',
    contextSizeChars: 30_000,
    sourceCount: 3,
    independentRegions: 3,
    strategy: 'map_reduce',
    depth: 2,
    recursiveOps: 4,
    modelCalls: 10,
    toolCalls: 0,
    evidenceCoverage: 0.8,
    failureMode: null,
    tokens: 5000,
    evidenceIds: [],
    verified: true,
    completion: 'completed',
    outputQuality: 0.9,
    costUsd: 0.02,
    latencyMs: 5000,
    createdAt: BASE_TIME,
    ...patch,
  };
}

function makeLesson(patch: Partial<ExperientialLesson>): ExperientialLesson {
  return {
    id: 'lesson-1',
    ownerId: 'u1',
    tenantId: 't1',
    surface: 'agent',
    taskType: 'debug',
    projectId: 'proj-a',
    scope: { taskType: 'debug', projectId: 'proj-a', interactionMode: null, executionStage: null },
    kind: 'success',
    strategy: 'reproduce_first',
    decision: 'Write a failing reproduction test first',
    expectedOutcome: 'Issue reproduced cleanly',
    observedOutcome: 'verified completion via tests',
    failureMode: null,
    prevention: 'Reproduce before patching',
    applicability: ['parser', 'change', 'timeout', 'reproduce'],
    evidenceIds: ['ev-1'],
    verified: true,
    alpha: 4,
    beta: 1,
    confidence: 0.8,
    sampleCount: 4,
    appliedCount: 0,
    helpedCount: 0,
    hurtCount: 0,
    status: 'active',
    supersedes: null,
    supersededBy: null,
    relatedIds: [],
    counterfactual: null,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    retiredAt: null,
    history: [],
    ...patch,
  };
}

describe('APNI-X preference, drift, and implicit signal upgrades', () => {
  it('blocks negated explicit rules and pure questions without explicit phrasing', () => {
    expect(extractExplicitPreferences("don't be concise in this walkthrough")).toEqual([]);
    expect(extractExplicitPreferences('should you keep answers brief?')).toEqual([]);
    expect(extractExplicitPreferences('do not want a deep dive')).toEqual([]);

    const expanded = extractExplicitPreferences('Give me a deep dive, lead with summary first, and never skip verification.');
    const dims = new Set(expanded.map((entry) => `${entry.dimension}:${entry.value}`));
    expect(dims.has('detail_level:detailed')).toBe(true);
    expect(dims.has('delivery_style:summary_first')).toBe(true);
    expect(dims.has('verification_expectations:always')).toBe(true);
  });

  it('blocks negated implicit signals and non-request alternative questions', () => {
    expect(observeImplicitSignals('I do not want a deep dive here')).toEqual([]);
    expect(observeImplicitSignals('What are alternatives to PostgreSQL?')).toEqual([]);

    const signals = observeImplicitSignals('This is too verbose, give me a tldr in bullet points');
    const dims = new Set(signals.map((entry) => `${entry.dimension}:${entry.value}`));
    expect(dims.has('conciseness:terse')).toBe(true);
    expect(dims.has('output_structure:bullets')).toBe(true);
  });

  it('allows disputed beliefs to recover to active and surfaces real drift observations', () => {
    let belief = newBelief(
      'u1',
      'conciseness',
      { taskType: null, projectId: null, interactionMode: null, executionStage: null },
      { value: 'terse', origin: 'observed', weight: 1, at: BASE_TIME, evidenceId: 'ev-1', reason: 'initial' },
      APNI_DEFAULT_POLICY,
    );
    for (let i = 0; i < APNI_DEFAULT_POLICY.disputeThreshold; i += 1) {
      belief = applyBeliefEvidence(belief, {
        value: 'normal',
        origin: 'observed',
        weight: 1,
        evidenceId: `ev-contra-${i}`,
        reason: 'user asked for more detail',
        at: BASE_TIME + (1 + i) * DAY,
      }, APNI_DEFAULT_POLICY).belief;
    }
    expect(belief.status).toBe('disputed');

    const obs = extractDriftObservations(belief, []);
    expect(obs.some((entry) => entry.value === 'normal')).toBe(true);

    let recovered = belief;
    for (let i = 0; i < 8; i += 1) {
      recovered = applyBeliefEvidence(recovered, {
        value: 'terse',
        origin: 'explicit',
        weight: 1,
        evidenceId: `ev-rec-${i}`,
        reason: 'confirmed terse preference',
        at: BASE_TIME + (5 + i) * DAY,
      }, APNI_DEFAULT_POLICY).belief;
    }
    expect(recovered.status).toBe('active');
    expect(recovered.disputedBy).toEqual([]);
  });

  it('stores each preference correction under its own feedback id and reports real drift', () => {
    const { engine, store, advanceDays } = setup();
    const first = engine.beginTurn(beginInput({ prompt: 'Be concise from now on.' }));
    engine.completeTurn(completeInput(first.policy.id, first.policy.createdAt));

    advanceDays(1);
    const activeBelief = store.list('beliefs', 'u1').find((b) => b.dimension === 'detail_level');
    expect(activeBelief).toBeDefined();

    engine.correctPreference(activeBelief!.id, 'u1', 'detailed');
    advanceDays(1);
    engine.correctPreference(activeBelief!.id, 'u1', 'detailed');
    advanceDays(1);
    engine.correctPreference(activeBelief!.id, 'u1', 'detailed');
    advanceDays(1);
    // Flip belief back to concise so the recent 'detailed' corrections trigger drift against the active value.
    engine.correctPreference(activeBelief!.id, 'u1', 'concise');

    const feedback = store.list('feedback', 'u1');
    const corrections = feedback.filter((entry) => entry.kind === 'explicit_correction' && entry.targetIds.includes(activeBelief!.id));
    expect(corrections.length).toBe(4);
    expect(new Set(feedback.map((entry) => entry.id)).size).toBe(feedback.length);

    // Seed an inferred belief with contradicting history so userIntelligence reports real drift.
    let inferred = newBelief(
      'u1',
      'conciseness',
      { taskType: null, projectId: null, interactionMode: null, executionStage: null },
      { value: 'terse', origin: 'observed', weight: 1, at: BASE_TIME, evidenceId: 'ev-inf-0', reason: 'initial' },
      APNI_DEFAULT_POLICY,
    );
    for (let i = 1; i <= 4; i += 1) {
      inferred = applyBeliefEvidence(inferred, {
        value: 'normal',
        origin: 'observed',
        weight: 0.4,
        evidenceId: `ev-inf-${i}`,
        reason: 'implicit signal',
        at: BASE_TIME + i * DAY,
      }, APNI_DEFAULT_POLICY).belief;
    }
    store.put('beliefs', inferred.id, inferred);
    const intel = engine.userIntelligence('u1');
    expect(intel.drift.some((entry) => entry.dimension === 'conciseness' && entry.from === 'terse' && entry.to === 'normal')).toBe(true);
  });
});

describe('APNI-X relationship, compiler, and policy diff upgrades', () => {
  it('upgrades causal confidence ceiling when evidence escalates from association to verified', () => {
    let rel = newRelationship({
      ownerId: 'u1',
      from: node('task', 'debug'),
      to: node('tool', 'run_tests'),
      type: 'EFFECTIVE_FOR',
      scope: { taskType: 'debug', projectId: 'proj-a', interactionMode: null, executionStage: null },
      causal: 'association',
      at: BASE_TIME,
      evidenceId: 'ev-0',
    });

    for (let i = 0; i < 6; i += 1) {
      rel = observeRelationship(rel, {
        success: true,
        causal: 'association',
        weight: 1,
        activationSamples: 3,
        evidenceId: `ev-a-${i}`,
        reason: 'assoc',
        at: BASE_TIME + i * DAY,
      });
    }
    expect(rel.confidence).toBeLessThanOrEqual(0.5);

    for (let i = 0; i < 8; i += 1) {
      rel = observeRelationship(rel, {
        success: true,
        causal: 'verified',
        weight: 1,
        activationSamples: 3,
        evidenceId: `ev-v-${i}`,
        reason: 'verified run',
        at: BASE_TIME + (10 + i) * DAY,
      });
    }
    expect(rel.causal).toBe('verified');
    expect(rel.confidence).toBeGreaterThan(0.5);

    const decayed = effectiveRelationshipStrength(rel, BASE_TIME + 200 * DAY, 90);
    expect(decayed).toBeLessThan(rel.strength);
  });

  it('scopes withheld tools to matching task/project and emits workflow directives', () => {
    let failingRel = newRelationship({
      ownerId: 'u1',
      from: node('tool', 'flaky_tool'),
      to: node('task', 'debug'),
      type: 'EFFECTIVE_FOR',
      scope: { taskType: 'debug', projectId: 'proj-a', interactionMode: null, executionStage: null },
      causal: 'verified',
      at: BASE_TIME,
      evidenceId: 'ev-0',
    });
    for (let i = 0; i < 6; i += 1) {
      failingRel = observeRelationship(failingRel, {
        success: false,
        causal: 'verified',
        weight: 1,
        activationSamples: 2,
        evidenceId: `ev-${i}`,
        reason: 'confirmed failure',
        at: BASE_TIME + i * DAY,
      });
    }

    const scopeA = makeContext({ taskType: 'debug', projectId: 'proj-a' });
    const scopeB = makeContext({ taskType: 'research', projectId: 'proj-b' });
    const baseBelief = newBelief(
      'u1',
      'delivery_style',
      { taskType: null, projectId: null, interactionMode: null, executionStage: null },
      { value: 'summary_first', origin: 'explicit', weight: 2, at: BASE_TIME, evidenceId: 'ev-b', reason: 'explicit' },
      APNI_DEFAULT_POLICY,
    );
    const convBelief = newBelief(
      'u1',
      'project_convention',
      { taskType: null, projectId: null, interactionMode: null, executionStage: null },
      { value: 'Use strict Zod schemas at API boundaries', origin: 'explicit', weight: 2, at: BASE_TIME, evidenceId: 'ev-c', reason: 'explicit' },
      APNI_DEFAULT_POLICY,
    );
    const policyA = compileBehaviourPolicy({
      version: 1,
      parentPolicyId: null,
      context: scopeA,
      mode: 'adaptive',
      learningPolicy: APNI_DEFAULT_POLICY,
      consent: { preferenceLearning: true, executionLearning: true, productAdaptation: false, crossSession: true, consolidation: true, proactive: false },
      disabledDimensions: [],
      beliefs: [baseBelief, convBelief],
      competence: [],
      relationships: [failingRel],
      recipes: [],
      friction: [],
      constraints: {
        availableTools: ['read_file', 'flaky_tool'],
        candidateModelIds: ['m1'],
        baseMemoryBudgetChars: 2000,
        authorizationCeiling: 'workspace_write',
        memoryConsent: true,
        explicitInstructionCount: 0,
        baseProfileId: null,
        baseModelId: null,
      },
      now: BASE_TIME,
    });
    const policyB = compileBehaviourPolicy({
      version: 2,
      parentPolicyId: null,
      context: scopeB,
      mode: 'adaptive',
      learningPolicy: APNI_DEFAULT_POLICY,
      consent: { preferenceLearning: true, executionLearning: true, productAdaptation: false, crossSession: true, consolidation: true, proactive: false },
      disabledDimensions: [],
      beliefs: [],
      competence: [],
      relationships: [failingRel],
      recipes: [],
      friction: [],
      constraints: {
        availableTools: ['read_file', 'flaky_tool'],
        candidateModelIds: ['m1'],
        baseMemoryBudgetChars: 2000,
        authorizationCeiling: 'workspace_write',
        memoryConsent: true,
        explicitInstructionCount: 0,
        baseProfileId: null,
        baseModelId: null,
      },
      now: BASE_TIME,
    });

    expect(policyA.execution.withheldTools).toContain('flaky_tool');
    expect(policyB.execution.withheldTools).not.toContain('flaky_tool');
    expect(policyA.interaction.directives.some((line) => line.toLowerCase().includes('conclusion') || line.toLowerCase().includes('summary'))).toBe(true);
    expect(policyA.interaction.directives.some((line) => line.includes('Use strict Zod schemas'))).toBe(true);

    const diff = diffPolicies(policyB, policyA);
    expect(diff.addedWithheldTools).toContain('flaky_tool');
    expect(diff.changedLevers.length).toBeGreaterThan(0);
  });
});

describe('APNI-X self-model, context, RLM, and experiential upgrades', () => {
  it('pools competence cells across environments and applies recency and false-acceptance penalties', () => {
    let cellA = recordCompetenceOutcome(null, 'u1', 'model', 'm-good', null, {
      taskType: 'implement', projectId: 'proj-a', environment: 'chat', modelId: 'm-good',
    }, { at: BASE_TIME, completed: true, verified: true, verificationMethod: 'tests', costUsd: 0.01, latencyMs: 500, evidenceId: 'ea-0', correctness: true });
    let cellB = recordCompetenceOutcome(null, 'u1', 'model', 'm-good', null, {
      taskType: 'implement', projectId: 'proj-a', environment: 'agent', modelId: 'm-good',
    }, { at: BASE_TIME, completed: true, verified: true, verificationMethod: 'tests', costUsd: 0.01, latencyMs: 500, evidenceId: 'eb-0', correctness: true });
    for (let i = 1; i < 5; i += 1) {
      cellA = recordCompetenceOutcome(cellA, 'u1', 'model', 'm-good', null, {
        taskType: 'implement', projectId: 'proj-a', environment: 'chat', modelId: 'm-good',
      }, { at: BASE_TIME + i * DAY, completed: true, verified: true, verificationMethod: 'tests', costUsd: 0.01, latencyMs: 500, evidenceId: `ea-${i}`, correctness: true });
      cellB = recordCompetenceOutcome(cellB, 'u1', 'model', 'm-good', null, {
        taskType: 'implement', projectId: 'proj-a', environment: 'agent', modelId: 'm-good',
      }, { at: BASE_TIME + i * DAY, completed: true, verified: true, verificationMethod: 'tests', costUsd: 0.01, latencyMs: 500, evidenceId: `eb-${i}`, correctness: true });
    }
    const cellC: CompetenceRecord = recordCompetenceOutcome(null, 'u1', 'model', 'm-bad', null, {
      taskType: 'implement', projectId: 'proj-a', environment: 'agent', modelId: 'm-bad',
    }, { at: BASE_TIME, completed: true, verified: true, verificationMethod: 'tests', costUsd: 0.01, latencyMs: 500, evidenceId: 'e3', correctness: false });
    const penalizedBad: CompetenceRecord = {
      ...cellC,
      observations: 10,
      verifiedSuccesses: 10,
      failures: 0,
      unverifiedRuns: 0,
      verification: { checked: 10, falseAcceptances: 8, falseRejections: 0 },
    };

    const ranked = rankComponents([cellA, cellB, penalizedBad], { kind: 'model', taskType: 'implement', projectId: 'proj-a' }, ['m-good', 'm-bad'], {
      activationSamples: 2,
      now: BASE_TIME + 5 * DAY,
    });
    const goodEntry = ranked.find((entry) => entry.componentId === 'm-good');
    const badEntry = ranked.find((entry) => entry.componentId === 'm-bad');
    expect(goodEntry!.estimate.samples).toBe(10);
    expect(goodEntry!.score).toBeGreaterThan(badEntry!.score);
  });

  it('uses cross-project task fallback for context adaptation and computes tokenEfficiency', () => {
    const records: ContextFeedbackRecord[] = Array.from({ length: 6 }, (_, index) => ({
      id: `ctx-${index}`,
      ownerId: 'u1',
      policyId: null,
      surface: 'agent',
      taskType: 'debug',
      projectId: 'proj-other',
      sourceKind: 'memory',
      tokens: 1000,
      useful: false,
      verifiedOutcome: true,
      outcomeKind: 'verified_success',
      at: BASE_TIME + index * DAY,
      evidenceIds: [`ev-${index}`],
    }));

    const summary = contextUtilitySummary(records, { taskType: 'debug', now: BASE_TIME + 7 * DAY });
    expect(summary[0].tokenEfficiency).toBeDefined();

    const rec = contextRetrievalRecommendation(records, {
      context: { taskType: 'debug', projectId: 'proj-new' },
      apniMode: 'adaptive',
      consent: true,
      now: BASE_TIME + 7 * DAY,
    });
    expect(rec.sourceWeights.memory).toBeLessThan(1);
    expect(rec.memoryBudgetMultiplier).toBeLessThanOrEqual(1);
  });

  it('dedupes RLM outcomes by latest createdAt and conditions offset by project', () => {
    const older = rlmRow({ id: 'old', runId: 'r-same', verified: false, completion: 'failed', createdAt: BASE_TIME });
    const newer = rlmRow({ id: 'new', runId: 'r-same', verified: true, completion: 'completed', createdAt: BASE_TIME + 1000 });
    const deduped = dedupeRlmOutcomes([older, newer]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].id).toBe('new');

    const outcomes: RlmStrategyOutcome[] = [
      ...Array.from({ length: 6 }, (_, i) => rlmRow({ id: `rec-${i}`, runId: `rec-${i}`, projectId: 'proj-a', strategy: 'map_reduce', verified: true, completion: 'completed' })),
      ...Array.from({ length: 6 }, (_, i) => rlmRow({ id: `dir-${i}`, runId: `dir-${i}`, projectId: 'proj-a', strategy: 'direct', verified: false, completion: 'failed' })),
    ];
    expect(learnedRlmOffset(outcomes, 'research', { projectId: 'proj-a', externalChars: 30_000 })).toBe(-0.1);
  });

  it('reconciles contradicting experiential lessons', () => {
    const success = makeLesson({ id: 'l-ok', kind: 'success', alpha: 2, beta: 2, confidence: 0.5 });
    const correction = makeLesson({ id: 'l-fix', kind: 'correction', alpha: 3, beta: 1, confidence: 0.75 });
    const reconciled = reconcileContradictingLesson(success, correction, BASE_TIME + DAY);
    expect(reconciled.status).toBe('superseded');
    expect(reconciled.supersededBy).toBe('l-fix');
    expect(reconciled.relatedIds).toContain('l-fix');
  });
});

describe('APNI-X engine closed loops, tool attribution, diagnostics, and role ranking', () => {
  it('closes experiential lesson feedback, meta-bandit rewards, and per-tool attribution', () => {
    const { engine, store, advanceDays } = setup({ learnedController: true });
    const lesson = makeLesson({
      id: 'lesson-seed',
      taskType: 'implement',
      projectId: null,
      scope: { taskType: 'implement', projectId: null, interactionMode: null, executionStage: null },
      strategy: 'plan_and_execute',
      applicability: ['parser', 'change', 'implement'],
    });
    store.put('experiential', lesson.id, lesson);

    const turn = engine.beginTurn(beginInput({ prompt: 'Implement the parser change carefully' }));
    expect(turn.policy.experience.lessonIds).toContain('lesson-seed');
    expect(turn.policy.metaAction).toBeDefined();

    engine.completeTurn(completeInput(turn.policy.id, turn.policy.createdAt, {
      toolOutcomes: [
        { toolName: 'read_file', observed: true, status: 'success', durationMs: 40 },
        { toolName: 'run_tests', observed: true, status: 'error', durationMs: 120, errorCategory: 'timeout' },
      ],
      outcome: {
        completed: false,
        verified: false,
        verificationMethod: 'tests',
        failureKinds: ['tool_failure'],
        userCorrected: false,
        userAccepted: false,
        tokens: 400,
        latencyMs: 160,
        costUsd: 0.01,
      },
    }));

    const updatedLesson = store.get('experiential', 'lesson-seed');
    expect(updatedLesson!.appliedCount).toBe(1);
    expect(updatedLesson!.hurtCount).toBe(1);

    const health = engine.healthReport('u1');
    expect(health.loopClosure.lessonsApplied).toBe(1);
    expect(health.loopClosure.metaBanditTrials).toBeGreaterThanOrEqual(1);

    const toolCells = store.list('competence', 'u1').filter((cell) => cell.componentKind === 'tool');
    const readCell = toolCells.find((cell) => cell.componentId === 'read_file');
    const testCell = toolCells.find((cell) => cell.componentId === 'run_tests');
    expect(readCell!.verifiedSuccesses).toBe(1);
    expect(testCell!.failures).toBe(1);

    const episode = store.list('episodes', 'u1')[0];
    const friction = detectFriction({ episode, policyId: turn.policy.id, mismatchedPreferences: [] });
    const toolFriction = friction.find((event) => event.kind === 'tool_failure');
    expect(toolFriction?.detail).toContain('run_tests');
    expect(toolFriction?.detail).not.toContain('read_file');
    expect(toolFriction?.tools).toEqual(['run_tests']);

    advanceDays(1);
    const ranked = engine.rankDelegationRoles('u1', 'implement', null, ['coder', 'reviewer']);
    expect(ranked.map((row) => row.role).sort()).toEqual(['coder', 'reviewer']);
  });

  it('deduplicates friction proposals across repeated consolidation cycles', () => {
    const { engine, store, advanceDays } = setup();
    for (let i = 0; i < 4; i += 1) {
      const turn = engine.beginTurn(beginInput({ conversationId: `c-${i}` }));
      engine.completeTurn(completeInput(turn.policy.id, turn.policy.createdAt, {
        conversationId: `c-${i}`,
        toolOutcomes: [{ toolName: 'run_tests', observed: true, status: 'error', durationMs: 100, errorCategory: 'timeout' }],
        outcome: {
          completed: false,
          verified: false,
          verificationMethod: 'tests',
          failureKinds: ['tool_failure'],
          userCorrected: false,
          userAccepted: false,
          tokens: 280,
          latencyMs: 500,
          costUsd: 0.01,
        },
      }));
      advanceDays(1);
    }

    engine.consolidate('u1');
    const firstCount = store.list('proposals', 'u1').filter((p) => p.kind === 'interaction_policy' && p.target.value === 'tool_failure').length;
    advanceDays(1);
    engine.consolidate('u1');
    const secondCount = store.list('proposals', 'u1').filter((p) => p.kind === 'interaction_policy' && p.target.value === 'tool_failure').length;
    expect(secondCount).toBe(firstCount);
  });
});
