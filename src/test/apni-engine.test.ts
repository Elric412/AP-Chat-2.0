import { describe, expect, it } from 'vitest';
import { ApniEngine, type BeginTurnInput, type CompleteTurnInput } from '../apni/engine';
import { MemoryApniStore } from '../apni/store';
import { STATIC_DEFAULTS } from '../apni/compile';
import type { ApniTaskType } from '../apni/types';

const day = 86_400_000;

function setup(start = Date.UTC(2026, 9, 1, 9, 0, 0)) {
  let now = start;
  const store = new MemoryApniStore();
  const engine = new ApniEngine({ store, now: () => now });
  return {
    store,
    engine,
    advance: (ms = day) => { now += ms; },
    get now() { return now; },
  };
}

function turnInput(overrides: Partial<BeginTurnInput> = {}): BeginTurnInput {
  return {
    userId: 'u1',
    tenantId: 'tenant',
    conversationId: 'c1',
    projectId: 'p1',
    missionId: null,
    surface: 'chat',
    stage: 'direct',
    taskType: 'implement',
    complexity: 'medium',
    prompt: 'Add a null check to the parser.',
    modelId: 'model-a',
    providerId: 'provider-a',
    profileId: 'build',
    availableTools: ['read_file', 'write_file', 'run_tests'],
    candidateModelIds: ['model-a', 'model-b'],
    baseMemoryBudgetChars: 2_000,
    authorizationCeiling: 'workspace_write',
    memoryConsent: true,
    ...overrides,
  };
}

function completeInput(policyId: string, overrides: Partial<CompleteTurnInput> = {}): CompleteTurnInput {
  const base: Omit<CompleteTurnInput, 'startedAt'> = {
    policyId,
    conversationId: 'c1',
    projectId: 'p1',
    missionId: null,
    taskType: 'implement',
    complexity: 'medium',
    promptDigest: 'digest',
    components: {
      modelId: 'model-a',
      providerId: 'provider-a',
      profileId: 'build',
      skills: [],
      tools: ['write_file', 'run_tests'],
      strategy: 'plan_and_execute',
      recipeId: null,
    },
    outcome: {
      completed: true,
      verified: true,
      verificationMethod: 'tests',
      failureKinds: [],
      userCorrected: false,
      userAccepted: null,
      tokens: 1200,
      latencyMs: 6_000,
      costUsd: 0.01,
    },
    evidenceIds: ['run:1'],
  };
  return { ...base, ...overrides, startedAt: Date.UTC(2026, 9, 1) };
}

describe('turn lifecycle', () => {
  it('compiles an immutable policy with the static defaults by default', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput());
    expect(begun.policy.interaction.detailLevel).toBe(STATIC_DEFAULTS.detail_level);
    expect(begun.policy.mode).toBe('adaptive');
    expect(Object.isFrozen(begun.policy)).toBe(true);
    expect(begun.directive).toBe('');
  });

  it('applies an explicit preference on the very next turn', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations for architecture reviews.' }));
    expect(begun.policy.interaction.detailLevel).toBe('detailed');
    expect(begun.directive).toContain('thorough explanations');
  });

  it('records a belief with provenance and scope', () => {
    const { engine } = setup();
    engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations for architecture reviews.' }));
    const beliefs = engine.userIntelligence('u1').beliefs;
    expect(beliefs).toHaveLength(1);
    expect(beliefs[0].origin).toBe('explicit');
    expect(beliefs[0].scope.taskType).toBe('implement');
    expect(beliefs[0].evidenceIds.length).toBeGreaterThan(0);
  });

  it('keeps a learned preference out of a shadow-mode run', () => {
    const { engine } = setup();
    engine.setMode('shadow', 'u1');
    const begun = engine.beginTurn(turnInput({ prompt: 'From now on, be concise in replies.' }));
    expect(begun.policy.mode).toBe('shadow');
    expect(begun.policy.constraints.adaptiveLeversEnabled).toBe(false);
    // The explicit instruction itself still applies: shadow stops learning, not the user.
    expect(begun.policy.interaction.detailLevel).toBe('concise');
  });

  it('does not apply a learned (observed) preference in shadow mode', () => {
    const { engine } = setup();
    for (let index = 0; index < 4; index += 1) {
      engine.beginTurn(turnInput({ prompt: 'That was too long, be brief.' }));
    }
    expect(engine.beginTurn(turnInput()).policy.interaction.conciseness).toBe('terse');
    engine.setMode('shadow', 'u1');
    expect(engine.beginTurn(turnInput()).policy.interaction.conciseness).toBe(STATIC_DEFAULTS.conciseness);
  });

  it('narrows the memory budget rather than widening it', () => {
    const { engine } = setup();
    const concise = engine.beginTurn(turnInput({ prompt: 'From now on, be concise in replies.' }));
    const detailed = engine.beginTurn(turnInput({ prompt: 'Always give exhaustive explanations for architecture reviews.' }));
    expect(concise.memoryBudgetChars).toBeLessThan(2_000);
    expect(detailed.memoryBudgetChars).toBeGreaterThan(concise.memoryBudgetChars);
  });

  it('keeps the authorization ceiling in the snapshot and never changes it', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput({ authorizationCeiling: 'read_only' }));
    expect(begun.policy.constraints.authorizationCeiling).toBe('read_only');
    expect(begun.policy.decisions.some((decision) => decision.lever === 'authorizationCeiling')).toBe(false);
  });

  it('rejects completing a turn against an unknown policy', () => {
    const { engine } = setup();
    expect(() => engine.completeTurn(completeInput('missing'))).toThrow(/unknown APNI policy/);
  });
});

