/**
 * OpenCode Zen Provider Adapter
 *
 * OpenCode's Zen gateway exposes an OpenAI-compatible /chat/completions
 * surface at https://opencode.ai/zen/v1 with bearer auth. Model ids are
 * namespaced with a leading `~` (e.g. `~deepseek/deepseek-v4-flash-latest`).
 */

import { createOpenAICompatAdapter } from '../openai-compat/create-adapter';
import { PROVIDER_META } from '../../constants/provider-meta';

export const opencodeAdapter = createOpenAICompatAdapter({
  providerId: 'opencode',
  baseUrl: PROVIDER_META.opencode.baseUrl,
  authHeader: (key) => ({ Authorization: `Bearer ${key}` }),
  supportsVision: true,
});
