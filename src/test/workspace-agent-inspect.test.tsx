import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Header } from '../components/layout/Header';
import { ChatView } from '../components/chat/ChatView';
import { useAppStore } from '../store';
import { liveInspectorBus } from '../inspector/live';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { DEFAULT_SWARM_PREFERENCES } from '../swarm/preferences';
import type { MessageNode } from '../types/messages';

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

describe('Workspace Agent profile and Inspect relocation', () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    liveInspectorBus.clearSession('conv-ws-1');
    useAppStore.setState((state) => {
      state.workspaceOpen = false;
      state.activeConversationId = 'conv-ws-1';
      state.profileMode = 'adaptive';
      state.selectedProfileId = 'general';
      state.taskProfileOverrides = {};
      state.selectedInspectRunId = null;
      state.comparisonMode = false;
      state.comparisonModelIds = [];
      state.swarmMode = false;
      state.interactionMode = 'chat';
      state.swarmPreferences = { ...DEFAULT_SWARM_PREFERENCES };
      return state;
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: originalMatchMedia,
    });
    vi.restoreAllMocks();
  });

  it('places Agent section between Modes and Panels & tools with truthful initial status', async () => {
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const dialog = screen.getByRole('dialog', { name: 'Workspace' });

    const sectionButtons = within(dialog)
      .getAllByRole('button')
      .filter((btn) => ['Modes', 'Agent', 'Panels & tools'].includes(btn.textContent?.trim() ?? ''));
    expect(sectionButtons.map((b) => b.textContent?.trim())).toEqual([
      'Modes',
      'Agent',
      'Panels & tools',
    ]);

    const agentProfileRow = within(dialog).getByRole('button', { name: 'Agent profile' });
    const inspectRow = within(dialog).getByRole('button', { name: 'Inspect' });
    expect(agentProfileRow).toHaveTextContent('Adaptive · Auto-routing');
    expect(inspectRow).toHaveTextContent('— · No run recorded');
  });

  it('switches Adaptive/Manual modes, chooses manual profiles, and sets/clears conversation overrides', async () => {
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Agent profile' }));

    const dialog = await screen.findByRole('dialog', { name: 'Agent profile' });
    expect(within(dialog).getByText(/Automatic routing chooses the best profile/i)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: /Pin profile for this chat/i }));
    const overrideList = within(dialog).getByRole('listbox', { name: 'Conversation profile override' });
    fireEvent.click(within(overrideList).getByRole('option', { name: /Build/i }));
    expect(useAppStore.getState().taskProfileOverrides['conv-ws-1']).toBe('build');
    expect(within(dialog).getByText(/Pinned for this conversation only/i)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear override' }));
    expect(useAppStore.getState().taskProfileOverrides['conv-ws-1']).toBeUndefined();

    fireEvent.click(within(dialog).getByRole('radio', { name: 'Manual' }));
    expect(useAppStore.getState().profileMode).toBe('manual');

    const primaryList = await within(dialog).findByRole('listbox', { name: 'Primary profiles' });
    fireEvent.click(within(primaryList).getByRole('option', { name: /Review/i }));
    expect(useAppStore.getState().selectedProfileId).toBe('review');
    const heroSection = within(dialog).getByRole('region', { name: 'Current profile selection' });
    expect(within(heroSection).getByText('Read only')).toBeInTheDocument();
  });

  it('displays live Inspect telemetry and refuses fake 0% when context snapshot is missing', async () => {
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }));

    const dialog = await screen.findByRole('dialog', { name: 'Inspect' });
    expect(within(dialog).getByText(/Context: — · Not recorded/i)).toBeInTheDocument();
    expect(within(dialog).queryByText('0%')).not.toBeInTheDocument();

    act(() => {
      liveInspectorBus.publishInputs(
        'conv-ws-1',
        [
          {
            type: 'run/status',
            status: 'completed',
          },
          {
            type: 'profile/selected',
            profileId: 'review',
            profileVersion: 1,
            fingerprint: 'abcdef0123456789',
            effective: 'Review · model=auto (router) · authority=read_only',
          },
          {
            type: 'model/route',
            requested: 'auto',
            physical: 'google/gemini-3.8-flash',
            providerId: 'google',
            modelId: 'gemini-3.8-flash',
            reason: 'adaptive review route',
          },
          {
            type: 'context/snapshot',
            branchId: 'main',
            leafId: 'l1',
            epoch: 0,
            modelKey: 'google/gemini-3.8-flash',
            usableWindow: 100_000,
            totalTokens: 42_000,
            method: 'estimated',
            pressure: 0.42,
            byKind: { history: 35_000, system: 7_000 },
            warnings: [],
          },
          {
            type: 'usage/request',
            requestId: 'req-1',
            modelKey: 'google/gemini-3.8-flash',
            inputTokens: 1200,
            outputTokens: 340,
            durationMs: 420,
            retries: 0,
          },
          {
            type: 'tool/call',
            callId: 'c1',
            toolName: 'write_file',
            args: { path: 'a.ts' },
          },
          {
            type: 'tool/result',
            callId: 'c1',
            toolName: 'write_file',
            output: 'Tool "write_file" is blocked because profile "Review" enforces read_only authority.',
            isError: true,
          },
        ],
        { runId: 'run-live-1' },
      );
    });

    expect(await within(dialog).findByText('42%')).toBeInTheDocument();
    expect(within(dialog).getByText('42,000 / 100,000 tok')).toBeInTheDocument();
    expect(within(dialog).getByText('blocked')).toBeInTheDocument();
    expect(within(dialog).getByText('1,200')).toBeInTheDocument();
  });

  it('no longer renders legacy ProfileMenu or RunInspector triggers in ChatView header', () => {
    const rootNode = createNode({
      id: 'root-ws',
      conversationId: 'conv-ws-1',
      role: 'system',
    });
    const userNode = createNode({
      id: 'user-ws',
      conversationId: 'conv-ws-1',
      parentId: 'root-ws',
      role: 'user',
      content: [{ type: 'text', text: 'Hello' }],
    });
    rootNode.childIds = [userNode.id];

    useAppStore.setState((s) => {
      s.conversations = [
        {
          id: 'conv-ws-1',
          title: 'Workspace test',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          rootNodeId: 'root-ws',
          activeLeafId: 'user-ws',
          isArchived: false,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          _clock: 0,
          _deleted: false,
        },
      ];
      s.activeConversationId = 'conv-ws-1';
      s.messageMap = new Map([
        [rootNode.id, rootNode],
        [userNode.id, userNode],
      ]);
      s.messagesLoading = false;
      return s;
    });

    render(
      <MemoryRouter>
        <ChatView
          conversationId="conv-ws-1"
          rootNodeId="root-ws"
          onSend={() => {}}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: /Open execution inspector/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Agent profile:/i })).not.toBeInTheDocument();
  });
});
