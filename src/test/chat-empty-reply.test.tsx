/**
 * Chat mode regression: a run that finishes with no text must say so.
 *
 * Committing an empty assistant bubble is what "nothing happens when I send"
 * looked like from the outside: the turn was marked complete, the spinner
 * cleared, and no reply was ever rendered.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import React from 'react';
import type { MessageNode } from '../types/messages';

vi.mock('../adapters/provider-fetch', () => ({
  isServerApiAvailable: async () => true,
}));

vi.mock('../vault/vault-manager', () => ({
  getDecryptedKey: async () => 'sk-test-key',
}));

vi.mock('../db/messages-repo', () => ({
  putMessage: async () => undefined,
  putMessages: async () => undefined,
  getMessage: async () => null,
  getMessagesByConversation: async () => [],
}));

vi.mock('../lib/api-client', () => ({
  apiClient: {
    createRun: async () => ({ runId: 'run-1', status: 'queued', type: 'chat', createdAt: Date.now() }),
    subscribeRun: (
      _runId: string,
      handlers: { onEvent: (event: { type: string; payload: Record<string, unknown> }) => void },
    ) => {
      // The provider produced no text and the run still "completed".
      setTimeout(() => handlers.onEvent({ type: 'run_completed', payload: {} }), 0);
      return () => undefined;
    },
    saveMessages: async () => undefined,
    cancelRun: async () => true,
  },
}));

import { useAppStore } from '../store';
import { useStream } from '../hooks/use-stream';

function rootNode(): MessageNode {
  return {
    id: 'root-1',
    conversationId: 'conv-1',
    branchId: 'root-1',
    parentId: null,
    role: 'system',
    content: [],
    childIds: [],
    activeChildIndex: 0,
    model: 'gemini-3.8-flash',
    provider: 'google',
    parameters: { temperature: 0.7, maxTokens: 1024, topP: 1 },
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
  } as unknown as MessageNode;
}

describe('chat mode with an empty run', () => {
  it('reports a reply that never arrived instead of showing a blank message', async () => {
    useAppStore.setState((state) => {
      state.messageMap = new Map([['root-1', rootNode()]]);
      state.selectedModelId = 'gemini-3.8-flash';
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
      await send!('conv-1', 'hello', 'root-1', 'root-1', undefined, undefined, 'chat');
    });

    const assistant = [...useAppStore.getState().messageMap.values()].find((node) => node.role === 'assistant');
    expect(assistant).toBeDefined();
    const text = (assistant?.content.find((part) => part.type === 'text') as { text: string } | undefined)?.text ?? '';

    expect(assistant?.status).toBe('error');
    expect(text).toMatch(/finished without producing a reply/i);
  });
});
