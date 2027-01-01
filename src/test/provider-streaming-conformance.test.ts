import { describe, expect, it } from 'vitest';
import { getAdapter, getAvailableProviders } from '../adapters/registry';
import type { ProviderId } from '../types/models';

const PROVIDERS: ProviderId[] = [
  'openai', 'anthropic', 'google', 'mistral', 'groq', 'cohere',
  'together', 'ollama', 'kimi', 'openrouter', 'opencode',
];

describe('provider streaming conformance — adapter surface', () => {
  it('registry exposes all eleven providers', () => {
    const available = getAvailableProviders().slice().sort();
    expect(available).toEqual(PROVIDERS.slice().sort());
  });

  for (const provider of PROVIDERS) {
    it(`${provider} adapter exposes a stable providerId`, () => {
      const adapter = getAdapter(provider);
      expect(adapter.providerId).toBe(provider);
    });

    it(`${provider} adapter exposes stream and validateKey`, () => {
      const adapter = getAdapter(provider);
      expect(typeof adapter.stream).toBe('function');
      expect(typeof adapter.validateKey).toBe('function');
    });

    it(`${provider} stream is an async generator factory`, () => {
      const adapter = getAdapter(provider);
      // Calling stream must return an async iterable without throwing synchronously.
      const result = adapter.stream('test-key', {
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: {} as never,
      });
      expect(typeof result?.[Symbol.asyncIterator]).toBe('function');
    });
  }
});