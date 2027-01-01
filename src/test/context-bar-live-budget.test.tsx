/**
 * Regression test for the "live" token budget bar.
 *
 * `ContextBar` computed its budget in a `useMemo` whose dependencies were the
 * model, the config and `getActiveBranchMessages` — a stable function
 * reference. Nothing in that list changes when a message is added or streamed,
 * so the bar kept the number it computed at mount for the rest of the session.
 * This pins the behaviour: a new message must move the reported usage.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';

vi.mock('../db/messages-repo', () => ({
  putMessage: async () => undefined,
  putMessages: async () => undefined,
  getMessage: async () => null,
  getMessagesByConversation: async () => [],
}));

import { useAppStore } from '../store';
import { ContextBar } from '../components/tokens/ContextBar';
import type { MessageNode } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

function node(
  overrides: Partial<MessageNode> & Pick<MessageNode, 'id' | 'role' | 'parentId' | 'content'>,
): MessageNode {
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
    timestamp: 1_000,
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

function usedTokensFromScreen(): number {
  const bar = screen.getByLabelText(/^Token usage:/);
  const match = /^Token usage: (\d+) of /.exec(bar.getAttribute('aria-label') ?? '');
  if (!match) throw new Error('token usage was not rendered');
  return Number(match[1]);
}

describe('ContextBar live token budget', () => {
  beforeEach(() => {
    useAppStore.setState({
      messageMap: new Map(),
      messagesLoading: false,
      activeBranchFocus: null,
      selectedModelId: 'gemini-3.8-flash',
    });
  });

  it('recomputes usage when a message is added to the active branch', () => {
    render(<ContextBar />);
    // Nothing loaded yet: the bar renders nothing at all.
    expect(screen.queryByLabelText(/^Token usage:/)).toBeNull();

    act(() => {
      useAppStore.setState((state) => {
        state.messageMap = new Map<string, MessageNode>([
          [
            'm1',
            node({
              id: 'm1',
              role: 'user',
              parentId: null,
              content: [{ type: 'text', text: 'hello' }],
              childIds: ['m2'],
            }),
          ],
        ]);
      });
    });
    const afterFirst = usedTokensFromScreen();

    act(() => {
      useAppStore.setState((state) => {
        const next = new Map(state.messageMap);
        next.set(
          'm2',
          node({
            id: 'm2',
            role: 'assistant',
            parentId: 'm1',
            content: [{ type: 'text', text: 'word '.repeat(2_000) }],
          }),
        );
        state.messageMap = next;
      });
    });
    const afterSecond = usedTokensFromScreen();

    expect(afterSecond).toBeGreaterThan(afterFirst);
  });
});
