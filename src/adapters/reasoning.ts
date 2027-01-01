/**
 * Reasoning-effort mapping, shared by the provider adapters.
 *
 * The level the UI picks is logical, not a wire value: every model's registry
 * entry declares the parameter its provider expects (`reasoning_effort`,
 * `budget_tokens`, `thinkingBudget`, …) and the values that parameter accepts
 * for that model. Adapters read the level through here, so a model that stops
 * at `high` is never sent `x-high` — and the slider can grow a new stop
 * without any adapter inventing a scale.
 *
 * Two questions are answered separately:
 *  - `reasoningCapability` — what can this model accept at all?
 *  - `resolveNativeReasoning` — what is the highest declared level at or below
 *    the request, and what value goes on the wire?
 *
 * A model with no declared thinking configuration has no native effort
 * control. Adapters must omit the parameter entirely rather than guess a
 * scale; the behavioral protocol in `src/reasoning` covers that case.
 */

import { findModel } from '../constants/model-registry';
import type { ThinkingConfig } from '../types/models';
import type { InferenceParameters } from '../types/parameters';

export type ReasoningLevel = InferenceParameters['thinkingLevel'];
export type NativeReasoningLevel = 'low' | 'medium' | 'high' | 'x-high';

/** The logical scale, ascending. `auto` is not a stop — it asks for the default. */
export const REASONING_SCALE: ReadonlyArray<NativeReasoningLevel> = [
  'low',
  'medium',
  'high',
  'x-high',
];

export function thinkingConfigFor(modelId: string): ThinkingConfig | undefined {
  return findModel(modelId)?.thinkingConfig;
}

export interface NativeReasoningCapability {
  /** True only when the registry declares an effort-style thinking parameter. */
  supported: boolean;
  parameterName: string | null;
  levels: Partial<Record<NativeReasoningLevel, number | string>>;
  /** Highest level this model declares, or null when it declares none. */
  maxLevel: NativeReasoningLevel | null;
  /** True when the app's Extra High stop is one the model declares itself. */
  declaresExtraHigh: boolean;
  minBudgetTokens?: number;
  maxBudgetTokens?: number;
}

/**
 * What the selected model can actually accept. `supported` is false for an
 * unregistered model, and for a model the registry marks as non-thinking even
 * if it happens to carry a configuration.
 *
 * A boolean on/off switch (Ollama's `think`) is not effort control and is not
 * reported here: there is no level for it to map onto.
 */
export function reasoningCapability(modelId: string): NativeReasoningCapability {
  const model = findModel(modelId);
  const config = model?.thinkingConfig;
  if (!config || model?.capabilities.supportsThinking === false) {
    return {
      supported: false,
      parameterName: null,
      levels: {},
      maxLevel: null,
      declaresExtraHigh: false,
    };
  }

  const levels: Partial<Record<NativeReasoningLevel, number | string>> = { ...config.levels };
  let maxLevel: NativeReasoningLevel | null = null;
  for (const level of REASONING_SCALE) {
    if (levels[level] !== undefined) maxLevel = level;
  }

  return {
    supported: true,
    parameterName: config.parameterName,
    levels,
    maxLevel,
    declaresExtraHigh: levels['x-high'] !== undefined,
    ...(config.minBudgetTokens !== undefined ? { minBudgetTokens: config.minBudgetTokens } : {}),
    ...(config.maxBudgetTokens !== undefined ? { maxBudgetTokens: config.maxBudgetTokens } : {}),
  };
}

function clampDeclaredValue(config: ThinkingConfig, value: number | string): number | string {
  if (typeof value !== 'number') return value;
  const min = config.minBudgetTokens ?? 0;
  const hardMax = config.parameterName === 'thinkingBudget' ? 65535 : Number.POSITIVE_INFINITY;
  const max = Math.min(config.maxBudgetTokens ?? Number.POSITIVE_INFINITY, hardMax);
  return Math.min(max, Math.max(min, value));
}

