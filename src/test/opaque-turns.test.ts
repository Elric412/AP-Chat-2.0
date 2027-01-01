import { afterEach, describe, expect, it, vi } from 'vitest';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { StreamMessage } from '../adapters/types';
import type { ProviderBlock } from '../types/adapters';

const SSE_THINKING_THEN_TOOL = [
  'event: message_start',
  'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"Consider the file."}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":" Then write it."}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"SIG-ABC"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool-1","name":"write_file"}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.txt\\",\\"content\\":\\"hi\\"}"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":1}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
].join('\n');

function sse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(gen: AsyncGenerator<unknown>): Promise<Array<Record<string, unknown>>> {
  const events: Array<Record<string, unknown>> = [];
  for await (const event of gen) events.push(event as Record<string, unknown>);
  return events;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('opaque assistant turns', () => {
  it('captures a thinking block with its signature', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(SSE_THINKING_THEN_TOOL)));

    const events = await collect(anthropicAdapter.stream('key', {
      model: 'claude-opus-4-6',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'write a file' }] }],
      parameters: { ...DEFAULT_PARAMETERS },
    }));

    const blockEvent = events.find((event) => event.type === 'provider_block');
    expect(blockEvent).toBeTruthy();
    const block = blockEvent?.providerBlock as ProviderBlock;
    expect(block.provider).toBe('anthropic');
    expect(block.kind).toBe('thinking');
    expect(block.opaque).toBe(true);
    expect(block.payload).toMatchObject({
      type: 'thinking',
      thinking: 'Consider the file. Then write it.',
      signature: 'SIG-ABC',
    });
  });

  it('replays the thinking block before its tool_use blocks', async () => {
    const fetchMock = vi.fn(async () => sse('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
    vi.stubGlobal('fetch', fetchMock);

    const history: StreamMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'write a file' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        toolCalls: [{ id: 'tool-1', name: 'write_file', arguments: '{"path":"a.txt","content":"hi"}' }],
        providerBlocks: [{
          provider: 'anthropic',
          kind: 'thinking',
          payload: { type: 'thinking', thinking: 'Consider the file.', signature: 'SIG-ABC' },
          opaque: true,
        }],
      },
      { role: 'tool', toolCallId: 'tool-1', toolName: 'write_file', content: [{ type: 'text', text: 'wrote a.txt' }] },
    ];

    await collect(anthropicAdapter.stream('key', {
      model: 'claude-opus-4-6',
      messages: history,
      parameters: { ...DEFAULT_PARAMETERS },
    }));

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
    const assistant = body.messages.find((message) => message.role === 'assistant');

    expect(assistant).toBeTruthy();
    expect(assistant?.content[0]).toMatchObject({ type: 'thinking', signature: 'SIG-ABC' });
    // The tool call must come after the thinking block, never before it.
    expect(assistant?.content.some((part) => part.type === 'tool_use')).toBe(true);
    expect(assistant?.content.findIndex((part) => part.type === 'thinking'))
      .toBeLessThan(assistant?.content.findIndex((part) => part.type === 'tool_use') ?? -1);
  });

  it('maps pause_turn to a resumable finish reason instead of unknown', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse([
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"pause_turn"}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n'))));

    const events = await collect(anthropicAdapter.stream('key', {
      model: 'claude-opus-4-6',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'search' }] }],
      parameters: { ...DEFAULT_PARAMETERS },
    }));

    const end = events.find((event) => event.type === 'message_end');
    expect(end?.finishReason).toBe('pause');
  });
});
