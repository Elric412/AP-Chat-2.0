import { describe, expect, it, vi, beforeEach } from 'vitest';
import { resolveListenOptions } from '../server/listen-options';
import { DEFAULT_EXECUTION_CONFIG, parseExecutionConfig } from '../jobs/create';
import { resolveEffectiveInferenceParams, writeStoredThinkingLevel, invalidateThinkingCache } from '../lib/thinking-pref';
import { resolveNativeReasoning } from '../adapters/reasoning';
import { ollamaAdapter } from '../adapters/ollama/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { runAgent } from '../agent/runner';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { AgentTool } from '../agent/types';

describe('server listen options', () => {
  it('prefers CLI --port and --host over container PORT=8080 env', () => {
    expect(resolveListenOptions(['--port', '3000', '--host', '0.0.0.0'], { PORT: '8080', HOST: '127.0.0.1' })).toEqual({
      port: 3000,
      host: '0.0.0.0',
    });
    expect(resolveListenOptions(['--port=4000', '--host=localhost'], { PORT: '8080' })).toEqual({
      port: 4000,
      host: 'localhost',
    });
    expect(resolveListenOptions(['-p', '3001'], { PORT: '8080' })).toEqual({
      port: 3001,
      host: '0.0.0.0',
    });
  });

  it('falls back to env.PORT and then 3000 when CLI flags are omitted', () => {
    expect(resolveListenOptions([], { PORT: '8080' })).toEqual({ port: 8080, host: '0.0.0.0' });
    expect(resolveListenOptions([], {})).toEqual({ port: 3000, host: '0.0.0.0' });
  });
});

describe('web search defaults', () => {
  it('enables webSearchEnabled by default in jobs and store while honoring explicit false', () => {
    expect(DEFAULT_EXECUTION_CONFIG.webSearchEnabled).toBe(true);
    expect(parseExecutionConfig({}, []).webSearchEnabled).toBe(true);
    expect(parseExecutionConfig({ webSearchEnabled: false }, []).webSearchEnabled).toBe(false);
  });
});

describe('reasoning effort consistency', () => {
  beforeEach(() => {
    invalidateThinkingCache();
  });

  it('fills missing thinking parameters from stored gate while preserving explicit disable', () => {
    expect(resolveEffectiveInferenceParams({})).toEqual({
      thinkingEnabled: true,
      thinkingLevel: 'low',
    });
    expect(resolveEffectiveInferenceParams({ thinkingEnabled: false })).toEqual({
      thinkingEnabled: false,
    });

    if (typeof window !== 'undefined') {
      writeStoredThinkingLevel('high');
      expect(resolveEffectiveInferenceParams({ temperature: 0.4 })).toEqual({
        thinkingEnabled: true,
        thinkingLevel: 'high',
        temperature: 0.4,
      });
      writeStoredThinkingLevel('low');
    }
  });

  it('resolves aliased, prefixed, and differently cased model IDs without loosening unknown models', () => {
    expect(resolveNativeReasoning('Max', 'high')).toMatchObject({
      supported: true,
      parameterName: 'thinkingLevel',
      wireValue: 'HIGH',
    });
    expect(resolveNativeReasoning('google/gemini-2.5-flash', 'medium')).toMatchObject({
      supported: true,
      parameterName: 'thinkingBudget',
      wireValue: 4096,
    });
    expect(resolveNativeReasoning('GPT-5.4-2026-03', 'x-high')).toMatchObject({
      supported: true,
      parameterName: 'reasoning_effort',
      wireValue: 'xhigh',
    });
    expect(resolveNativeReasoning('minimax/minimax-m3', 'high').supported).toBe(false);
    expect(resolveNativeReasoning('custom:my-model', 'high').supported).toBe(false);
  });

  it('sends explicit think boolean to thinking-capable Ollama models', async () => {
    const captured: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        captured.push(JSON.parse(init.body) as Record<string, unknown>);
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({ start: (c) => c.close() }),
          text: async () => '',
        } as unknown as Response;
      }),
    );

    try {
      for await (const _e of ollamaAdapter.stream('', {
        model: 'deepseek-r1:70b',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: true, thinkingLevel: 'high' },
      })) { /* drain */ }

      for await (const _e of ollamaAdapter.stream('', {
        model: 'deepseek-r1:70b',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false, thinkingLevel: 'medium' },
      })) { /* drain */ }
    } finally {
      vi.unstubAllGlobals();
    }

    expect(captured[0]?.think).toBe(true);
    expect(captured[1]?.think).toBe(false);
  });
});

describe('agent runner stopping guarantees', () => {
  const readTool: AgentTool = {
    definition: {
      name: 'read_file',
      description: 'Read a file',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      requiresApproval: false,
      sideEffect: 'none',
    },
    execute: async (call) => ({
      toolCallId: call.id,
      output: 'constant file content',
      isError: false,
    }),
  };

  it('breaks out of repeated identical reuse-only loops and forces a final answer', async () => {
    const requests: StreamRequest[] = [];
    let callCounter = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey: string, req: StreamRequest) {
        requests.push(req);
        if (req.toolChoice === 'none') {
          yield { type: 'delta_text', content: 'Final answer after loop exit.' };
          yield { type: 'message_end', finishReason: 'stop' };
          return;
        }
        callCounter += 1;
        yield {
          type: 'tool_call',
          toolCall: {
            id: `tc-${callCounter}`,
            toolName: 'read_file',
            arguments: { path: 'notes.txt' },
          },
        };
        yield { type: 'message_end', finishReason: 'tool_calls' };
      },
    };

    const controller = new AbortController();
    const result = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read notes' }] }],
      tools: [readTool],
      context: { conversationId: 'conv-reuse-stop', signal: controller.signal, emit: () => undefined },
      maxIterations: 20,
      nativeTools: true,
      resolveApiKey: async () => 'test-key',
      adapter,
      signal: controller.signal,
    });

    expect(result.text).toContain('Final answer after loop exit.');
    expect(result.stopReason).toBe('done');
    expect(requests.length).toBeLessThan(10);
    expect(requests[requests.length - 1]?.toolChoice).toBe('none');
  });

  it('disables tool calls on the final budget turn and finishes in one clean turn', async () => {
    const requests: StreamRequest[] = [];
    let turn = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey: string, req: StreamRequest) {
        requests.push(req);
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call',
            toolCall: { id: 'tc-1', toolName: 'read_file', arguments: { path: 'a.txt' } },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'delta_text', content: 'Done on budget turn.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const result = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read a.txt' }] }],
      tools: [readTool],
      context: { conversationId: 'conv-budget-turn', signal: controller.signal, emit: () => undefined },
      maxIterations: 1,
      nativeTools: true,
      resolveApiKey: async () => 'test-key',
      adapter,
      signal: controller.signal,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.toolChoice).toBeUndefined();
    expect(requests[1]?.toolChoice).toBe('none');
    expect(result.text).toBe('Done on budget turn.');
    expect(result.stopReason).toBe('done');
  });
});
