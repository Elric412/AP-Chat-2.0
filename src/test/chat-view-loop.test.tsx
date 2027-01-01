import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, act, within } from '@testing-library/react';
import React from 'react';
import { useAppStore } from '../store';
import { ChatView } from '../components/chat/ChatView';
import type { MessageNode } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { MemoryRouter } from 'react-router-dom';

function createMessageNode(overrides: Partial<MessageNode> & { id: string; conversationId: string; role: MessageNode['role'] }): MessageNode {
  return {
    parentId: null,
    branchId: overrides.id,
    childIds: [],
    activeChildIndex: 0,
    content: [],
    model: 'gemini-3.8-flash',
    provider: 'google',
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: Date.now(),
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

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

describe('ChatView rendering and streaming stability', () => {
  it('does not exceed maximum update depth when sending and streaming', async () => {
    const rootNode = createMessageNode({
      id: 'root-1',
      conversationId: 'conv-1',
      parentId: null,
      role: 'system',
      content: [],
    });

    useAppStore.setState((s) => {
      s.activeConversationId = 'conv-1';
      s.conversations = [{
        id: 'conv-1',
        title: 'Test',
        rootNodeId: 'root-1',
        activeLeafId: 'root-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        tags: [],
        totalCost: 0,
        totalTokens: { input: 0, output: 0, thinking: 0 },
        isArchived: false,
        _clock: 1,
        _deleted: false,
      }];
      s.messageMap = new Map([['root-1', rootNode]]);
      s.messagesLoading = false;
      s.selectedModelId = 'gemini-3.8-flash';
    });

    const onSend = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <ChatView
          conversationId="conv-1"
          rootNodeId="root-1"
          onSend={onSend}
          isStreaming={false}
        />
      </MemoryRouter>
    );

    // Now simulate sending a message - user node and assistant streaming node added
    const userNode = createMessageNode({
      id: 'user-1',
      conversationId: 'conv-1',
      parentId: 'root-1',
      role: 'user',
      content: [{ type: 'text', text: 'Hello AI' }],
    });

    const assistantNode = createMessageNode({
      id: 'asst-1',
      conversationId: 'conv-1',
      parentId: 'user-1',
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      status: 'streaming',
    });

    act(() => {
      useAppStore.setState((s) => {
        const root = s.messageMap.get('root-1');
        if (root) root.childIds = ['user-1'];
        userNode.childIds = ['asst-1'];
        s.messageMap.set('user-1', userNode);
        s.messageMap.set('asst-1', assistantNode);
      });
    });

    rerender(
      <MemoryRouter>
        <ChatView
          conversationId="conv-1"
          rootNodeId="root-1"
          onSend={onSend}
          isStreaming={true}
        />
      </MemoryRouter>
    );

    // Simulate streaming deltas
    for (let i = 0; i < 5; i++) {
      act(() => {
        useAppStore.setState((s) => {
          const node = s.messageMap.get('asst-1');
          if (node) {
            node.content = [{ type: 'text', text: 'Hello ' + i }];
            node._clock += 1;
          }
        });
      });
    }

    // The breadcrumb repeats the turn label, so assert inside the transcript.
    // MessageBubble is lazy-loaded, so wait for the Suspense boundary to resolve.
    expect(await within(screen.getByRole('log')).findByText('Hello AI', {}, { timeout: 5000 })).toBeInTheDocument();
  });
});
