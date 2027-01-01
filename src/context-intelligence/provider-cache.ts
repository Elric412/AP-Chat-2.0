/**
 * Provider prompt-cache planning.
 *
 * Prompt caching is provider-specific. This module plans a strategy from the
 * provider's documented behaviour and reports what it can and cannot promise:
 *
 * - Anthropic: explicit `cache_control` breakpoints on stable prefix blocks.
 * - OpenAI: implicit prefix caching; a stable prefix is required but the cache
 *   is automatic and the minimum cacheable prefix is a documented floor.
 * - Gemini: implicit caching on repeated prefixes; no client breakpoint.
 * - Local vLLM/Ollama: automatic prefix caching; we can only keep the prefix
 *   stable, not manipulate the KV cache.
 *
 * No estimate here is presented as a measured cache hit. Actual cached-token
 * usage comes from the provider report.
 */

import type { ProviderCachePlan } from './types';
import { stableHash } from './hash';

export interface ProviderCacheInput {
  readonly providerId: string;
  readonly modelId: string;
  readonly supportsCaching: boolean;
  /** Rendered stable prefix that precedes volatile content. */
  readonly stablePrefix: string;
  readonly stablePrefixTokens: number;
  /** How many turns are expected to reuse the prefix. */
  readonly expectedTurns?: number;
}

/** Documented single-provider floors, not universal constants. */
const MIN_CACHEABLE_PREFIX: Readonly<Record<string, number>> = {
  anthropic: 1024,
  openai: 1024,
  google: 1024,
  ollama: 0,
  vllm: 16,
};

export function planProviderCache(input: ProviderCacheInput): ProviderCachePlan {
  const provider = input.providerId.toLowerCase();
  const notes: string[] = [];
  const stablePrefixHash = stableHash(input.stablePrefix);
  const minimum = MIN_CACHEABLE_PREFIX[provider] ?? 1024;
  const largeEnough = input.stablePrefixTokens >= minimum;
  const expectedTurns = input.expectedTurns ?? 1;

  if (!input.supportsCaching) {
    return {
      provider,
      modelId: input.modelId,
      mode: 'none',
      stablePrefixHash,
      reusablePrefixTokens: 0,
      breakpoints: [],
      notes: [
        'The model declares no prompt-caching capability.',
        'Stable ordering is still used so a provider-side cache can reuse the prefix if one exists.',
      ],
    };
  }

  if (provider === 'anthropic') {
    const breakpoints = largeEnough ? [input.stablePrefixTokens] : [];
    if (!largeEnough) notes.push(`Stable prefix is ${input.stablePrefixTokens} tokens; the documented minimum is about ${minimum}. No breakpoint is set.`);
    if (expectedTurns < 2) notes.push('Only one turn is expected, so a cache write may not be repaid.');
    notes.push('Breakpoint is placed after the stable prefix; volatile content follows it.');
    return {
      provider,
      modelId: input.modelId,
      mode: largeEnough && expectedTurns >= 2 ? 'explicit' : 'none',
      stablePrefixHash,
      reusablePrefixTokens: largeEnough ? input.stablePrefixTokens : 0,
      breakpoints,
      notes,
    };
  }

  if (provider === 'openai' || provider === 'openrouter' || provider === 'azure' || provider === 'openai-compat') {
    if (!largeEnough) notes.push(`Prefix is ${input.stablePrefixTokens} tokens; shorter than the documented ~${minimum}-token cacheable floor.`);
    notes.push('Caching is implicit: AP-Chat cannot set a breakpoint. Keeping the prefix byte-identical is the only lever.');
    notes.push('Cached-token counts are read from the provider usage report, never inferred here.');
    return {
      provider,
      modelId: input.modelId,
      mode: largeEnough ? 'implicit' : 'none',
      stablePrefixHash,
      reusablePrefixTokens: largeEnough ? input.stablePrefixTokens : 0,
      breakpoints: [],
      notes,
    };
  }

  if (provider === 'google') {
    notes.push('Caching is provider-managed on repeated prefixes; no client breakpoint exists.');
    return {
      provider,
      modelId: input.modelId,
      mode: largeEnough ? 'implicit' : 'none',
      stablePrefixHash,
      reusablePrefixTokens: largeEnough ? input.stablePrefixTokens : 0,
      breakpoints: [],
      notes,
    };
  }

  if (provider === 'ollama' || provider === 'vllm' || provider === 'local' || provider === 'lmstudio') {
    notes.push('Automatic prefix caching is a serving-stack feature. AP-Chat keeps the prefix stable; it cannot inspect or manipulate the KV cache.');
    return {
      provider,
      modelId: input.modelId,
      mode: 'prefix',
      stablePrefixHash,
      reusablePrefixTokens: input.stablePrefixTokens,
      breakpoints: [],
      notes,
    };
  }

  notes.push('No provider-specific cache plan is known; stable ordering is used without a cache promise.');
  return {
    provider,
    modelId: input.modelId,
    mode: 'none',
    stablePrefixHash,
    reusablePrefixTokens: 0,
    breakpoints: [],
    notes,
  };
}

/**
 * Compare compacting now with keeping a reusable prefix. Compaction can free
 * tokens but break a cache. The decision uses total expected input cost, not
 * cache-hit ratio alone.
 */
export function compareCompactionCacheEconomics(input: {
  readonly currentTokens: number;
  readonly compactedTokens: number;
  readonly reusablePrefixTokens: number;
  readonly cachedInputPricePerMillion: number;
  readonly inputPricePerMillion: number;
  readonly expectedFutureTurns: number;
  readonly prefixBreakCostTokens?: number;
}): { readonly keepPrefix: boolean; readonly reason: string; readonly savingsIfKept: number } {
  const cachedRate = input.cachedInputPricePerMillion / 1_000_000;
  const fullRate = input.inputPricePerMillion / 1_000_000;
  const prefix = Math.max(0, Math.min(input.reusablePrefixTokens, input.currentTokens));
  const turns = Math.max(1, input.expectedFutureTurns);
  const cacheSavings = prefix * (fullRate - cachedRate) * turns;
  const tokenSavings = Math.max(0, input.currentTokens - input.compactedTokens) * fullRate * turns;
  const breakCost = (input.prefixBreakCostTokens ?? prefix) * fullRate;
  const keepPrefix = cacheSavings - breakCost >= tokenSavings;
  return {
    keepPrefix,
    reason: keepPrefix
      ? 'Keeping the stable prefix preserves more value than the tokens compaction would free.'
      : 'Compaction frees more than the reusable prefix is worth over the expected turns.',
    savingsIfKept: cacheSavings - breakCost - tokenSavings,
  };
}
