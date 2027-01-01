// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  benchmarkContextSelection,
  benchmarkContinualLearning,
  benchmarkRsi,
} from '../intelligence/benchmarks';

describe('intelligence benchmarks', () => {
  it('selective context inspection beats truncation under the same budget', async () => {
    const result = await benchmarkContextSelection();
    expect(result.metrics.questions).toBeGreaterThanOrEqual(4);
    expect(result.metrics.recursiveAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(result.metrics.accuracyLift).toBeGreaterThanOrEqual(0.3);
    expect(result.metrics.citationAccuracy).toBeGreaterThanOrEqual(0.9);
    // Selection must be a fraction of the corpus, not the corpus itself.
    expect(result.metrics.contextRatio).toBeLessThan(1);
  });

  it('measures learning guarantees rather than volume of stored data', async () => {
    const result = await benchmarkContinualLearning();
    expect(result.metrics.preferenceRetention).toBe(1);
    expect(result.metrics.contradictionResolved).toBe(1);
    expect(result.metrics.lessonAdoptedAndRecalled).toBe(1);
    expect(result.metrics.crossUserLeaks).toBe(0);
    expect(result.metrics.duplicatesCollapsed).toBe(1);
    expect(result.metrics.deletionEffective).toBe(1);
  });

  it('finds injected weaknesses, stays quiet on noise and rolls back regressions', async () => {
    const result = await benchmarkRsi();
    expect(result.metrics.diagnosisRecall).toBeGreaterThanOrEqual(0.5);
    expect(result.metrics.proposalPrecision).toBeGreaterThanOrEqual(0.5);
    expect(result.metrics.falsePositivesOnNoise).toBe(0);
    expect(result.metrics.rollbackRate).toBe(1);
  });
});
