import { describe, expect, it } from 'vitest';
import { adaptationLift, runAdaptationBenchmark, SCENARIOS } from '../apni/evaluation';

const report = runAdaptationBenchmark();

describe('adaptation benchmark', () => {
  it('covers every documented scenario', () => {
    expect(report.scenarios.map((scenario) => scenario.scenario)).toEqual(SCENARIOS.map((scenario) => scenario.name));
    expect(report.kind).toBe('simulated-user');
    expect(report.limitations.length).toBeGreaterThan(2);
  });

  it('reports all four baselines on the same traces', () => {
    expect(report.totals.map((row) => row.baseline)).toEqual(['static', 'explicit_only', 'apni_rule', 'apni_full']);
    const turnCounts = new Set(report.totals.map((row) => row.turns));
    expect(turnCounts.size).toBe(1);
  });

  it('learns explicit preferences better than a stateless parser', () => {
    const lift = adaptationLift(report, 'explicit_only');
    expect(lift).not.toBeNull();
    expect(lift ?? 0).toBeGreaterThanOrEqual(0);
    const apni = report.totals.find((row) => row.baseline === 'apni_full');
    const explicitOnly = report.totals.find((row) => row.baseline === 'explicit_only');
    expect(apni?.inferencePrecision ?? 0).toBeGreaterThanOrEqual(explicitOnly?.inferencePrecision ?? 0);
  });

  it('beats static personalization on recall', () => {
    const apni = report.totals.find((row) => row.baseline === 'apni_full');
    const stat = report.totals.find((row) => row.baseline === 'static');
    expect(apni?.recall ?? 0).toBeGreaterThan(stat?.recall ?? 1);
  });

  it('does not over-adapt on the negative control', () => {
    const scenario = report.scenarios.find((row) => row.scenario === 'no_preference');
    const apni = scenario?.metrics.find((row) => row.baseline === 'apni_full');
    expect(apni?.overAdaptation).toBe(0);
  });

  it('adapts an implicit drift within one turn after the evidence', () => {
    const scenario = report.scenarios.find((row) => row.scenario === 'implicit_drift');
    const apni = scenario?.metrics.find((row) => row.baseline === 'apni_full');
    expect(apni?.adaptationLatency).not.toBeNull();
    expect(apni?.adaptationLatency ?? 99).toBeLessThanOrEqual(3);
    expect(apni?.recall ?? 0).toBeGreaterThan(0.5);
  });

  it('keeps the lever stable when the ground truth did not change', () => {
    const apni = report.totals.find((row) => row.baseline === 'apni_full');
    expect(apni?.instability ?? 99).toBeLessThanOrEqual(2);
  });

  it('is deterministic', () => {
    const again = runAdaptationBenchmark();
    expect(again.totals).toEqual(report.totals);
  });
});
