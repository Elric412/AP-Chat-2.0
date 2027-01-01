/**
 * Canonical transcript and provider portability (P1).
 *
 * Canonical messages keep what the user saw and what the protocol needs:
 * ordered text/multimodal blocks, paired tool calls and results, and opaque
 * provider state in typed envelopes with an explicit compatibility scope.
 *
 * Projection for a target model never silently drops content. Visible content
 * that the target cannot accept is reported as a loss the caller must resolve;
 * opaque state outside its compatibility scope is excluded and reported.
 * Hidden reasoning is never reconstructed as prose.
 */

import type { ProviderId } from '../types/models';

export type CanonicalBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; ref: string; mimeType: string; alt?: string }
  | { type: 'audio'; ref: string; mimeType: string }
  | { type: 'video'; ref: string; mimeType: string }
  | { type: 'file'; ref: string; name: string; mimeType: string }
  | { type: 'tool-call'; callId: string; name: string; arguments: string }
  | { type: 'tool-result'; callId: string; name: string; output: string; isError: boolean }
  | { type: 'refusal'; reason: string };

export type OpaqueKind = 'thought-signature' | 'encrypted-reasoning' | 'response-item' | 'native-compaction';

export interface OpaqueEnvelope {
  readonly providerId: ProviderId;
  readonly modelFamily: string;
  readonly api: string;
  readonly kind: OpaqueKind;
  /** Provider-returned payload, preserved exactly. Treat as sensitive. */
  readonly payload: string;
  readonly compatibility: 'same-model' | 'same-family' | 'same-provider' | 'portable';
}

export interface CanonicalMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly blocks: readonly CanonicalBlock[];
  /** Provider/model that produced an assistant message. */
  readonly producedBy?: { readonly providerId: ProviderId; readonly modelId: string; readonly api: string };
  readonly opaque?: readonly OpaqueEnvelope[];
}

export interface CanonicalTranscript {
  readonly messages: readonly CanonicalMessage[];
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number };
}

export interface TargetModel {
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly family: string;
  readonly api: string;
  readonly inputModalities: readonly ('text' | 'image' | 'audio' | 'video' | 'file')[];
}

export interface ProjectionResult {
  readonly messages: readonly CanonicalMessage[];
  /** Opaque envelopes that survived the switch. */
  readonly retainedOpaque: readonly OpaqueEnvelope[];
  /** Opaque envelopes excluded as incompatible; kept in the original record. */
  readonly excludedOpaque: readonly OpaqueEnvelope[];
  /** Visible content the target cannot accept. Non-empty means ask or stop. */
  readonly losses: readonly string[];
  readonly notices: readonly string[];
}

function opaqueCompatible(envelope: OpaqueEnvelope, target: TargetModel): boolean {
  switch (envelope.compatibility) {
    case 'portable':
      return true;
    case 'same-provider':
      return envelope.providerId === target.providerId;
    case 'same-family':
      return envelope.providerId === target.providerId && envelope.modelFamily === target.family;
    case 'same-model':
      return envelope.providerId === target.providerId && envelope.modelFamily === target.family;
    default:
      return false;
  }
}

function compatibleApi(envelope: OpaqueEnvelope, target: TargetModel): boolean {
  // Opaque replay is only valid for the API shape that produced it.
  return envelope.api === target.api;
}

/**
 * Project a transcript for a target model. Same-model continuation preserves
 * everything; a different model keeps canonical visible content and only the
 * opaque state whose scope allows it.
 */
export function projectTranscript(
  transcript: CanonicalTranscript,
  target: TargetModel,
): ProjectionResult {
  const retainedOpaque: OpaqueEnvelope[] = [];
  const excludedOpaque: OpaqueEnvelope[] = [];
  const losses: string[] = [];
  const notices: string[] = [];
  const modalitySet = new Set(target.inputModalities);

  const messages = transcript.messages.map((message): CanonicalMessage => {
    const keptBlocks: CanonicalBlock[] = [];
    for (const block of message.blocks) {
      if (block.type === 'image' || block.type === 'audio' || block.type === 'video' || block.type === 'file') {
        if (modalitySet.has(block.type)) {
          keptBlocks.push(block);
        } else {
          losses.push(`${block.type} input in message ${message.id} is not accepted by ${target.providerId}/${target.modelId}.`);
        }
        continue;
      }
      keptBlocks.push(block);
    }

    const keptOpaque: OpaqueEnvelope[] = [];
    for (const envelope of message.opaque ?? []) {
      if (opaqueCompatible(envelope, target) && compatibleApi(envelope, target)) {
        keptOpaque.push(envelope);
        retainedOpaque.push(envelope);
      } else {
        excludedOpaque.push(envelope);
      }
    }
    if (message.opaque && message.opaque.length > 0 && keptOpaque.length === 0) {
      notices.push(`Opaque ${message.opaque[0].kind} state from ${message.opaque[0].providerId} was excluded; the canonical content is replayed instead.`);
    }

    return {
      ...message,
      blocks: keptBlocks,
      ...(keptOpaque.length > 0 ? { opaque: keptOpaque } : {}),
    };
  });

  if (excludedOpaque.length > 0) {
    notices.push('Provider-specific state stayed with its original model record for audit and resume.');
  }

  return { messages, retainedOpaque, excludedOpaque, losses, notices };
}

/** A model switch is safe only when nothing visible would be lost. */
export function canSwitchModel(projection: ProjectionResult): boolean {
  return projection.losses.length === 0;
}

/**
 * Same-family continuation check. The caller must pass the exact model id when
 * continuation state is model-scoped; a family match is enough only for state
 * declared same-family.
 */
export function mayResumeContinuation(
  envelope: OpaqueEnvelope,
  target: TargetModel,
  originalModelId: string,
): boolean {
  // A model id alone is not enough: two providers can serve a model with the
  // same name, and the private state is scoped to the provider/API that made
  // it. Same-model therefore requires the same provider, family and API.
  if (envelope.compatibility === 'same-model') {
    return originalModelId === target.modelId
      && opaqueCompatible(envelope, target)
      && compatibleApi(envelope, target);
  }
  return opaqueCompatible(envelope, target) && compatibleApi(envelope, target);
}

/** Preserve a provider payload without interpreting it. */
export function opaqueEnvelope(input: {
  providerId: ProviderId;
  modelFamily: string;
  api: string;
  kind: OpaqueKind;
  payload: string;
  compatibility: OpaqueEnvelope['compatibility'];
}): OpaqueEnvelope {
  return Object.freeze({ ...input });
}

/** Pairing check used before sending: every tool result has its call. */
export function checkToolPairing(messages: readonly CanonicalMessage[]): { ok: boolean; issues: readonly string[] } {
  const calls = new Map<string, string>();
  const results = new Set<string>();
  const issues: string[] = [];
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'tool-call') {
        if (calls.has(block.callId)) issues.push(`duplicate tool call id ${block.callId}`);
        calls.set(block.callId, block.name);
      }
      if (block.type === 'tool-result') {
        if (!calls.has(block.callId)) issues.push(`tool result ${block.callId} has no preceding call`);
        if (results.has(block.callId)) issues.push(`duplicate tool result ${block.callId}`);
        results.add(block.callId);
      }
    }
  }
  return { ok: issues.length === 0, issues };
}