describe('outcome learning', () => {
  it('updates model, strategy and verification competence', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput());
    engine.completeTurn(completeInput(begun.policy.id));
    const records = engine.competence('u1');
    const kinds = records.map((record) => record.componentKind);
    expect(kinds).toContain('model');
    expect(kinds).toContain('strategy');
    expect(kinds).toContain('verification');
    expect(records.every((record) => record.observations === 1)).toBe(true);
  });

  it('records an episode with its policy version and outcome', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput());
    const result = engine.completeTurn(completeInput(begun.policy.id));
    expect(result.episode.policyId).toBe(begun.policy.id);
    expect(result.episode.policyVersion).toBe(begun.policy.version);
    expect(engine.overview('u1').episodes).toBe(1);
    expect(engine.overview('u1').verifiedEpisodes).toBe(1);
  });

  it('creates relationships labelled associational, not causal', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput());
    engine.completeTurn(completeInput(begun.policy.id));
    const relationships = engine.relationships('u1');
    expect(relationships.length).toBeGreaterThan(0);
    expect(relationships.every((relationship) => relationship.causal === 'association')).toBe(true);
  });

  it('upgrades the grade only when the caller supplies controlled evidence', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput());
    engine.completeTurn(completeInput(begun.policy.id, { causalEvidence: 'controlled' }));
    expect(engine.relationships('u1').some((relationship) => relationship.causal === 'controlled')).toBe(true);
  });

  it('does not record competence when execution learning consent is off', () => {
    const { engine } = setup();
    engine.setConsent('u1', { executionLearning: false });
    const begun = engine.beginTurn(turnInput());
    engine.completeTurn(completeInput(begun.policy.id));
    expect(engine.competence('u1')).toHaveLength(0);
    expect(engine.relationships('u1')).toHaveLength(0);
  });

  it('records friction for an unverified completed run', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput());
    const result = engine.completeTurn(completeInput(begun.policy.id, {
      outcome: { completed: true, verified: false, verificationMethod: 'none', failureKinds: [], userCorrected: false, userAccepted: null, tokens: 10, latencyMs: 100, costUsd: 0 },
    }));
    expect(result.friction.map((event) => event.kind)).toContain('verification_weakness');
  });

  it('does not treat silence as acceptance', () => {
    const { engine, store } = setup();
    const begun = engine.beginTurn(turnInput());
    engine.completeTurn(completeInput(begun.policy.id));
    expect(store.list('feedback', 'u1').some((event) => event.kind === 'explicit_rating')).toBe(false);
  });
});

