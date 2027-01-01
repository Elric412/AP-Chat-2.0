// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { evaluateCandidate } from '../intelligence/rsi/evaluator';
import { experimentFrom, verdictFromExperiment } from '../intelligence/rsi/experiment';
import type {
  EvaluationResult,
  ExperimentRecord,
  HarnessKnob,
  ImprovementCandidate,
  RunPolicyContext,
  RunExperience,
} from '../intelligence/types';

function run(overrides: Partial<RunExperience>): RunExperience {
  const finishedAt = overrides.finishedAt ?? 5_000_000;
  return {
    id: 'run',
    scope: 'local',
    surface: 'browser',
    createdAt: finishedAt - 1_000,
    finishedAt,
    goalKey: 'shape a report',
    goalSummary: 'Shape a report',
    category: 'coding',
    provider: 'openai',
    model: 'test',
    outcome: 'completed',
    verificationPassed: true,
    iterations: 3,
    replans: 0,
    toolCalls: 2,
    failures: 0,
    tools: [],
    sequence: [],
    failureSignature: null,
    feedback: 'none',
    constraints: [],
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    usage: { inputTokens: 1_000, outputTokens: 300, totalTokens: 1_300 },
    durationMs: 4_000,
    sensitivity: 'normal',
    ...overrides,
  };
}

const applied: RunPolicyContext = {
  version: 'v1',
  active: ['prompt.context' as HarnessKnob],
  applied: ['prompt.context' as HarnessKnob],
  canary: 'prompt.context' as HarnessKnob,
};
const untouched: RunPolicyContext = { version: 'v1', active: [], applied: [], canary: null };

const candidate: ImprovementCandidate = {
  id: 'candidate-context',
  scope: 'local',
  createdAt: 4_000_000,
  updatedAt: 4_000_000,
  problem: 'context is padded',
  hypothesis: 'tightening context keeps quality',
  knob: 'prompt.context',
  patch: { knob: 'prompt.context', value: 'tight' },
  expectedBenefit: 'fewer tokens',
  risks: [],
  evaluation: 'matched arms',
  rollback: { knob: 'prompt.context', value: 'loose' },
  risk: 'low',
  status: 'testing',
  baseline: null,
  result: null,
  approvedBy: null,
  promotedAt: null,
  rolledBackAt: null,
  version: 1,
  weaknessId: null,
};

describe('token-cost evidence in persisted experiments (DATA-1)', () => {
  it('evaluates the measured token ratio instead of assuming parity', () => {
    // Same success rate in both arms, so only the cost signal can decide —
    // and the candidate spends 50% more tokens than the control.
    const validation: RunExperience[] = [
      ...[0, 1, 2].map((index) => run({
        id: `treated-${index}`,
        createdAt: 5_000_000 + index * 100,
        finishedAt: 5_000_000 + index * 100,
        policy: applied,
        usage: { inputTokens: 1_500, outputTokens: 450, totalTokens: 1_950 },
      })),
      ...[0, 1, 2].map((index) => run({
        id: `control-${index}`,
        createdAt: 5_000_100 + index * 100,
        finishedAt: 5_000_100 + index * 100,
        policy: untouched,
        usage: { inputTokens: 1_000, outputTokens: 300, totalTokens: 1_300 },
      })),
    ];

    const evaluation = evaluateCandidate({ candidate, training: [], validation });
    expect(evaluation.tokenRatio).toBeCloseTo(1.5);
  });

  it('persists the measured ratio and re-derives a failed verdict from it', () => {
    const evaluation: EvaluationResult = {
      metric: 'clean completion rate',
      baseline: 0.5,
      candidate: 0.5,
      lift: 0,
      samples: 6,
      passed: false,
      regression: false,
      detail: 'no quality change',
      verdict: 'inconclusive',
      method: 'matched-arms',
      arms: { treated: 3, control: 3 },
      counts: { treatedSuccess: 2, treatedTotal: 3, controlSuccess: 2, controlTotal: 3 },
      matched: [{
        category: 'coding',
        treated: 3,
        control: 3,
        baseline: 0.667,
        candidate: 0.667,
        treatedSuccess: 2,
        controlSuccess: 2,
      }],
      interval: [-0.4, 0.4],
      tokenRatio: 1.5,
    };

    const record = experimentFrom({
      id: 'experiment-token',
      scope: 'local',
      candidateId: candidate.id,
      knob: candidate.knob,
      evaluation,
      startedAt: 4_000_000,
      evaluatedAt: 5_000_000,
      canaryShare: 0.5,
      baselinePolicyVersion: 'v1',
      datasetFingerprint: 'abc',
      observations: 1,
    });

    expect(record.tokenRatio).toBeCloseTo(1.5);
    expect(verdictFromExperiment(record)).toBe('failed');

    // An old record with no measured ratio keeps the neutral value, so
    // re-analysis does not invent a regression that was never observed.
    const legacy: ExperimentRecord = { ...record, tokenRatio: 1 };
    expect(verdictFromExperiment(legacy)).not.toBe('failed');
  });
});
