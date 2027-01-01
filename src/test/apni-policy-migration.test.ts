import { describe, expect, it } from 'vitest';
import { APNI_SCHEMA_VERSION, type BehaviourPolicySnapshot } from '../apni/types';
import { reviveState, MemoryApniStore } from '../apni/store';
import { ApniEngine } from '../apni/engine';

// Policy snapshots persisted before `experience.lessons` existed have the
// same schemaVersion. Loading one must not leave a required array missing.
function legacyPolicy(): Record<string, unknown> {
  return {
    id: 'legacy-policy',
    schemaVersion: 1,
    ownerId: 'user-1',
    tenantId: 'local',
    projectId: null,
    conversationId: null,
    missionId: null,
    surface: 'chat',
    taskType: 'general',
    mode: 'adaptive',
    version: 1,
    parentPolicyId: null,
    createdAt: 1,
    expiresAt: 2,
    sourceBeliefVersions: [],
    relationshipIds: [],
    evidenceIds: [],
    constraints: {
      authorizationCeiling: 'read_only',
      memoryConsent: false,
      explicitInstructionCount: 0,
      adaptiveLeversEnabled: true,
    },
    interaction: { directives: [], tone: 'neutral', verbosity: 'normal' },
    execution: { strategy: 'single', withheldTools: [], approvalRequired: [] },
    intelligence: { recommendedModelId: null, recommendedTools: [], recommendedSkills: [], rlm: { mode: 'off', strategy: 'none', reason: '' } },
    context: { retrievalDepth: 'normal', memoryBudgetChars: 100, compressHistory: false, sourcePriority: [], memoryUtility: null, note: '' },
    verification: { intensity: 'none', requireIndependentReview: false, confidenceThreshold: 0 },
    experience: {
      warnings: ['Earlier warning'],
      procedures: [],
      recommendedCapabilities: [],
      label: 'legacy',
    },
    ux: { suggestions: [], preferredPresentation: null, shortcuts: [] },
    decisions: [],
    fingerprint: 'legacy',
    retractedAt: null,
  };
}

describe('APNI policy snapshot migration', () => {
  it('backfills missing experience arrays when reviving a legacy policy', () => {
    const revived = reviveState({
      schemaVersion: APNI_SCHEMA_VERSION,
      records: { policies: { 'legacy-policy': legacyPolicy() } },
      journal: [],
    });
    expect(revived).not.toBeNull();
    const policy = revived!.records.policies['legacy-policy'] as BehaviourPolicySnapshot;
    expect(policy.experience.lessons).toEqual([]);
    expect(policy.experience.warnings).toEqual(['Earlier warning']);

    const engine = new ApniEngine({ store: new MemoryApniStore(revived!) });
    const directive = engine.directiveFor(policy);
    expect(directive).toContain('Earlier warning');
  });

  it('normalizes legacy policies already held in a restored store snapshot', () => {
    const snapshot = {
      schemaVersion: APNI_SCHEMA_VERSION,
      savedAt: 0,
      controls: { mode: 'adaptive', consent: { preferenceLearning: false, executionLearning: false, memoryLearning: false, proactiveAssistance: false }, disabledDimensions: [], dismissedSuggestionIds: [], lastProactiveAt: null, updatedAt: 0 },
      learningPolicy: { explorationRate: 0.1, runtimeConfidence: 0.5 },
      policyVersionCounter: 1,
      records: { policies: { 'legacy-policy': legacyPolicy() } },
      journal: [],
    } as unknown as Parameters<MemoryApniStore['restore']>[0];
    const store = new MemoryApniStore();
    store.restore(snapshot);
    const policy = store.get('policies', 'legacy-policy') as BehaviourPolicySnapshot;
    expect(policy.experience.lessons).toEqual([]);
  });
});
