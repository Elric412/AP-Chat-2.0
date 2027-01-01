/**
 * Optional provider-native compaction capability adapters.
 *
 * Provider-neutral compaction is the default and always available. Native
 * server-side compaction is an optimization: it is used only when the model
 * capability manifest declares it supported for the exact provider/API, and
 * its opaque state is replayed only for the same provider, API and model.
 * Otherwise the neutral strategy runs and no opaque state crosses providers.
 */

import type { ProviderId } from '../types/models';
import type { ModelCapabilityManifest } from './capabilities';
import { opaqueEnvelope, type OpaqueEnvelope } from './portability';
import type { ProviderNativeCompactionState } from '../context/compaction';

export type NativeCompactionAdapterId =
  | 'openai-responses'
  | 'anthropic-context-management'
  | 'none';

export interface NativeCompactionTarget {
  providerId: ProviderId;
  api: string;
  modelId: string;
  modelFamily: string;
  manifest?: ModelCapabilityManifest;
}

export interface NativeCompactionPlan {
  adapter: NativeCompactionAdapterId;
  supported: boolean;
  reason: string;
  /** Native state is never portable across providers or models. */
  opaque: boolean;
  portable: false;
  compatibilityKey: string;
  neutralFallback: 'local';
}

function compatibilityKeyFor(providerId: ProviderId, api: string, modelId: string): string {
  return `${providerId}|${api}|${modelId}`;
}

export function resolveNativeCompactionPlan(target: NativeCompactionTarget): NativeCompactionPlan {
  const compatibilityKey = compatibilityKeyFor(target.providerId, target.api, target.modelId);
  const base = {
    opaque: true,
    portable: false as const,
    compatibilityKey,
    neutralFallback: 'local' as const,
  };
  const candidateAdapter: NativeCompactionAdapterId =
    target.providerId === 'openai' && target.api === 'responses'
      ? 'openai-responses'
      : target.providerId === 'anthropic' && target.api === 'anthropic-messages'
        ? 'anthropic-context-management'
        : 'none';

  if (candidateAdapter === 'none') {
    return {
      ...base,
      adapter: 'none',
      supported: false,
      reason: 'No native compaction adapter is registered for this provider/API; using the provider-neutral strategy.',
    };
  }

  const record = target.manifest?.nativeCompaction;
  if (!record || record.value !== 'supported') {
    return {
      ...base,
      adapter: candidateAdapter,
      supported: false,
      reason: record?.value === 'unsupported'
        ? 'The model declares native compaction unsupported; using the provider-neutral strategy.'
        : 'Native compaction is not verified for this model; using the provider-neutral strategy.',
    };
  }
  if (target.manifest?.api !== target.api) {
    return {
      ...base,
      adapter: candidateAdapter,
      supported: false,
      reason: 'The declared manifest API does not match the active API; using the provider-neutral strategy.',
    };
  }
  return {
    ...base,
    adapter: candidateAdapter,
    supported: true,
    reason: `Native compaction is supported by ${target.providerId}/${target.modelId} for ${target.api}.`,
  };
}

/**
 * Capture provider-returned opaque compaction state. The payload is never
 * parsed, rendered or logged by this module.
 */
export function captureNativeCompactionEnvelope(
  plan: NativeCompactionPlan,
  target: NativeCompactionTarget,
  payload: string,
): OpaqueEnvelope | null {
  if (!plan.supported || plan.adapter === 'none' || !payload) return null;
  return opaqueEnvelope({
    providerId: target.providerId,
    modelFamily: target.modelFamily,
    api: target.api,
    kind: 'native-compaction',
    payload,
    compatibility: 'same-model',
  });
}

export function createNativeCompactionState(
  plan: NativeCompactionPlan,
  target: NativeCompactionTarget,
  input: { stateRef?: string; payload?: string } = {},
): ProviderNativeCompactionState | null {
  if (!plan.supported || plan.adapter === 'none') return null;
  const envelope = input.payload ? captureNativeCompactionEnvelope(plan, target, input.payload) : null;
  return {
    adapter: plan.adapter,
    opaque: true,
    compatibilityKey: plan.compatibilityKey,
    ...(input.stateRef ? { stateRef: input.stateRef.slice(0, 200) } : {}),
    ...(envelope ? { digest: simpleDigest(envelope.payload) } : {}),
  };
}

/** Replay only when adapter, provider, API and model all match. */
export function mayReplayNativeCompactionState(
  state: ProviderNativeCompactionState | null | undefined,
  target: NativeCompactionTarget,
): boolean {
  if (!state || state.adapter === 'none') return false;
  const plan = resolveNativeCompactionPlan(target);
  if (!plan.supported || plan.adapter !== state.adapter) return false;
  return state.compatibilityKey === plan.compatibilityKey;
}

function simpleDigest(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Provider-neutral plan used when native compaction is absent or incompatible. */
export function neutralCompactionPlan(): Pick<NativeCompactionPlan, 'adapter' | 'supported' | 'neutralFallback' | 'reason'> {
  return {
    adapter: 'none',
    supported: false,
    neutralFallback: 'local',
    reason: 'Provider-neutral structured compaction.',
  };
}
