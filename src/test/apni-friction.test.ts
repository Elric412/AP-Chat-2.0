import { describe, expect, it } from 'vitest';
import { ApniEngine } from '../apni/engine';
import { MemoryApniStore } from '../apni/store';

function turn(
  engine: ApniEngine,
  input: {
    readonly surface: 'chat' | 'agent';
    readonly tools: readonly string[];
    readonly verified: boolean;
    readonly conversationId: string;
  },
) {
  const begun = engine.beginTurn({
    userId: 'friction-user',
    tenantId: 'friction-tenant',
    conversationId: input.conversationId,
    projectId: null,
    missionId: null,
    surface: input.surface,
    stage: 'direct',
    taskType: 'qa',
    complexity: 'low',
    prompt: 'What is a mutex?',
    modelId: 'model-a',
    providerId: 'provider-a',
    profileId: 'general',
    availableTools: [],
    candidateModelIds: ['model-a'],
    baseMemoryBudgetChars: 2_000,
    authorizationCeiling: 'read_only',
    memoryConsent: true,
  });
  return engine.completeTurn({
    policyId: begun.policy.id,
    conversationId: input.conversationId,
    projectId: null,
    missionId: null,
    taskType: 'qa',
    complexity: 'low',
    promptDigest: `digest-${input.conversationId}`,
    components: {
      modelId: 'model-a',
      providerId: 'provider-a',
      profileId: 'general',
      skills: [],
      tools: [...input.tools],
      strategy: input.surface === 'agent' ? 'agent_loop' : 'chat_loop',
      recipeId: null,
    },
    outcome: {
      completed: true,
      verified: input.verified,
      verificationMethod: input.verified ? 'tests' : 'none',
      failureKinds: [],
      userCorrected: false,
      userAccepted: null,
      tokens: 100,
      latencyMs: 1_000,
      costUsd: 0,
    },
    startedAt: Date.now() - 1_000,
  });
}

describe('friction radar', () => {
  it('does not call an unverified chat answer a verification weakness', () => {
    const engine = new ApniEngine({ store: new MemoryApniStore() });
    const result = turn(engine, { surface: 'chat', tools: [], verified: false, conversationId: 'c1' });
    expect(result.friction).toEqual([]);
  });

  it('does report an unverified agent run that used tools', () => {
    const engine = new ApniEngine({ store: new MemoryApniStore() });
    const result = turn(engine, { surface: 'agent', tools: ['read_file'], verified: false, conversationId: 'c2' });
    expect(result.friction.map((event) => event.kind)).toEqual(['verification_weakness']);
  });
});
