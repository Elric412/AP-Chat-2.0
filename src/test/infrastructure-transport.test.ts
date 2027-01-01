import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutionStore } from '../execution/store';
import { ConversationEventStore } from '../server/infrastructure/event-store';
import { TurnCoordinator } from '../server/infrastructure/turn-coordinator';
import { TransportService, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER } from '../server/infrastructure/transport-service';
import { TransportError, type TransportHttpRequest } from '../infrastructure/transport';

const stores: ExecutionStore[] = [];
afterEach(() => {
  while (stores.length > 0) {
    try {
      stores.pop()!.close();
    } catch {
      // ignore
    }
  }
});

const SECRET = 'webhook-test-secret-value';
const T0 = 1_700_000_000_000;

function sign(secret: string, timestamp: string, body: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function setup(options: {
  now?: () => number;
  sender?: (request: TransportHttpRequest) => Promise<{ status: number; bodyText: string; retryAfterMs?: number }>;
  secrets?: Record<string, string>;
  maxAttempts?: number;
} = {}) {
  const execution = ExecutionStore.openMemory();
  stores.push(execution);
  const { db, tx } = execution.durableHandle();
  const events = new ConversationEventStore({ db, tx });
  let now = options.now ?? (() => T0);
  const turns = new TurnCoordinator({ db, tx, now: () => now(), onEvent: (input) => { events.append(input); } });
  const sent: TransportHttpRequest[] = [];
  const transport = new TransportService({
    db,
    tx,
    turns,
    now: () => now(),
    onEvent: (input) => {
      events.append(input);
    },
    resolveSecret: (_tenantId, ref) => (options.secrets ?? { 'webhook-secret': SECRET })[ref] ?? null,
    ...(options.sender
      ? {
          sender: async (request) => {
            sent.push(request);
            return options.sender!(request);
          },
        }
      : {
          sender: async (request) => {
            sent.push(request);
            return { status: 200, bodyText: 'ok' };
          },
        }),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
  });
  return {
    execution,
    db,
    events,
    turns,
    transport,
    sent,
    now: () => now,
    setNow: (value: number) => {
      now = () => value;
    },
  };
}

function bindingInput(overrides: Record<string, unknown> = {}) {
  return {
    credentialRef: 'webhook-secret',
    conversationId: 'conv-1',
    outboundUrl: 'https://hooks.example.test/inbound',
    externalConversationId: 'thread-1',
    ...overrides,
  };
}

function signedHeaders(body: string, timestampSec: number, secret = SECRET): Record<string, string> {
  const timestamp = String(timestampSec);
  return {
    [WEBHOOK_SIGNATURE_HEADER]: `sha256=${sign(secret, timestamp, body)}`,
    [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
  };
}

describe('transport bindings and webhook ingress', () => {
  it('validates bindings, never stores secrets and records adapter connection', () => {
    const { transport, events, db } = setup();
    const binding = transport.createBinding('tenant-a', bindingInput());
    expect(binding).toMatchObject({
      transportId: 'webhook',
      credentialRef: 'webhook-secret',
      conversationId: 'conv-1',
      externalConversationId: 'thread-1',
      active: true,
    });
    expect(JSON.stringify(binding)).not.toContain(SECRET);
    const row = db.prepare('SELECT * FROM infra_transport_bindings WHERE id = ?').get(binding.id) as Record<string, unknown>;
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(transport.listBindings('tenant-a')).toHaveLength(1);
    expect(transport.listBindings('tenant-b')).toHaveLength(0);
    expect(transport.getBinding('tenant-b', binding.id)).toBeNull();

    expect(() => transport.createBinding('tenant-a', bindingInput())).toThrow(TransportError);
    expect(() => transport.createBinding('tenant-a', bindingInput({ conversationId: 'conv-2', outboundUrl: 'http://insecure.example.test/hook' }))).toThrow(
      /https/,
    );
    expect(() =>
      transport.createBinding('tenant-a', bindingInput({ conversationId: 'conv-3', outboundUrl: 'https://user:pass@example.test/hook' })),
    ).toThrow(/credentials/);
    expect(() => transport.createBinding('tenant-a', bindingInput({ conversationId: 'conv-4', credentialRef: 'secret = raw value' }))).toThrow(
      TransportError,
    );
    expect(() => transport.createBinding('tenant-a', bindingInput({ conversationId: 'conv-5', transportId: 'unknown' }))).toThrow(
      /not available/,
    );

    const types = events.list({ tenantId: 'tenant-a', limit: 20 }).events.map((entry) => entry.event.type);
    expect(types).toContain('adapter.connected');
    expect(JSON.stringify(events.list({ tenantId: 'tenant-a', limit: 20 }))).not.toContain(SECRET);
  });

  it('authenticates a signed webhook, creates one queued turn and deduplicates message retries', async () => {
    const env = setup();
    const binding = env.transport.createBinding('tenant-a', bindingInput());
    const body = JSON.stringify({
      id: 'ext-msg-1',
      senderId: 'user-42',
      senderName: 'Ada',
      conversationId: 'ext-thread-9',
      text: 'Hello from the webhook',
      metadata: { channel: 'alerts' },
    });
    const first = await env.transport.receiveInbound({
      bindingId: binding.id,
      rawBody: body,
      headers: signedHeaders(body, Math.floor(T0 / 1000)),
    });
    expect(first.duplicate).toBe(false);
    expect(first.conversationId).toBe('conv-1');
    expect(first.messageId).toBe('ext-msg-1');
    const turn = env.turns.get('tenant-a', first.turn.id)!;
    expect(turn.status).toBe('queued');
    expect(turn.conversationId).toBe('conv-1');
    expect(turn.principal).toBe('transport:webhook:user-42');
    expect(turn.input).toMatchObject({
      source: 'transport',
      transportId: 'webhook',
      externalMessageId: 'ext-msg-1',
      text: 'Hello from the webhook',
      senderId: 'user-42',
    });

    const types = env.events.list({ tenantId: 'tenant-a', limit: 50 }).events.map((entry) => entry.event.type);
    expect(types).toContain('message.authenticated');
    expect(types).toContain('message.inbound');
    expect(types).toContain('turn.submitted');
    expect(JSON.stringify(env.events.list({ tenantId: 'tenant-a', limit: 50 }))).not.toContain(SECRET);

    // Same external message, new timestamp/signature: idempotent duplicate.
    const duplicateBody = body;
    const duplicate = await env.transport.receiveInbound({
      bindingId: binding.id,
      rawBody: duplicateBody,
      headers: signedHeaders(duplicateBody, Math.floor(T0 / 1000) + 1),
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.turn.id).toBe(first.turn.id);
    const turns = env.turns.list('tenant-a', { conversationId: 'conv-1', limit: 10 });
    expect(turns).toHaveLength(1);

    // Exact same signature+timestamp is a replay.
    await expect(
      env.transport.receiveInbound({
        bindingId: binding.id,
        rawBody: body,
        headers: signedHeaders(body, Math.floor(T0 / 1000)),
      }),
    ).rejects.toMatchObject({ code: 'replay' });
    expect(env.turns.list('tenant-a', { limit: 10 })).toHaveLength(1);
  });

  it('rejects bad signatures, stale timestamps, missing secrets, bad payloads and payload conflicts', async () => {
    const env = setup();
    const binding = env.transport.createBinding('tenant-a', bindingInput());
    const body = JSON.stringify({ id: 'ext-2', senderId: 'u1', text: 'Valid text' });
    const t = Math.floor(T0 / 1000);

    await expect(
      env.transport.receiveInbound({ bindingId: binding.id, rawBody: body, headers: signedHeaders(body, t, 'wrong-secret') }),
    ).rejects.toMatchObject({ code: 'invalid_signature' });
    await expect(
      env.transport.receiveInbound({ bindingId: binding.id, rawBody: body, headers: signedHeaders(body, t - 1_000) }),
    ).rejects.toMatchObject({ code: 'stale_signature' });
    await expect(env.transport.receiveInbound({ bindingId: binding.id, rawBody: body, headers: {} })).rejects.toMatchObject({
      code: 'invalid_signature',
    });
    await expect(
      env.transport.receiveInbound({ bindingId: 'missing-binding', rawBody: body, headers: signedHeaders(body, t) }),
    ).rejects.toMatchObject({ code: 'not_found' });

    const badPayload = JSON.stringify({ id: 'ext-bad', text: '' });
    await expect(
      env.transport.receiveInbound({ bindingId: binding.id, rawBody: badPayload, headers: signedHeaders(badPayload, t) }),
    ).rejects.toMatchObject({ code: 'rejected' });

    const missingSecretBinding = env.transport.createBinding('tenant-a', bindingInput({ conversationId: 'conv-2', credentialRef: 'missing-ref' }));
    await expect(
      env.transport.receiveInbound({
        bindingId: missingSecretBinding.id,
        rawBody: body,
        headers: signedHeaders(body, t),
      }),
    ).rejects.toMatchObject({ code: 'secret_unavailable' });

    const accepted = await env.transport.receiveInbound({ bindingId: binding.id, rawBody: body, headers: signedHeaders(body, t) });
    const changedBody = JSON.stringify({ id: 'ext-2', senderId: 'u1', text: 'Different text' });
    await expect(
      env.transport.receiveInbound({ bindingId: binding.id, rawBody: changedBody, headers: signedHeaders(changedBody, t) }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(accepted.turn.input).toMatchObject({ text: 'Valid text' });
    expect(env.turns.list('tenant-a', { limit: 10 })).toHaveLength(1);

    const rejectedEvents = env.events
      .list({ tenantId: 'tenant-a', types: ['message.rejected'], limit: 20 })
      .events.map((entry) => entry.event.payload);
    expect(rejectedEvents.some((payload) => payload.reason === 'bad_signature')).toBe(true);
    expect(rejectedEvents.some((payload) => payload.reason === 'stale_timestamp')).toBe(true);
    expect(JSON.stringify(rejectedEvents)).not.toContain('Different text');
    expect(JSON.stringify(rejectedEvents)).not.toContain(SECRET);
  });

  it('deactivates bindings so inbound webhooks fail closed', async () => {
    const env = setup();
    const binding = env.transport.createBinding('tenant-a', bindingInput());
    const deactivated = env.transport.deactivateBinding('tenant-a', binding.id);
    expect(deactivated.active).toBe(false);
    const body = JSON.stringify({ id: 'ext-3', senderId: 'u1', text: 'Hi' });
    await expect(
      env.transport.receiveInbound({
        bindingId: binding.id,
        rawBody: body,
        headers: signedHeaders(body, Math.floor(T0 / 1000)),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(() => env.transport.deactivateBinding('tenant-b', binding.id)).toThrow(TransportError);
  });
});

describe('outbound transport queue', () => {
  it('enqueues idempotently, signs requests and retries retryable failures with backoff', async () => {
    const responses = [
      { status: 500, bodyText: 'upstream failed' },
      { status: 200, bodyText: 'accepted' },
    ];
    const env = setup({
      now: () => T0,
      sender: async () => responses.shift() ?? { status: 200, bodyText: 'ok' },
    });
    const binding = env.transport.createBinding('tenant-a', bindingInput());
    const first = env.transport.enqueueOutbound('tenant-a', {
      bindingId: binding.id,
      text: 'Reply to the user',
      replyTo: 'ext-msg-1',
      idempotencyKey: 'out-1',
      metadata: { kind: 'reply' },
    });
    expect(first.duplicate).toBe(false);
    expect(first.outbound.status).toBe('queued');
    const duplicate = env.transport.enqueueOutbound('tenant-a', {
      bindingId: binding.id,
      text: 'Reply to the user',
      idempotencyKey: 'out-1',
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.outbound.id).toBe(first.outbound.id);

    const firstAttempt = await env.transport.processOutbox({ now: T0 });
    expect(firstAttempt).toEqual([
      { outboundId: first.outbound.id, status: 'retry', attempts: 1, httpStatus: 500, errorCode: 'http_500' },
    ]);
    expect(env.sent).toHaveLength(1);
    const sentRequest = env.sent[0]!;
    expect(sentRequest.url).toBe('https://hooks.example.test/inbound');
    expect(sentRequest.method).toBe('POST');
    const sentBody = JSON.parse(sentRequest.body) as Record<string, unknown>;
    expect(sentBody).toMatchObject({ id: first.outbound.id, conversationId: 'thread-1', text: 'Reply to the user', replyTo: 'ext-msg-1' });
    const timestamp = sentRequest.headers[WEBHOOK_TIMESTAMP_HEADER]!;
    expect(sentRequest.headers[WEBHOOK_SIGNATURE_HEADER]).toBe(`sha256=${sign(SECRET, timestamp, sentRequest.body)}`);

    let stored = env.transport.getOutbound('tenant-a', first.outbound.id)!;
    expect(stored.status).toBe('retry');
    expect(stored.nextAttemptAt).toBe(T0 + 1_000);
    expect(stored.lastErrorCode).toBe('http_500');

    // Not due yet.
    expect(await env.transport.processOutbox({ now: T0 + 999 })).toEqual([]);
    expect(env.sent).toHaveLength(1);

    const secondAttempt = await env.transport.processOutbox({ now: T0 + 1_000 });
    expect(secondAttempt).toEqual([
      { outboundId: first.outbound.id, status: 'delivered', attempts: 2, httpStatus: 200, errorCode: null },
    ]);
    stored = env.transport.getOutbound('tenant-a', first.outbound.id)!;
    expect(stored).toMatchObject({ status: 'delivered', attempts: 2, lastHttpStatus: 200, lastErrorCode: null });
    expect(stored.deliveredAt).toBe(T0);
    expect(env.transport.getOutbound('tenant-b', first.outbound.id)).toBeNull();
    expect(env.transport.listOutbound('tenant-b')).toHaveLength(0);

    const events = env.events.list({ tenantId: 'tenant-a', types: ['message.dispatched', 'message.delivered'], limit: 20 }).events;
    expect(events.filter((entry) => entry.event.type === 'message.dispatched')).toHaveLength(2);
    expect(events.filter((entry) => entry.event.type === 'message.delivered')).toHaveLength(1);
    expect(JSON.stringify(env.events.list({ tenantId: 'tenant-a', limit: 100 }))).not.toContain(SECRET);
  });

  it('marks non-retryable failures dead immediately and exhausts bounded retries', async () => {
    const env = setup({ now: () => T0, sender: async () => ({ status: 400, bodyText: 'bad request' }) });
    const binding = env.transport.createBinding('tenant-a', bindingInput());
    const outbound = env.transport.enqueueOutbound('tenant-a', { bindingId: binding.id, text: 'Bad', idempotencyKey: 'bad-1' }).outbound;
    const results = await env.transport.processOutbox({ now: T0 });
    expect(results[0]).toMatchObject({ status: 'dead', attempts: 1, httpStatus: 400, errorCode: 'http_400' });
    expect(env.transport.getOutbound('tenant-a', outbound.id)?.status).toBe('dead');
    expect(env.transport.getOutbound('tenant-a', outbound.id)?.nextAttemptAt).toBeNull();
    expect(await env.transport.processOutbox({ now: T0 + 10_000 })).toEqual([]);

    let calls = 0;
    const retryEnv = setup({
      now: () => T0,
      maxAttempts: 2,
      sender: async () => {
        calls += 1;
        return { status: 503, bodyText: 'unavailable' };
      },
    });
    const retryBinding = retryEnv.transport.createBinding('tenant-a', bindingInput());
    const retryOutbound = retryEnv.transport.enqueueOutbound('tenant-a', {
      bindingId: retryBinding.id,
      text: 'Retry me',
      idempotencyKey: 'retry-1',
    }).outbound;
    expect((await retryEnv.transport.processOutbox({ now: T0 }))[0]).toMatchObject({ status: 'retry', attempts: 1 });
    expect((await retryEnv.transport.processOutbox({ now: T0 + 5_000 }))[0]).toMatchObject({ status: 'dead', attempts: 2 });
    expect(calls).toBe(2);
    expect(retryEnv.transport.getOutbound('tenant-a', retryOutbound.id)?.status).toBe('dead');
    const rejected = retryEnv.events
      .list({ tenantId: 'tenant-a', types: ['message.rejected'], limit: 10 })
      .events.filter((entry) => entry.event.payload.reason === 'delivery_failed');
    expect(rejected).toHaveLength(1);
  });

  it('scopes outbox processing to one tenant and treats network errors as retryable', async () => {
    let failNetwork = true;
    const env = setup({
      now: () => T0,
      sender: async () => {
        if (failNetwork) throw new Error('socket hang up');
        return { status: 200, bodyText: 'ok' };
      },
    });
    const bindingA = env.transport.createBinding('tenant-a', bindingInput());
    const bindingB = env.transport.createBinding('tenant-b', bindingInput({ conversationId: 'conv-b' }));
    const outA = env.transport.enqueueOutbound('tenant-a', { bindingId: bindingA.id, text: 'A', idempotencyKey: 'a-1' }).outbound;
    const outB = env.transport.enqueueOutbound('tenant-b', { bindingId: bindingB.id, text: 'B', idempotencyKey: 'b-1' }).outbound;
    expect(() => env.transport.enqueueOutbound('tenant-b', { bindingId: bindingA.id, text: 'Cross', idempotencyKey: 'x-1' })).toThrow(
      TransportError,
    );

    const onlyA = await env.transport.processOutbox({ tenantId: 'tenant-a', now: T0 });
    expect(onlyA).toHaveLength(1);
    expect(onlyA[0]).toMatchObject({ outboundId: outA.id, status: 'retry', errorCode: 'network_error' });
    expect(env.transport.getOutbound('tenant-b', outB.id)?.status).toBe('queued');

    failNetwork = false;
    const onlyB = await env.transport.processOutbox({ tenantId: 'tenant-b', now: T0 + 1_000 });
    expect(onlyB).toEqual([{ outboundId: outB.id, status: 'delivered', attempts: 1, httpStatus: 200, errorCode: null }]);
    expect(env.transport.getOutbound('tenant-a', outA.id)?.status).toBe('retry');
  });
});
