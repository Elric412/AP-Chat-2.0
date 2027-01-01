// @vitest-environment jsdom
/**
 * Regressions for the Medium findings in PROBLEM_LIST.md.
 *
 * Each describe block pins the behaviour the audit found broken:
 * context budgeting (M-03), comparison delta streaming (M-07), message purge +
 * ordering (M-09), the in-memory IndexedDB fallback (M-11), web search without
 * a configured Supabase project (M-13) and transport failure vs. completion
 * (M-14).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MessageNode } from '../types/messages';
import type { DurableRun } from '../server/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { fitMessagesToContext } from '../engine/context-engine';

function makeNode(overrides: Partial<MessageNode> & Pick<MessageNode, 'id' | 'timestamp'>): MessageNode {
  const base: MessageNode = {
    id: overrides.id,
    timestamp: overrides.timestamp,
    conversationId: 'conv-medium',
    parentId: null,
    branchId: overrides.id,
    childIds: [],
    activeChildIndex: 0,
    role: 'user',
    content: [{ type: 'text', text: '' }],
    model: null,
    provider: null,
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    latency: null,
    status: 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: 0,
    _deleted: false,
  };

  return { ...base, ...overrides };
}

describe('M-03: history is budgeted against the model context window', () => {
  it('drops the oldest turns that no longer fit and keeps the newest', () => {
    // ~16k chars ≈ 4k tokens per message; a 8k window leaves room for one.
    const longText = 'x'.repeat(16_000);
    const history = [
      makeNode({ id: 'old', timestamp: 1, content: [{ type: 'text', text: longText }] }),
      makeNode({ id: 'new', timestamp: 2, content: [{ type: 'text', text: longText }] }),
    ];

    const kept = fitMessagesToContext(history, { contextWindow: 8_000, maxOutputTokens: 200 }, 0);

    expect(kept.map((m) => m.id)).toEqual(['new']);
  });

  it('keeps everything when the history fits', () => {
    const history = [
      makeNode({ id: 'a', timestamp: 1, content: [{ type: 'text', text: 'hello' }] }),
      makeNode({ id: 'b', timestamp: 2, content: [{ type: 'text', text: 'world' }] }),
    ];

    expect(fitMessagesToContext(history, { contextWindow: 8_000, maxOutputTokens: 200 })).toHaveLength(2);
  });
});

const comparison = vi.hoisted(() => ({
  events: [] as Array<{ type: string; payload: Record<string, unknown> }>,
}));

vi.mock('../server/runtime/run-manager', () => ({
  runManager: {
    appendEvent: (_runId: string, type: string, payload: Record<string, unknown>) => {
      comparison.events.push({ type, payload });
    },
  },
}));

vi.mock('../server/storage/durable-store', () => ({
  durableStore: { updateRun: () => undefined },
}));

vi.mock('../server/security/credentials', () => ({
  serverCredentials: { resolveApiKey: () => 'test-key' },
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'google',
    validateKey: async () => true,
    async *stream() {
      yield { type: 'delta_text', content: 'Hel' };
      yield { type: 'delta_text', content: 'lo' };
    },
  }),
}));

describe('M-07: comparison panes stream deltas, not full snapshots', () => {
  it('emits only the new chunk per token', async () => {
    const { executeComparisonRun } = await import('../server/executors/comparison-executor');

    const run: DurableRun = {
      id: 'run-comparison-1',
      userId: 'user-1',
      conversationId: 'conv-comparison',
      type: 'comparison',
      status: 'running',
      createdAt: 0,
      startedAt: 0,
      updatedAt: 0,
      finishedAt: null,
      leaseExpiresAt: null,
      workerId: null,
      version: 1,
      error: null,
      cancellationRequested: false,
      paused: false,
      config: {
        modelId: 'gemini-3.8-flash',
        providerId: 'google',
        parameters: DEFAULT_PARAMETERS,
        comparisonModelIds: ['gemini-3.8-flash'],
      },
      input: { text: 'hi', parentId: null, rootNodeId: 'root' },
      output: {},
      tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
      cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    };

    comparison.events.length = 0;
    await executeComparisonRun(run, new AbortController().signal);

    const deltas = comparison.events.filter((e) => e.type === 'comparison_pane_delta');
    expect(deltas.map((e) => e.payload.textDelta)).toEqual(['Hel', 'lo']);
    for (const event of deltas) {
      // Sending the accumulated pane per token is what made streaming O(n²).
      expect(event.payload).not.toHaveProperty('pane');
    }
  });
});

describe('M-09 / M-11: local message store', () => {
  const conversationId = 'conv-medium-purge';

  it('supports objectStore() on the in-memory fallback', async () => {
    const { getDB } = await import('../db/connection');
    const db = await getDB();
    const node = makeNode({ id: 'msg-object-store', conversationId: 'conv-object-store', timestamp: 1 });

    const tx = db.transaction(['messages', 'attachments'], 'readwrite');
    await tx.objectStore('messages').put(node);
    await tx.objectStore('attachments').clear();
    await tx.done;

    expect(await db.get('messages', 'msg-object-store')).toEqual(node);
  });

  it('reads messages in chronological order and purges them with their attachments', async () => {
    const { getDB } = await import('../db/connection');
    const { putMessages, getMessagesByConversation, deleteMessagesByConversation } = await import('../db/messages-repo');
    const db = await getDB();

    await db.put('attachments', { id: 'attach-medium', conversationId, dataUrl: 'data:,' } as never);

    const newer = makeNode({
      id: 'msg-newer',
      conversationId,
      timestamp: 200,
      attachmentIds: ['attach-medium'],
    });
    const older = makeNode({ id: 'msg-older', conversationId, timestamp: 100 });
    // Stored out of order on purpose: the index has no defined ordering.
    await putMessages([newer, older]);

    const read = await getMessagesByConversation(conversationId);
    expect(read.map((m) => m.id)).toEqual(['msg-older', 'msg-newer']);

    await deleteMessagesByConversation(conversationId);

    expect(await getMessagesByConversation(conversationId)).toHaveLength(0);
    expect(await db.get('messages', 'msg-newer')).toBeUndefined();
    expect(await db.get('attachments', 'attach-medium')).toBeUndefined();
  });
});

/**
 * M-13 originally pinned the DuckDuckGo + Wikipedia fallback that ran when no
 * Supabase project was configured. That fallback is what made a missing key
 * look like a working search: a question about a current release came back as
 * encyclopedia pages, with no sign anything was wrong. Search now requires a
 * configured provider and says so, so the test pins the stronger contract.
 */
