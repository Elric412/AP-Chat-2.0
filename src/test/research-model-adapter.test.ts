import { describe, it, expect } from 'vitest';

import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { InferenceParameters } from '../types/parameters';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { completeWithProvider, createResearchModel } from '../research/model-adapter';
import { credentialScope, governorFor } from '../engine/provider-governor';

function adapter(events: NormalizedStreamEvent[], seen?: StreamRequest[]): ProviderAdapter {
  return {
    providerId: 'openai' as ProviderAdapter['providerId'],
    async validateKey() {
      return true;
    },
    async *stream(_apiKey: string, request: StreamRequest) {
      seen?.push(request);
      for (const event of events) yield event;
    },
  };
}

const parameters: InferenceParameters = {
  ...DEFAULT_PARAMETERS,
  temperature: 0.2,
  maxOutputTokens: 1000,
  topP: 0.9,
};

describe('research model adapter', () => {
  it('collects streamed text and forwards the request as a non-streaming completion', async () => {
    const seen: StreamRequest[] = [];
    const model = createResearchModel({
      adapter: adapter(
        [
          { type: 'delta_text', content: 'First sentence. ' },
          { type: 'delta_text', content: 'Second sentence.' },
        ],
        seen,
      ),
      apiKey: 'test-key',
      modelId: 'test-model',
      parameters,
    });

    const result = await model.complete({
      system: 'Be precise.',
      prompt: 'Summarise the evidence.',
      maxTokens: 250,
    });

    expect(result).toBe('First sentence. Second sentence.');
    expect(model.id).toBe('test-model');
    expect(seen).toHaveLength(1);
    expect(seen[0].model).toBe('test-model');
    expect(seen[0].parameters.streamEnabled).toBe(true);
    expect(seen[0].parameters.maxOutputTokens).toBe(250);
    expect(seen[0].messages.map((message) => message.role)).toEqual(['system', 'user']);
  });

  it('throws the provider error instead of returning a partial or fabricated answer', async () => {
    await expect(
      completeWithProvider(
        {
          adapter: adapter([
            { type: 'delta_text', content: 'partial' },
            {
              type: 'error',
              error: {
                type: 'provider_outage',
                message: 'provider unavailable',
                retryable: true,
                providerId: 'openai',
              },
            },
          ]),
          apiKey: 'test-key',
          modelId: 'test-model',
          parameters,
        },
        { system: 'system', prompt: 'prompt' },
      ),
    ).rejects.toThrow('provider unavailable');
  });

  it('holds a per-credential governor slot for the whole completion', async () => {
    // A research write used to call the provider directly, so it bypassed the
    // concurrency limit shared with the agent loop and swarm nodes.
    const apiKey = 'research-governor-key';
    const governor = governorFor(credentialScope('openai', apiKey));
    let activeDuringRequest = -1;
    const gated: ProviderAdapter = {
      providerId: 'openai' as ProviderAdapter['providerId'],
      async validateKey() {
        return true;
      },
      async *stream() {
        activeDuringRequest = governor.active;
        yield { type: 'delta_text', content: 'ok' } as NormalizedStreamEvent;
      },
    };

    const text = await completeWithProvider(
      { adapter: gated, apiKey, modelId: 'test-model', parameters },
      { system: 'system', prompt: 'prompt' },
    );

    expect(text).toBe('ok');
    expect(activeDuringRequest).toBe(1);
    expect(governor.active).toBe(0);
  });

  it('keeps the deterministic fallback available when no model is configured', () => {
    // The engine treats a missing model as "no advisor"; it must not invent one.
    const model = createResearchModel({
      adapter: adapter([]),
      apiKey: '',
      modelId: 'unused',
      parameters,
    });
    expect(model.id).toBe('unused');
    expect(typeof model.complete).toBe('function');
  });
});
