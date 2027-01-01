/**
 * H-06 regression: the server must receive the conversation history *before*
 * the in-flight user turn and the empty assistant placeholder, because it
 * appends the current prompt itself.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';
import React from 'react';
import type { MessageNode } from '../types/messages';
import type { CreateRunRequest } from '../server/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

const captured = vi.hoisted(() => ({
  requests: [] as unknown[],
}));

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
    createRun: async (req: unknown) => {
      captured.requests.push(req);
      return { runId: 'run-1', status: 'queued', type: 'chat', createdAt: Date.now() };
    },
    subscribeRun: (_runId: string, handlers: { onEvent: (event: { type: string; payload: Record<string, unknown> }) => void }) => {
      setTimeout(() => handlers.onEvent({ type: 'run_completed', payload: {} }), 0);
      return () => undefined;
    },
    saveMessages: async () => undefined,
    cancelRun: async () => true,
  },
}));

import { useAppStore } from '../store';
import { useStream } from '../hooks/use-stream';

function node(overrides: Partial<MessageNode> & Pick<MessageNode, 'id' | 'role' | 'parentId' | 'content'>): MessageNode {
  return {
    conversationId: 'conv-1',
    branchId: overrides.id,
    childIds: [],
    activeChildIndex: 0,
    model: 'gemini-3.8-flash',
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
    ...overrides,
  };
}

describe('H-06 history sent to the server', () => {
  beforeEach(() => {
    captured.requests.length = 0;
  });

  it('excludes the in-flight user turn and the empty assistant placeholder', async () => {
    const root = node({ id: 'root-1', role: 'system', parentId: null, content: [] });
    const previousUser = node({
      id: 'user-1',
      role: 'user',
      parentId: 'root-1',
      content: [{ type: 'text', text: 'first question' }],
      childIds: ['assistant-1'],
    });
    const previousAssistant = node({
      id: 'assistant-1',
      role: 'assistant',
      parentId: 'user-1',
      content: [{ type: 'text', text: 'first answer' }],
    });
    root.childIds = ['user-1'];

    useAppStore.setState((state) => {
      state.messageMap = new Map([
        [root.id, root],
        [previousUser.id, previousUser],
        [previousAssistant.id, previousAssistant],
      ]);
      state.selectedModelId = 'gemini-3.8-flash';
      // This test covers the SERVER run's history contract. With the Code
      // Sandbox on, the turn is routed to the browser WebWorker instead
      // (engine/execution-route), so the server path is exercised here with
      // the sandbox switch off.
      state.sandboxEnabled = false;
    });

    let send: ReturnType<typeof useStream>['sendWithStream'] | null = null;
    function Harness() {
      send = useStream().sendWithStream;
      return null;
    }
    render(React.createElement(Harness));

    await act(async () => {
      await send!('conv-1', 'second question', 'assistant-1', 'root-1');
    });

    expect(captured.requests).toHaveLength(1);
    const request = captured.requests[0] as CreateRunRequest;
    const history = request.input.history ?? [];

    expect(history.map((m) => m.id)).toEqual(['user-1', 'assistant-1']);
    expect(history.some((m) => m.content.some((part) => part.type === 'text' && part.text === 'second question'))).toBe(false);
    expect(
      history.some(
        (m) => m.role === 'assistant' && !m.content.some((part) => part.type === 'text' && part.text.trim().length > 0),
      ),
    ).toBe(false);
  });
});