describe('M-13: web search without a configured provider', () => {
  it('reports the missing configuration and makes no request at all', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('search must not reach the network without a provider');
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { performWebSearch, NO_PROVIDER_MESSAGE } = await import('../engine/web-search-client');
      const result = await performWebSearch('climate', { limit: 5 });

      expect(result.results).toHaveLength(0);
      expect(result.warnings.join(' ')).toContain(NO_PROVIDER_MESSAGE);
      expect(result.provider).toBe('none');
      // No silent fallback: nothing is fetched, so nothing can be mistaken for
      // a real answer.
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('M-14: a dead stream is a failure, not a completion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('calls onError and never onComplete once reconnects are exhausted', async () => {
    const sockets: Array<{ onerror: ((err: unknown) => void) | null; close: () => void }> = [];

    class FakeEventSource {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
      }
      close() {
        // no-op
      }
    }

    vi.stubGlobal('EventSource', FakeEventSource);

    const { ApiClient } = await import('../lib/api-client');
    const client = new ApiClient();
    const onComplete = vi.fn();
    const onError = vi.fn();

    const unsubscribe = client.subscribeRun('run-dead', { onEvent: () => {}, onComplete, onError });

    for (let attempt = 0; attempt < 10 && onError.mock.calls.length === 0; attempt++) {
      sockets[sockets.length - 1].onerror?.(new Error('network down'));
      await vi.advanceTimersByTimeAsync(9_000);
    }

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();

    unsubscribe();
  });
});
