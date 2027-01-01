// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { OQRRuntime } from '../swarm/oqr/oqr-runtime';
import { newRunId } from '../types/swarm/ids';
import type { OracleSet } from '../types/swarm/oqr';
import type { RunEvent } from '../types/swarm/run';

const oracleSet: OracleSet = {
  specDigest: 'Build feature safely',
  oracles: [{
    id: 'oracle-1',
    kind: 'criterion',
    description: 'Feature works',
    weight: 1,
    required: true,
    deterministic: false,
    runnable: false,
    expectedBaseline: 'unknown',
    status: 'unrun',
    evidence: [],
    linkedTaskIds: [],
  }],
  createdAt: 0,
};

describe('OQRRuntime', () => {
  it('compiles oracles before exploring and explores before partitioning', async () => {
    const order: string[] = [];
    const runtime = new OQRRuntime({
      runId: newRunId(),
      provider: 'google',
      model: 'gemini-3-flash-preview',
      oracleCompiler: {
        compile: vi.fn(async () => {
          order.push('oracles');
          return oracleSet;
        }),
      },
      explorer: {
        explore: vi.fn(async () => {
          order.push('explore');
          return {
            summary: 'one region',
            regions: [{ id: 'r1', title: 'Implementation', objective: 'Do it', workScore: 8 }],
            boundaries: [],
            unresolvedQuestions: [],
          };
        }),
      },
    });

    const events: RunEvent[] = [];
    const result = await runtime.plan('Build it', (event) => events.push(event), new AbortController().signal);

    expect(order).toEqual(['oracles', 'explore']);
    expect(result.partition.kind).toBe('single');
    expect(result.graph.getAllNodes()).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([
      'oqr_oracles_compiled',
      'oqr_exploration_started',
      'oqr_exploration_completed',
      'oqr_partition_decision',
      'oqr_belief_updated',
    ]));
  });

  it('builds independent branch nodes only for a contractable fork', async () => {
    const runtime = new OQRRuntime({
      runId: newRunId(),
      provider: 'google',
      model: 'gemini-3-flash-preview',
      oracleCompiler: { compile: vi.fn(async () => oracleSet) },
      explorer: {
        explore: vi.fn(async () => ({
          summary: 'two regions',
          regions: [
            { id: 'api', title: 'API', objective: 'Build provider', workScore: 5 },
            { id: 'web', title: 'Web', objective: 'Build consumer', workScore: 4 },
          ],
          boundaries: [{ fromRegionId: 'api', toRegionId: 'web', description: 'JSON API contract', contractable: true }],
          unresolvedQuestions: [],
        })),
      },
    });

    const result = await runtime.plan('Build it', () => undefined, new AbortController().signal);
    expect(result.partition.kind).toBe('fork');
    expect(result.graph.getAllNodes()).toHaveLength(2);
    expect(result.graph.getAllNodes().every((node) => node.dependsOn.length === 0)).toBe(true);
    expect(result.graph.getAllNodes()[0].instruction).toContain('Contract');
  });
});
