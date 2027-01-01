// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { findModel } from '../constants/model-registry';
import { ollamaAdapter } from '../adapters/ollama/adapter';
import { groqAdapter } from '../adapters/groq/adapter';
import { googleAdapter } from '../adapters/google/adapter';
import { openaiAdapter } from '../adapters/openai/adapter';
import type { StreamRequest } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { ToolDefinition } from '../types/tools';
import { providerToolSchemas } from '../tools/registry';

function streamOf(chunks: string[]): Response {
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    text: async () => chunks.join(''),
  } as unknown as Response;
}

function baseRequest(model: string, overrides: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    parameters: { ...DEFAULT_PARAMETERS },
    ...overrides,
  };
}

async function collect(adapter: typeof ollamaAdapter | typeof googleAdapter | typeof openaiAdapter, apiKey: string, request: StreamRequest): Promise<NormalizedStreamEvent[]> {
  const events: NormalizedStreamEvent[] = [];
  for await (const event of adapter.stream(apiKey, request)) events.push(event);
  return events;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Ollama native request contract', () => {
  it('allocates the context window the history was budgeted against', async () => {
    const modelId = 'qwen2.5:72b';
    const declared = findModel(modelId)!.contextWindow;
    expect(declared).toBeGreaterThan(4096);

    let requestedUrl = '';
    let requestedBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      requestedUrl = url;
      requestedBody = JSON.parse(init.body);
      return streamOf(['{"message":{"content":"ok"},"done":true,"done_reason":"stop","prompt_eval_count":10,"eval_count":2}\n']);
    }));

    await collect(ollamaAdapter, '', baseRequest(modelId));

    expect(requestedUrl).toMatch(/\/api\/chat$/);
    expect(requestedBody.options).toMatchObject({ num_ctx: declared });
    expect(requestedBody.stream).toBe(true);
  });

  it('streams text, thinking, tool calls and usage from NDJSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([
      '{"message":{"thinking":"pondering"},"done":false}\n',
      '{"message":{"content":"Let me check."},"done":false}\n',
      '{"message":{"content":"","tool_calls":[{"function":{"name":"web_search","arguments":{"query":"weather"}}}]},"done":false}\n',
      '{"message":{"content":""},"done":true,"done_reason":"stop","prompt_eval_count":12,"eval_count":7}\n',
    ])));

    const events = await collect(ollamaAdapter, '', baseRequest('llama3.3', {
      tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }],
    }));

    expect(events).toContainEqual({ type: 'delta_thinking', content: 'pondering' });
    expect(events).toContainEqual({ type: 'delta_text', content: 'Let me check.' });
    const call = events.find((event) => event.type === 'tool_call');
    expect(call?.toolCall).toMatchObject({ toolName: 'web_search', arguments: { query: 'weather' } });
    expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 7,
      totalTokens: 19,
    });
    expect(events.at(-1)).toEqual({ type: 'message_end', finishReason: 'tool_calls' });
  });

  it('reports a truncated local reply instead of stopping silently', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([
      '{"message":{"content":"partial"},"done":true,"done_reason":"length"}\n',
    ])));

    const events = await collect(ollamaAdapter, '', baseRequest('llama3.3'));
    expect(events.at(-1)).toEqual({ type: 'message_end', finishReason: 'length' });
  });

  it('replays tool results with the name Ollama pairs them by', async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return streamOf(['{"message":{"content":""},"done":true,"done_reason":"stop"}\n']);
    }));

    await collect(ollamaAdapter, '', {
      model: 'llama3.3',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '' }],
          toolCalls: [{ id: 'call-1', name: 'web_search', arguments: '{"query":"weather"}' }],
        },
        {
          role: 'tool',
          toolCallId: 'call-1',
          toolName: 'web_search',
          content: [{ type: 'text', text: 'sunny' }],
        },
      ],
    });

    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[1].tool_calls).toEqual([
      { function: { name: 'web_search', arguments: { query: 'weather' } } },
    ]);
    expect(messages[2]).toEqual({ role: 'tool', content: 'sunny', tool_name: 'web_search' });
  });
});

