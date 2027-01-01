// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { AgentSpec } from '../types/swarm/agent';
import type { SwarmCapability } from '../types/swarm/tools';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { Ok, newAgentId, newTaskId } from '../types/swarm/ids';
import { toolsForCapabilities } from '../swarm/tools/tool-registry';
import { formatSwarmError } from '../types/swarm/errors';
import { SubAgent } from '../swarm/sub-agent';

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

function usage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens,
    outputTokens,
    thinkingTokens: 0,
    cachedTokens: 0,
    totalTokens: inputTokens + outputTokens,
  };
}

function mkSpec(caps: SwarmCapability[] = ['code'], name = 'Tester'): AgentSpec {
  return {
    id: newAgentId(),
    name,
    role: 'Generalist',
    systemPrompt: `You are ${name}.`,
    skillId: null,
    toolNames: toolsForCapabilities(caps).map((tool) => tool.name),
    model: 'gemini-3-flash-preview',
    provider: 'google',
    parameters: { ...DEFAULT_PARAMETERS },
  };
}

describe('sub-agent timeout and isolation hardening', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  it('returns a typed timeout error when the model never settles', async () => {
    runAgentLLMMock.mockImplementation(() => new Promise(() => {}));
    const agent = new SubAgent({
      spec: mkSpec(),
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      instruction: 'hang forever',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook: vi.fn(),
      timeoutMs: 25,
    });

    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('timeout');
      if (result.error.kind === 'timeout') {
        expect(result.error.timeoutMs).toBe(25);
        expect(result.error.agentId).toBe(agent.runtime.spec.id);
      }
      expect(formatSwarmError(result.error)).toContain('timed out after 25ms');
    }
    expect(agent.runtime.status).toBe('failed');
  });

  it('refuses tools outside the spec grant before invoking the host hook', async () => {
    const spec = mkSpec(['code']);
    expect(spec.toolNames).not.toContain('web_search');
    runAgentLLMMock
      .mockResolvedValueOnce(Ok({
        text: '```tool\n{"tool":"web_search","args":{"query":"nope"}}\n```',
        tokenUsage: usage(4, 4),
      }))
      .mockResolvedValueOnce(Ok({
        text: 'Denied tool respected.',
        tokenUsage: usage(3, 2),
      }));

    const toolHook = vi.fn(async () => ({
      callId: 'c',
      tool: 'web_search',
      ok: true,
      summary: 'should never run',
      truncated: false,
      durationMs: 1,
    }));
    const agent = new SubAgent({
      spec,
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      instruction: 'try a forbidden tool',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook,
      maxToolCalls: 2,
    });

    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(true);
    expect(toolHook).not.toHaveBeenCalled();
    const feedback = agent.runtime.contextMessages
      .flatMap((message) => message.content)
      .filter((content): content is { type: 'text'; text: string } => content.type === 'text')
      .map((content) => content.text)
      .join('\n');
    expect(feedback).toContain('is not granted to this sub-agent');
  });

  it('keeps per-agent contexts and tool hooks isolated', async () => {
    const turns = new Map<string, number>();
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const transcript = JSON.stringify(req.messages);
      const isAlpha = transcript.includes('You are Alpha.');
      const key = isAlpha ? 'alpha' : 'beta';
      const turn = (turns.get(key) ?? 0) + 1;
      turns.set(key, turn);
      if (turn === 1) {
        return isAlpha
          ? Ok({
              text: '```tool\n{"tool":"run_code","args":{"language":"python","code":"print(\'a\')"}}\n```',
              tokenUsage: usage(5, 3),
            })
          : Ok({
              text: '```tool\n{"tool":"run_shell","args":{"command":"echo b"}}\n```',
              tokenUsage: usage(6, 4),
            });
      }
      return Ok({ text: isAlpha ? 'Agent A done.' : 'Agent B done.', tokenUsage: usage(2, 2) });
    });

    const specA = mkSpec(['code'], 'Alpha');
    const specB = mkSpec(['code'], 'Beta');
    const seenA: Array<{ agentId: string; taskId: string; tool: string }> = [];
    const seenB: Array<{ agentId: string; taskId: string; tool: string }> = [];
    const taskA = newTaskId();
    const taskB = newTaskId();

    const agentA = new SubAgent({
      spec: specA,
      taskId: taskA,
      parentAgentId: null,
      depth: 0,
      instruction: 'agent A task',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook: async (agentId, taskId, call) => {
        seenA.push({ agentId: String(agentId), taskId: String(taskId), tool: call.tool });
        return { callId: call.id, tool: call.tool, ok: true, summary: 'A result', truncated: false, durationMs: 1 };
      },
      maxToolCalls: 2,
    });
    const agentB = new SubAgent({
      spec: specB,
      taskId: taskB,
      parentAgentId: null,
      depth: 0,
      instruction: 'agent B task',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook: async (agentId, taskId, call) => {
        seenB.push({ agentId: String(agentId), taskId: String(taskId), tool: call.tool });
        return { callId: call.id, tool: call.tool, ok: true, summary: 'B result', truncated: false, durationMs: 1 };
      },
      maxToolCalls: 2,
    });

    const [resultA, resultB] = await Promise.all([
      agentA.run(new AbortController().signal),
      agentB.run(new AbortController().signal),
    ]);

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);
    expect(seenA).toEqual([{ agentId: String(specA.id), taskId: String(taskA), tool: 'run_code' }]);
    expect(seenB).toEqual([{ agentId: String(specB.id), taskId: String(taskB), tool: 'run_shell' }]);
    if (resultA.ok) expect(resultA.value.text).toBe('Agent A done.');
    if (resultB.ok) expect(resultB.value.text).toBe('Agent B done.');

    const textsA = agentA.runtime.contextMessages.map((message) => JSON.stringify(message.content)).join('\n');
    const textsB = agentB.runtime.contextMessages.map((message) => JSON.stringify(message.content)).join('\n');
    expect(textsA).toContain('A result');
    expect(textsA).not.toContain('B result');
    expect(textsB).toContain('B result');
    expect(textsB).not.toContain('A result');
  });

  it('stops a model loop promptly when the parent signal aborts', async () => {
    runAgentLLMMock.mockResolvedValue(Ok({
      text: '```tool\n{"tool":"run_code","args":{"language":"python","code":"print(1)"}}\n```',
      tokenUsage: usage(1, 1),
    }));
    const controller = new AbortController();
    const toolHook = vi.fn(async () => {
      controller.abort();
      return { callId: 'c', tool: 'run_code', ok: true, summary: '1', truncated: false, durationMs: 1 };
    });
    const agent = new SubAgent({
      spec: mkSpec(),
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      instruction: 'abort mid-loop',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook,
      maxToolCalls: 3,
    });

    const result = await agent.run(controller.signal);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('aborted');
    expect(toolHook).toHaveBeenCalledTimes(1);
    expect(agent.runtime.status).toBe('cancelled');
  });
});
