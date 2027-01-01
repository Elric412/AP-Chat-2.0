/**
 * Browser-only provider client for optional deep extraction.
 *
 * Kept separate from the live orchestrator and the service so neither has to
 * import the other's module graph. The key is read from the vault per call and
 * never leaves this closure.
 */

import { getAdapter } from '../../adapters/registry';
import { isServerGeminiConfigured } from '../../adapters/provider-fetch';
import type { LlmClient, LlmRequest } from './llm';
import type { ProviderId } from '../../types/models';
import type { InferenceParameters } from '../../types/parameters';
import { getDecryptedKey } from '../../vault/vault-manager';
import type { LiveLlm, LiveModel } from './live';

const EXTRACTION_TIMEOUT_MS = 20_000;
const EXTRACTION_MAX_OUTPUT_TOKENS = 4096;

export async function createProviderClient(model: LiveModel): Promise<LiveLlm | null> {
  const providerId = model.providerId as ProviderId;
  const vaultKey = await getDecryptedKey(providerId).catch(() => null);
  const canUseProxy = !vaultKey && providerId === 'google' && (await isServerGeminiConfigured().catch(() => false));
  if (!vaultKey && !canUseProxy) return null;
  const apiKey = vaultKey ?? '';

  const adapter = getAdapter(providerId);
  const client: LlmClient = {
    async complete(request: LlmRequest): Promise<string> {
      const streamOnce = async (responseFormat: 'json' | 'text'): Promise<string> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), EXTRACTION_TIMEOUT_MS);
        const abort = () => controller.abort();
        request.signal?.addEventListener('abort', abort, { once: true });

        let text = '';
        try {
          for await (const event of adapter.stream(apiKey, {
            model: model.modelId,
            messages: [
              { role: 'system', content: [{ type: 'text', text: request.system }] },
              { role: 'user', content: [{ type: 'text', text: request.user }] },
            ],
            parameters: extractionParameters(responseFormat),
            signal: controller.signal,
          })) {
            if (event.type === 'delta_text' && event.content) text += event.content;
            if (event.type === 'error') {
              throw new Error(event.error?.message ?? 'Extraction request failed');
            }
          }
        } finally {
          clearTimeout(timer);
          request.signal?.removeEventListener('abort', abort);
        }
        return text;
      };

      if (request.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const preferredFormat: 'json' | 'text' = request.responseFormat === 'json' ? 'json' : 'text';
      try {
        const text = await streamOnce(preferredFormat);
        if (text.trim()) return text;
      } catch (error) {
        if (request.signal?.aborted || preferredFormat === 'text') throw error;
      }

      if (preferredFormat === 'json' && !request.signal?.aborted) {
        const fallbackText = await streamOnce('text');
        if (fallbackText.trim()) return fallbackText;
      }

      throw new Error('Extraction model returned no text');
    },
  };

  return { client, modelId: model.modelId };
}

export function extractionParameters(responseFormat: 'json' | 'text' = 'json'): InferenceParameters {
  return {
    temperature: 0,
    topP: null,
    topK: null,
    frequencyPenalty: null,
    presencePenalty: null,
    repetitionPenalty: null,
    minP: null,
    maxOutputTokens: EXTRACTION_MAX_OUTPUT_TOKENS,
    stopSequences: [],
    seed: null,
    responseFormat,
    thinkingEnabled: false,
    thinkingLevel: 'low',
    streamEnabled: true,
  };
}
