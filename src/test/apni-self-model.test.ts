import { describe, expect, it } from 'vitest';
import {
  estimateCompetence,
  newCompetenceRecord,
  rankComponents,
  recordCompetenceOutcome,
  summariseComponent,
  verificationReliability,
} from '../apni/self-model';
import { DEFAULT_LEARNING_POLICY, type CompetenceConditions, type CompetenceRecord } from '../apni/types';

const t0 = Date.UTC(2026, 4, 1);
const conditions: CompetenceConditions = { taskType: 'implement', projectId: 'p1', environment: 'agent', modelId: 'm1' };

function observation(correctness: boolean | null = null) {
  return {
    at: t0,
    completed: true,
    verified: true,
    verificationMethod: 'tests',
    costUsd: 0.01,
    latencyMs: 5_000,
    evidenceId: 'ev1',
    correctness,
  };
}

function seed(successes: number, failures: number, cellConditions = conditions): CompetenceRecord {
  let record: CompetenceRecord | null = null;
  for (let index = 0; index < successes; index += 1) {
    record = recordCompetenceOutcome(record, 'u1', 'model', 'm1', 'v1', cellConditions, observation());
  }
  for (let index = 0; index < failures; index += 1) {
    record = recordCompetenceOutcome(record, 'u1', 'model', 'm1', 'v1', cellConditions, {
      ...observation(),
      completed: false,
      verified: false,
      correctness: false,
    });
  }
  return record ?? newCompetenceRecord('u1', 'model', 'm1', 'v1', cellConditions, observation());
}

describe('competence estimation', () => {
  it('keeps a five-run component visibly unknown', () => {
    const record = seed(5, 0);
    const estimate = estimateCompetence(record, { activationSamples: DEFAULT_LEARNING_POLICY.activationSamples });
    expect(estimate.samples).toBe(5);
    expect(estimate.band).not.toBe('established');
    expect(estimate.upper).toBeGreaterThanOrEqual(estimate.shrunken);
    expect(estimate.shrunken).toBeLessThan(1);
    expect(estimate.note).toContain('5/5');
  });

  it('marks a large consistent sample established', () => {
    const record = seed(120, 4);
    const estimate = estimateCompetence(record, { activationSamples: 3, prior: 0.5 });
    expect(estimate.band).toBe('established');
    expect(estimate.lower).toBeGreaterThan(0.8);
  });

  it('shrinks a small cell toward the component prior', () => {
    const record = seed(2, 0);
    const low = estimateCompetence(record, { activationSamples: 3, prior: 0.3 });
    const high = estimateCompetence(record, { activationSamples: 3, prior: 0.8 });
    expect(low.shrunken).toBeLessThan(high.shrunken);
    expect(low.lower).toBeLessThan(0.6);
  });

  it('records failures and reports a lower bound', () => {
    const record = seed(3, 5);
    const estimate = estimateCompetence(record, { activationSamples: 3 });
    expect(estimate.point).toBeCloseTo(3 / 8, 3);
    expect(estimate.lower).toBeLessThan(estimate.point);
  });

  it('does not fabricate cost for an unobserved cell', () => {
    const estimate = rankComponents([], { kind: 'model', taskType: 'implement', projectId: 'p1' }, ['m_new'], { activationSamples: 3 })[0];
    expect(estimate.estimate.costUsdPerRun).toBeNull();
    expect(estimate.estimate.samples).toBe(0);
    expect(estimate.estimate.band).toBe('unknown');
  });
});

describe('conditional competence', () => {
  it('separates task categories instead of producing one global score', () => {
    const implementation = seed(20, 1, { ...conditions, taskType: 'implement' });
    const research = seed(2, 9, { ...conditions, taskType: 'research' });
    const records = [implementation, research];
    const summary = summariseComponent(records, 'model', 'm1');
    expect(summary.tasks).toContain('implement');
    expect(summary.tasks).toContain('research');
    expect(summary.strongestTask).toBe('implement');
    expect(summary.note).toContain('Conditional');
  });

  it('ranks the model with the stronger lower bound for this task only', () => {
    const strong = seed(40, 2, { ...conditions, modelId: 'm1' });
    const weak = seed(10, 10, { ...conditions, modelId: 'm2' });
    const ranked = rankComponents(
      [{ ...strong, componentId: 'm1' }, { ...weak, componentId: 'm2' }],
      { kind: 'model', taskType: 'implement', projectId: 'p1' },
      ['m1', 'm2'],
      { activationSamples: 3 },
    );
    expect(ranked[0].componentId).toBe('m1');
    expect(ranked[1].estimate.lower).toBeLessThan(ranked[0].estimate.lower);
  });

  it('returns a reason that names the sample size', () => {
    const record = seed(8, 1);
    const ranked = rankComponents([record], { kind: 'model', taskType: 'implement', projectId: 'p1' }, ['m1'], { activationSamples: 3 });
    expect(ranked[0].reason).toContain('9 observations');
  });
});

describe('verification reliability', () => {
  it('is unknown when verification never ran', () => {
    const reliability = verificationReliability({ checked: 0, falseAcceptances: 0, falseRejections: 0 });
    expect(reliability.band).toBe('unknown');
    expect(reliability.falseAcceptanceRate).toBeNull();
  });

  it('flags a verifier with false acceptances', () => {
    const reliability = verificationReliability({ checked: 20, falseAcceptances: 6, falseRejections: 1 });
    expect(reliability.band).toBe('low');
    expect(reliability.falseAcceptanceRate).toBeCloseTo(0.3, 2);
  });
});
