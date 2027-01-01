// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Ok } from '../types/swarm/ids';
import type { RunEvent } from '../types/swarm/run';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';

const { runAgentLLMMock } = vi.hoisted(() => ({ runAgentLLMMock: vi.fn() }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

const usage = { inputTokens: 1, outputTokens: 1, thinkingTokens: 0, cachedTokens: 0, totalTokens: 2 };

async function collect(orchestrator: Orchestrator, task: string) {
  const events: RunEvent[] = [];
  const generator = orchestrator.run(task, new AbortController().signal);
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value as RunEvent);
  }
}

describe('OQR orchestrator integration', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  it('keeps legacy execution as the default', () => {
    expect(defaultSwarmConfig('google', 'gemini-3-flash-preview').executionMode).toBe('legacy');
  });

  it('runs oracle compilation and exploration before graph execution in OQR mode', async () => {
    runAgentLLMMock
      .mockResolvedValueOnce(Ok({
        text: JSON.stringify({
          specDigest: 'Implement requested feature',
          oracles: [{ kind: 'criterion', description: 'Requested feature is implemented', weight: 1, required: true }],
        }),
        tokenUsage: usage,
      }))
      .mockResolvedValueOnce(Ok({
        text: JSON.stringify({
          summary: 'One cohesive region',
          regions: [{ id: 'r1', title: 'Implementation', objective: 'Implement requested feature', workScore: 8 }],
          boundaries: [],
          unresolvedQuestions: [],
        }),
        tokenUsage: usage,
      }))
      .mockResolvedValueOnce(Ok({ text: 'Requested feature is implemented with verification evidence.', tokenUsage: usage }))
      .mockResolvedValueOnce(Ok({ text: 'Final verified answer.', tokenUsage: usage }));

    const config = defaultSwarmConfig('google', 'gemini-3-flash-preview', {
      executionMode: 'oqr',
      enableVerification: false,
    });
    const orchestrator = new Orchestrator({ config });
    const { events, result } = await collect(orchestrator, 'Implement requested feature');

    expect(result.ok).toBe(true);
    const types = events.map((event) => event.type);
    expect(types.indexOf('oqr_oracles_compiled')).toBeGreaterThan(types.indexOf('planning_started'));
    expect(types.indexOf('oqr_exploration_started')).toBeGreaterThan(types.indexOf('oqr_oracles_compiled'));
    expect(types.indexOf('graph_built')).toBeGreaterThan(types.indexOf('oqr_partition_decision'));
    expect(types).toContain('final');
  });
});
