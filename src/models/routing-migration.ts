/**
 * Auto migration — turning stored model preferences into an explicit policy.
 *
 * The old behaviour is worth stating plainly, because the new behaviour must not
 * quietly reinterpret it: `resolveModelId('auto')` returns a fixed model
 * (`gemini-3.1-flash-lite`), as do the Fast/Heavy/Max presets. "Auto" was a model
 * ID that happened to look like a policy.
 *
 * Rules, each one tested:
 * - a stored routing mode wins, and a manual one keeps its pinned model exactly;
 * - a literal `auto` becomes the Auto *policy*, and the caller is told which
 *   legacy alias produced it so the UI can disclose the change;
 * - `fast` / `heavy` / `max` keep their exact previous meaning — they stay pinned
 *   to the model they always resolved to. Reinterpreting them as routing policies
 *   would silently change which model answers, which is precisely what the user
 *   did not ask for;
 * - a concrete registry id stays manual;
 * - nothing stored stays manual with no pinned model, so the caller's own default
 *   applies and a migration cannot choose a model the user never had.
 */

import { MODEL_REGISTRY, findModel, resolveModelId } from '../constants/model-registry';
import {
  DEFAULT_ROUTING_POLICY,
  ROUTING_POLICY_VERSION,
  isRoutingMode,
  type RoutingMode,
  type RoutingPolicy,
} from './routing-policy';

/** The legacy presets whose meaning must be preserved verbatim. */
export const LEGACY_PINNED_ALIASES = ['fast', 'heavy', 'max', 'image'] as const;

export interface StoredModelPreference {
  selectedModelId?: string | null;
  /** Present only after this migration has run at least once. */
  routingMode?: unknown;
  /** The policy the UI last saved, when there is one. */
  routingPolicy?: Partial<RoutingPolicy> | null;
}

export interface MigratedPreference {
  policy: RoutingPolicy;
  /** The exact model to use when `policy.mode === 'manual'`. */
  pinnedModelId: string | null;
  /** The stored alias this came from, for disclosure. Null for a real model id. */
  legacyAlias: string | null;
  /** True when the migration changed how the selection will behave. */
  changed: boolean;
  explanation: string;
}

function isRegistryId(value: string): boolean {
  return MODEL_REGISTRY.some((entry) => entry.id === value || entry.id.toLowerCase() === value.toLowerCase());
}

export function migrateRoutingPreference(stored: StoredModelPreference | null | undefined): MigratedPreference {
  const preference = stored ?? {};
  const rawModelId = typeof preference.selectedModelId === 'string' ? preference.selectedModelId.trim() : '';

  // 1. An explicit, already-migrated policy wins.
  if (isRoutingMode(preference.routingMode)) {
    const mode = preference.routingMode as RoutingMode;
    const policy: RoutingPolicy = {
      ...DEFAULT_ROUTING_POLICY,
      ...(preference.routingPolicy ?? {}),
      mode,
      policyVersion: preference.routingPolicy?.policyVersion ?? ROUTING_POLICY_VERSION,
    };
    const pinnedModelId =
      mode === 'manual'
        ? (policy.allowedModels.length === 1 ? policy.allowedModels[0] : rawModelId || null)
        : null;
    return {
      policy,
      pinnedModelId,
      legacyAlias: policy.legacyAlias,
      changed: false,
      explanation:
        mode === 'manual'
          ? 'Manual selection: the pinned model is used exactly as chosen.'
          : `Routing is on (${mode.replace(/_/g, ' ')}); the model is chosen per request and shown after routing.`,
    };
  }

  // 2. Literal `auto` becomes the Auto policy.
  if (rawModelId.toLowerCase() === 'auto') {
    return {
      policy: { ...DEFAULT_ROUTING_POLICY, mode: 'auto', legacyAlias: 'auto' },
      pinnedModelId: null,
      legacyAlias: 'auto',
      changed: true,
      explanation:
        'Auto is now a routing policy instead of a fixed model. The chosen model is shown for each request.',
    };
  }

  // 3. Legacy presets keep their exact old meaning: the same pinned model.
  const lower = rawModelId.toLowerCase();
  if ((LEGACY_PINNED_ALIASES as readonly string[]).includes(lower)) {
    const pinned = resolveModelId(rawModelId);
    return {
      policy: { ...DEFAULT_ROUTING_POLICY, mode: 'manual', legacyAlias: lower },
      pinnedModelId: findModel(pinned)?.id ?? pinned,
      legacyAlias: lower,
      changed: false,
      explanation: `"${rawModelId}" keeps its original model (${pinnedLabel(pinned)}) rather than becoming a routing policy.`,
    };
  }

  // 4. A concrete model id stays exactly as chosen.
  if (rawModelId && isRegistryId(rawModelId)) {
    return {
      policy: { ...DEFAULT_ROUTING_POLICY, mode: 'manual' },
      pinnedModelId: findModel(rawModelId)?.id ?? rawModelId,
      legacyAlias: null,
      changed: false,
      explanation: 'Manual selection preserved.',
    };
  }

  // 5. Nothing usable stored: manual, and the caller's default applies.
  if (rawModelId) {
    return {
      policy: { ...DEFAULT_ROUTING_POLICY, mode: 'manual' },
      pinnedModelId: rawModelId,
      legacyAlias: null,
      changed: false,
      explanation: 'That model is not in the registry; the selection is kept but may fall back on send.',
    };
  }

  return {
    policy: { ...DEFAULT_ROUTING_POLICY, mode: 'manual' },
    pinnedModelId: null,
    legacyAlias: null,
    changed: false,
    explanation: 'No stored preference; the workspace default applies.',
  };
}

function pinnedLabel(modelId: string): string {
  return findModel(modelId)?.displayName ?? modelId;
}
