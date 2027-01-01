import { describe, expect, it } from 'vitest';
import {
  activateRelationships,
  factorizedScore,
  inhibitRelationship,
  newRelationship,
  node,
  observeRelationship,
  relationshipKey,
} from '../apni/relationships';
import { GLOBAL_SCOPE, type SynapticRelationship, type TurnContext } from '../apni/types';

const t0 = Date.UTC(2026, 3, 1);

function relationship(type: 'EFFECTIVE_FOR' | 'CORRELATED_WITH' = 'EFFECTIVE_FOR', causal: 'association' | 'controlled' | 'verified' = 'association'): SynapticRelationship {
  return newRelationship({
    ownerId: 'u1',
    type,
    from: node('strategy', 'plan_and_execute'),
    to: node('task', 'implement'),
    scope: { taskType: 'implement', projectId: null, interactionMode: 'agent', executionStage: null },
    at: t0,
    evidenceId: 'ev0',
    causal,
  });
}

function context(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    userId: 'u1',
    tenantId: 'tenant',
    conversationId: 'c1',
    projectId: null,
    missionId: null,
    surface: 'agent',
    stage: 'build',
    taskType: 'implement',
    complexity: 'medium',
    prompt: '',
    modelId: 'm1',
    providerId: 'prov1',
    profileId: 'build',
    at: t0,
    ...overrides,
  };
}

describe('relationship records', () => {
  it('keys a relationship by type, endpoints and scope', () => {
    const a = relationship();
    const b = relationship();
    expect(a.id).toBe(b.id);
    expect(relationshipKey('u1', 'EFFECTIVE_FOR', a.from, a.to, a.scope)).toBe(a.id);
  });

  it('caps confidence for associational evidence', () => {
    let rel = relationship('EFFECTIVE_FOR', 'association');
    for (let index = 0; index < 20; index += 1) {
      rel = observeRelationship(rel, { at: t0 + index, success: true, weight: 1, evidenceId: `e${index}`, causal: 'association', reason: 'co-occurred', activationSamples: 4 });
    }
    expect(rel.causal).toBe('association');
    expect(rel.confidence).toBeLessThanOrEqual(0.5);
    expect(rel.successes).toBe(20);
  });

  it('lets controlled evidence raise confidence and grade', () => {
    let rel = relationship('EFFECTIVE_FOR', 'controlled');
    for (let index = 0; index < 12; index += 1) {
      rel = observeRelationship(rel, { at: t0 + index, success: true, weight: 1, evidenceId: `e${index}`, causal: 'controlled', reason: 'paired comparison', activationSamples: 4 });
    }
    expect(rel.causal).toBe('controlled');
    expect(rel.confidence).toBeGreaterThan(0.5);
    expect(rel.status).toBe('active');
  });

  it('marks a split record as disputed instead of averaging it away', () => {
    let rel = relationship();
    for (let index = 0; index < 6; index += 1) {
      rel = observeRelationship(rel, { at: t0 + index, success: index % 2 === 0, weight: 1, evidenceId: `e${index}`, causal: 'association', reason: 'alternating', activationSamples: 4 });
    }
    expect(rel.status).toBe('disputed');
  });

  it('moves at different rates by relation type (metaplasticity)', () => {
    const preference = newRelationship({ ownerId: 'u1', type: 'PREFERS_IN_CONTEXT', from: node('user', 'u1'), to: node('preference', 'concise'), scope: GLOBAL_SCOPE, at: t0, evidenceId: 'e0', causal: 'association' });
    const convention = newRelationship({ ownerId: 'u1', type: 'REQUIRES', from: node('project', 'p1'), to: node('strategy', 'plan'), scope: GLOBAL_SCOPE, at: t0, evidenceId: 'e0', causal: 'association' });
    const movedPreference = observeRelationship(preference, { at: t0 + 1, success: true, weight: 1, evidenceId: 'e1', causal: 'association', reason: 'x', activationSamples: 1 });
    const movedConvention = observeRelationship(convention, { at: t0 + 1, success: true, weight: 1, evidenceId: 'e1', causal: 'association', reason: 'x', activationSamples: 1 });
    expect(movedPreference.strength - preference.strength).toBeGreaterThan(movedConvention.strength - convention.strength);
  });

  it('inhibits without deleting the history', () => {
    const rel = relationship();
    const inhibited = inhibitRelationship(rel, t0 + 5, 'did not generalise', 'ev9');
    expect(inhibited.status).toBe('disputed');
    expect(inhibited.history.at(-1)?.reason).toContain('inhibited');
    const retracted = inhibitRelationship(rel, t0 + 6, 'user rejected', 'ev10', true);
    expect(retracted.status).toBe('retracted');
  });
});

describe('relationship activation', () => {
  function active(): SynapticRelationship {
    let rel = relationship('EFFECTIVE_FOR', 'controlled');
    for (let index = 0; index < 8; index += 1) {
      rel = observeRelationship(rel, { at: t0 + index, success: true, weight: 1, evidenceId: `e${index}`, causal: 'controlled', reason: 'paired', activationSamples: 4 });
    }
    return rel;
  }

  it('activates a relevant, confident, in-scope relationship', () => {
    const activeRelationships = activateRelationships([active()], context());
    expect(activeRelationships).toHaveLength(1);
    expect(activeRelationships[0].relevance).toBeGreaterThan(0.3);
  });

  it('does not activate a relationship for another user', () => {
    expect(activateRelationships([active()], context({ userId: 'u2' }))).toHaveLength(0);
  });

  it('does not activate an unrelated task', () => {
    expect(activateRelationships([active()], context({ taskType: 'research' }))).toHaveLength(0);
  });

  it('does not activate a retracted relationship', () => {
    const rel = { ...active(), status: 'retracted' as const };
    expect(activateRelationships([rel], context())).toHaveLength(0);
  });

  it('cuts the list at a small limit rather than injecting the graph', () => {
    const many = Array.from({ length: 20 }, (_, index) => {
      let rel = relationship('EFFECTIVE_FOR', 'controlled');
      rel = { ...rel, id: `${rel.id}_${index}`, from: node('strategy', `strategy-${index}`) };
      for (let step = 0; step < 8; step += 1) {
        rel = observeRelationship(rel, { at: t0 + step, success: true, weight: 1, evidenceId: `e${index}-${step}`, causal: 'controlled', reason: 'x', activationSamples: 4 });
      }
      return rel;
    });
    expect(activateRelationships(many, context(), { limit: 5 })).toHaveLength(5);
  });
});

describe('factorized score', () => {
  it('stays low when there is no evidence', () => {
    const score = factorizedScore([], 'implement', 'p1');
    expect(score.total).toBe(0);
    expect(score.note).toContain('Few observations');
  });

  it('caps the interaction term', () => {
    let complement = newRelationship({ ownerId: 'u1', type: 'COMPLEMENTS', from: node('skill', 's1'), to: node('task', 'implement'), scope: GLOBAL_SCOPE, at: t0, evidenceId: 'e0', causal: 'controlled' });
    for (let index = 0; index < 10; index += 1) {
      complement = observeRelationship(complement, { at: t0 + index, success: true, weight: 1, evidenceId: `e${index}`, causal: 'controlled', reason: 'paired', activationSamples: 2 });
    }
    const score = factorizedScore([complement], 'implement', null);
    expect(score.interaction).toBeLessThanOrEqual(0.25);
  });
});
