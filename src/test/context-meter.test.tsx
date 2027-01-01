import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

vi.mock('../db/messages-repo', () => ({
  putMessage: async () => undefined,
  putMessages: async () => undefined,
  getMessage: async () => null,
  getMessagesByConversation: async () => [],
}));

import { useAppStore } from '../store';
import { ContextMeter } from '../components/tokens/ContextMeter';
import type { MessageNode } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { DEFAULT_CONTEXT_CONFIG } from '../engine/context-engine';

function makeNode(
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

function seedMessages(extraText = 'hello world'): void {
  const m1 = makeNode({
    id: 'm1',
    role: 'user',
    parentId: null,
    content: [{ type: 'text', text: extraText }],
  });
  useAppStore.setState({
    messageMap: new Map([['m1', m1]]),
  });
}

describe('ContextMeter', () => {
  beforeEach(() => {
    useAppStore.setState({
      messageMap: new Map(),
      messagesLoading: false,
      activeBranchFocus: null,
      selectedModelId: 'gemini-3.8-flash',
      contextConfig: { ...DEFAULT_CONTEXT_CONFIG },
      contextUsage: null,
      memoryDrawerOpen: false,
      sessionLogOpen: false,
      compactionDrawerOpen: false,
    });
  });

  it('renders nothing when there are no messages in the active branch', () => {
    const { container } = render(<ContextMeter />);
    expect(container.firstChild).toBeNull();
  });

  it('opens the inspector popover, reports calm live status, and dismisses with Escape returning focus', () => {
    seedMessages();
    render(<ContextMeter />);

    const trigger = screen.getByLabelText(/^Token usage:/);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    expect(screen.getByText('Plenty of room')).toBeTruthy();
    expect(screen.getByText('Live estimate')).toBeTruthy();
    expect(screen.getByText('Messages')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('enriching breakdown with matching contextUsage snapshot surfaces categories and warnings', () => {
    seedMessages('Let us inspect tool results');
    useAppStore.setState({
      contextUsage: {
        modelKey: 'google:gemini-3.8-flash',
        usableWindow: 128_000,
        totalTokens: 12_400,
        pressure: 0.1,
        byKind: {
          history: 5_200,
          'tool-results': 4_100,
          system: 2_300,
          summary: 800,
        },
        warnings: ['Tool outputs made up a large share of the last turn.'],
        capturedAt: Date.now(),
      },
    });

    render(<ContextMeter />);
    fireEvent.click(screen.getByLabelText(/^Token usage:/));

    expect(screen.getByText('Breakdown from last turn')).toBeTruthy();
    expect(screen.getByText('Conversation')).toBeTruthy();
    expect(screen.getByText('Tools & files')).toBeTruthy();
    expect(screen.getByText('Instructions & skills')).toBeTruthy();
    expect(screen.getByText('Summary')).toBeTruthy();
    expect(screen.getByText('Tool outputs made up a large share of the last turn.')).toBeTruthy();
  });

  it('ignores contextUsage snapshot captured for a different model', () => {
    seedMessages('hello');
    useAppStore.setState({
      contextUsage: {
        modelKey: 'openai:gpt-5-mini',
        usableWindow: 64_000,
        totalTokens: 50_000,
        pressure: 0.8,
        byKind: { 'tool-results': 40_000 },
        warnings: ['Should not appear for another model'],
        capturedAt: Date.now(),
      },
    });

    render(<ContextMeter />);
    fireEvent.click(screen.getByLabelText(/^Token usage:/));

    expect(screen.getByText('Live estimate')).toBeTruthy();
    expect(screen.queryByText('Should not appear for another model')).toBeNull();
  });

  it('switches context strategy and triggers drawer actions cleanly', () => {
    seedMessages('hello');
    render(<ContextMeter />);
    const trigger = screen.getByLabelText(/^Token usage:/);
    fireEvent.click(trigger);

    const summarizeRadio = screen.getByRole('radio', { name: 'Summarize' });
    fireEvent.click(summarizeRadio);
    expect(useAppStore.getState().contextConfig.strategy).toBe('summarize');
    expect(summarizeRadio.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Compact' }));
    expect(useAppStore.getState().compactionDrawerOpen).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Memory' }));
    expect(useAppStore.getState().memoryDrawerOpen).toBe(true);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Log' }));
    expect(useAppStore.getState().sessionLogOpen).toBe(true);
  });

  it('updates displayed usage live when messages are added', () => {
    seedMessages('short');
    render(<ContextMeter />);

    const initialLabel = screen.getByLabelText(/^Token usage:/).getAttribute('aria-label') ?? '';
    const initialTokens = Number(/^Token usage: (\d+) of /.exec(initialLabel)?.[1] ?? '0');

    act(() => {
      const next = new Map(useAppStore.getState().messageMap);
      const m1 = next.get('m1');
      if (m1) {
        next.set('m1', { ...m1, childIds: ['m2'] });
      }
      next.set(
        'm2',
        makeNode({
          id: 'm2',
          role: 'assistant',
          parentId: 'm1',
          content: [{ type: 'text', text: 'context '.repeat(1_500) }],
        }),
      );
      useAppStore.setState({ messageMap: next });
    });

    const updatedLabel = screen.getByLabelText(/^Token usage:/).getAttribute('aria-label') ?? '';
    const updatedTokens = Number(/^Token usage: (\d+) of /.exec(updatedLabel)?.[1] ?? '0');
    expect(updatedTokens).toBeGreaterThan(initialTokens);
  });
});
