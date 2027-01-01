import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import {
  resolveRouteMeta,
  computeRouteTransitionContext,
  getRouteTransitionMotion,
  getTabSlideMotion,
  getConversationTransitionMotion,
} from '../lib/motion';
import { ChatView } from '../components/chat/ChatView';
import { SettingsPage } from '../pages/SettingsPage';
import { useAppStore } from '../store';
import type { MessageNode } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

function createNode(
  overrides: Partial<MessageNode> & { id: string; conversationId: string; role: MessageNode['role'] },
): MessageNode {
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

describe('Route & conversation transition helpers', () => {
  it('resolves top-level route keys independently of in-page tabs or conversation IDs', () => {
    expect(resolveRouteMeta('/')).toEqual({ key: 'chat', kind: 'peer', order: 0 });
    expect(resolveRouteMeta('/chat/conv-123')).toEqual({ key: 'chat', kind: 'peer', order: 0 });
    expect(resolveRouteMeta('/studio/runs')).toEqual({ key: 'studio', kind: 'peer', order: 1 });
    expect(resolveRouteMeta('/projects')).toEqual({ key: 'studio', kind: 'peer', order: 1 });
    expect(resolveRouteMeta('/work/jobs')).toEqual({ key: 'work', kind: 'peer', order: 2 });
    expect(resolveRouteMeta('/extensions/plugins')).toEqual({ key: 'extensions', kind: 'peer', order: 3 });
    expect(resolveRouteMeta('/settings/appearance')).toEqual({ key: 'settings', kind: 'utility', order: 99 });
  });

  it('computes spatial direction for peers and utility enter/exit for Settings', () => {
    const chat = resolveRouteMeta('/chat/c1');
    const studio = resolveRouteMeta('/studio/projects');
    const extensions = resolveRouteMeta('/extensions/skills');
    const settings = resolveRouteMeta('/settings');

    expect(computeRouteTransitionContext(chat, studio)).toEqual({ mode: 'peer', dir: 1 });
    expect(computeRouteTransitionContext(extensions, studio)).toEqual({ mode: 'peer', dir: -1 });
    expect(computeRouteTransitionContext(studio, settings)).toEqual({ mode: 'utility-enter', dir: 1 });
    expect(computeRouteTransitionContext(settings, chat)).toEqual({ mode: 'utility-exit', dir: -1 });
  });

  it('enforces asymmetric exit ratios and collapses spatial motion when reduced or instant', () => {
    const convNormal = getConversationTransitionMotion('normal', false);
    expect(convNormal.exitSec).toBeLessThan(convNormal.enterSec);

    const convReduced = getConversationTransitionMotion('normal', true);
    expect(convReduced.noSpatial).toBe(true);
    expect(convReduced.variants.initial(1)).toEqual({ opacity: 0, y: 0, scale: 1 });

    const tabReduced = getTabSlideMotion('normal', true);
    expect(tabReduced.variants.initial(1)).toEqual({ opacity: 0, x: 0 });

    const routeInstant = getRouteTransitionMotion('instant', false);
    expect(routeInstant.isInstant).toBe(true);
    expect(routeInstant.variants.initial({ mode: 'utility-enter', dir: 1 })).toEqual({ opacity: 1, y: 0, scale: 1 });
  });
});

describe('Conversation switching and Settings dismissal integration', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps ChatSurface mounted without flashing EmptyState while loading a switched conversation', () => {
    const rootA = createNode({ id: 'root-a', conversationId: 'conv-a', role: 'system' });
    const msgA = createNode({
      id: 'msg-a',
      conversationId: 'conv-a',
      parentId: 'root-a',
      role: 'user',
      content: [{ type: 'text', text: 'First thread prompt' }],
    });
    rootA.childIds = ['msg-a'];

    const rootB = createNode({ id: 'root-b', conversationId: 'conv-b', role: 'system' });
    const msgB = createNode({
      id: 'msg-b',
      conversationId: 'conv-b',
      parentId: 'root-b',
      role: 'user',
      content: [{ type: 'text', text: 'Second thread prompt' }],
    });
    rootB.childIds = ['msg-b'];

    useAppStore.setState((s) => {
      s.conversations = [
        {
          id: 'conv-a',
          title: 'Conv A',
          rootNodeId: 'root-a',
          activeLeafId: 'msg-a',
          createdAt: 1000,
          updatedAt: 2000,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          isArchived: false,
          _clock: 1,
          _deleted: false,
        },
        {
          id: 'conv-b',
          title: 'Conv B',
          rootNodeId: 'root-b',
          activeLeafId: 'msg-b',
          createdAt: 1000,
          updatedAt: 1500,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          isArchived: false,
          _clock: 1,
          _deleted: false,
        },
      ];
      s.activeConversationId = 'conv-a';
      s.messageMap = new Map([
        ['root-a', rootA],
        ['msg-a', msgA],
      ]);
      s.messagesLoading = false;
      s.loadMessages = vi.fn(async () => {});
      s.loadArtifacts = vi.fn(async () => {});
    });

    const onSend = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <ChatView conversationId="conv-a" rootNodeId="root-a" onSend={onSend} />
      </MemoryRouter>,
    );

    const composerBefore = screen.getByRole('textbox');
    expect(screen.getByRole('log')).toHaveTextContent('First thread prompt');

    // Switch to conv-b while IndexedDB read is still in flight
    act(() => {
      useAppStore.setState((s) => {
        s.activeConversationId = 'conv-b';
        s.messagesLoading = true;
      });
    });

    rerender(
      <MemoryRouter>
        <ChatView conversationId="conv-b" rootNodeId="root-b" onSend={onSend} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('textbox')).toBe(composerBefore);
    expect(screen.getByRole('status', { name: 'Loading conversation' })).toBeInTheDocument();
    expect(screen.queryByText('What can I help with?')).not.toBeInTheDocument();

    // Finish loading conv-b
    act(() => {
      useAppStore.setState((s) => {
        s.messageMap = new Map([
          ['root-b', rootB],
          ['msg-b', msgB],
        ]);
        s.messagesLoading = false;
      });
    });

    rerender(
      <MemoryRouter>
        <ChatView conversationId="conv-b" rootNodeId="root-b" onSend={onSend} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('textbox')).toBe(composerBefore);
    expect(screen.getByRole('log')).toHaveTextContent('Second thread prompt');
  });

  it('dismisses Settings back to the active conversation on Escape', () => {
    useAppStore.setState((s) => {
      s.activeConversationId = 'conv-42';
    });

    function PathProbe() {
      const loc = useLocation();
      return <div data-testid="path-probe">{loc.pathname}</div>;
    }

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <PathProbe />
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/chat/:conversationId" element={<div>Chat Route</div>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('path-probe')).toHaveTextContent('/chat/conv-42');
  });
});
