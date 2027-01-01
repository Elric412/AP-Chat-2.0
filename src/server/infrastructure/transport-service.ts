/**
 * Webhook transport runtime and durable transport service.
 *
 * Inbound webhooks are authenticated with an HMAC-SHA256 signature over
 * `<timestamp>.<raw body>`, a timestamp window and a replay table keyed by the
 * signature digest. Accepted messages are deduplicated by transport message id,
 * persisted, recorded in the canonical event stream and dispatched as a turn.
 *
 * Outbound messages are stored in a durable outbox with delivery states,
 * bounded retries with exponential backoff, idempotent enqueue keys and
 * signed HTTP requests. Webhook secrets are resolved from a credential
 * reference supplied by the caller; they are never stored in bindings, events
 * or delivery errors.
 */

import crypto from 'node:crypto';
import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import type { EventEnvelopeInput, EventType } from '../../infrastructure/events';
import {
  TransportError,
  webhookBindingInputSchema,
  webhookInboundPayloadSchema,
  type TransportAdapter,
  type TransportBinding,
  type TransportCapabilities,
  type TransportDeliveryResult,
  type TransportHttpRequest,
  type TransportInboundMessage,
  type TransportInboundVerification,
  type WebhookBindingInput,
} from '../../infrastructure/transport';
import { uuidv7 } from '../../lib/uuid';
import type { TurnCoordinator, TurnRecord } from './turn-coordinator';

export const WEBHOOK_SIGNATURE_HEADER = 'x-apchat-signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'x-apchat-timestamp';
export const WEBHOOK_DEFAULT_TOLERANCE_SEC = 300;
const MAX_OUTBOUND_ATTEMPTS = 5;
const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 300_000;
const MAX_OUTBOUND_TEXT = 32_000;

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : null;
  return typeof value === 'string' ? value : null;
}

