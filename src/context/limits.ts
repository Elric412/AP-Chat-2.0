/**
 * Authoritative model context limits.
 *
 * Before this module, accounting used a 128k fallback while the context engine
 * used 32k for the same unknown model. Two subsystems answering "how big is the
 * window?" differently is how a request is built for one limit and rejected by
 * the other. Every limit decision now resolves here:
 *
 * 1. an explicit deployment/user override,
 * 2. verified registry metadata,
 * 3. a conservative documented fallback.
 *
 * An unknown model keeps a conservative window and says so. It is never given
 * a generous default that turns an overflow into a provider error.
 */

import { findModel } from '../constants/model-registry';
import type { ModelEntry } from '../types/models';

/** Conservative window for a model the registry does not describe. */
export const FALLBACK_CONTEXT_WINDOW = 32_768;

/** Conservative reply ceiling used with the fallback window. */
export const FALLBACK_MAX_OUTPUT_TOKENS = 4_096;

export type LimitSource = 'override' | 'registry' | 'fallback';

export type LimitConfidence = 'declared' | 'verified' | 'conservative';

export interface ResolvedContextLimits {
  /** Usable input/context ceiling in tokens. */
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly source: LimitSource;
  readonly confidence: LimitConfidence;
  /** Why this limit was chosen; safe to show in diagnostics. */
  readonly reason: string;
}

export interface ContextLimitOverride {
  readonly contextWindow?: number | null;
  readonly maxOutputTokens?: number | null;
}

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

/**
 * Resolve limits from an already-loaded model entry. Prefer this overload in a
 * runner that already holds the entry.
 */
export function resolveLimitsForModel(
  model: ModelEntry | null | undefined,
  override: ContextLimitOverride = {},
): ResolvedContextLimits {
  const overrideWindow = positive(override.contextWindow);
  const overrideOutput = positive(override.maxOutputTokens);
  const registryWindow = positive(model?.contextWindow);
  const registryOutput = positive(model?.maxOutputTokens);

  const contextWindow = overrideWindow ?? registryWindow ?? FALLBACK_CONTEXT_WINDOW;
  const maxOutputTokens = Math.min(
    overrideOutput ?? registryOutput ?? FALLBACK_MAX_OUTPUT_TOKENS,
    contextWindow,
  );

  if (overrideWindow !== null || overrideOutput !== null) {
    return {
      contextWindow,
      maxOutputTokens,
      source: 'override',
      confidence: 'declared',
      reason: 'An explicit configuration set this window.',
    };
  }
  if (registryWindow !== null) {
    return {
      contextWindow,
      maxOutputTokens,
      source: 'registry',
      confidence: 'verified',
      reason: `The model registry declares a ${contextWindow}-token window.`,
    };
  }
  return {
    contextWindow,
    maxOutputTokens,
    source: 'fallback',
    confidence: 'conservative',
    reason: `The model is not in the registry; a conservative ${FALLBACK_CONTEXT_WINDOW}-token window is assumed.`,
  };
}

/** Resolve limits from a provider/model id. Unknown ids get the fallback. */
export function resolveContextLimits(
  modelId: string,
  override: ContextLimitOverride = {},
): ResolvedContextLimits {
  return resolveLimitsForModel(findModel(modelId), override);
}