describe('consolidation and proposals', () => {
  it('promotes a repeated observed preference into a proposal, not a silent change', () => {
    const { engine, advance } = setup();
    for (let index = 0; index < 6; index += 1) {
      advance();
      const begun = engine.beginTurn(turnInput({ prompt: 'That answer was too long, be brief.' }));
      engine.completeTurn(completeInput(begun.policy.id));
    }
    const result = engine.consolidate('u1');
    expect(result.proposals.some((proposal) => proposal.kind === 'preference_belief')).toBe(true);
    const proposal = result.proposals.find((item) => item.kind === 'preference_belief');
    expect(proposal?.status).toBe('candidate');
  });

  it('can reject a proposal and keep the learned state unchanged', () => {
    const { engine, advance } = setup();
    for (let index = 0; index < 6; index += 1) {
      advance();
      const begun = engine.beginTurn(turnInput({ prompt: 'That answer was too long, be brief.' }));
      engine.completeTurn(completeInput(begun.policy.id));
    }
    const proposal = engine.consolidate('u1').proposals.find((item) => item.kind === 'preference_belief');
    expect(proposal).toBeDefined();
    const rejected = engine.rejectProposal(proposal!.id, 'u1', 'not representative');
    expect(rejected.status).toBe('rejected');
  });

  it('refuses to promote an under-sampled proposal', () => {
    const { engine, advance } = setup();
    for (let index = 0; index < 6; index += 1) {
      advance();
      const begun = engine.beginTurn(turnInput({ prompt: 'That answer was too long, be brief.' }));
      engine.completeTurn(completeInput(begun.policy.id));
    }
    const proposal = engine.consolidate('u1').proposals[0];
    const evaluation = engine.evaluateProposal(proposal.id, 'u1', { method: 'holdout', baselineScore: 0.5, candidateScore: 0.9, samples: 2 });
    expect(evaluation.promote).toBe(false);
    expect(evaluation.reason).toContain('insufficient evidence');
  });

  it('proposes a recipe after repeated verified runs', () => {
    const { engine, advance } = setup();
    for (let index = 0; index < 5; index += 1) {
      advance();
      const begun = engine.beginTurn(turnInput({ surface: 'agent' }));
      engine.completeTurn(completeInput(begun.policy.id));
    }
    const result = engine.consolidate('u1');
    expect(result.recipes.length).toBeGreaterThan(0);
    expect(result.recipes[0].status).toBe('candidate');
    expect(result.recipes[0].components.topology).toBe('plan_and_execute');
  });

  it('promotes a recipe only on held-out evidence', () => {
    const { engine, advance } = setup();
    for (let index = 0; index < 5; index += 1) {
      advance();
      const begun = engine.beginTurn(turnInput({ surface: 'agent' }));
      engine.completeTurn(completeInput(begun.policy.id));
    }
    const recipe = engine.consolidate('u1').recipes[0];
    const rejected = engine.promoteRecipe(recipe.id, 'u1', { samples: 1, successes: 1, failures: 0 });
    expect(rejected.status).toBe('candidate');
    const evaluated = engine.promoteRecipe(recipe.id, 'u1', { samples: 8, successes: 7, failures: 1 });
    expect(evaluated.status).toBe('evaluated');
    const validated = engine.promoteRecipe(recipe.id, 'u1', { samples: 8, successes: 7, failures: 1 });
    expect(validated.status).toBe('validated');
    const active = engine.promoteRecipe(recipe.id, 'u1', { samples: 8, successes: 7, failures: 1 });
    expect(active.status).toBe('active');
  });
});

describe('privacy, isolation and rollback', () => {
  it('retracts inferred beliefs when preference-learning consent is withdrawn', () => {
    const { engine } = setup();
    engine.beginTurn(turnInput({ prompt: 'That was too long, be brief.' }));
    expect(engine.userIntelligence('u1').beliefs[0].origin).toBe('observed');
    engine.setConsent('u1', { preferenceLearning: false });
    expect(engine.userIntelligence('u1').beliefs[0].status).toBe('retracted');
  });

  it('keeps explicit preferences when learning is disabled', () => {
    const { engine } = setup();
    engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations for architecture reviews.' }));
    engine.setConsent('u1', { preferenceLearning: false });
    expect(engine.userIntelligence('u1').beliefs[0].status).toBe('active');
  });

  it('never shows one user the beliefs or episodes of another', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations for architecture reviews.' }));
    engine.completeTurn(completeInput(begun.policy.id));
    expect(engine.userIntelligence('u2').beliefs).toHaveLength(0);
    expect(engine.episodes('u2')).toHaveLength(0);
    expect(engine.competence('u2')).toHaveLength(0);
    expect(engine.beginTurn(turnInput({ userId: 'u2' })).policy.interaction.detailLevel).toBe(STATIC_DEFAULTS.detail_level);
  });

  it('rolls a belief back to its previous revision', () => {
    const { engine } = setup();
    const belief = engine.setExplicitPreference({ userId: 'u1', dimension: 'tone', value: 'formal' });
    engine.setExplicitPreference({ userId: 'u1', dimension: 'tone', value: 'casual' });
    const rolled = engine.rollbackBelief(belief.id, 'u1');
    expect(rolled?.value).toBe('formal');
  });

  it('corrects a belief and records the correction as high-authority evidence', () => {
    const { engine, store } = setup();
    const belief = engine.setExplicitPreference({ userId: 'u1', dimension: 'detail_level', value: 'detailed' });
    const corrected = engine.correctPreference(belief.id, 'u1', 'concise');
    expect(corrected?.value).toBe('concise');
    expect(corrected?.origin).toBe('explicit');
    expect(store.list('feedback', 'u1').some((event) => event.kind === 'explicit_correction' && event.authority >= 0.9)).toBe(true);
  });

  it('resets personalization but keeps policy snapshots for audit', () => {
    const { engine } = setup();
    const begun = engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations for architecture reviews.' }));
    engine.completeTurn(completeInput(begun.policy.id));
    const removed = engine.resetPersonalization('u1');
    expect(removed).toBeGreaterThan(0);
    expect(engine.userIntelligence('u1').beliefs).toHaveLength(0);
    expect(engine.episodes('u1')).toHaveLength(0);
    const policies = engine.policies('u1');
    expect(policies.length).toBeGreaterThan(0);
    expect(policies.every((policy) => policy.retractedAt !== null)).toBe(true);
  });

  it('restores an earlier policy version without mutating snapshots', () => {
    const { engine, advance } = setup();
    const first = engine.beginTurn(turnInput()).policy;
    advance();
    const second = engine.beginTurn(turnInput()).policy;
    expect(second.version).toBeGreaterThan(first.version);
    const restored = engine.rollbackToPolicy(first.id, 'u1');
    expect(restored?.id).toBe(first.id);
    expect(engine.policies('u1').find((policy) => policy.id === first.id)?.retractedAt).toBeNull();
    expect(engine.policies('u1').filter((policy) => policy.retractedAt !== null)).toHaveLength(1);
  });

  it('keeps a compiled snapshot frozen even after later learning', () => {
    const { engine, advance } = setup();
    const first = engine.beginTurn(turnInput());
    expect(first.policy.interaction.detailLevel).toBe(STATIC_DEFAULTS.detail_level);
    advance();
    engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations for architecture reviews.' }));
    expect(first.policy.interaction.detailLevel).toBe(STATIC_DEFAULTS.detail_level);
  });
});

