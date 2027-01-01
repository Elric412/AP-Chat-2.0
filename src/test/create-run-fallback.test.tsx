import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import React from 'react';
import type { MessageNode } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { ApiClient, isEndpointUnavailableError } from '../lib/api-client';

const mocks = vi.hoisted(() => ({
  localCalls: 0,
}));

vi.mock('../adapters/provider-fetch', () => ({
  isServerApiAvailable: async () => true,
  getServerCapabilities: async () => ({
    api: true,
    geminiProxy: true,
    geminiConfigured: true,
    durableRuns: true,
  }),
}));

vi.mock('../vault/vault-manager', () => ({
  getDecryptedKey: async () => 'test-google-key',
}));

vi.mock('../db/messages-repo', () => ({
  putMessage: async () => undefined,
  putMessages: async () => undefined,
  getMessage: async () => null,
  getMessagesByConversation: async () => [],
}));

vi.mock('../hooks/local-chat-runner', () => ({
  runLocalChat: async (req: { onEvent: (event: { type: string; text?: string }) => void }) => {
    mocks.localCalls += 1;
    req.onEvent({ type: 'text_delta', text: 'Browser fallback succeeded.' });
    return { text: 'Browser fallback succeeded.', finishReason: 'stop' };
  },
}));

vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return {
    ...actual,
    apiClient: {
      createRun: async () => {
        throw new actual.ApiEndpointUnavailableError(
          'Server returned HTML error page (403) instead of JSON for createRun.',
        );
      },
      subscribeRun: () => () => undefined,
      saveMessages: async () => undefined,
      cancelRun: async () => true,
    },
  };
});

import { useAppStore } from '../store';
import { useStream } from '../hooks/use-stream';

function rootNode(): MessageNode {
  return {
    id: 'root-1',
    conversationId: 'conv-403',
    branchId: 'root-1',
    parentId: null,
    role: 'system',
    content: [],
    childIds: [],
    activeChildIndex: 0,
    model: 'gemini-3.1-flash-lite',
    provider: 'google',
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: 1,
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
}

describe('createRun HTML 403 proxy fallback', () => {
  beforeEach(() => {
    mocks.localCalls = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('classifies HTML 403 from ApiClient.createRun as endpoint-unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<!DOCTYPE html><html><body>403 Forbidden</body></html>', {
        status: 403,
        headers: { 'content-type': 'text/html' },
      })),
    );

    const client = new ApiClient();
    let caught: unknown;
    try {
      await client.createRun({
        conversationId: 'conv-403',
        type: 'chat',
        config: {
          modelId: 'gemini-3.1-flash-lite',
          providerId: 'google',
          parameters: DEFAULT_PARAMETERS,
        },
        input: {
          text: 'hello',
          parentId: 'root-1',
          rootNodeId: 'root-1',
          placeholderMessageId: 'a-1',
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(isEndpointUnavailableError(caught)).toBe(true);
    expect((caught as Error).message).toContain('Server returned HTML error page (403) instead of JSON for createRun.');
  });

  it('falls back to runLocalChat when createRun fails with an HTML 403 error page', async () => {
    useAppStore.setState((state) => {
      state.messageMap = new Map([['root-1', rootNode()]]);
      state.selectedModelId = 'gemini-3.1-flash-lite';
      state.sandboxEnabled = false;
      state.interactionMode = 'chat';
    });

    let send: ReturnType<typeof useStream>['sendWithStream'] | null = null;
    function Harness() {
      send = useStream().sendWithStream;
      return null;
    }
    render(React.createElement(Harness));

    await act(async () => {
      await send!('conv-403', 'hello', 'root-1', 'root-1', undefined, undefined, 'chat');
    });

    expect(mocks.localCalls).toBe(1);
    const assistant = [...useAppStore.getState().messageMap.values()].find((n) => n.role === 'assistant');
    expect(assistant?.status).toBe('complete');
    const text = (assistant?.content.find((p) => p.type === 'text') as { text: string } | undefined)?.text ?? '';
    expect(text).toBe('Browser fallback succeeded.');
  });
});
