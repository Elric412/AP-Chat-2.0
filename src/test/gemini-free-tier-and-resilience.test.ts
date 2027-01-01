// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { findModel } from '../constants/model-registry';
import { resolveParameters } from '../engine/parameter-resolver';
import { googleAdapter } from '../adapters/google/adapter';
import { isModelAvailable } from '../lib/model-availability';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import { runChatTurn } from '../agent/runner';
import { useAppStore } from '../store';
import { useAvailableProviders } from '../hooks/use-available-providers';
import { resetServerCapabilitiesCache } from '../adapters/provider-fetch';

function sseResponse(lines: string[]): Response {
  const payload = lines.join('\n');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

afterEach(() => {
  resetServerCapabilitiesCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Gemini 4 parameters and empty stream diagnostics', () => {
  it('omits deprecated sampling params and uppercases thinkingLevel for gemini-4-argon', async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) {
        capturedBody = JSON.parse(init.body) as Record<string, unknown>;
      }
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}',
        '',
      ]);
    }));

    const argon = findModel('gemini-4-argon')!;
    const params = {
      ...resolveParameters({ temperature: 0.7, topP: 0.9, topK: 40, presencePenalty: 0.5 }, argon),
      thinkingEnabled: true,
      thinkingLevel: 'low' as const,
    };

    const events = [];
    for await (const ev of googleAdapter.stream('test-key', {
      model: 'gemini-4-argon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      parameters: params,
    })) {
      events.push(ev);
    }

    const genConfig = capturedBody.generationConfig as Record<string, unknown>;
    expect(genConfig.temperature).toBeUndefined();
    expect(genConfig.topP).toBeUndefined();
    expect(genConfig.topK).toBeUndefined();
    expect(genConfig.presencePenalty).toBeUndefined();
    expect(genConfig.thinkingConfig).toEqual({
      thinkingLevel: 'LOW',
      includeThoughts: true,
    });
    expect(events.some((e) => e.type === 'delta_text' && e.content === 'ok')).toBe(true);
  });

  it('emits an explicit error instead of silent message_end when Gemini returns no output', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        'data: {"candidates":[{"finishReason":"SAFETY"}]}',
        '',
      ]),
    ));

    const events = [];
    for await (const ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false },
    })) {
      events.push(ev);
    }

    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent).toBeDefined();
    expect(errorEvent?.error?.type).toBe('content_policy');
    expect(errorEvent?.error?.message).toMatch(/SAFETY/);
    expect(events.some((e) => e.type === 'message_end')).toBe(false);
  });
});

describe('runner transient zero-output retry', () => {
  it('retries a 503 failure with zero output and returns the recovered response', async () => {
    let attempts = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey: string, _req: StreamRequest) {
        attempts += 1;
        if (attempts === 1) {
          yield {
            type: 'error',
            error: {
              type: 'server',
              message: 'This model is currently experiencing high demand (503 UNAVAILABLE).',
              retryable: true,
              httpStatus: 503,
              providerId: 'google',
            },
          };
          return;
        }
        yield { type: 'delta_text', content: 'Recovered reply' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const result = await runChatTurn({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      tools: [],
      adapter,
      resolveApiKey: async () => 'test-key',
      context: { conversationId: 'conv-retry', signal: controller.signal, emit: () => undefined },
      maxIterations: 1,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(attempts).toBe(2);
    expect(result.text).toBe('Recovered reply');
  });

  it('does not retry a hard quota failure', async () => {
    let attempts = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream() {
        attempts += 1;
        yield {
          type: 'error',
          error: {
            type: 'rate_limit',
            message: 'You exceeded your current quota (RESOURCE_EXHAUSTED).',
            retryable: false,
            httpStatus: 429,
            providerId: 'google',
          },
        };
      },
    };

    const controller = new AbortController();
    await expect(
      runChatTurn({
        provider: 'google',
        model: 'gemini-3.1-pro-preview',
        parameters: DEFAULT_PARAMETERS,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        tools: [],
        adapter,
        resolveApiKey: async () => 'test-key',
        context: { conversationId: 'conv-quota', signal: controller.signal, emit: () => undefined },
        maxIterations: 1,
        nativeTools: true,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/quota/i);

    expect(attempts).toBe(1);
  });
});

describe('AI Studio free-tier availability', () => {
  it('marks google available without vault keys when /api/health reports geminiConfigured: true', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/api/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            geminiProxy: true,
            geminiConfigured: true,
            defaultFreeModel: 'gemini-3.1-flash-lite',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }));

    useAppStore.setState((state) => {
      state.keyRecords = [];
      state.vaultLoading = false;
      state.vaultStatus = 'unlocked';
    });

    const { result } = renderHook(() => useAvailableProviders());
    await waitFor(() => {
      expect(result.current?.has('google')).toBe(true);
    });
    expect(isModelAvailable('google', result.current)).toBe(true);
  });
});
