/**
 * Opaque provider state capture.
 *
 * Adapters already keep the payloads that must be replayed verbatim: Gemini
 * tool-call thought signatures and provider thinking/reasoning blocks. This
 * module turns those into typed envelopes with an explicit compatibility scope,
 * so a model switch can decide to keep or exclude them instead of leaking one
 * provider's private state into another provider's request.
 *
 * The payload is preserved exactly. It is never logged, rendered or parsed.
 */

import type { ProviderBlock } from '../types/adapters';
import type { ProviderId } from '../types/models';
import {
  mayResumeContinuation,
  opaqueEnvelope,
  type OpaqueEnvelope,
  type TargetModel,
} from './portability';

export interface OpaqueCaptureInput {
  readonly providerId: ProviderId;
  readonly modelFamily: string;
  readonly api: string;
  readonly blocks?: readonly ProviderBlock[];
  readonly toolSignatures?: readonly string[];
}

export function captureOpaqueState(input: OpaqueCaptureInput): OpaqueEnvelope[] {
  const envelopes: OpaqueEnvelope[] = [];
  for (const block of input.blocks ?? []) {
    if (!block.opaque) continue;
    const payload = typeof block.payload === 'string' ? block.payload : JSON.stringify(block.payload);
    envelopes.push(opaqueEnvelope({
      providerId: input.providerId,
      modelFamily: input.modelFamily,
      api: input.api,
      kind: block.kind === 'thinking' ? 'encrypted-reasoning' : 'thought-signature',
      payload,
      compatibility: block.kind === 'thinking' ? 'same-provider' : 'same-model',
    }));
  }
  for (const signature of input.toolSignatures ?? []) {
    if (!signature) continue;
    envelopes.push(opaqueEnvelope({
      providerId: input.providerId,
      modelFamily: input.modelFamily,
      api: input.api,
      kind: 'thought-signature',
      payload: signature,
      compatibility: 'same-model',
    }));
  }
  return envelopes;
}

/**
 * May this opaque state be replayed to the target model? When no, the caller
 * drops it from the wire and keeps the canonical visible content.
 */
export function mayReplayOpaque(
  envelope: OpaqueEnvelope,
  target: TargetModel,
  originalModelId: string,
): boolean {
  return mayResumeContinuation(envelope, target, originalModelId);
}