describe('Google single-model contract', () => {
  it('makes exactly one request for the selected model, with no fallback chain', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      return streamOf(['data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n']);
    }));

    const events = await collect(googleAdapter, 'key', baseRequest('gemini-3.8-flash'));

    // The adapter probes `/api/health` once to pick its transport; that probe
    // is not a model request.
    const modelRequests = urls.filter((url) => url.includes('generativelanguage') || url.includes('/api/gemini/stream'));
    expect(modelRequests).toHaveLength(1);
    expect(modelRequests[0]).toContain('gemini-3.8-flash');
    expect(events.at(-1)).toEqual({ type: 'message_end', finishReason: 'stop' });
  });

  it('surfaces a rate limit instead of downgrading to a cheaper model', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      return {
        ok: false,
        status: 429,
        text: async () => '{"error":{"message":"quota"}}',
        headers: new Headers({ 'content-type': 'application/json' }),
      } as unknown as Response;
    }));

    const events = await collect(googleAdapter, 'key', baseRequest('gemini-3.8-flash'));
    expect(calls).toBe(1);
    expect(events[0].type).toBe('error');
    expect(events[0].error?.type).toBe('rate_limit');
  });
});

describe('Google function-declaration schema contract', () => {
  it('omits parameters for a parameterless tool and drops unsupported keywords', async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return streamOf(['data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n']);
    }));

    const definitions: ToolDefinition[] = [
      {
        name: 'list_files',
        description: 'List files.',
        requiresApproval: false,
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'read_file',
        description: 'Read a file.',
        requiresApproval: false,
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Path' } },
          required: ['path'],
          additionalProperties: false,
        } as unknown as ToolDefinition['parameters'],
      },
    ];

    await collect(googleAdapter, 'key', baseRequest('gemini-3.8-flash', {
      tools: providerToolSchemas('google', definitions),
    }));

    const declarations = ((body.tools as Array<Record<string, unknown>>)[0].functionDeclarations) as Array<Record<string, unknown>>;
    const listFiles = declarations.find((declaration) => declaration.name === 'list_files');
    expect(listFiles).toBeDefined();
    expect('parameters' in listFiles!).toBe(false);

    const readFile = declarations.find((declaration) => declaration.name === 'read_file') as Record<string, unknown>;
    const parameters = readFile.parameters as Record<string, unknown>;
    expect((parameters.properties as Record<string, unknown>).path).toBeDefined();
    expect(parameters.additionalProperties).toBeUndefined();
  });
});

describe('OpenAI-compatible streamed tool calls', () => {
  function compatChunk(delta: Record<string, unknown>): string {
    return `data: ${JSON.stringify({ choices: [{ delta }] })}\n`;
  }

  it('keeps calls that omit index and id separate instead of fusing their arguments', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([
      compatChunk({ tool_calls: [{ function: { name: 'web_search', arguments: '{"query":"a"}' } }] }),
      compatChunk({ tool_calls: [{ function: { name: 'web_search', arguments: '{"query":"b"}' } }] }),
      'data: [DONE]\n',
    ])));

    const calls: Array<{ id?: string; arguments?: Record<string, unknown> }> = [];
    for await (const event of groqAdapter.stream('key', baseRequest('llama-3.3-70b-versatile', {
      tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }],
    }))) {
      if (event.type === 'tool_call' && event.toolCall) calls.push(event.toolCall);
    }

    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.arguments)).toEqual([{ query: 'a' }, { query: 'b' }]);
    expect(calls.every((call) => typeof call.id === 'string' && call.id.length > 0)).toBe(true);
    expect(new Set(calls.map((call) => call.id)).size).toBe(2);
  });

  it('accumulates argument fragments under one id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([
      compatChunk({ tool_calls: [{ id: 'call-1', function: { name: 'web_search', arguments: '{"query"' } }] }),
      compatChunk({ tool_calls: [{ function: { arguments: ':"weather"}' } }] }),
      'data: [DONE]\n',
    ])));

    const calls: Array<{ id?: string; arguments?: Record<string, unknown> }> = [];
    for await (const event of groqAdapter.stream('key', baseRequest('llama-3.3-70b-versatile'))) {
      if (event.type === 'tool_call' && event.toolCall) calls.push(event.toolCall);
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBe('call-1');
    expect(calls[0].arguments).toEqual({ query: 'weather' });
  });
});

describe('OpenAI chat-completions contract', () => {
  it('never injects the Responses-API-only web_search_preview tool', async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return streamOf(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n', 'data: [DONE]\n']);
    }));

    await collect(openaiAdapter, 'key', baseRequest('gpt-6-astra', {
      webSearchEnabled: true,
      tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }],
    }));

    const tools = (body.tools ?? []) as Array<Record<string, unknown>>;
    expect(tools.every((tool) => tool.type === 'function')).toBe(true);
    expect(JSON.stringify(tools)).not.toContain('web_search_preview');
  });
});