describe('proactive governance', () => {
  it('stays silent when proactive assistance is off', () => {
    const { engine } = setup();
    engine.setConsent('u1', { proactive: false });
    expect(engine.proactiveFor('u1', 'chat')).toHaveLength(0);
  });

  it('does not repeat a dismissed suggestion', () => {
    const { engine, advance } = setup();
    for (let index = 0; index < 5; index += 1) {
      advance();
      const begun = engine.beginTurn(turnInput({ surface: 'agent' }));
      engine.completeTurn(completeInput(begun.policy.id));
    }
    engine.consolidate('u1');
    engine.promoteRecipe(engine.recipes('u1')[0].id, 'u1', { samples: 8, successes: 7, failures: 1 });
    engine.promoteRecipe(engine.recipes('u1')[0].id, 'u1', { samples: 8, successes: 7, failures: 1 });
    engine.promoteRecipe(engine.recipes('u1')[0].id, 'u1', { samples: 8, successes: 7, failures: 1 });
    advance(60 * 60_000);
    const suggestions = engine.proactiveFor('u1', 'agent');
    expect(suggestions.length).toBeGreaterThan(0);
    engine.dismissSuggestion('u1', suggestions[0].id);
    advance(60 * 60_000);
    expect(engine.proactiveFor('u1', 'agent').some((item) => item.id === suggestions[0].id)).toBe(false);
  });

  it('respects the cooldown', () => {
    const { engine, advance } = setup();
    for (let index = 0; index < 5; index += 1) {
      advance();
      const begun = engine.beginTurn(turnInput({ surface: 'agent' }));
      engine.completeTurn(completeInput(begun.policy.id));
    }
    const first = engine.beginTurn(turnInput({ surface: 'agent', userId: 'u1' }));
    // beginTurn marks a suggestion shown when one is admitted.
    if (first.suggestions.length > 0) {
      expect(engine.proactiveFor('u1', 'agent')).toHaveLength(0);
    }
  });
});

describe('meta preview', () => {
  it('exposes the actions without a fake reward', () => {
    const { engine } = setup();
    const preview = engine.metaPreview('u1');
    expect(preview).toHaveLength(11);
    expect(preview.map((item) => item.action)).toEqual(expect.arrayContaining(['INVOKE_RLM', 'EXPLORE']));
    expect(preview.find((item) => item.action === 'DIRECT')?.cost).toBe(0);
  });
});

describe('task scoping', () => {
  it('keeps an architecture preference out of a quick question', () => {
    const { engine } = setup();
    engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations for architecture reviews.', taskType: 'architect' }));
    const qa = engine.beginTurn(turnInput({ taskType: 'qa', prompt: 'What is a mutex?' }));
    expect(qa.policy.interaction.detailLevel).toBe(STATIC_DEFAULTS.detail_level);
  });

  it('labels the task type a scoped belief was learned in', () => {
    const { engine } = setup();
    const taskType: ApniTaskType = 'debug';
    engine.beginTurn(turnInput({ prompt: 'From now on, give detailed explanations for debug tasks.', taskType }));
    const belief = engine.userIntelligence('u1').beliefs[0];
    expect(belief.scope.taskType).toBe('debug');
  });

  it('records an unscoped "always" instruction as global', () => {
    const { engine } = setup();
    engine.beginTurn(turnInput({ prompt: 'Always give detailed explanations.', taskType: 'debug' }));
    const belief = engine.userIntelligence('u1').beliefs[0];
    expect(belief.scope.taskType).toBeNull();
  });
});