/**
 * The value this model declares for `level`. A request above the model's scale
 * steps down to the nearest level it does declare (asking a model that stops
 * at `high` for `x-high` sends `high`), `auto` asks for `medium`, and numeric
 * budgets are clamped to the declared minimum.
 *
 * Returns `undefined` when the registry doesn't describe the model, so the
 * caller can fall back to its own default instead of guessing a scale.
 */
export function resolveThinkingValue(
  modelId: string,
  level: ReasoningLevel,
): number | string | undefined {
  const config = thinkingConfigFor(modelId);
  if (!config) return undefined;

  const requested = level === 'auto' ? 'medium' : level;
  const start = Math.max(0, REASONING_SCALE.indexOf(requested as NativeReasoningLevel));
  for (let index = start; index >= 0; index -= 1) {
    const value = config.levels[REASONING_SCALE[index]];
    if (value === undefined) continue;
    return clampDeclaredValue(config, value);
  }
  return undefined;
}

/**
 * The provider's spelling of a declared value.
 *
 * The app's top stop is `x-high`; OpenAI's field calls it `xhigh`. Budget-style
 * parameters are numbers and pass through unchanged.
 */
export function toWireReasoningValue(
  parameterName: string | null,
  value: number | string,
): number | string {
  if (parameterName === 'reasoning_effort' && value === 'x-high') return 'xhigh';
  if (parameterName === 'thinkingLevel' && typeof value === 'string') {
    return value.trim().toUpperCase().replace('X-HIGH', 'XHIGH');
  }
  return value;
}

export interface NativeReasoningResolution {
  /** Whether this model exposes a native effort parameter at all. */
  supported: boolean;
  parameterName: string | null;
  /** Highest declared level at or below the request. */
  level: NativeReasoningLevel | null;
  /** Declared value before the provider's spelling is applied. */
  value: number | string | null;
  /** Exact value the provider receives; null when the request omits it. */
  wireValue: number | string | null;
  /** True when `level` is the model's own highest declared level. */
  atModelMaximum: boolean;
  /** True when the request exceeded what the model declares and was lowered. */
  steppedDown: boolean;
  /** True when the model declares the app's Extra High stop natively. */
  declaresExtraHigh: boolean;
}

/**
 * Resolve a logical effort into the native level and wire value for one model.
 *
 * Deterministic and side-effect free: adapters, diagnostics and tests all read
 * the same answer, so the reported configuration cannot drift from the one
 * actually serialized.
 */
export function resolveNativeReasoning(
  modelId: string,
  level: ReasoningLevel,
): NativeReasoningResolution {
  const capability = reasoningCapability(modelId);
  const unsupported: NativeReasoningResolution = {
    supported: false,
    parameterName: null,
    level: null,
    value: null,
    wireValue: null,
    atModelMaximum: false,
    steppedDown: false,
    declaresExtraHigh: capability.declaresExtraHigh,
  };
  if (!capability.supported) return unsupported;

  const requested = level === 'auto' ? 'medium' : level;
  const start = Math.max(0, REASONING_SCALE.indexOf(requested as NativeReasoningLevel));
  let effective: NativeReasoningLevel | null = null;
  for (let index = start; index >= 0; index -= 1) {
    if (capability.levels[REASONING_SCALE[index]] !== undefined) {
      effective = REASONING_SCALE[index];
      break;
    }
  }
  if (!effective) return unsupported;

  const value = resolveThinkingValue(modelId, effective);
  if (value === undefined) return unsupported;

  return {
    supported: true,
    parameterName: capability.parameterName,
    level: effective,
    value,
    wireValue: toWireReasoningValue(capability.parameterName, value),
    atModelMaximum: capability.maxLevel === effective,
    steppedDown: effective !== requested,
    declaresExtraHigh: capability.declaresExtraHigh,
  };
}
