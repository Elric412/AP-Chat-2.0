/**
 * External transport contract.
 *
 * An adapter authenticates inbound messages, normalizes them into the canonical
 * inbound shape and formats outbound delivery requests. Delivery state and
 * retries live in the transport service; adapters stay stateless.
 */

import { z } from 'zod';

export type TransportKind = 'webhook' | 'slack' | 'discord' | 'github' | 'email' | 'custom';

export interface TransportCapabilities {
  readonly inbound: boolean;
  readonly outbound: boolean;
  readonly deliveryReceipts: boolean;
  readonly threads: boolean;
  readonly richText: boolean;
}

export interface TransportBinding {
  readonly id: string;
  readonly tenantId: string;
  readonly transportId: string;
  readonly credentialRef: string;
  readonly conversationId: string;
  readonly outboundUrl: string;
  readonly externalConversationId: string | null;
  readonly active: boolean;
  readonly createdAt: number;
}

export interface TransportInboundMessage {
  readonly transportId: string;
  readonly bindingId: string;
  readonly externalMessageId: string;
  readonly senderId: string;
  readonly senderName: string | null;
  readonly externalConversationId: string;
  readonly text: string;
  readonly replyTo: string | null;
  readonly metadata: Record<string, unknown>;
  readonly receivedAt: number;
}

export interface TransportHttpRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface TransportDeliveryResult {
  readonly status: number;
  readonly bodyText: string;
  readonly retryAfterMs?: number;
}

export interface TransportInboundVerification {
  readonly ok: boolean;
  readonly code: 'missing_signature' | 'bad_timestamp' | 'stale_timestamp' | 'bad_signature' | null;
  readonly message: string;
  readonly signatureDigest: string | null;
  readonly timestamp: number | null;
}

export interface TransportAdapter {
  readonly id: string;
  readonly kind: TransportKind;
  readonly capabilities: TransportCapabilities;
  verifyInbound(input: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
    secret: string;
    now: number;
    toleranceSec: number;
  }): TransportInboundVerification;
  normalizeInbound(input: {
    payload: unknown;
    binding: TransportBinding;
    receivedAt: number;
  }): { ok: true; message: TransportInboundMessage } | { ok: false; code: string; message: string };
  formatOutbound(input: {
    binding: TransportBinding;
    outboundId: string;
    text: string;
    replyTo?: string | null;
    metadata?: Record<string, unknown>;
    secret: string;
    now: number;
  }): TransportHttpRequest;
  interpretDelivery(response: TransportDeliveryResult): { ok: boolean; retryable: boolean; errorCode: string | null };
}

export const webhookInboundPayloadSchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    senderId: z.string().trim().min(1).max(200).optional(),
    senderName: z.string().trim().max(200).optional(),
    conversationId: z.string().trim().min(1).max(200).optional(),
    text: z.string().min(1).max(32_000),
    replyTo: z.string().trim().min(1).max(200).optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();

export const webhookBindingInputSchema = z
  .object({
    transportId: z.string().trim().min(1).max(80).optional(),
    credentialRef: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:/-]+$/, 'credentialRef is a reference name, not a secret value'),
    conversationId: z.string().trim().min(1).max(200),
    outboundUrl: z
      .string()
      .url()
      .max(2_000)
      .refine((value) => {
        try {
          const url = new URL(value);
          return url.protocol === 'https:' && !url.username && !url.password;
        } catch {
          return false;
        }
      }, 'outboundUrl must be an https URL without embedded credentials'),
    externalConversationId: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();

export type WebhookBindingInput = z.infer<typeof webhookBindingInputSchema>;

export class TransportError extends Error {
  constructor(
    readonly code:
      | 'invalid'
      | 'not_found'
      | 'forbidden'
      | 'rejected'
      | 'replay'
      | 'conflict'
      | 'invalid_signature'
      | 'stale_signature'
      | 'replay_detected'
      | 'secret_unavailable'
      | 'protocol_error',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'TransportError';
  }
}
