import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SteeringBar } from '../components/chat/SteeringBar';
import { ChatBreadcrumb } from '../components/chat/ChatBreadcrumb';
import { useAppStore } from '../store';
import { enqueueSteering, steeringSnapshot, steerQueueFor } from '../session/steering-store';
import type { MessageNode } from '../types/messages';

function makeMsg(overrides: Partial<MessageNode>): MessageNode {
  return {
    id: 'm1',
    conversationId: 'conv-ux',
    parentId: null,
    branchId: 'm1',
    childIds: [],
    activeChildIndex: 0,
    role: 'user',
    content: [{ type: 'text', text: 'Build a landing page' }],
    model: 'gemini-3.8-flash',
    provider: null,
    parameters: {} as MessageNode['parameters'],
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: 1000,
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
    _clock: 1,
    _deleted: false,
    ...overrides,
  };
}

describe('SteeringBar compact ergonomics', () => {
  const convId = 'conv-steer-ux';

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await steerQueueFor(convId);
  });

  it('starts collapsed while streaming and expands on click with Steer and Later semantics', async () => {
    render(<SteeringBar conversationId={convId} isStreaming />);

    const trigger = screen.getByRole('button', { name: /Guide current run/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('textbox', { name: /Steering message/i })).not.toBeInTheDocument();

    fireEvent.click(trigger);
    const input = screen.getByRole('textbox', { name: /Steering message/i });
    expect(input).toBeInTheDocument();
    expect(screen.getByText(/next safe turn boundary/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.getByText(/current objective settles/i)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'Add dark mode after' } });
    fireEvent.click(screen.getByRole('button', { name: /Queue steering message/i }));

    await waitFor(() => {
      expect(screen.getByText('Add dark mode after')).toBeInTheDocument();
    });
    expect(steeringSnapshot(convId).some((item) => item.text === 'Add dark mode after' && item.kind === 'follow-up')).toBe(true);
    // Collapses cleanly after queueing while keeping the pending chip visible.
    expect(screen.getByRole('button', { name: /Guide current run/i })).toBeInTheDocument();
  });

  it('keeps pending queued chips visible when collapsed and supports cancelling them', async () => {
    const item = await enqueueSteering(convId, { kind: 'steer', text: 'Focus on typography' });
    render(<SteeringBar conversationId={convId} isStreaming />);

    await waitFor(() => {
      expect(screen.getByText('Focus on typography')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Cancel queued message: Focus on typography/i }));

    await waitFor(() => {
      expect(screen.queryByText('Focus on typography')).not.toBeInTheDocument();
    });
    expect(steeringSnapshot(convId).find((entry) => entry.id === item.id)?.status).toBe('cancelled');
  });
});

describe('ChatBreadcrumb mobile turn navigation', () => {
  beforeEach(() => {
    const u1 = makeMsg({ id: 'u1', content: [{ type: 'text', text: 'Create a portfolio site' }] });
    const a1 = makeMsg({
      id: 'a1',
      parentId: 'u1',
      branchId: 'u1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Sure, building the hero section.' }],
      _clock: 2,
    });
    const map = new Map<string, MessageNode>([
      ['u1', u1],
      ['a1', a1],
    ]);
    useAppStore.setState({
      conversations: [
        {
          id: 'conv-ux',
          title: 'Create a portfolio site',
          model: 'gemini-3.8-flash',
          rootNodeId: 'u1',
          activeLeafId: 'a1',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 2,
          pinned: false,
          archived: false,
        } as unknown as ReturnType<typeof useAppStore.getState>['conversations'][number],
      ],
      activeConversationId: 'conv-ux',
      messageMap: map,
      activeBranchFocus: 'a1',
    });
  });

  it('opens the compact mobile turn menu and lets users jump back to the start', () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = (query: string) => ({
      matches: query.includes('max-width: 768px'),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    });
    try {
      render(<ChatBreadcrumb conversationId="conv-ux" />);

      const mobileBtn = screen.getByRole('button', { name: /Create a portfolio site\. Open turn navigation/i });
      fireEvent.click(mobileBtn);

      const menu = screen.getByRole('menu', { name: /Jump to conversation turn/i });
      expect(menu).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: /Create a portfolio site \(start\)/i })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: /Sure, building the hero section/i })).toBeInTheDocument();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