function sign(secret: string, timestamp: string, body: Buffer | string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

export function createWebhookTransportAdapter(id = 'webhook'): TransportAdapter {
  const capabilities: TransportCapabilities = {
    inbound: true,
    outbound: true,
    deliveryReceipts: true,
    threads: true,
    richText: false,
  };
  return {
    id,
    kind: 'webhook',
    capabilities,
    verifyInbound({ rawBody, headers, secret, now, toleranceSec }): TransportInboundVerification {
      const signatureHeader = headerValue(headers, WEBHOOK_SIGNATURE_HEADER);
      const timestampHeader = headerValue(headers, WEBHOOK_TIMESTAMP_HEADER);
      if (!signatureHeader || !timestampHeader) {
        return { ok: false, code: 'missing_signature', message: 'Missing webhook signature headers.', signatureDigest: null, timestamp: null };
      }
      if (!/^\d{1,12}$/.test(timestampHeader.trim())) {
        return { ok: false, code: 'bad_timestamp', message: 'Webhook timestamp is not a Unix time in seconds.', signatureDigest: null, timestamp: null };
      }
      const timestamp = Number(timestampHeader.trim());
      const tolerance = Math.max(1, toleranceSec);
      if (Math.abs(now - timestamp * 1000) > tolerance * 1000) {
        return { ok: false, code: 'stale_timestamp', message: 'Webhook timestamp is outside the accepted window.', signatureDigest: null, timestamp };
      }
      const candidate = signatureHeader.trim().startsWith('sha256=')
        ? signatureHeader.trim().slice('sha256='.length)
        : signatureHeader.trim();
      if (!/^[a-f0-9]{64}$/.test(candidate)) {
        return { ok: false, code: 'bad_signature', message: 'Webhook signature is malformed.', signatureDigest: null, timestamp };
      }
      const expected = sign(secret, timestampHeader.trim(), rawBody);
      const expectedBuffer = Buffer.from(expected, 'hex');
      const candidateBuffer = Buffer.from(candidate, 'hex');
      if (expectedBuffer.length !== candidateBuffer.length || !crypto.timingSafeEqual(expectedBuffer, candidateBuffer)) {
        return { ok: false, code: 'bad_signature', message: 'Webhook signature is invalid.', signatureDigest: null, timestamp };
      }
      const signatureDigest = crypto
        .createHash('sha256')
        .update(`${candidate}:${timestampHeader.trim()}`)
        .digest('hex');
      return { ok: true, code: null, message: 'ok', signatureDigest, timestamp };
    },
    normalizeInbound({ payload, binding, receivedAt }) {
      const parsed = webhookInboundPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'invalid_payload',
          message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`).join('; '),
        };
      }
      const input = parsed.data;
      const senderId = input.senderId ?? 'webhook-sender';
      return {
        ok: true,
        message: {
          transportId: binding.transportId,
          bindingId: binding.id,
          externalMessageId: input.id,
          senderId,
          senderName: input.senderName ?? null,
          externalConversationId: input.conversationId ?? binding.externalConversationId ?? senderId,
          text: input.text,
          replyTo: input.replyTo ?? null,
          metadata: input.metadata ?? {},
          receivedAt,
        },
      };
    },
    formatOutbound({ binding, outboundId, text, replyTo, metadata, secret, now }) {
      const timestamp = String(Math.floor(now / 1000));
      const body = JSON.stringify({
        id: outboundId,
        conversationId: binding.externalConversationId ?? binding.conversationId,
        text,
        ...(replyTo ? { replyTo } : {}),
        ...(metadata ? { metadata } : {}),
      });
      return {
        url: binding.outboundUrl,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': outboundId,
          [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
          [WEBHOOK_SIGNATURE_HEADER]: `sha256=${sign(secret, timestamp, body)}`,
        },
        body,
      };
    },
    interpretDelivery(response) {
      if (response.status >= 200 && response.status < 300) {
        return { ok: true, retryable: false, errorCode: null };
      }
      if (response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500) {
        return { ok: false, retryable: true, errorCode: `http_${response.status}` };
      }
      return { ok: false, retryable: false, errorCode: `http_${response.status}` };
    },
  };
}

export interface TransportBindingView {
  readonly id: string;
  readonly transportId: string;
  readonly credentialRef: string;
  readonly conversationId: string;
  readonly outboundUrl: string;
  readonly externalConversationId: string | null;
  readonly active: boolean;
  readonly createdAt: number;
}

export interface TransportOutboxRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly transportId: string;
  readonly bindingId: string;
  readonly conversationId: string;
  readonly text: string;
  readonly replyTo: string | null;
  readonly metadata: Record<string, unknown>;
  readonly idempotencyKey: string;
  readonly status: 'queued' | 'sending' | 'delivered' | 'retry' | 'dead';
  readonly attempts: number;
  readonly nextAttemptAt: number | null;
  readonly lastErrorCode: string | null;
  readonly lastHttpStatus: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deliveredAt: number | null;
}

export interface TransportOutboundSummary {
  readonly outboundId: string;
  readonly status: TransportOutboxRecord['status'];
  readonly attempts: number;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
}

export interface TransportServiceDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly turns: Pick<TurnCoordinator, 'enqueue'>;
  readonly eventTypes?: readonly EventType[];
  readonly onEvent?: (input: EventEnvelopeInput) => void;
  readonly resolveSecret: (tenantId: string, credentialRef: string) => Promise<string | null> | string | null;
  readonly sender?: (request: TransportHttpRequest) => Promise<TransportDeliveryResult>;
  readonly adapters?: readonly TransportAdapter[];
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly maxAttempts?: number;
  readonly toleranceSec?: number;
  readonly webhookTolerance?: number;
}

function defaultSender(): (request: TransportHttpRequest) => Promise<TransportDeliveryResult> {
  return async (request) => {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(15_000),
      redirect: 'manual',
    });
    let bodyText = '';
    try {
      bodyText = (await response.text()).slice(0, 1_024);
    } catch {
      bodyText = '';
    }
    const retryAfter = response.headers.get('retry-after');
    const retryAfterMs = retryAfter && /^\d{1,6}$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) * 1_000 : undefined;
    return { status: response.status, bodyText, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  };
}

export class TransportService {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly turns: Pick<TurnCoordinator, 'enqueue'>;
  private readonly onEvent?: (input: EventEnvelopeInput) => void;
  private readonly resolveSecret: TransportServiceDeps['resolveSecret'];
  private readonly sender: (request: TransportHttpRequest) => Promise<TransportDeliveryResult>;
  private readonly adapters = new Map<string, TransportAdapter>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly maxAttempts: number;
  private readonly toleranceSec: number;

  constructor(deps: TransportServiceDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.turns = deps.turns;
    this.onEvent = deps.onEvent;
    this.resolveSecret = deps.resolveSecret;
    this.sender = deps.sender ?? defaultSender();
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.maxAttempts = Math.max(1, Math.min(20, deps.maxAttempts ?? MAX_OUTBOUND_ATTEMPTS));
    this.toleranceSec = Math.max(1, deps.toleranceSec ?? WEBHOOK_DEFAULT_TOLERANCE_SEC);
    for (const adapter of deps.adapters ?? [createWebhookTransportAdapter()]) this.adapters.set(adapter.id, adapter);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_transport_bindings (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        transport_id TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        outbound_url TEXT NOT NULL,
        external_conversation_id TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        UNIQUE(tenant_id, transport_id, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS infra_transport_replays (
        binding_id TEXT NOT NULL,
        signature_digest TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (binding_id, signature_digest)
      );
      CREATE TABLE IF NOT EXISTS infra_transport_inbound (
        id TEXT PRIMARY KEY,
        binding_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        transport_id TEXT NOT NULL,
        external_message_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE(tenant_id, transport_id, external_message_id)
      );
      CREATE TABLE IF NOT EXISTS infra_transport_outbox (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        transport_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        text TEXT NOT NULL,
        reply_to TEXT,
        metadata_json TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER,
        last_error_code TEXT,
        last_http_status INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        delivered_at INTEGER,
        UNIQUE(tenant_id, transport_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_transport_outbox_due ON infra_transport_outbox(status, next_attempt_at);
    `);
  }

  private emit(type: EventType, scope: EventEnvelopeInput['scope'], payload: Record<string, unknown>, idempotencyKey: string): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({ type, scope, source: { kind: 'adapter', id: 'transport' }, payload, idempotencyKey });
    } catch {
      // Event delivery is best effort; durable transport rows are authoritative.
    }
  }

  private mapBinding(row: Record<string, unknown>): TransportBinding {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      transportId: String(row.transport_id),
      credentialRef: String(row.credential_ref),
      conversationId: String(row.conversation_id),
      outboundUrl: String(row.outbound_url),
      externalConversationId: row.external_conversation_id === null || row.external_conversation_id === undefined
        ? null
        : String(row.external_conversation_id),
      active: Number(row.active) === 1,
      createdAt: Number(row.created_at),
    };
  }

  private view(binding: TransportBinding): TransportBindingView {
    return {
      id: binding.id,
      transportId: binding.transportId,
      credentialRef: binding.credentialRef,
      conversationId: binding.conversationId,
      outboundUrl: binding.outboundUrl,
      externalConversationId: binding.externalConversationId,
      active: binding.active,
      createdAt: binding.createdAt,
    };
  }

  createBinding(tenantId: string, raw: unknown): TransportBindingView {
    const parsed = webhookBindingInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TransportError(
        'invalid',
        parsed.error.issues.map((issue) => `${issue.path.join('.') || 'binding'}: ${issue.message}`).join('; '),
      );
    }
    const input: WebhookBindingInput = parsed.data;
    const transportId = input.transportId ?? 'webhook';
    const adapter = this.adapters.get(transportId);
    if (!adapter || !adapter.capabilities.inbound) {
      throw new TransportError('invalid', `Transport adapter "${transportId}" is not available for inbound messages.`);
    }
    const id = this.newId();
    const createdAt = this.now();
    this.tx(() => {
      const existing = this.db
        .prepare('SELECT id FROM infra_transport_bindings WHERE tenant_id = ? AND transport_id = ? AND conversation_id = ?')
        .get(tenantId, transportId, input.conversationId) as { id?: unknown } | undefined;
      if (existing) throw new TransportError('conflict', 'A binding already exists for this transport and conversation.');
      this.db
        .prepare(
          `INSERT INTO infra_transport_bindings
            (id, tenant_id, transport_id, credential_ref, conversation_id, outbound_url, external_conversation_id, active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(
          id,
          tenantId,
          transportId,
          input.credentialRef,
          input.conversationId,
          input.outboundUrl,
          input.externalConversationId ?? null,
          createdAt,
        );
      this.emit(
        'adapter.connected',
        { tenantId, conversationId: input.conversationId },
        { bindingId: id, transportId, kind: adapter.kind, outboundHost: new URL(input.outboundUrl).host },
        `adapter.connected:${id}`,
      );
    });
    return {
      id,
      transportId,
      credentialRef: input.credentialRef,
      conversationId: input.conversationId,
      outboundUrl: input.outboundUrl,
      externalConversationId: input.externalConversationId ?? null,
      active: true,
      createdAt,
    };
  }

  listBindings(tenantId: string): TransportBindingView[] {
    const rows = this.db
      .prepare('SELECT * FROM infra_transport_bindings WHERE tenant_id = ? ORDER BY created_at DESC')
      .all(tenantId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.view(this.mapBinding(row)));
  }

  getBinding(tenantId: string, bindingId: string): TransportBindingView | null {
    const row = this.db
      .prepare('SELECT * FROM infra_transport_bindings WHERE id = ? AND tenant_id = ?')
      .get(bindingId, tenantId) as Record<string, unknown> | undefined;
    return row ? this.view(this.mapBinding(row)) : null;
  }

  deactivateBinding(tenantId: string, bindingId: string): TransportBindingView {
    const binding = this.getBinding(tenantId, bindingId);
    if (!binding) throw new TransportError('not_found', 'Transport binding not found.');
    this.db
      .prepare('UPDATE infra_transport_bindings SET active = 0 WHERE id = ? AND tenant_id = ?')
      .run(bindingId, tenantId);
    return { ...binding, active: false };
  }

  private resolveBinding(bindingId: string): TransportBinding | null {
    const row = this.db.prepare('SELECT * FROM infra_transport_bindings WHERE id = ?').get(bindingId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBinding(row) : null;
  }

  /**
   * Authenticate and accept an inbound webhook. Returns the created or
   * deduplicated turn. Every rejection is fail-closed and, once a binding is
   * known, recorded as `message.rejected` without any body content.
   */
  async receiveInbound(input: {
    bindingId: string;
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
  }): Promise<{ turn: TurnRecord; duplicate: boolean; conversationId: string; messageId: string }> {
    const binding = this.resolveBinding(input.bindingId);
    if (!binding || !binding.active) {
      throw new TransportError('not_found', 'Webhook binding not found.');
    }
    const adapter = this.adapters.get(binding.transportId);
    if (!adapter || !adapter.capabilities.inbound) {
      throw new TransportError('forbidden', 'Transport adapter is not configured for inbound delivery.');
    }
    const rawBody = typeof input.rawBody === 'string' ? Buffer.from(input.rawBody, 'utf8') : input.rawBody;
    let secret: string | null;
    try {
      secret = await this.resolveSecret(binding.tenantId, binding.credentialRef);
    } catch {
      secret = null;
    }
    if (!secret) {
      this.reject(binding, 'secret_unavailable', 'Webhook credential reference could not be resolved.', null);
      throw new TransportError('secret_unavailable', 'Webhook credential reference could not be resolved.');
    }
    const verification = adapter.verifyInbound({
      rawBody,
      headers: input.headers,
      secret,
      now: this.now(),
      toleranceSec: this.toleranceSec,
    });
    if (!verification.ok) {
      this.reject(binding, verification.code ?? 'invalid_signature', verification.message, verification.signatureDigest);
      throw new TransportError(
        verification.code === 'stale_timestamp'
          ? 'stale_signature'
          : verification.code === 'bad_signature' || verification.code === 'missing_signature' || verification.code === 'bad_timestamp'
            ? 'invalid_signature'
            : 'invalid_signature',
        verification.message,
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      this.reject(binding, 'invalid_payload', 'Webhook body is not valid JSON.', verification.signatureDigest);
      throw new TransportError('rejected', 'Webhook body is not valid JSON.');
    }
    const normalized = adapter.normalizeInbound({ payload, binding, receivedAt: this.now() });
    if (!normalized.ok) {
      this.reject(binding, normalized.code, normalized.message, verification.signatureDigest);
      throw new TransportError('rejected', normalized.message);
    }
    const message: TransportInboundMessage = normalized.message;

    // Replay protection: a signature + timestamp pair can be accepted once.
    const signatureDigest = verification.signatureDigest!;
    const existingInbound = this.db
      .prepare('SELECT * FROM infra_transport_inbound WHERE tenant_id = ? AND transport_id = ? AND external_message_id = ?')
      .get(binding.tenantId, binding.transportId, message.externalMessageId) as Record<string, unknown> | undefined;

    let duplicate = false;
    let turn: TurnRecord | null = null;
    let conversationId = binding.conversationId;
    const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
    if (existingInbound && String(existingInbound.payload_hash) !== payloadHash) {
      this.reject(binding, 'payload_conflict', 'A different payload reused an existing webhook message id.', verification.signatureDigest);
      throw new TransportError('conflict', 'A different payload reused an existing webhook message id.');
    }

    this.tx(() => {
      const seen = this.db
        .prepare('SELECT 1 AS ok FROM infra_transport_replays WHERE binding_id = ? AND signature_digest = ?')
        .get(binding.id, signatureDigest) as { ok?: unknown } | undefined;
      if (seen) throw new TransportError('replay', 'Webhook delivery was already processed.');
      this.db
        .prepare('INSERT INTO infra_transport_replays (binding_id, signature_digest, seen_at) VALUES (?, ?, ?)')
        .run(binding.id, signatureDigest, this.now());
      if (existingInbound) {
        duplicate = true;
        conversationId = String(existingInbound.conversation_id);
        const existingTurn = this.turns.enqueue({
          tenantId: binding.tenantId,
          conversationId,
          principal: `transport:${binding.transportId}:${message.senderId}`,
          idempotencyKey: `transport:${binding.transportId}:${message.externalMessageId}`,
          input: { source: 'transport', transportId: binding.transportId, externalMessageId: message.externalMessageId },
        });
        turn = existingTurn.turn;
        return;
      }
      const baseScope: EventEnvelopeInput['scope'] = { tenantId: binding.tenantId, conversationId };
      this.emit(
        'message.authenticated',
        baseScope,
        { transportId: binding.transportId, bindingId: binding.id, externalMessageId: message.externalMessageId },
        `message.authenticated:${binding.id}:${signatureDigest}`,
      );
      this.emit(
        'message.inbound',
        baseScope,
        {
          transportId: binding.transportId,
          bindingId: binding.id,
          externalMessageId: message.externalMessageId,
          externalConversationId: message.externalConversationId,
          senderId: message.senderId,
          textLength: message.text.length,
          payloadSha256: payloadHash,
        },
        `message.inbound:${binding.transportId}:${message.externalMessageId}`,
      );
      const enqueued = this.turns.enqueue({
        tenantId: binding.tenantId,
        conversationId,
        principal: `transport:${binding.transportId}:${message.senderId}`,
        idempotencyKey: `transport:${binding.transportId}:${message.externalMessageId}`,
        input: {
          source: 'transport',
          transportId: binding.transportId,
          bindingId: binding.id,
          externalMessageId: message.externalMessageId,
          externalConversationId: message.externalConversationId,
          senderId: message.senderId,
          senderName: message.senderName ?? undefined,
          text: message.text,
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          metadata: message.metadata,
        },
      });
      turn = enqueued.turn;
      duplicate = enqueued.duplicate;
      this.db
        .prepare(
          `INSERT INTO infra_transport_inbound
            (id, binding_id, tenant_id, transport_id, external_message_id, conversation_id, turn_id, sender_id, payload_hash, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.newId(),
          binding.id,
          binding.tenantId,
          binding.transportId,
          message.externalMessageId,
          conversationId,
          turn.id,
          message.senderId,
          payloadHash,
          this.now(),
        );
    });

    return { turn: turn!, duplicate, conversationId, messageId: message.externalMessageId };
  }

  private reject(binding: TransportBinding, code: string, message: string, signatureDigest: string | null): void {
    const key = signatureDigest ?? `${code}:${this.newId()}`;
    this.emit(
      'message.rejected',
      { tenantId: binding.tenantId, conversationId: binding.conversationId },
      { transportId: binding.transportId, bindingId: binding.id, reason: code },
      `message.rejected:${binding.id}:${key}`,
    );
    void message;
  }

  enqueueOutbound(
    tenantId: string,
    raw: {
      bindingId: string;
      transportId?: string;
      conversationId?: string;
      text: string;
      replyTo?: string | null;
      metadata?: Record<string, unknown>;
      idempotencyKey?: string;
    },
  ): { outbound: TransportOutboxRecord; duplicate: boolean } {
    const bindingView = this.getBinding(tenantId, raw.bindingId);
    if (!bindingView) throw new TransportError('not_found', 'Transport binding not found.');
    const binding = this.resolveBinding(raw.bindingId)!;
    if (!binding.active) throw new TransportError('forbidden', 'Transport binding is inactive.');
    if (raw.transportId && raw.transportId !== binding.transportId) {
      throw new TransportError('invalid', 'transportId does not match the binding.');
    }
    if (raw.conversationId && raw.conversationId !== binding.conversationId) {
      throw new TransportError('invalid', 'conversationId does not match the binding.');
    }
    if (typeof raw.text !== 'string' || raw.text.length === 0 || raw.text.length > MAX_OUTBOUND_TEXT) {
      throw new TransportError('invalid', 'text must be between 1 and 32000 characters.');
    }
    const idempotencyKey = typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim().length > 0
      ? raw.idempotencyKey.trim().slice(0, 300)
      : this.newId();
    const metadata = raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata) ? raw.metadata : {};
    const existing = this.db
      .prepare('SELECT * FROM infra_transport_outbox WHERE tenant_id = ? AND transport_id = ? AND idempotency_key = ?')
      .get(tenantId, binding.transportId, idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) return { outbound: this.mapOutbox(existing), duplicate: true };
    const id = this.newId();
    const timestamp = this.now();
    this.db
      .prepare(
        `INSERT INTO infra_transport_outbox
          (id, tenant_id, transport_id, binding_id, conversation_id, text, reply_to, metadata_json, idempotency_key, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, ?, ?)`,
      )
      .run(
        id,
        tenantId,
        binding.transportId,
        binding.id,
        binding.conversationId,
        raw.text,
        raw.replyTo ?? null,
        JSON.stringify(metadata),
        idempotencyKey,
        timestamp,
        timestamp,
      );
    const row = this.db.prepare('SELECT * FROM infra_transport_outbox WHERE id = ?').get(id) as Record<string, unknown>;
    return { outbound: this.mapOutbox(row), duplicate: false };
  }

  private mapOutbox(row: Record<string, unknown>): TransportOutboxRecord {
    let metadata: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row.metadata_json));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      transportId: String(row.transport_id),
      bindingId: String(row.binding_id),
      conversationId: String(row.conversation_id),
      text: String(row.text),
      replyTo: row.reply_to === null || row.reply_to === undefined ? null : String(row.reply_to),
      metadata,
      idempotencyKey: String(row.idempotency_key),
      status: String(row.status) as TransportOutboxRecord['status'],
      attempts: Number(row.attempts),
      nextAttemptAt: row.next_attempt_at === null || row.next_attempt_at === undefined ? null : Number(row.next_attempt_at),
      lastErrorCode: row.last_error_code === null || row.last_error_code === undefined ? null : String(row.last_error_code),
      lastHttpStatus: row.last_http_status === null || row.last_http_status === undefined ? null : Number(row.last_http_status),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      deliveredAt: row.delivered_at === null || row.delivered_at === undefined ? null : Number(row.delivered_at),
    };
  }

  getOutbound(tenantId: string, outboundId: string): TransportOutboxRecord | null {
    const row = this.db
      .prepare('SELECT * FROM infra_transport_outbox WHERE id = ? AND tenant_id = ?')
      .get(outboundId, tenantId) as Record<string, unknown> | undefined;
    return row ? this.mapOutbox(row) : null;
  }

  listOutbound(tenantId: string, filter: { status?: string; limit?: number } = {}): TransportOutboxRecord[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_transport_outbox WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC LIMIT ${limit}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapOutbox(row));
  }

  /**
   * Process due outbound messages. Each attempt transitions the row through
   * `sending`, then to `delivered`, `retry` (with backoff) or `dead`.
   */
  async processOutbox(options: { limit?: number; now?: number; tenantId?: string } = {}): Promise<TransportOutboundSummary[]> {
    const current = options.now ?? this.now();
    const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)));
    const tenantFilter = options.tenantId ? ' AND tenant_id = ?' : '';
    const tenantParams = options.tenantId ? [options.tenantId] : [];
    // Stuck rows from a crash are retried after a grace period.
    this.db
      .prepare(
        `UPDATE infra_transport_outbox SET status = 'retry', next_attempt_at = ?, updated_at = ?
         WHERE status = 'sending' AND updated_at < ?${tenantFilter}`,
      )
      .run(current, current, current - 300_000, ...tenantParams);
    const due = this.db
      .prepare(
        `SELECT * FROM infra_transport_outbox
         WHERE status IN ('queued', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)${tenantFilter}
         ORDER BY created_at ASC LIMIT ${limit}`,
      )
      .all(current, ...tenantParams) as Array<Record<string, unknown>>;
    const summaries: TransportOutboundSummary[] = [];
    for (const row of due) {
      const record = this.mapOutbox(row);
      const adapter = this.adapters.get(record.transportId);
      const binding = this.resolveBinding(record.bindingId);
      if (!adapter || !adapter.capabilities.outbound || !binding || !binding.active) {
        this.finishFailure(record, current, 0, 'binding_unavailable', false);
        summaries.push({ outboundId: record.id, status: 'dead', attempts: record.attempts + 1, httpStatus: null, errorCode: 'binding_unavailable' });
        continue;
      }
      const claimed = this.db
        .prepare(
          `UPDATE infra_transport_outbox SET status = 'sending', attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status IN ('queued', 'retry')`,
        )
        .run(this.now(), record.id);
      if (Number(claimed.changes) === 0) continue;
      const attempts = record.attempts + 1;
      this.emit(
        'message.dispatched',
        { tenantId: record.tenantId, conversationId: record.conversationId },
        { outboundId: record.id, transportId: record.transportId, attempt: attempts },
        `message.dispatched:${record.id}:${attempts}`,
      );
      let secret: string | null;
      try {
        secret = await this.resolveSecret(record.tenantId, binding.credentialRef);
      } catch {
        secret = null;
      }
      if (!secret) {
        this.finishFailure(record, current, attempts, 'secret_unavailable', false);
        summaries.push({ outboundId: record.id, status: 'dead', attempts, httpStatus: null, errorCode: 'secret_unavailable' });
        continue;
      }
      const request = adapter.formatOutbound({
        binding,
        outboundId: record.id,
        text: record.text,
        replyTo: record.replyTo,
        metadata: record.metadata,
        secret,
        now: this.now(),
      });
      let result: TransportDeliveryResult;
      try {
        result = await this.sender(request);
      } catch {
        result = { status: 0, bodyText: '' };
      }
      const interpreted = result.status === 0
        ? { ok: false, retryable: true, errorCode: 'network_error' }
        : adapter.interpretDelivery(result);
      if (interpreted.ok) {
        this.db
          .prepare(
            "UPDATE infra_transport_outbox SET status = 'delivered', last_http_status = ?, last_error_code = NULL, delivered_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(result.status, this.now(), this.now(), record.id);
        this.emit(
          'message.delivered',
          { tenantId: record.tenantId, conversationId: record.conversationId },
          { outboundId: record.id, transportId: record.transportId, attempts, httpStatus: result.status },
          `message.delivered:${record.id}`,
        );
        summaries.push({ outboundId: record.id, status: 'delivered', attempts, httpStatus: result.status, errorCode: null });
      } else {
        const finalStatus = this.finishFailure(
          record,
          current,
          attempts,
          interpreted.errorCode ?? 'delivery_failed',
          interpreted.retryable,
          result.status,
          result.retryAfterMs,
        );
        summaries.push({
          outboundId: record.id,
          status: finalStatus,
          attempts,
          httpStatus: result.status,
          errorCode: interpreted.errorCode ?? 'delivery_failed',
        });
      }
    }
    return summaries;
  }

  private finishFailure(
    record: TransportOutboxRecord,
    now: number,
    attempts: number,
    errorCode: string,
    retryable: boolean,
    httpStatus: number | null = null,
    retryAfterMs?: number,
  ): 'retry' | 'dead' {
    if (!retryable || attempts >= this.maxAttempts) {
      this.db
        .prepare(
          "UPDATE infra_transport_outbox SET status = 'dead', last_error_code = ?, last_http_status = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
        )
        .run(errorCode, httpStatus, now, record.id);
      this.emit(
        'message.rejected',
        { tenantId: record.tenantId, conversationId: record.conversationId },
        { outboundId: record.id, transportId: record.transportId, reason: 'delivery_failed', errorCode, attempts },
        `message.delivery_failed:${record.id}`,
      );
      return 'dead';
    }
    const backoff = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.max(0, attempts - 1));
    const delay = retryAfterMs !== undefined && retryAfterMs > 0 ? Math.min(MAX_RETRY_MS, retryAfterMs) : backoff;
    this.db
      .prepare(
        "UPDATE infra_transport_outbox SET status = 'retry', last_error_code = ?, last_http_status = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(errorCode, httpStatus, now + delay, now, record.id);
    return 'retry';
  }
}

