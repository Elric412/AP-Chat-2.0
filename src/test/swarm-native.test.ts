// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { SubAgent } from '../swarm/sub-agent';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentSpec } from '../types/swarm/agent';
import type { ProviderAdapter } from '../adapters/types';
import type { AgentId, TaskId } from '../types/swarm/ids';

function spec(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    id: 'agent-1' as AgentId,
    name: 'Researcher',
    role: 'researcher',
    systemPrompt: 'You are a precise researcher.',
    skillId: null,
    toolNames: ['read_file'],
    model: 'gpt-5.2',
    provider: 'openai',
    parameters: { ...DEFAULT_PARAMETERS },
    ...overrides,
  };
}

/** First call asks for read_file, second answers. */
function adapter(): ProviderAdapter & { requests: number } {
  const fake: ProviderAdapter & { requests: number } = {
    providerId: 'openai' as const,
    requests: 0,
    async *stream() {
      fake.requests += 1;
      if (fake.requests === 1) {
        yield {
          type: 'tool_call' as const,
          toolCall: { id: 'call-1', toolName: 'read_file', arguments: { path: 'a.txt' }, status: 'pending_approval' },
        };
        yield { type: 'message_end' as const, finishReason: 'tool_calls' as const };
        return;
      }
      yield { type: 'delta_text' as const, content: 'The file lists three entries.' };
      yield { type: 'message_end' as const, finishReason: 'stop' as const };
    },
    async validateKey() {
      return true;
    },
  };
  return fake;
}

function makeAgent(toolHook: ReturnType<typeof vi.fn>, fake: ProviderAdapter) {
  return new SubAgent({
    spec: spec(),
    apiKey: 'test-key',
    taskId: 'task-1' as TaskId,
    parentAgentId: null,
    depth: 0,
    instruction: 'Read a.txt and summarise it.',
    spawnHook: async () => ({ ok: false, error: { kind: 'internal', message: 'not used' } }) as never,
    toolHook,
    maxToolCalls: 3,
    nativeRunner: true,
    adapter: fake,
  });
}

describe('native sub-agent runner', () => {
  it('makes a native tool call and records its result', async () => {
    const fake = adapter();
    const toolHook = vi.fn(async () => ({
      callId: 'call-1',
      tool: 'read_file',
      ok: true,
      summary: 'a.txt: one, two, three',
      truncated: false,
      durationMs: 3,
      data: {},
    }));

    const agent = makeAgent(toolHook, fake);
    const result = await agent.run(new AbortController().signal);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.text).toBe('The file lists three entries.');
    expect(toolHook).toHaveBeenCalledTimes(1);
    expect(result.value.toolResults).toHaveLength(1);
    expect(String(result.value.toolResults[0].output)).toContain('one, two, three');
    // The transcript records the observation without any text protocol.
    const transcript = agent.runtime.contextMessages.map((message) =>
      message.content.map((part) => ('text' in part ? part.text : '')).join(''),
    ).join('\n');
    expect(transcript).toContain('[tool result ok]');
    expect(transcript).not.toContain('<<CALL_TOOL');
    expect(fake.requests).toBe(2);
  });

  it('does not parse a tool block out of prose in native mode', async () => {
    const fake: ProviderAdapter = {
      providerId: 'openai',
      async *stream() {
        yield { type: 'delta_text' as const, content: '<<CALL_TOOL name="read_file">>{"path":"a.txt"}<<END_CALL>>' };
        yield { type: 'message_end' as const, finishReason: 'stop' as const };
      },
      async validateKey() {
        return true;
      },
    };
    const toolHook = vi.fn();

    const agent = makeAgent(toolHook, fake);
    const result = await agent.run(new AbortController().signal);

    expect(result.ok).toBe(true);
    expect(toolHook).not.toHaveBeenCalled();
    if (result.ok) expect(result.value.text).not.toContain('<<CALL_TOOL');
  });
});
