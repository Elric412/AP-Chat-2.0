import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApiApp } from '../server/api/app';
import { setServerCapabilities } from '../server/runtime/capabilities';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { checkHealth } from '../execution/health';
import { googleAdapter } from '../adapters/google/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { proposeClaims, type LlmClient, type WindowEvent } from '../memory/palimpsest/llm';
import { canTransitionMessage, transitionMessageNode } from '../lib/message-lifecycle';
import type { MessageNode } from '../types/messages';

let server: Server | null = null;
const tempDirs: string[] = [];

async function listen(): Promise<string> {
  const app = createApiApp();
  return new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const { port } = server!.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

afterEach(async () => {
  setServerCapabilities({ durableRuns: false, geminiProxy: false, sandbox: 'none' });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('App error fixes regression suite', () => {
  it('renews the execution host lease during pump so health stays clean across ticks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-lease-'));
    tempDirs.push(dir);
    let clock = 1_000_000;
    const store = new ExecutionStore(path.join(dir, 'kernel.db'));
    const kernel = new ExecutionKernel({
      store,
      tools: new ToolRegistry(),
      dataDir: dir,
      hostId: 'lease-test-host',
      hostLeaseTtlMs: 30_000,
      now: () => clock,
    });

    try {
      expect(kernel.claimHost()).toBe(true);
      clock += 20_000;
      await kernel.pump('scheduler');
      clock += 20_000;

      // Without pump() renewing the lease, clock = 1_040_000 would be past the 1_030_000 expiry.
      const report = checkHealth(store, { dataDir: dir, now: clock });
      expect(report.findings.some((f) => f.id === 'host-lease-expired')).toBe(false);
    } finally {
      kernel.releaseHost();
      store.close();
    }
  });

  it('supports DELETE /api/credentials/:providerId and validates provider ids', async () => {
    const base = await listen();
    const okRes = await fetch(`${base}/api/credentials/openai`, {
      method: 'DELETE',
      headers: { 'x-session-id': 'sess_11111111-1111-4111-8111-111111111111' },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });

    const badRes = await fetch(`${base}/api/credentials/not-a-provider`, {
      method: 'DELETE',
      headers: { 'x-session-id': 'sess_11111111-1111-4111-8111-111111111111' },
    });
    expect(badRes.status).toBe(400);
  });

  it('returns 501 DURABLE_RUNS_UNAVAILABLE when continuing research without a durable runner', async () => {
    setServerCapabilities({ durableRuns: false, geminiProxy: false, sandbox: 'none' });
    const base = await listen();
    const res = await fetch(`${base}/api/research/projects/proj_missing/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objective: 'check updates' }),
    });
    expect(res.status).toBe(501);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('DURABLE_RUNS_UNAVAILABLE');
  });

  it('returns application/json on upstream Gemini proxy errors instead of text/html', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid model' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const base = await listen();
    const res = await fetch(`${base}/api/gemini/stream`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': 'AIzaTestKey123',
      },
      body: JSON.stringify({ model: 'gemini-3.1-flash-lite', payload: { contents: [] } }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('clamps Gemini Pro thinkingBudget to minBudgetTokens (128) when thinking is disabled', async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        if (init?.body) capturedBody = JSON.parse(init.body) as Record<string, unknown>;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }),
    );

    for (const model of ['gemini-2.5-pro', 'gemini-3-pro-preview', 'gemini-3.1-pro-preview']) {
      capturedBody = {};
      for await (const _ev of googleAdapter.stream('test-key', {
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false, maxOutputTokens: 1024 },
      })) {
        // drain
      }
      const genConfig = capturedBody.generationConfig as { thinkingConfig?: Record<string, unknown> };
      expect(genConfig.thinkingConfig).toEqual({ thinkingBudget: 128, includeThoughts: false });
    }
  });

  it('treats explicit null wrapper keys in palimpsest proposer output as empty proposals', async () => {
    const windowEvents: WindowEvent[] = [
      {
        id: 'evt-1',
        seq: 1,
        occurredAt: '2026-11-30T10:00:00.000Z',
        principal: { kind: 'user' },
        contentText: 'hello',
      },
    ];
    const nullProposalsClient: LlmClient = { complete: async () => '{"proposals":null}' };
    const result = await proposeClaims(nullProposalsClient, windowEvents);
    expect(result.proposals).toEqual([]);
  });

  it('preserves partial status when verification transitions before run completion', () => {
    const node: MessageNode = {
      id: 'msg-1',
      conversationId: 'conv-1',
      parentId: null,
      branchId: 'main',
      childIds: [],
      activeChildIndex: 0,
      role: 'assistant',
      content: [{ type: 'text', text: 'Draft answer' }],
      model: 'gemini-3.1-flash-lite',
      provider: 'google',
      parameters: DEFAULT_PARAMETERS,
      tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
      costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
      timestamp: 1,
      latency: null,
      status: 'streaming',
      toolCalls: [],
      toolResults: [],
      thinkingContent: '',
      attachmentIds: [],
      webSearchResults: [],
      artifactRefs: [],
      comparisonId: null,
      summaryRefs: [],
      metadata: { pinned: false, bookmarked: false },
      _clock: 0,
      _deleted: false,
    };

    expect(transitionMessageNode(node, 'partial')).toBe(true);
    expect(node.status).toBe('partial');
    // Terminal 'complete' would reject a delayed 'partial' transition.
    expect(canTransitionMessage('complete', 'partial')).toBe(false);
  });
});
