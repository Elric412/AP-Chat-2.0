/**
 * Core prompt provider serialization.
 *
 * Every adapter receives the same StreamMessage[] with the canonical core
 * prompt as a system message. These tests pin how that message reaches each
 * provider's wire format, that multiple system blocks are merged or joined
 * instead of dropped, and that the composed core prompt is not transformed
 * away. Compatibility with each live provider API is a separate, opt-in
 * probe (docs/provider-compatibility.md); this suite verifies the request
 * bodies AP-Chat emits.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAdapter } from '../adapters/registry';
import {
  describeInstructionDelivery,
  instructionPlanFor,
  normalizeSystemInstructions,
  systemMessageRole,
} from '../adapters/system-instructions';
import { buildSystemPrompt } from '../agent/system-prompt';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { MODEL_REGISTRY } from '../constants/model-registry';
import type { StreamMessage, StreamRequest } from '../adapters/types';
import type { ProviderId } from '../types/models';

const NOW = new Date('2026-11-11T09:30:00Z');
const CORE_MARKER = 'AP-Chat, an intelligent, adaptable assistant and collaborative work partner';
const SECOND_BLOCK = 'SECONDARY SYSTEM BLOCK: app contract.';
const COMPOSED = buildSystemPrompt({
  toolNames: ['web_search', 'memory_search'],
  now: NOW,
});

const system = (text: string): StreamMessage => ({ role: 'system', content: [{ type: 'text', text }] });
const user = (text: string): StreamMessage => ({ role: 'user', content: [{ type: 'text', text }] });

afterEach(() => {
  vi.unstubAllGlobals();
});

function modelFor(providerId: ProviderId): string {
  return MODEL_REGISTRY.find((entry) => entry.providerId === providerId)?.id ?? 'test-model';
}

async function send(
  providerId: ProviderId,
  messages: StreamMessage[],
): Promise<{ url: string; body: Record<string, unknown> }> {
  let url = '';
  let body: Record<string, unknown> = {};
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: string }) => {
    url = typeof input === 'string' ? input : String(input);
    body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {};
    return new Response(
      new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  }));

  const request: StreamRequest = {
    model: modelFor(providerId),
    messages,
    parameters: { ...DEFAULT_PARAMETERS },
  };
  for await (const _event of getAdapter(providerId).stream('test-key', request)) {
    // The request body is captured before the empty stream is read.
  }
  return { url, body };
}

const MESSAGES = [system(COMPOSED), system(SECOND_BLOCK), user('hello')];

function messagesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return (body.messages as Array<Record<string, unknown>>) ?? [];
}

describe('provider instruction plans', () => {
  it('chooses the native system field for each provider family', () => {
    expect(instructionPlanFor('openai')).toMatchObject({ field: 'messages-role', role: 'system', multipleSystemMessages: 'merge-leading' });
    expect(instructionPlanFor('anthropic')).toMatchObject({ field: 'system', multipleSystemMessages: 'join-top-level' });
    expect(instructionPlanFor('google')).toMatchObject({ field: 'systemInstruction', multipleSystemMessages: 'join-top-level' });
    expect(instructionPlanFor('cohere')).toMatchObject({ field: 'messages-role', role: 'system' });
    expect(instructionPlanFor('mistral')).toMatchObject({ field: 'messages-role', role: 'system', supportsDeveloperRole: false });
    expect(instructionPlanFor('groq')).toMatchObject({ field: 'messages-role', role: 'system', supportsDeveloperRole: false });
    expect(systemMessageRole('openai')).toBe('system');
    expect(systemMessageRole('anthropic')).toBe('system');
  });

  it('describes delivery without claiming an instruction was dropped or transformed silently', () => {
    const openai = describeInstructionDelivery('openai', COMPOSED);
    expect(openai).toMatchObject({ field: 'messages-role', role: 'system', dropped: false, transformed: false });
    expect(openai.tokens).toBe(Math.ceil(COMPOSED.length / 4));

    const anthropic = describeInstructionDelivery('anthropic', COMPOSED);
    expect(anthropic).toMatchObject({ field: 'system', dropped: false, transformed: true });

    const google = describeInstructionDelivery('google', COMPOSED);
    expect(google).toMatchObject({ field: 'systemInstruction', dropped: false, transformed: true });
  });
});

describe('normalizeSystemInstructions', () => {
  it('joins all system blocks in order for top-level field providers and removes them from messages', () => {
    for (const providerId of ['anthropic', 'google'] as const) {
      const input = [system('FIRST'), user('hi'), system('SECOND')];
      const snapshot = JSON.stringify(input);
      const result = normalizeSystemInstructions(providerId, input);
      expect(result.systemText).toBe('FIRST\n\nSECOND');
      expect(result.messages.map((message) => message.role)).toEqual(['user']);
      expect(JSON.stringify(input)).toBe(snapshot);
    }
  });

  it('merges every system message into one system message where the first one sat, for message-role providers', () => {
    for (const providerId of ['openai', 'cohere', 'mistral']) {
      const input = [user('before'), system('FIRST'), user('hi'), system('SECOND')];
      const snapshot = JSON.stringify(input);
      const result = normalizeSystemInstructions(providerId, input);
      expect(result.systemText).toBe('');
      expect(result.messages.map((message) => message.role)).toEqual(['user', 'system', 'user']);
      const merged = result.messages[1]!;
      const text = merged.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      expect(text).toBe('FIRST\n\nSECOND');
      expect(JSON.stringify(input)).toBe(snapshot);

      // Normal adapter input starts with system: the merged block stays first.
      const leading = normalizeSystemInstructions(providerId, [system('FIRST'), user('hi'), system('SECOND')]);
      expect(leading.messages.map((message) => message.role)).toEqual(['system', 'user']);
      expect(JSON.stringify(leading.messages[0])).toContain('FIRST');
      expect(JSON.stringify(leading.messages[0])).toContain('SECOND');
    }
  });

  it('handles no system messages without inventing one', () => {
    const result = normalizeSystemInstructions('openai', [user('hi')]);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.role).toBe('user');
    expect(normalizeSystemInstructions('anthropic', [user('hi')]).systemText).toBe('');
  });
});

describe('wire-level core prompt delivery', () => {
  it('OpenAI gets one leading system message with the core prompt and secondary block', async () => {
    const { url, body } = await send('openai', MESSAGES);
    expect(url).toContain('/chat/completions');
    const messages = messagesOf(body);
    expect(messages.filter((message) => message.role === 'system')).toHaveLength(1);
    expect(messages[0]?.role).toBe('system');
    const serialized = JSON.stringify(messages[0]);
    expect(serialized).toContain(CORE_MARKER);
    expect(serialized).toContain(SECOND_BLOCK);
    expect(messages.some((message) => message.role === 'developer')).toBe(false);
    expect(messages.at(-1)?.role).toBe('user');
  });

  it('OpenAI-compatible providers get the same single leading system message', async () => {
    for (const provider of ['mistral', 'groq'] as const) {
      vi.unstubAllGlobals();
      const { url, body } = await send(provider, MESSAGES);
      expect(url).toContain('/chat/completions');
      const messages = messagesOf(body);
      expect(messages.filter((message) => message.role === 'system'), provider).toHaveLength(1);
      expect(messages[0]?.role).toBe('system');
      expect(JSON.stringify(messages[0])).toContain(CORE_MARKER);
      expect(JSON.stringify(messages[0])).toContain(SECOND_BLOCK);
      expect(messages.some((message) => message.role === 'developer')).toBe(false);
    }
  });

  it('Anthropic gets the core prompt in the top-level system parameter, outside messages', async () => {
    const { url, body } = await send('anthropic', MESSAGES);
    expect(url).toContain('/v1/messages');
    expect(body.system).toBeDefined();
    const serialized = JSON.stringify(body.system);
    expect(serialized).toContain(CORE_MARKER);
    expect(serialized).toContain(SECOND_BLOCK);
    const messages = messagesOf(body);
    expect(messages.some((message) => message.role === 'system')).toBe(false);
    expect(messages[0]?.role).toBe('user');
  });

  it('Google Gemini gets the core prompt in systemInstruction outside contents', async () => {
    const { body } = await send('google', MESSAGES);
    expect(body.systemInstruction).toBeDefined();
    const serialized = JSON.stringify(body.systemInstruction);
    expect(serialized).toContain(CORE_MARKER);
    expect(serialized).toContain(SECOND_BLOCK);
    const contents = (body.contents as Array<Record<string, unknown>>) ?? [];
    expect(contents.some((content) => content.role === 'system')).toBe(false);
    expect(contents[0]?.role).toBe('user');
  });

  it('Cohere gets one leading system message and keeps its Chat v2 shape', async () => {
    const { url, body } = await send('cohere', MESSAGES);
    expect(url).toContain('/v2/chat');
    const messages = messagesOf(body);
    expect(messages.filter((message) => message.role === 'system')).toHaveLength(1);
    expect(messages[0]?.role).toBe('system');
    expect(JSON.stringify(messages[0])).toContain(CORE_MARKER);
    expect(JSON.stringify(messages[0])).toContain(SECOND_BLOCK);
    expect(body.stream).toBe(true);
  });

  it('keeps tool schemas in the API tools field, not in the prompt text', async () => {
    const tools = [{ name: 'web_search', input_schema: { type: 'object', properties: {} } }];
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {};
      return new Response(
        new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }));
    const request: StreamRequest = {
      model: modelFor('anthropic'),
      messages: MESSAGES,
      parameters: { ...DEFAULT_PARAMETERS },
      tools,
    };
    for await (const _event of getAdapter('anthropic').stream('test-key', request)) { /* capture */ }

    expect(Array.isArray(body.tools)).toBe(true);
    expect((body.tools as Array<Record<string, unknown>>)[0]?.name).toBe('web_search');
    expect(JSON.stringify(body.system)).not.toContain('input_schema');
  });
});
