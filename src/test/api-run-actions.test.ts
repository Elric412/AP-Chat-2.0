import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { createApiApp } from '../server/api/app';
import { durableStore } from '../server/storage/durable-store';
import type { DurableRun } from '../server/types';

/**
 * Route-level regressions for DATA-2 and DATA-3.
 *
 * DATA-2: the messages route claimed the conversation named in the path but
 * wrote whatever `conversationId` the body carried, so an authenticated caller
 * could append into another tenant's conversation. DATA-3: cancel/pause/resume
 * answered with the requested status instead of the run's actual one, so a
 * no-op pause still told the client `status: 'paused'`.
 */

const TENANT_A = 'sess_11111111-1111-4111-8111-111111111111';
const TENANT_B = 'sess_22222222-2222-4222-8222-222222222222';
// The durable store persists to disk between test processes, so every fixture
// is unique per run: asserting on a fixed id would see an earlier run's write.
const nonce = `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const id = (name: string): string => `${nonce}-${name}`;

let server: Server;
let base: string;

beforeAll(async () => {
  const app = createApiApp();
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function post(path: string, tenant: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': tenant },
    body: JSON.stringify(body),
  });
}

function seedRun(id: string, status: DurableRun['status']): DurableRun {
  const run: DurableRun = {
    id,
    userId: TENANT_A,
    conversationId: `conv-${id}`,
    type: 'chat',
    status,
    createdAt: 1,
    startedAt: 1,
    updatedAt: 1,
    finishedAt: status === 'completed' ? 2 : null,
    leaseExpiresAt: null,
    workerId: null,
    version: 1,
    error: null,
    cancellationRequested: false,
    paused: false,
    config: { modelId: 'test-model', providerId: 'openai', parameters: {} },
    input: { text: 'hello', parentId: null, rootNodeId: 'root' },
    output: {},
    tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
    cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
  };
  durableStore.putRun(run);
  return run;
}

describe('conversation message ownership (DATA-2)', () => {
  it('refuses to write a message into a conversation the path does not name', async () => {
    const owned = id('conv-owned-by-a');
    const victim = id('conv-owned-by-b');
    const stray = id('msg-stray');
    durableStore.claimConversation(victim, TENANT_B);

    const response = await post(`/api/conversations/${owned}/messages`, TENANT_A, {
      id: stray,
      conversationId: victim,
      role: 'user',
      content: [],
    });

    expect(response.status).toBe(400);
    expect(durableStore.getMessage(stray)).toBeNull();
    expect(durableStore.getMessagesByConversation(victim)).toHaveLength(0);
    expect(durableStore.getMessagesByConversation(owned)).toHaveLength(0);
  });

  it('writes a batch only when every message belongs to the conversation', async () => {
    const conversation = id('conv-batch');
    const good = id('msg-good');
    durableStore.claimConversation(conversation, TENANT_A);

    const rejected = await post(`/api/conversations/${conversation}/messages`, TENANT_A, [
      { id: good, conversationId: conversation, role: 'user', content: [] },
      { id: id('msg-foreign'), conversationId: id('conv-elsewhere'), role: 'user', content: [] },
    ]);
    expect(rejected.status).toBe(400);
    expect(durableStore.getMessage(good)).toBeNull();
    expect(durableStore.getMessagesByConversation(conversation)).toHaveLength(0);

    const accepted = await post(`/api/conversations/${conversation}/messages`, TENANT_A, [
      { id: good, conversationId: conversation, role: 'user', content: [] },
    ]);
    expect(accepted.status).toBe(200);
    expect(durableStore.getMessagesByConversation(conversation)).toHaveLength(1);
  });
});

describe('honest run transitions (DATA-3)', () => {
  it('reports a completed run as completed, not as cancelled', async () => {
    const runId = id('run-done');
    seedRun(runId, 'completed');

    const response = await post(`/api/runs/${runId}/cancel`, TENANT_A, {});
    const body = (await response.json()) as { ok: boolean; status: string };

    expect(response.status).toBe(200);
    expect(body.status).toBe('completed');
    expect(durableStore.getRun(runId, TENANT_A)?.status).toBe('completed');
  });

  it('answers 409 with the actual status when a pause is not possible', async () => {
    const runId = id('run-done-2');
    seedRun(runId, 'completed');

    const response = await post(`/api/runs/${runId}/pause`, TENANT_A, {});
    const body = (await response.json()) as { ok: boolean; status: string };

    expect(response.status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.status).toBe('completed');
  });

  it('answers 409 with the actual status when a resume is not possible', async () => {
    const runId = id('run-running');
    seedRun(runId, 'running');

    const response = await post(`/api/runs/${runId}/resume`, TENANT_A, {});
    const body = (await response.json()) as { ok: boolean; status: string };

    expect(response.status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.status).toBe('running');
  });

  it('404s a run owned by another tenant', async () => {
    const runId = id('run-other');
    seedRun(runId, 'running');

    const response = await post(`/api/runs/${runId}/cancel`, TENANT_B, {});
    expect(response.status).toBe(404);
    expect(durableStore.getRun(runId, TENANT_A)?.status).toBe('running');
  });
});
