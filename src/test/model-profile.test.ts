import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelProfileFor, wireModelId } from '../engine/model-profile';
import { resolveParameters } from '../engine/parameter-resolver';
import { findModel } from '../constants/model-registry';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { googleAdapter } from '../adapters/google/adapter';
import type { StreamMessage } from '../adapters/types';

vi.mock('../adapters/provider-fetch', () => ({
  isServerApiAvailable: async () => false,
  isServerGeminiProxyAvailable: async () => false,
  getServerCapabilities: async () => ({ api: false, geminiProxy: false }),
}));

const userMessage: StreamMessage = {
  role: 'user',
  content: [{ type: 'text', text: 'hello' }],
};

type Captured = { url: string; body: Record<string, unknown> };

let captured: Captured[] = [];

function sse(body: string): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const ANTHROPIC_OK = [
  'data: {"type":"message_start","message":{"usage":{"input_tokens":3}}}',
  '',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n');

const GOOGLE_OK = [
  'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}',
  '',
  '',
].join('\n');

beforeEach(() => {
  captured = [];
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: unknown }) => {
    const url = typeof input === 'string' ? input : String(input);
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    captured.push({ url, body });
    return sse(url.includes('anthropic') ? ANTHROPIC_OK : GOOGLE_OK);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function drain(stream: AsyncGenerator<unknown>): Promise<void> {
  for await (const _event of stream) {
    // Exhaust the generator so the request is actually made.
  }
}

describe('model profile', () => {
  it('strips provider and models prefixes exactly once', () => {
    expect(wireModelId('google', 'google/gemini-3.8-flash')).toBe('gemini-3.8-flash');
    expect(wireModelId('google', 'models/gemini-3.8-flash')).toBe('gemini-3.8-flash');
    expect(wireModelId('anthropic', 'claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(wireModelId('openai', 'anthropic/claude-opus-4-6')).toBe('anthropic/claude-opus-4-6');
  });

  it('reads ceilings and thinking parameters from the registry', () => {
    const claude = modelProfileFor('anthropic', 'claude-opus-4-6');
    expect(claude.known).toBe(true);
    expect(claude.maxOutputTokens).toBe(findModel('claude-opus-4-6')?.maxOutputTokens);

    expect(modelProfileFor('google', 'gemini-4-argon').thinking?.parameterName).toBe('thinkingLevel');
    expect(modelProfileFor('google', 'gemini-3.8-flash').thinking?.parameterName).toBe('thinkingBudget');
  });

  it('marks an undescribed model as unknown instead of inventing facts', () => {
    const unknown = modelProfileFor('google', 'google/gemini-99-imaginary');
    expect(unknown.known).toBe(false);
    expect(unknown.wireId).toBe('gemini-99-imaginary');
    expect(unknown.maxOutputTokens).toBeNull();
    expect(unknown.thinking).toBeNull();
  });
});

describe('anthropic request body', () => {
  it('sends the selected model and the profile ceiling', async () => {
    const model = findModel('claude-opus-4-6')!;
    await drain(
      anthropicAdapter.stream('test-key', {
        model: 'claude-opus-4-6',
        messages: [userMessage],
        parameters: resolveParameters({}, model),
      }),
    );

    const body = captured[0]?.body;
    expect(body?.model).toBe('claude-opus-4-6');
    expect(body?.max_tokens).toBe(model.maxOutputTokens);
  });

  it('falls back to its own ceiling only when the registry declares none', async () => {
    await drain(
      anthropicAdapter.stream('test-key', {
        model: 'claude-unlisted-model',
        messages: [userMessage],
        parameters: resolveParameters({}, findModel('claude-opus-4-6')!),
      }),
    );

    expect(captured[0]?.body?.max_tokens).toBe(8192);
  });
});

describe('google request body', () => {
  it('sends the selected model verbatim', async () => {
    const model = findModel('gemini-3.1-pro-preview')!;
    await drain(
      googleAdapter.stream('test-key', {
        model: 'gemini-3.1-pro-preview',
        messages: [userMessage],
        parameters: resolveParameters({}, model),
      }),
    );

    expect(captured[0]?.url).toContain('/models/gemini-3.1-pro-preview:streamGenerateContent');
    expect(captured[0]?.body).not.toHaveProperty('model');
  });

  it('uses the model-declared thinking parameter, not its name', async () => {
    const argon = findModel('gemini-4-argon')!;
    await drain(
      googleAdapter.stream('test-key', {
        model: 'gemini-4-argon',
        messages: [userMessage],
        parameters: { ...resolveParameters({}, argon), thinkingEnabled: true },
      }),
    );

    const config = (captured[0]?.body?.generationConfig as Record<string, unknown>)?.thinkingConfig;
    expect(config).toHaveProperty('thinkingLevel');
    expect(config).not.toHaveProperty('thinkingBudget');
  });

  it('uses a numeric budget for a 3-series model', async () => {
    const flash = findModel('gemini-3.8-flash')!;
    await drain(
      googleAdapter.stream('test-key', {
        model: 'gemini-3.8-flash',
        messages: [userMessage],
        parameters: { ...resolveParameters({}, flash), thinkingEnabled: true },
      }),
    );

    const config = (captured[0]?.body?.generationConfig as Record<string, unknown>)?.thinkingConfig;
    expect(config).toHaveProperty('thinkingBudget');
    expect(typeof (config as Record<string, unknown>).thinkingBudget).toBe('number');
  });
});
