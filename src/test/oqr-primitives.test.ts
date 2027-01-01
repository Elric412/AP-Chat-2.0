// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { MemoryQueryCache } from '../swarm/oqr/query-cache';
import { BeliefState } from '../swarm/oqr/belief-state';
import { PartitionOptimizer } from '../swarm/oqr/partition-optimizer';
import { ConflictRadar } from '../swarm/oqr/conflict-radar';
import { VOIScheduler } from '../swarm/oqr/voi-scheduler';
import type { ExplorationResult, Oracle, OQRAction } from '../types/swarm/oqr';

function oracle(id: string, weight = 1): Oracle {
  return {
    id,
    kind: 'criterion',
    description: id,
    weight,
    required: true,
    deterministic: false,
    runnable: false,
    expectedBaseline: 'unknown',
    status: 'unrun',
    evidence: [],
    linkedTaskIds: [],
  };
}

describe('MemoryQueryCache', () => {
  it('single-flights concurrent identical computations', async () => {
    const cache = new MemoryQueryCache();
    const compute = vi.fn(async () => 'shared answer');

    const [a, b] = await Promise.all([
      cache.getOrCompute('same-key', ['src/a.ts'], compute),
      cache.getOrCompute('same-key', ['src/a.ts'], compute),
    ]);

    expect(compute).toHaveBeenCalledTimes(1);
    expect(a.value).toBe('shared answer');
    expect(b.value).toBe('shared answer');
    expect([a.cacheHit, b.cacheHit].filter(Boolean)).toHaveLength(1);
    expect(cache.stats().singleFlightJoins).toBe(1);
  });

  it('invalidates only entries that depend on the changed resource', async () => {
    const cache = new MemoryQueryCache();
    await cache.getOrCompute('a', ['src/a.ts'], async () => 'A');
    await cache.getOrCompute('b', ['src/b.ts'], async () => 'B');

    expect(cache.invalidateDependency('src/a.ts')).toBe(1);
    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')?.value).toBe('B');
  });
});

describe('BeliefState', () => {
  it('updates oracle belief and exposes deterministic residual risk', () => {
    const beliefs = new BeliefState([oracle('security', 0.7), oracle('docs', 0.3)]);
    expect(beliefs.residualRisk()).toBeCloseTo(0.5, 6);

    beliefs.recordOracleResult('security', 'passed', true);
    expect(beliefs.get('security')?.probabilityPass).toBe(0.98);
    expect(beliefs.residualRisk()).toBeLessThan(0.2);
  });

  it('marks a deterministic required failure as mandatory', () => {
    const beliefs = new BeliefState([oracle('must-pass')]);
    beliefs.recordOracleResult('must-pass', 'failed', true);
    expect(beliefs.hasMandatoryFailure()).toBe(true);
  });
});

describe('PartitionOptimizer', () => {
  const optimizer = new PartitionOptimizer({ maxBranches: 3, minWorkScorePerBranch: 2 });

  it('keeps tangled work at width 1', () => {
    const exploration: ExplorationResult = {
      summary: 'tangled',
      regions: [
        { id: 'a', title: 'A', objective: 'A', workScore: 4 },
        { id: 'b', title: 'B', objective: 'B', workScore: 4 },
      ],
      boundaries: [{ fromRegionId: 'a', toRegionId: 'b', description: 'shared mutable state', contractable: false }],
      unresolvedQuestions: [],
    };

    expect(optimizer.decide(exploration).kind).toBe('single');
  });

  it('forks substantial regions only across contractable boundaries', () => {
    const exploration: ExplorationResult = {
      summary: 'separable',
      regions: [
        { id: 'api', title: 'API', objective: 'provider', workScore: 5 },
        { id: 'web', title: 'Web', objective: 'consumer', workScore: 3 },
      ],
      boundaries: [{ fromRegionId: 'api', toRegionId: 'web', description: 'HTTP JSON contract', contractable: true }],
      unresolvedQuestions: [],
    };

    const decision = optimizer.decide(exploration);
    expect(decision.kind).toBe('fork');
    if (decision.kind === 'fork') expect(decision.regions).toHaveLength(2);
  });
});

describe('ConflictRadar', () => {
  it('keeps leases sticky after an overlap is observed', () => {
    const radar = new ConflictRadar();
    const resource = { kind: 'file' as const, key: 'src/config.ts' };

    expect(radar.observe('branch-a', resource, 4)).toBeNull();
    const conflict = radar.observe('branch-b', resource, 9);

    expect(conflict?.leaseHolder).toBe('branch-a');
    expect(radar.observe('branch-b', resource, 20)?.leaseHolder).toBe('branch-a');
  });
});

describe('VOIScheduler', () => {
  it('chooses mandatory admissible work before higher-scoring optional work', () => {
    const scheduler = new VOIScheduler();
    const actions: OQRAction[] = [
      { id: 'optional', kind: 'task', expectedRiskReduction: 0.8, expectedCost: 0.1, admissible: true, mandatory: false },
      { id: 'required', kind: 'oracle', expectedRiskReduction: 0.2, expectedCost: 1, admissible: true, mandatory: true },
    ];

    expect(scheduler.choose(actions)?.id).toBe('required');
  });
});
