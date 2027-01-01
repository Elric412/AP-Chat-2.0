/**
 * Regression test for the "Maximum update depth exceeded" (React error #185)
 * crash: `getActiveBranchMessages` is used directly inside Zustand selectors,
 * so it must return a stable reference. An unstable selector makes React's
 * useSyncExternalStore re-render forever once any store value changes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db/messages-repo', () => ({
  putMessage: async () => undefined,
  putMessages: async () => undefined,
  getMessage: async () => null,
  getMessagesByConversation: async () => [],
}));

import { useAppStore } from '../store';
import type { MessageNode } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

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
    metadata: { pinned: false, bookmarked: false, feedback: undefined },
    _clock: 0,
    _deleted: false,
    ...overrides,
  } as MessageNode;
}

describe('getActiveBranchMessages selector stability', () => {
  beforeEach(() => {
    useAppStore.setState({ messageMap: new Map(), messagesLoading: false, activeBranchFocus: null });
  });

  it('returns the same reference on repeated calls when nothing changed', () => {
    useAppStore.setState((state) => {
      state.messageMap = new Map<string, MessageNode>([
        ['m1', node({ id: 'm1', role: 'user', parentId: null, content: [{ type: 'text', text: 'hi' }], childIds: ['m2'] })],
        ['m2', node({ id: 'm2', role: 'assistant', parentId: 'm1', content: [{ type: 'text', text: 'hello' }] })],
      ]);
    });

    const store = useAppStore.getState();
    const first = store.getActiveBranchMessages();
    const second = store.getActiveBranchMessages();

    expect(first.length).toBe(2);
    expect(second).toBe(first); // stable reference — required for selector use
  });

  it('ends the branch at the node chosen from the breadcrumb, and leaves it on branch switch', () => {
    useAppStore.setState((state) => {
      state.messageMap = new Map<string, MessageNode>([
        ['root', node({ id: 'root', role: 'system', parentId: null, content: [], childIds: ['m1'] })],
        ['m1', node({ id: 'm1', role: 'user', parentId: 'root', content: [{ type: 'text', text: 'question' }], childIds: ['m2', 'm3'], activeChildIndex: 1 })],
        ['m2', node({ id: 'm2', role: 'assistant', parentId: 'm1', content: [{ type: 'text', text: 'first answer' }] })],
        ['m3', node({ id: 'm3', role: 'assistant', parentId: 'm1', content: [{ type: 'text', text: 'second answer' }] })],
      ]);
    });

    expect(useAppStore.getState().getActiveBranchMessages().map((m) => m.id)).toEqual(['m1', 'm3']);

    useAppStore.getState().setActiveLeaf('m1');

    const focused = useAppStore.getState().getActiveBranchMessages();
    expect(focused.map((m) => m.id)).toEqual(['m1']);
    expect(useAppStore.getState().getActiveBranchMessages()).toBe(focused);

    useAppStore.getState().switchBranch('m1', 0);

    expect(useAppStore.getState().activeBranchFocus).toBeNull();
    expect(useAppStore.getState().getActiveBranchMessages().map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('returns a fresh, updated branch after a message mutation', () => {
    useAppStore.setState((state) => {
      state.messageMap = new Map<string, MessageNode>([
        ['m1', node({ id: 'm1', role: 'user', parentId: null, content: [{ type: 'text', text: 'hi' }] })],
      ]);
    });

    const before = useAppStore.getState().getActiveBranchMessages();

    useAppStore.setState((state) => {
      const n = state.messageMap.get('m1');
      if (n) n.content = [{ type: 'text', text: 'edited' }];
    });

    const after = useAppStore.getState().getActiveBranchMessages();

    expect(after).not.toBe(before);
    expect(after[0].content).toEqual([{ type: 'text', text: 'edited' }]);
  });
});
