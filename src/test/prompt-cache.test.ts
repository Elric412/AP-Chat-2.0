/**
 * Prompt-prefix caching.
 *
 * The registry declared `cachingConfig` and the adapter read
 * `cache_read_input_tokens`, but no request carried a breakpoint. These tests
 * pin the decision (who gets breakpoints, and when) and the exact wire shape.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MIN_EXPLICIT_CACHE_TOKENS,
  planPromptCache,
  promptCacheMechanism,
  withAnthropicCacheBreakpoints,
} from '../engine/prompt-cache';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { MODEL_REGISTRY } from '../constants/model-registry';
import type { StreamRequest } from '../adapters/types';

describe('provider mechanisms', () => {
  it('marks Anthropic as explicit and OpenAI/Google as automatic', () => {
    expect(promptCacheMechanism('anthropic')).toBe('explicit-breakpoints');
    expect(promptCacheMechanism('openai')).toBe('automatic-prefix');
    expect(promptCacheMechanism('google')).toBe('automatic-prefix');
  });

  it('treats an unknown provider as unsupported rather than guessing', () => {
    expect(promptCacheMechanism('some-new-provider')).toBe('none');
  });
});

describe('planPromptCache', () => {
  it('annotates an Anthropic prefix that is worth caching', () => {
    const plan = planPromptCache({ providerId: 'anthropic', systemTokens: 2_500, toolTokens: 900 });

    expect(plan.annotate).toBe(true);
    expect(plan.breakpoints).toEqual(['tools', 'system']);
    expect(plan.stableTokens).toBe(3_400);
  });

  it('skips a prefix below the provider minimum and says why', () => {
    const plan = planPromptCache({ providerId: 'anthropic', systemTokens: 400, toolTokens: 0 });

    expect(plan.annotate).toBe(false);
    expect(plan.reason).toContain(String(MIN_EXPLICIT_CACHE_TOKENS));
  });

  it('never annotates automatic or unsupported providers', () => {
    for (const providerId of ['openai', 'google', 'unknown']) {
      const plan = planPromptCache({ providerId, systemTokens: 10_000, toolTokens: 10_000 });
      expect(plan.annotate).toBe(false);
    }
  });

  it('respects a model that reports no caching support', () => {
    const plan = planPromptCache({
      providerId: 'anthropic',
      systemTokens: 10_000,
      toolTokens: 0,
      supportsCaching: false,
    });

    expect(plan.mechanism).toBe('none');
    expect(plan.annotate).toBe(false);
  });
});

describe('withAnthropicCacheBreakpoints', () => {
  const plan = planPromptCache({ providerId: 'anthropic', systemTokens: 3_000, toolTokens: 500 });

  it('marks the system prompt and the last real tool', () => {
    const tools = [
      { name: 'a', input_schema: { type: 'object' } },
      { name: 'b', input_schema: { type: 'object' } },
    ];
    const body = withAnthropicCacheBreakpoints('system text', tools, plan);

    expect(Array.isArray(body.system)).toBe(true);
    const system = body.system as Array<Record<string, unknown>>;
    expect(system.at(-1)).toMatchObject({ type: 'text', text: 'system text', cache_control: { type: 'ephemeral' } });
    expect(body.tools?.[0]).not.toHaveProperty('cache_control');
    expect(body.tools?.[1]).toMatchObject({ name: 'b', cache_control: { type: 'ephemeral' } });
  });

  it('leaves server tools alone and marks the last function tool', () => {
    const tools = [
      { name: 'mine', input_schema: { type: 'object' } },
      { type: 'web_search_20250305', name: 'web_search' },
    ];
    const body = withAnthropicCacheBreakpoints(undefined, tools, plan);

    expect(body.tools?.[0]).toMatchObject({ name: 'mine', cache_control: { type: 'ephemeral' } });
    expect(body.tools?.[1]).not.toHaveProperty('cache_control');
    expect(body.system).toBeUndefined();
  });

  it('returns the request untouched when the plan says not to annotate', () => {
    const tools = [{ name: 'a', input_schema: { type: 'object' } }];
    const body = withAnthropicCacheBreakpoints('system text', tools, { ...plan, annotate: false });

    expect(body.system).toBe('system text');
    expect(body.tools).toBe(tools);
  });
});

describe('Anthropic request body', () => {
  afterEach(() => vi.unstubAllGlobals());

  const model = MODEL_REGISTRY.find((entry) => entry.providerId === 'anthropic')!;

  async function send(request: StreamRequest): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }),
        text: async () => '',
      } as unknown as Response;
    }));

    for await (const _event of anthropicAdapter.stream('test-key', request)) {
      // Drain: the body is captured before the stream is read.
    }
    return body;
  }

  it('sends cache_control on a long stable prefix', async () => {
    const body = await send({
      model: model.id,
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Instruction. '.repeat(900) }] },
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ],
      tools: [{ name: 'web_search', description: 'search', input_schema: { type: 'object', properties: {} } }],
    });

    expect(Array.isArray(body.system)).toBe(true);
    const system = body.system as Array<Record<string, unknown>>;
    expect(system.at(-1)?.cache_control).toEqual({ type: 'ephemeral' });
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools.at(-1)?.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('sends a plain string when the prefix is too short to cache', async () => {
    const body = await send({
      model: model.id,
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Be brief.' }] },
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ],
    });

    expect(typeof body.system).toBe('string');
    expect(JSON.stringify(body)).not.toContain('cache_control');
  });
});
