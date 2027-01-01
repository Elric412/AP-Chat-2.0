/**
 * Browser research-model factory.
 *
 * Keys stay in the vault: the adapter resolves the key only when a model call
 * is actually made, and never copies it into research state or a prompt.
 */

import { isServerGeminiConfigured, isServerGeminiProxyAvailable } from '../adapters/provider-fetch';
import { getAdapter } from '../adapters/registry';
import type { ProviderId } from '../types/models';
import type { InferenceParameters } from '../types/parameters';
import { getDecryptedKey } from '../vault/vault-manager';
import { createResearchModel } from './model-adapter';
import type { ResearchModel } from './types';

export function createBrowserResearchModel(
  providerId: ProviderId,
  modelId: string,
  parameters: InferenceParameters,
  personalization?: string | null,
  corePrompt?: string | null,
): ResearchModel {
  let resolved: { apiKey: string } | null = null;

  return {
    id: modelId,
    async complete(request) {
      if (!resolved) {
        const apiKey = await getDecryptedKey(providerId);
        const canUseSharedGemini =
          apiKey === null
          && providerId === 'google'
          && (await isServerGeminiProxyAvailable().catch(() => false))
          && (await isServerGeminiConfigured().catch(() => false));
        if (apiKey === null && providerId !== 'ollama' && !canUseSharedGemini) {
          throw new Error(`No API key is available for ${providerId}; using the deterministic research plan.`);
        }
        resolved = { apiKey: apiKey ?? '' };
      }
      return createResearchModel({
        adapter: getAdapter(providerId),
        apiKey: resolved.apiKey,
        modelId,
        parameters,
        personalization,
        corePrompt,
      }).complete(request);
    },
  };
}
