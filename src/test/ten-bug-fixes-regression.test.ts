import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { parseAndRepairJson } from '../agent/json-repair';
import { AntiLoopDetector } from '../agent/anti-loop';
import {
  isBlockedAddress,
  resetSafeFetchCaches,
  safeFetchPage,
} from '../server/web/safe-fetch';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { openaiAdapter } from '../adapters/openai/adapter';
import { durableStore } from '../server/storage/durable-store';
import { runManager } from '../server/runtime/run-manager';
import { ServerExecutionWorker } from '../server/runtime/worker';
import { RunError } from '../server/runtime/run-error';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { MessageNode } from '../types/messages';

const mockGetMessagesByConversation = vi.fn<(conversationId: string) => Promise<MessageNode[]>>();
const mockExecuteChatRun = vi.fn();

vi.mock('../db/messages-repo', () => ({
  putMessage: vi.fn(async () => undefined),
  getMessagesByConversation: (conversationId: string) => mockGetMessagesByConversation(conversationId),
}));

vi.mock('../server/executors/chat-executor', () => ({
  executeChatRun: (...args: unknown[]) => mockExecuteChatRun(...args),
}));

import { createMessagesSlice, type MessagesSlice } from '../store/messages-slice';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('regression tests for 10 bug fixes', () => {
  let server: http.Server;
  let basePort = 0;
  let seenRequests: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
  let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
  };

  const testDeps = () => ({
    isBlockedAddress: (addr: string) => (addr === '127.0.0.1' ? false : isBlockedAddress(addr)),
    allowedPorts: new Set([basePort]),
    skipRobots: true,
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seenRequests.push({ url: req.url ?? '', headers: req.headers });
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    basePort = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    resetSafeFetchCaches();
    seenRequests = [];
    vi.restoreAllMocks();
    mockGetMessagesByConversation.mockReset();
    mockExecuteChatRun.mockReset();
  });

  it('bounds gzip decompression output to maxBytes against decompression bombs', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(256 * 1024, 0x61));
    handler = (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'gzip',
      });
      res.end(bomb);
    };

    const outcome = await safeFetchPage(
      { url: `http://public.test:${basePort}/bomb`, maxBytes: 2048 },
      testDeps(),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.truncated).toBe(true);
    expect(outcome.page.bytes).toBeLessThanOrEqual(2048);
    expect(outcome.page.body.length).toBeLessThanOrEqual(2048);
  });

  it('refuses redirects with embedded credentials and strips conditional headers across redirects', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { Location: `http://user:pass@public.test:${basePort}/secret` });
      res.end();
    };
    const credOutcome = await safeFetchPage(
      { url: `http://public.test:${basePort}/cred-redir` },
      testDeps(),
    );
    expect(credOutcome.ok).toBe(false);
    if (!credOutcome.ok) {
      expect(credOutcome.code).toBe('blocked_by_policy');
    }

    resetSafeFetchCaches();
    seenRequests = [];
    handler = (req, res) => {
      if (req.url === '/origin') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ETag: '"v1"' });
        res.end('cached-origin');
        return;
      }
      if (req.url === '/moved') {
        res.writeHead(302, { Location: '/target' });
        res.end();
        return;
      }
      res.writeHead(304);
      res.end();
    };
    await safeFetchPage({ url: `http://public.test:${basePort}/origin` }, testDeps());
    seenRequests = [];
    const redirOutcome = await safeFetchPage(
      {
        url: `http://public.test:${basePort}/moved`,
        etag: '"v1"',
        lastModified: 'Wed, 21 Oct 2015 07:28:00 GMT',
      },
      testDeps(),
    );
    const targetReq = seenRequests.find((r) => r.url === '/target');
    expect(targetReq?.headers['if-none-match']).toBeUndefined();
    expect(targetReq?.headers['if-modified-since']).toBeUndefined();
    expect(redirOutcome.ok).toBe(false);
  });

  it('deletes top_p and top_k when Anthropic thinking forces temperature to 1', async () => {
    const capture: { body: Record<string, unknown> | null } = { body: null };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      capture.body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeSseResponse([
        'data: {"type":"message_stop"}\n\n',
      ]);
    });

    const events: NormalizedStreamEvent[] = [];
    for await (const event of anthropicAdapter.stream('sk-ant-test', {
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: {
        ...DEFAULT_PARAMETERS,
        temperature: null,
        topP: 0.9,
        topK: 40,
        thinkingEnabled: true,
        thinkingLevel: 'medium',
      },
    })) {
      events.push(event);
    }

    expect(capture.body).not.toBeNull();
    expect(capture.body?.temperature).toBe(1);
    expect(capture.body?.thinking).toBeDefined();
    expect(capture.body?.top_p).toBeUndefined();
    expect(capture.body?.top_k).toBeUndefined();
  });

  it('closes truncated nested JSON delimiters in LIFO order', () => {
    const result = parseAndRepairJson('{"items": [{"a": 1');
    expect(result.success).toBe(true);
    expect(result.repaired).toBe('{"items": [{"a": 1}]}');
    expect(result.parsed).toEqual({ items: [{ a: 1 }] });
  });

  it('does not classify identical repeated plans as oscillating', () => {
    const detector = new AntiLoopDetector();
    detector.observePlan('plan-A');
    detector.observePlan('plan-A');
    detector.observePlan('plan-A');
    const fourthIdentical = detector.observePlan('plan-A');
    expect(fourthIdentical?.intervention).toBe('warn');

    const oscDetector = new AntiLoopDetector();
    oscDetector.observePlan('plan-A');
    oscDetector.observePlan('plan-B');
    oscDetector.observePlan('plan-A');
    const fourthOscillating = oscDetector.observePlan('plan-B');
    expect(fourthOscillating?.intervention).toBe('request_replan');
  });

  it('preserves run secrets when a worker pauses on CREDENTIALS_MISSING', async () => {
    const baseConfig = {
      modelId: 'gemini-3.1-flash-lite',
      providerId: 'google' as const,
      parameters: {},
    };
    const baseInput = {
      text: 'test',
      parentId: null,
      rootNodeId: 'root-test',
    };

    const run = runManager.createRun({
      conversationId: 'conv-pause-secrets',
      type: 'chat',
      input: baseInput,
      config: {
        ...baseConfig,
        apiKey: 'secret-keep-on-pause',
      },
    }, 'user-pause');
    mockExecuteChatRun.mockRejectedValueOnce(new RunError('CREDENTIALS_MISSING', 'Missing key'));

    const worker = new ServerExecutionWorker('worker-pause-test');
    await worker.executeRun(run);

    const updated = durableStore.getRun(run.id);
    expect(updated?.status).toBe('paused');
    const hydrated = runManager.hydrateRun(updated!);
    expect(hydrated.config.apiKey).toBe('secret-keep-on-pause');

    runManager.clearRunSecrets(run.id);
  });

  it('clears secrets on cancelling a queued run and settles approvals on terminal transitionRun', async () => {
    const baseConfig = {
      modelId: 'gemini-3.1-flash-lite',
      providerId: 'google' as const,
      parameters: {},
    };
    const baseInput = {
      text: 'test',
      parentId: null,
      rootNodeId: 'root-test',
    };

    const queuedRun = runManager.createRun({
      conversationId: 'conv-cancel-queued',
      type: 'chat',
      input: baseInput,
      config: { ...baseConfig, apiKey: 'secret-clear-on-cancel' },
    }, 'user-cancel');

    const cancelled = runManager.cancelRun(queuedRun.id, 'user-cancel');
    expect(cancelled).toBe(true);
    expect(durableStore.getRun(queuedRun.id)?.status).toBe('cancelled');
    expect(runManager.hydrateRun(durableStore.getRun(queuedRun.id)!).config.apiKey).toBeUndefined();

    const activeRun = runManager.createRun({
      conversationId: 'conv-terminal-approval',
      type: 'chat',
      input: baseInput,
      config: baseConfig,
    }, 'user-cancel');
    durableStore.updateRun(activeRun.id, { status: 'running' });

    const approvalPromise = runManager.requestApproval(
      activeRun.id,
      'tool-1',
      { toolName: 'shell', reason: 'test' },
      5_000,
    );
    const failed = runManager.transitionRun(activeRun.id, 'failed', { error: 'boom' });
    expect(failed?.status).toBe('failed');
    await expect(approvalPromise).resolves.toBe(false);
  });

  it('sanitizes config credentials in updateRun and honors limit: 0 in listRuns', () => {
    const baseConfig = {
      modelId: 'gemini-3.1-flash-lite',
      providerId: 'google' as const,
      parameters: {},
    };
    const run = runManager.createRun({
      conversationId: 'conv-sanitize',
      type: 'chat',
      input: {
        text: 'test',
        parentId: null,
        rootNodeId: 'root-test',
      },
      config: baseConfig,
    }, 'user-sanitize');

    const updated = durableStore.updateRun(run.id, {
      config: {
        ...baseConfig,
        apiKey: 'should-not-persist',
        credentials: { openai: 'sk-should-not-persist' },
      },
    });
    expect(updated?.config.apiKey).toBeUndefined();
    expect(updated?.config.credentials).toBeUndefined();
    expect(durableStore.getRun(run.id)?.config.apiKey).toBeUndefined();
    expect(durableStore.listRuns({ userId: 'user-sanitize', limit: 0 })).toEqual([]);
  });

  it('discards an in-flight loadMessages result after clearMessages is called', async () => {
    const deferred: { resolve: ((nodes: MessageNode[]) => void) | null } = { resolve: null };
    mockGetMessagesByConversation.mockImplementationOnce(
      () => new Promise<MessageNode[]>((resolve) => {
        deferred.resolve = resolve;
      }),
    );

    const store = create<MessagesSlice>()(
      immer((...args) => createMessagesSlice(...args)),
    );
    const loadPromise = store.getState().loadMessages('conv-stale');
    store.getState().clearMessages();

    deferred.resolve?.([
      {
        id: 'root-1',
        conversationId: 'conv-stale',
        parentId: null,
        childIds: [],
        activeChildIndex: 0,
        role: 'system',
        content: [],
        createdAt: Date.now(),
        _clock: 1,
        branches: [],
      } as unknown as MessageNode,
    ]);
    await loadPromise;

    expect(store.getState().messageMap.size).toBe(0);
    expect(store.getState().messagesLoading).toBe(false);
  });

  it('keeps OpenAI tool calls without index separate and flushes trailing SSE lines at EOF', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"name":"alpha","arguments":"{\\"x\\":1}"}}]},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_b","function":{"name":"beta","arguments":"{\\"y\\":2}"}}]},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"content":"tail"},"finish_reason":"tool_calls"}]}',
      ]),
    );

    const events: NormalizedStreamEvent[] = [];
    for await (const event of openaiAdapter.stream('sk-test', {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'run tools' }] }],
      parameters: DEFAULT_PARAMETERS,
    })) {
      events.push(event);
    }

    const toolCalls = events.filter((e) => e.type === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].toolCall).toMatchObject({ id: 'call_a', toolName: 'alpha', arguments: { x: 1 } });
    expect(toolCalls[1].toolCall).toMatchObject({ id: 'call_b', toolName: 'beta', arguments: { y: 2 } });

    const text = events.filter((e) => e.type === 'delta_text').map((e) => e.content).join('');
    expect(text).toBe('tail');
    expect(events[events.length - 1]).toEqual({ type: 'message_end', finishReason: 'tool_calls' });
  });
});
