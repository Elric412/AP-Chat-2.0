import { describe, expect, it, vi } from 'vitest';

import { resolveParameters } from '../engine/parameter-resolver';
import { findModel } from '../constants/model-registry';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { googleAdapter } from '../adapters/google/adapter';
import { runAgent } from '../agent/runner';
import { estimateMessageTokens } from '../engine/context-engine';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { AgentRunRequest, AgentTool } from '../agent/types';
import type { MessageNode } from '../types/messages';
import type { NormalizedStreamEvent } from '../types/adapters';

function emptySse(): Response {
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({ start: (controller) => controller.close() }),
    text: async () => '',
  } as unknown as Response;
}

describe('parameter precedence', () => {
  it('lets the model registry win over the app defaults', () => {
    const model = findModel('claude-opus-5.5');
    expect(model).toBeDefined();
    const resolved = resolveParameters({}, model!);
    expect(resolved.temperature).toBe(1);
  });

  it('applies an explicit user choice over the model default', () => {
    const model = findModel('claude-opus-5.5')!;
    expect(resolveParameters({ temperature: 0.2 }, model).temperature).toBe(0.2);
  });

  it('keeps a model without a declared temperature on the app default', () => {
    const model = findModel('o3-2025-04-16');
    expect(model).toBeDefined();
    expect(resolveParameters({}, model!).temperature).toBe(DEFAULT_PARAMETERS.temperature);
  });
});

describe('Anthropic request shaping', () => {
  it('uses the model output ceiling instead of a hard-coded 4k cap', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return emptySse();
    }));
    try {
      for await (const _event of anthropicAdapter.stream('key', {
        model: 'claude-opus-5.5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: { ...DEFAULT_PARAMETERS },
      })) { /* drain */ }
    } finally {
      vi.unstubAllGlobals();
    }

    expect(bodies[0].max_tokens).toBe(findModel('claude-opus-5.5')!.maxOutputTokens);
  });

  it('sends the registry model id verbatim instead of remapping to an older model', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return emptySse();
    }));
    try {
      for await (const _event of anthropicAdapter.stream('key', {
        model: 'claude-opus-4-6',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: { ...DEFAULT_PARAMETERS },
      })) { /* drain */ }
    } finally {
      vi.unstubAllGlobals();
    }

    expect(bodies[0].model).toBe('claude-opus-4-6');
  });

  it('does not send two tools with the same name', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return emptySse();
    }));
    try {
      for await (const _event of anthropicAdapter.stream('key', {
        model: 'claude-opus-5.5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: { ...DEFAULT_PARAMETERS },
        webSearchEnabled: true,
        tools: [{
          name: 'web_search',
          description: 'Search',
          input_schema: { type: 'object', properties: {} },
        }],
      })) { /* drain */ }
    } finally {
      vi.unstubAllGlobals();
    }

    const tools = bodies[0].tools as Array<{ name?: string }>;
    expect(tools.filter((tool) => tool.name === 'web_search')).toHaveLength(1);
  });
});

describe('Google request integrity', () => {
  it('reports the selected model failure instead of silently answering with a weaker model', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      return {
        ok: false,
        status: 429,
        body: null,
        text: async () => JSON.stringify({ error: { message: 'quota exhausted' } }),
      } as unknown as Response;
    }));

    const events: NormalizedStreamEvent[] = [];
    try {
      for await (const event of googleAdapter.stream('key', {
        model: 'gemini-4-argon',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: { ...DEFAULT_PARAMETERS },
      })) {
        events.push(event);
      }
    } finally {
      vi.unstubAllGlobals();
    }

    const modelRequests = urls.filter((url) => url.includes(':streamGenerateContent'));
    expect(modelRequests).toHaveLength(1);
    expect(modelRequests[0]).toContain('gemini-4-argon');
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });

  it('replays a native function call with the thought signature the provider issued', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return emptySse();
    }));
    try {
      for await (const _event of googleAdapter.stream('key', {
        model: 'gemini-4-argon',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          {
            role: 'assistant',
            content: [{ type: 'text', text: '' }],
            toolCalls: [{
              id: 'call-1',
              name: 'memory_search',
              arguments: JSON.stringify({ query: 'x' }),
              thoughtSignature: 'sig-abc',
            }],
          },
          { role: 'tool', toolCallId: 'call-1', toolName: 'memory_search', content: [{ type: 'text', text: '{"ok":true}' }] },
        ],
        parameters: { ...DEFAULT_PARAMETERS },
      })) { /* drain */ }
    } finally {
      vi.unstubAllGlobals();
    }

    const contents = bodies[0].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const functionPart = contents[1].parts.find((part) => Boolean(part.functionCall));
    expect(functionPart?.thoughtSignature).toBe('sig-abc');
    expect(contents[2].parts[0].functionResponse).toBeDefined();
  });
});

describe('agent loop protocol state', () => {
  it('keeps the tool signature when it rebuilds the assistant turn', async () => {
    let captured: StreamRequest['messages'] | null = null;
    let turns = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_key: string, request: StreamRequest) {
        turns += 1;
        if (turns === 1) {
          yield { type: 'message_start' } as NormalizedStreamEvent;
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'call-1',
              toolName: 'echo',
              arguments: { value: 'x' },
              rawArguments: '{"value":"x"}',
              thoughtSignature: 'sig-abc',
              status: 'pending_approval',
            },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' } as NormalizedStreamEvent;
          return;
        }
        captured = request.messages;
        yield { type: 'delta_text', content: 'done' } as NormalizedStreamEvent;
        yield { type: 'message_end', finishReason: 'stop' } as NormalizedStreamEvent;
      },
    };
    const tool: AgentTool = {
      definition: {
        name: 'echo',
        description: 'Echo a value.',
        requiresApproval: false,
        parameters: {
          type: 'object',
          properties: { value: { type: 'string', description: 'Value' } },
          required: ['value'],
        },
      },
      execute: async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }),
    };

    const request: AgentRunRequest = {
      provider: 'google',
      model: 'gemini-4-argon',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      tools: [tool],
      context: { conversationId: 'c1', signal: new AbortController().signal, emit: () => {} },
      maxIterations: 3,
      nativeTools: true,
      adapter,
      signal: new AbortController().signal,
    };

    const result = await runAgent(request);

    expect(result.finishReason).toBe('stop');
    const assistant = captured!.find((message: StreamRequest['messages'][number]) => message.role === 'assistant');
    expect(assistant?.toolCalls?.[0].thoughtSignature).toBe('sig-abc');
    expect(captured!.some((message: StreamRequest['messages'][number]) => message.role === 'tool')).toBe(true);
  });
});

describe('context accounting', () => {
  it('counts tool output, not just the visible text', () => {
    const base: MessageNode = {
      id: 'm1',
      conversationId: 'c1',
      parentId: null,
      branchId: 'm1',
      childIds: [],
      activeChildIndex: 0,
      role: 'assistant',
      content: [{ type: 'text', text: 'short answer' }],
      model: null,
      provider: null,
      parameters: { ...DEFAULT_PARAMETERS },
      tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
      costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
      timestamp: 1,
      latency: null,
      status: 'complete',
      toolCalls: [],
      toolResults: [{ toolCallId: 'call-1', output: 'x'.repeat(40_000), isError: false }],
      thinkingContent: null,
      attachmentIds: [],
      webSearchResults: [],
      artifactRefs: [],
      comparisonId: null,
      summaryRefs: [],
      metadata: { pinned: false, bookmarked: false },
      _clock: 1,
      _deleted: false,
    };

    expect(estimateMessageTokens(base)).toBeGreaterThan(9_000);
  });
});
