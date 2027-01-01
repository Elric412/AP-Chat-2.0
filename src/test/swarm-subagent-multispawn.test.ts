// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { SubAgent, SPAWN_TAG_OPEN, SPAWN_TAG_CLOSE } from '../swarm/sub-agent';
import { Ok, newAgentId, newTaskId } from '../types/swarm/ids';

const { runAgentLLMMock } = vi.hoisted(() => ({
  runAgentLLMMock: vi.fn(),
}));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return {
    ...actual,
    runAgentLLM: runAgentLLMMock,
  };
});

const usage = { inputTokens: 10, outputTokens: 10, thinkingTokens: 0, cachedTokens: 0, totalTokens: 20 };

describe('SubAgent multi-agent spawning', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  it('spawns multiple sub-agents in parallel when multiple SPAWN tags are emitted', async () => {
    const parentAgentId = newAgentId();
    const parentTaskId = newTaskId();

    const spawnCalls: Array<{ instruction: string; role?: string }> = [];
    const spawnHook = vi.fn(async (_parentAgentId, _parentTaskId, instruction, role) => {
      spawnCalls.push({ instruction, role });
      return Ok({
        agentId: newAgentId(),
        taskId: newTaskId(),
        output: `Output for: ${instruction}`,
      });
    });

    // Pass 1: emits 2 sub-agent spawn directives
    runAgentLLMMock
      .mockResolvedValueOnce(Ok({
        text: `I will delegate to two specialists:
${SPAWN_TAG_OPEN}Research dataset A${SPAWN_TAG_CLOSE}
${SPAWN_TAG_OPEN}Analyze dataset B${SPAWN_TAG_CLOSE}`,
        tokenUsage: usage,
      }))
      // Pass 2: synthesizes their findings
      .mockResolvedValueOnce(Ok({
        text: 'Final combined report from dataset A and B analysis.',
        tokenUsage: usage,
      }));

    const agent = new SubAgent({
      spec: {
        id: parentAgentId,
        name: 'Parent',
        role: 'researcher',
        systemPrompt: 'You are a test agent.',
        skillId: null,
        toolNames: [],
        provider: 'google',
        model: 'gemini-3-flash-preview',
        parameters: { ...DEFAULT_PARAMETERS, temperature: 0.7 },
      },
      taskId: parentTaskId,
      parentAgentId: null,
      depth: 0,
      instruction: 'Compare dataset A and dataset B',
      spawnHook,
    });

    const result = await agent.run(new AbortController().signal);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Both sub-agents should have been requested
    expect(spawnHook).toHaveBeenCalledTimes(2);
    expect(spawnCalls).toEqual([
      { instruction: 'Research dataset A', role: undefined },
      { instruction: 'Analyze dataset B', role: undefined },
    ]);

    // The agent synthesizes and outputs the clean final report
    expect(result.value.text).toBe('Final combined report from dataset A and B analysis.');
    expect(agent.runtime.childAgentIds).toHaveLength(2);
  });
});
