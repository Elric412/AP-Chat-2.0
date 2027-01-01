import { describe, it, expect, vi } from 'vitest';

import { resolveThinkingValue, thinkingConfigFor } from '../adapters/reasoning';
import { googleAdapter } from '../adapters/google/adapter';
import { openaiAdapter } from '../adapters/openai/adapter';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderAdapter } from '../adapters/types';
import type { InferenceParameters } from '../types/parameters';

describe('resolveThinkingValue', () => {
  it('uses the budget the model declares, not the model class in general', () => {
    // Gemini 2.5 Flash stops at 16384; the old hardcoded map sent 32768/65536.
    expect(resolveThinkingValue('gemini-2.5-flash', 'high')).toBe(16384);
    expect(resolveThinkingValue('gemini-2.5-pro', 'high')).toBe(32768);
    expect(resolveThinkingValue('gemini-3.1-flash-lite', 'medium')).toBe(2048);
  });

  it('steps down to the highest level the model declares', () => {
    // o3 declares low/medium/high only — it must never receive the top stop.
    expect(resolveThinkingValue('o3-2025-04-16', 'x-high')).toBe('high');
    expect(resolveThinkingValue('gpt-5.4-2026-03', 'x-high')).toBe('x-high');
    expect(resolveThinkingValue('gemini-2.5-flash', 'x-high')).toBe(16384);
  });

  it('treats auto as the default level and clamps to the declared minimum', () => {
    expect(resolveThinkingValue('claude-sonnet-5', 'auto')).toBe(
      resolveThinkingValue('claude-sonnet-5', 'medium'),
    );
    const config = thinkingConfigFor('claude-opus-4-6');
    const budget = resolveThinkingValue('claude-opus-4-6', 'x-high') as number;
    expect(budget).toBeLessThanOrEqual(config?.maxBudgetTokens as number);
    expect(budget).toBeGreaterThanOrEqual(config?.minBudgetTokens as number);
  });

  it('reports nothing for a model it does not describe', () => {
    expect(resolveThinkingValue('custom:my-model', 'high')).toBeUndefined();
  });
});

function emptySse(): Response {
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({ start: (controller) => controller.close() }),
    text: async () => '',
  } as unknown as Response;
}

/** Drains one adapter call and returns the JSON body it put on the wire. */
async function captureBody(
  adapter: ProviderAdapter,
  model: string,
  thinkingLevel: InferenceParameters['thinkingLevel'],
): Promise<Record<string, never> | Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return emptySse();
    }),
  );
  try {
    const stream = adapter.stream('test-key', {
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: true, thinkingLevel },
    });
    // The mocked response ends immediately; draining settles the generator.
    for await (const _event of stream) {
      /* no events expected */
    }
  } finally {
    vi.unstubAllGlobals();
  }
  return bodies[0];
}

describe('thinking reaches the wire', () => {
  it('sends Gemini its declared budget and asks for thought summaries', async () => {
    const body = await captureBody(googleAdapter, 'gemini-2.5-flash', 'high');

    expect((body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingBudget: 16384,
      includeThoughts: true,
    });
  });

  it('never sends Gemini a budget above the model scale', async () => {
    const body = await captureBody(googleAdapter, 'gemini-2.5-flash', 'x-high');

    expect((body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingBudget: 16384,
      includeThoughts: true,
    });
  });

  it('spells an OpenAI effort the way the provider expects', async () => {
    const body = await captureBody(openaiAdapter, 'gpt-5.4-2026-03', 'x-high');

    expect(body.reasoning_effort).toBe('xhigh');
  });

  it('steps a model that stops at high down for OpenAI', async () => {
    const body = await captureBody(openaiAdapter, 'o3-2025-04-16', 'x-high');

    expect(body.reasoning_effort).toBe('high');
  });

  it('keeps Anthropic max_tokens above the thinking budget without exceeding the model ceiling', async () => {
    const body = await captureBody(anthropicAdapter, 'claude-sonnet-5', 'x-high');
    const thinking = body.thinking as { type: string; budget_tokens: number };

    // The model declares a 16,384 output ceiling, so the declared 65,536 budget
    // is capped below it; max_tokens must still be strictly larger.
    expect(thinking.type).toBe('enabled');
    expect(thinking.budget_tokens).toBeLessThanOrEqual(16_384 - 1024);
    expect(body.max_tokens as number).toBe(16_384);
    expect(body.max_tokens as number).toBeGreaterThan(thinking.budget_tokens);
  });
});
