/**
 * Prompt-prefix caching.
 *
 * Every Anthropic entry in the model registry declares `cachingConfig`, and the
 * stream reader already reports `cache_read_input_tokens`, but no request ever
 * carried a breakpoint: the stable prefix was re-billed at full price on every
 * turn. Meanwhile OpenAI and Google cache long prefixes on their own (automatic
 * prefix caching), so annotating them would be noise.
 *
 * This module decides, per provider, whether a request carries explicit
 * breakpoints and where. It is pure: the adapter applies the plan to its body.
 */

import { estimateJsonTokens, estimateTokens } from '../lib/token-accounting';

export type CacheMechanism =
  /** The request must mark breakpoints (Anthropic `cache_control`). */
  | 'explicit-breakpoints'
  /** The provider caches a stable prefix itself; nothing to send. */
  | 'automatic-prefix'
  /** No prefix caching for this provider. */
  | 'none';

/**
 * Providers that need breakpoints, and those that do it themselves.
 * Anything absent is treated as `none` rather than guessed.
 */
const PROVIDER_MECHANISM: Record<string, CacheMechanism> = {
  anthropic: 'explicit-breakpoints',
  openai: 'automatic-prefix',
  google: 'automatic-prefix',
  kimi: 'automatic-prefix',
};

/**
 * Smallest prefix worth a breakpoint.
 *
 * Providers ignore breakpoints below their own minimum, and a read costs ~10%
 * of input while a write costs ~25% more than an uncached token, so annotating
 * a short prompt is at best useless and at worst a slight loss.
 */
export const MIN_EXPLICIT_CACHE_TOKENS = 2048;

/** What a provider's minimum is, where it differs from the default. */
const PROVIDER_MIN_TOKENS: Record<string, number> = {
  anthropic: MIN_EXPLICIT_CACHE_TOKENS,
};

export interface PromptCacheInput {
  providerId: string;
  /** Tokens in the stable system prompt. */
  systemTokens: number;
  /** Tokens in the tool schemas that precede messages. */
  toolTokens: number;
  /** Model capability flag; a model that does not cache is never annotated. */
  supportsCaching?: boolean;
}

export interface PromptCachePlan {
  mechanism: CacheMechanism;
  /** Send explicit breakpoints for this request. */
  annotate: boolean;
  /** Stable prefix tokens that can be served from cache on a repeat turn. */
  stableTokens: number;
  /** Breakpoints in wire order (tools precede the system prompt). */
  breakpoints: Array<'tools' | 'system'>;
  /** Why an otherwise-capable request is not annotated. */
  reason?: string;
}

export function promptCacheMechanism(providerId: string): CacheMechanism {
  return PROVIDER_MECHANISM[providerId] ?? 'none';
}

export function planPromptCache(input: PromptCacheInput): PromptCachePlan {
  const mechanism = promptCacheMechanism(input.providerId);
  const stableTokens = Math.max(0, Math.floor(input.systemTokens + input.toolTokens));

  if (input.supportsCaching === false) {
    return { mechanism: 'none', annotate: false, stableTokens, breakpoints: [], reason: 'model reports no caching support' };
  }
  if (mechanism === 'none') {
    return { mechanism, annotate: false, stableTokens, breakpoints: [], reason: 'provider has no prefix caching' };
  }
  if (mechanism === 'automatic-prefix') {
    return { mechanism, annotate: false, stableTokens, breakpoints: [] };
  }

  const minimum = PROVIDER_MIN_TOKENS[input.providerId] ?? MIN_EXPLICIT_CACHE_TOKENS;
  if (stableTokens < minimum) {
    return {
      mechanism,
      annotate: false,
      stableTokens,
      breakpoints: [],
      reason: `stable prefix is ${stableTokens} tokens, below the ${minimum}-token minimum`,
    };
  }

  const breakpoints: Array<'tools' | 'system'> = [];
  if (input.toolTokens > 0) breakpoints.push('tools');
  if (input.systemTokens > 0) breakpoints.push('system');
  return { mechanism, annotate: true, stableTokens, breakpoints };
}

/** Convenience: plan from the raw prompt parts the adapter is about to send. */
export function planPromptCacheFor(
  providerId: string,
  system: string | undefined,
  tools: unknown,
): PromptCachePlan {
  return planPromptCache({
    providerId,
    systemTokens: system ? estimateTokens(system) : 0,
    toolTokens: tools ? estimateJsonTokens(tools) : 0,
  });
}

export interface AnthropicCacheBody {
  system?: string | Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
}

/**
 * Apply breakpoints to an Anthropic request body.
 *
 * Anthropic caches the prefix in wire order (tools → system → messages), so
 * marking the last tool schema and the system block caches both. Only real
 * function tools carry `input_schema`; server tools such as
 * `web_search_20250305` are left untouched.
 */
export function withAnthropicCacheBreakpoints(
  system: string | undefined,
  tools: Array<Record<string, unknown>> | undefined,
  plan: PromptCachePlan,
): AnthropicCacheBody {
  if (!plan.annotate) {
    return { ...(system ? { system } : {}), ...(tools ? { tools } : {}) };
  }

  const cacheControl = { type: 'ephemeral' };
  let nextTools = tools;
  if (tools && tools.length > 0 && plan.breakpoints.includes('tools')) {
    const index = [...tools].reverse().findIndex((tool) => 'input_schema' in tool);
    if (index !== -1) {
      const target = tools.length - 1 - index;
      nextTools = tools.map((tool, i) => (
        i === target ? { ...tool, cache_control: cacheControl } : tool
      ));
    }
  }

  const nextSystem = system
    ? [{ type: 'text', text: system, cache_control: cacheControl }]
    : undefined;

  return { ...(nextSystem ? { system: nextSystem } : {}), ...(nextTools ? { tools: nextTools } : {}) };
}
