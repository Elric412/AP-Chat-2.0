import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import { runAgentLLM } from '../swarm/agent-llm';
import {
  clearProviderCallLog,
  getProviderCallsForRun,
  resetSchedulers,
} from '../swarm/providers/model-request-scheduler';
import type { ProviderId } from '../types/models';

const { adapterFor } = vi.hoisted(() => ({ adapterFor: new Map<string, ProviderAdapter>() }));

vi.mock('../adapters/registry', () => ({
  getAdapter: (providerId: ProviderId) => {
    const adapter = adapterFor.get(providerId);
    if (!adapter) throw new Error(`No fake adapter registered for ${providerId}`);
    return adapter;
  },
}));

function fakeAdapter(
  providerId: ProviderId,
  handler: (req: StreamRequest, attempt: number) => NormalizedStreamEvent[],
): ProviderAdapter & { calls: number } {
  const state = { calls: 0 };
  const adapter: ProviderAdapter & { calls: number } = {
    providerId,
    get calls() { return state.calls; },
    async *stream(_apiKey: string, req: StreamRequest) {
      state.calls += 1;
      for (const event of handler(req, state.calls)) yield event;
    },
    async validateKey() { return true; },
  };
  return adapter;
}

function freeTierError(): NormalizedStreamEvent {
  return {
    type: 'error',
    error: {
      type: 'rate_limit',
      message: 'Upstream rate limit for liquid/lfm-3-1.7b:free',
      retryable: true,
      httpStatus: 429,
      providerId: 'openrouter',
      failureKind: 'free_tier_rate_limit',
      retryDomain: 'free_tier',
      retryAfterMs: 5_000,
    },
  };
}

function okStream(text: string): NormalizedStreamEvent[] {
  return [
    { type: 'delta_text', content: text },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 5, thinkingTokens: 0, cachedTokens: 0, totalTokens: 10 } },
    { type: 'message_end', finishReason: 'stop' },
  ];
}

const signal = () => new AbortController().signal;

beforeEach(() => {
  adapterFor.clear();
  resetSchedulers();
  clearProviderCallLog();
});

describe('runAgentLLM provider fallback and tracing', () => {
  it('falls back to a configured compatible provider after a free-tier 429 and records the decision', async () => {
    const openrouter = fakeAdapter('openrouter', () => [freeTierError()]);
    const openai = fakeAdapter('openai', () => okStream('fallback result'));
    adapterFor.set('openrouter', openrouter);
    adapterFor.set('openai', openai);

    const res = await runAgentLLM({
      provider: 'openrouter',
      model: 'liquid/lfm-3-1.7b:free',
      apiKey: 'or-key',
      parameters: {},
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      signal: signal(),
      fallbackModels: [{ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'oa-key' }],
      diagnostics: { component: 'swarm-verifier', operation: 'swarm.verification.model_call', stage: 'verification', runId: 'run-fallback' },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.text).toBe('fallback result');
    expect(res.value.modelUsed).toEqual({ provider: 'openai', model: 'gpt-4o-mini' });
    expect(res.value.fallbackUsed).toBe(true);
    expect(openrouter.calls).toBe(1);
    expect(openai.calls).toBe(1);

    const traces = getProviderCallsForRun('run-fallback');
    const failed = traces.find((t) => t.provider === 'openrouter');
    expect(failed).toMatchObject({ failureKind: 'free_tier_rate_limit', httpStatus: 429, retryable: true });
    expect(failed?.fallbackDecision).toBe('fallback:openai/gpt-4o-mini');
    expect(traces.some((t) => t.provider === 'openai' && !t.errorCategory)).toBe(true);
  });

  it('does not retry or fall back on a permanent auth error', async () => {
    const openai = fakeAdapter('openai', () => [{
      type: 'error',
      error: {
        type: 'auth',
        message: 'Invalid API key',
        retryable: false,
        httpStatus: 401,
        providerId: 'openai',
        failureKind: 'auth',
        retryDomain: 'none',
      },
    }]);
    const anthropic = fakeAdapter('anthropic', () => okStream('should not run'));
    adapterFor.set('openai', openai);
    adapterFor.set('anthropic', anthropic);

    const res = await runAgentLLM({
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'bad-key',
      parameters: {},
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      signal: signal(),
      fallbackModels: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'ant-key' }],
      maxAttempts: 3,
      diagnostics: { runId: 'run-auth' },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe('provider_error');
    if (res.error.kind !== 'provider_error') return;
    expect(res.error.classified.failureKind).toBe('auth');
    expect(openai.calls).toBe(1);
    expect(anthropic.calls).toBe(0);
  });

  it('reports an error when no compatible fallback succeeds instead of inventing a model', async () => {
    const openrouter = fakeAdapter('openrouter', () => [freeTierError()]);
    adapterFor.set('openrouter', openrouter);
    const res = await runAgentLLM({
      provider: 'openrouter',
      model: 'liquid/lfm-3-1.7b:free',
      apiKey: 'or-key',
      parameters: {},
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      signal: signal(),
      maxAttempts: 1,
      diagnostics: { runId: 'run-none' },
    });
    expect(res.ok).toBe(false);
    expect(openrouter.calls).toBe(1);
  });
});
