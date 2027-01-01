/**
 * Chat fast path.
 *
 * A tool-less Chat turn must be exactly one provider request: no loop, no
 * second turn, no claim suffix. These tests pin the request count and the
 * streamed output, so a future change cannot quietly turn conversation back
 * into a task run.
 */
import { describe, expect, it } from 'vitest';
import { runChatTurn } from '../agent/runner';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentEvent, AgentTool } from '../agent/types';
import type { ProviderAdapter, StreamMessage } from '../adapters/types';

function adapter(chunks: string[], thinking: string[] = []): ProviderAdapter & { requests: number } {
  const fake = {
    providerId: 'openai' as const,
    requests: 0,
    async *stream() {
      fake.requests += 1;
      for (const chunk of thinking) {
        yield { type: 'delta_thinking' as const, content: chunk };
      }
      for (const chunk of chunks) {
        yield { type: 'delta_text' as const, content: chunk };
      }
      yield {
        type: 'usage' as const,
        usage: { inputTokens: 12, outputTokens: 8, thinkingTokens: 0, cachedTokens: 0, totalTokens: 20 },
      };
      yield { type: 'message_end' as const, finishReason: 'stop' as const };
    },
    async validateKey() {
      return true;
    },
  };
  return fake;
}

const messages: StreamMessage[] = [
  { role: 'system', content: [{ type: 'text', text: 'You are helpful.' }] },
  { role: 'user', content: [{ type: 'text', text: 'hello' }] },
];

function request(
  fake: ProviderAdapter,
  options: {
    tools?: AgentTool[];
    nativeTools?: boolean;
    emit?: (event: AgentEvent) => void;
    signal?: AbortSignal;
  } = {},
) {
  const controller = options.signal ? null : new AbortController();
  const signal = options.signal ?? controller!.signal;
  return {
    provider: 'openai' as const,
    model: 'gpt-5.2',
    parameters: { ...DEFAULT_PARAMETERS },
    messages,
    tools: options.tools ?? [],
    context: { conversationId: 'chat-1', signal, emit: options.emit ?? (() => {}) },
    maxIterations: 1,
    nativeTools: options.nativeTools ?? true,
    adapter: fake,
    resolveApiKey: async () => 'test-key',
    signal,
  };
}

describe('tool-less chat turn', () => {
  it('makes exactly one provider request and streams the answer in order', async () => {
    const fake = adapter(['Hello', ' there', '!']);
    const deltas: string[] = [];

    const result = await runChatTurn(request(fake, { emit: (event) => {
      if (event.type === 'text_delta') deltas.push(event.text);
    } }));

    expect(fake.requests).toBe(1);
    expect(deltas.join('')).toBe('Hello there!');
    expect(result.text).toBe('Hello there!');
    expect(result.iterations).toBe(1);
    expect(result.toolInvocations).toEqual([]);
    expect(result.invocations).toEqual([]);
    expect(result.usage.totalTokens).toBe(20);
    expect(result.finishReason).toBe('stop');
  });

  it('carries thinking deltas without treating them as the answer', async () => {
    const fake = adapter(['Final answer.'], ['Let me think.']);
    const thinking: string[] = [];

    const result = await runChatTurn(request(fake, { emit: (event) => {
      if (event.type === 'thinking_delta') thinking.push(event.text);
    } }));

    expect(thinking.join('')).toBe('Let me think.');
    expect(result.thinking).toBe('Let me think.');
    expect(result.text).toBe('Final answer.');
  });

  it('returns the model text unchanged even when it mentions work-like verbs', async () => {
    const answer = 'The project is built with Vite and tested on every commit.';
    const fake = adapter([answer]);

    const result = await runChatTurn(request(fake));

    expect(result.text).toBe(answer);
    expect(result.unverifiedClaims).toBeUndefined();
  });

  it('strips fallback-protocol scaffolding for providers without native tools', async () => {
    const fake = adapter(['All done. <<CALL_TOOL name="run_shell">>{"command":"ls"}<<END_CALL>>']);

    const result = await runChatTurn(request(fake, { nativeTools: false }));

    expect(result.text).toBe('All done.');
  });

  it('refuses to run a turn that offers tools', async () => {
    const tool: AgentTool = {
      definition: {
        name: 'web_search',
        description: 'search',
        parameters: { type: 'object', properties: {} },
        requiresApproval: false,
      },
      execute: async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }),
    };

    await expect(runChatTurn(request(adapter(['hi']), { tools: [tool] }))).rejects.toThrow(/runAgent/);
  });
});
