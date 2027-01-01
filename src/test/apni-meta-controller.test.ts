import { describe, expect, it } from 'vitest';
import {
  banditState,
  evaluateMetaPolicies,
  selectMetaAction,
  selectMetaActionLearned,
  updateBandit,
  type MetaContext,
  type MetaTrial,
} from '../apni/meta-controller';
import { DEFAULT_LEARNING_POLICY } from '../apni/types';

function context(overrides: Partial<MetaContext> = {}): MetaContext {
  return {
    ownerId: 'u1',
    mode: 'adaptive',
    preferenceUncertainty: 0.2,
    evidenceCount: 5,
    decisionSensitivity: 0.5,
    risk: 0.2,
    episodesSinceConsolidation: 1,
    pendingProposals: 0,
    prefersClarification: false,
    budgetRemaining: 1,
    memoryConsent: true,
    proactiveConsent: true,
    blocked: {},
    ...overrides,
  };
}

describe('deterministic meta-controller', () => {
  it('proceeds directly when the context is settled', () => {
    expect(selectMetaAction(context()).action).toBe('DIRECT');
  });

  it('adapts when a validated policy exists and the context is settled', () => {
    expect(selectMetaAction(context({ validatedPolicies: 1 })).action).toBe('ADAPT');
  });

  it('clarifies when ambiguity is consequential', () => {
    const decision = selectMetaAction(context({ preferenceUncertainty: 0.85, decisionSensitivity: 0.9, risk: 0.6 }));
    expect(decision.action).toBe('CLARIFY');
    expect(decision.reason).toContain('uncertainty');
  });

  it('retrieves when there is little evidence', () => {
    const decision = selectMetaAction(context({ preferenceUncertainty: 0.6, evidenceCount: 0, decisionSensitivity: 0.4, risk: 0.2 }));
    expect(decision.action).toBe('RETRIEVE');
  });

  it('consolidates a full window', () => {
    expect(selectMetaAction(context({ episodesSinceConsolidation: 7 })).action).toBe('CONSOLIDATE');
  });

  it('evaluates a pending proposal', () => {
    expect(selectMetaAction(context({ pendingProposals: 2 })).action).toBe('EVALUATE');
  });

  it('never retrieves without memory consent', () => {
    const decision = selectMetaAction(context({ memoryConsent: false, evidenceCount: 0, preferenceUncertainty: 0.8 }));
    const retrieve = decision.candidates.find((candidate) => candidate.action === 'RETRIEVE');
    expect(retrieve?.feasible).toBe(false);
    expect(retrieve?.blockedBy).toContain('consent');
    expect(decision.action).not.toBe('RETRIEVE');
  });

  it('never adapts in shadow or advisory mode', () => {
    for (const mode of ['shadow', 'advisory'] as const) {
      const decision = selectMetaAction(context({ mode, preferenceUncertainty: 0.1, validatedPolicies: 2 }));
      expect(decision.action).not.toBe('ADAPT');
      expect(decision.candidates.find((candidate) => candidate.action === 'ADAPT')?.feasible).toBe(false);
    }
  });

  it('does nothing when APNI is off', () => {
    expect(selectMetaAction(context({ mode: 'off' })).action).toBe('DIRECT');
  });

  it('defers when evidence is thin and the decision is risky', () => {
    const decision = selectMetaAction(context({ preferenceUncertainty: 0.9, risk: 0.5, decisionSensitivity: 0.3, evidenceCount: 3 }));
    expect(['DEFER', 'CLARIFY']).toContain(decision.action);
  });
});

describe('learned controller', () => {
  it('never selects a blocked action', () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const decision = selectMetaActionLearned({
        context: context({ risk: 0.1, memoryConsent: false, preferenceUncertainty: 0.3 }),
        bandit: [banditState('u1', 'RETRIEVE', 0)],
        policy: { ...DEFAULT_LEARNING_POLICY, explorationRate: 1 },
        seed,
      });
      expect(decision.action).not.toBe('RETRIEVE');
    }
  });

  it('limits exploration to the declared low-risk actions', () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const decision = selectMetaActionLearned({
        context: context({ risk: 0.1, preferenceUncertainty: 0.3 }),
        bandit: [],
        policy: { ...DEFAULT_LEARNING_POLICY, explorationRate: 1 },
        seed,
        explorable: ['PROPOSE'],
      });
      expect(['DIRECT', 'PROPOSE', 'RETRIEVE', 'ADAPT', 'CONSOLIDATE', 'EVALUATE', 'CLARIFY', 'DEFER', 'REFLECT']).toContain(decision.action);
      if (decision.exploration) expect(decision.action).toBe('PROPOSE');
    }
  });

  it('keeps the deterministic action when exploration is off', () => {
    const decision = selectMetaActionLearned({
      context: context(),
      bandit: [],
      policy: { ...DEFAULT_LEARNING_POLICY, explorationRate: 0 },
      seed: 7,
    });
    expect(decision.action).toBe(selectMetaAction(context()).action);
    expect(decision.exploration).toBe(false);
  });

  it('updates a beta posterior from a reward', () => {
    const state = updateBandit(banditState('u1', 'RETRIEVE', 0), 1, 10);
    expect(state.alpha).toBeGreaterThan(1);
    expect(state.trials).toBe(1);
  });
});

describe('controller evaluation', () => {
  function trials(): MetaTrial[] {
    return Array.from({ length: 20 }, (_, index) => {
      const lowEvidence = index % 2 === 0;
      return {
        context: context({
          preferenceUncertainty: lowEvidence ? 0.75 : 0.2,
          evidenceCount: lowEvidence ? 0 : 8,
          risk: 0.2,
          episodesSinceConsolidation: 0,
        }),
        utility: {
          DIRECT: lowEvidence ? 0.2 : 0.9,
          RETRIEVE: lowEvidence ? 0.8 : 0.3,
          REFLECT: 0.3,
          CONSOLIDATE: 0.1,
        },
        seed: index,
      };
    });
  }

  it('reports every baseline on the same trials', () => {
    const report = evaluateMetaPolicies(trials(), DEFAULT_LEARNING_POLICY);
    expect(report.map((row) => row.policy)).toEqual(['direct', 'always_retrieve', 'always_reflect', 'always_consolidate', 'deterministic', 'thompson']);
    expect(report.every((row) => row.trials === 20)).toBe(true);
  });

  it('beats always-consolidate on a trial set where consolidation is useless', () => {
    const report = evaluateMetaPolicies(trials(), DEFAULT_LEARNING_POLICY);
    const deterministic = report.find((row) => row.policy === 'deterministic');
    const consolidate = report.find((row) => row.policy === 'always_consolidate');
    expect(deterministic?.meanUtility).toBeGreaterThan(consolidate?.meanUtility ?? 0);
  });
});
