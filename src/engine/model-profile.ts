/**
 * Model profile — the facts a request needs about a model, in one place.
 *
 * Adapters must not look the registry up themselves or infer behaviour from a
 * model's name: the wire id, the output ceiling and the thinking parameter all
 * come from here. A model the registry does not describe degrades in exactly
 * one place (`known: false`) instead of five.
 *
 * This is a read-only view over `MODEL_REGISTRY`; it does not duplicate it.
 */

import type { ModelCapabilities, ModelPricing, ProviderId, ThinkingConfig } from '../types/models';
import type { InferenceParameters } from '../types/parameters';
import { findModel } from '../constants/model-registry';

export interface ModelProfile {
  /** Canonical registry id when known, otherwise the id the caller passed. */
  id: string;
  providerId: ProviderId;
  /** What the provider's API expects: no app prefix, no alias. */
  wireId: string;
  /** False when the registry does not describe this model. */
  known: boolean;
  contextWindow: number | null;
  /** Declared ceiling, or null when the registry declares none. */
  maxOutputTokens: number | null;
  defaults: Partial<InferenceParameters>;
  capabilities: ModelCapabilities | null;
  thinking: ThinkingConfig | null;
  pricing: ModelPricing | null;
}

/**
 * The id to send to the provider. Callers pass registry ids, prefixed ids
 * (`google/…`) and occasionally bare `models/…` ids; all three resolve here so
 * no adapter re-implements the rule and quietly sends something else.
 */
export function wireModelId(providerId: ProviderId, modelId: string): string {
  const trimmed = modelId.trim();
  const prefixed = `${providerId}/`;
  if (trimmed.startsWith(prefixed)) return trimmed.slice(prefixed.length);
  return trimmed.replace(/^models\//, '');
}

/**
 * No silent substitution.
 *
 * The selected model is what the user asked for, so the model on the wire must
 * be the same string. A mismatch is a programming error, not a fallback: it is
 * loud in development and tests (where it can be fixed) and logged in
 * production rather than taking a turn down.
 */
export function assertWireModel(selected: string, sent: string, context = 'adapter'): void {
  if (selected === sent) return;
  const message = `${context} sent model "${sent}" for selected model "${selected}"`;
  if (import.meta.env?.DEV) {
    throw new Error(message);
  }
  console.error(`[model-substituted] ${message}`);
}

export function modelProfileFor(providerId: ProviderId, modelId: string): ModelProfile {
  const entry = findModel(modelId);
  return {
    id: entry?.id ?? modelId,
    providerId,
    wireId: wireModelId(providerId, modelId),
    known: Boolean(entry),
    contextWindow: entry?.contextWindow ?? null,
    maxOutputTokens: entry?.maxOutputTokens ?? null,
    defaults: entry?.defaultSafeParams ?? {},
    capabilities: entry?.capabilities ?? null,
    thinking: entry?.thinkingConfig ?? null,
    pricing: entry?.pricing ?? null,
  };
}
