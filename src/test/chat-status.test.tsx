import { describe, it, expect, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AssistantStatus } from '../components/chat/AssistantStatus';
import { WebSearchStatus } from '../components/chat/WebSearchStatus';
import { deriveAssistantActivity } from '../lib/assistant-activity';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { MessageNode, ToolCall, WebSearchResult } from '../types/messages';

// The status row measures itself to glide between label widths.
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

function makeMessage(overrides: Partial<MessageNode> = {}): MessageNode {
  return {
    id: 'msg-1',
    conversationId: 'conv-1',
    parentId: null,
    branchId: 'msg-1',
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    model: 'gpt-5.4-2026-03',
    provider: 'openai',
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: 1_000,
    latency: null,
    status: 'streaming',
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

function searchCall(status: ToolCall['status'], query: string): ToolCall {
  return { id: `call-${query}`, toolName: 'web_search', arguments: { query }, status };
}

const source: WebSearchResult = {
  title: 'pgvector: open-source vector similarity search',
  url: 'https://example.com/pgvector',
  snippet: 'Store embeddings next to your relational data.',
  source: 'example.com',
  fetchedAt: 1_000,
};

describe('AssistantStatus', () => {
  it('labels the measured summary for a finished turn', () => {
    const activity = deriveAssistantActivity(
      makeMessage({ status: 'complete', latency: 12_400, thinkingContent: 'plan' }),
      false,
    );
    expect(activity).not.toBeNull();
    render(<AssistantStatus activity={activity!} />);
    expect(screen.getByText('Worked for 12s')).toBeInTheDocument();
  });

  it('reports a stopped stream instead of staying in a working state', () => {
    const activity = deriveAssistantActivity(makeMessage({ status: 'cancelled' }), true);
    render(<AssistantStatus activity={activity!} />);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
  });
});

describe('WebSearchStatus', () => {
  it('shows the real query while the search tool is executing', () => {
    const message = makeMessage({ toolCalls: [searchCall('executing', 'vector databases')] });
    render(<WebSearchStatus message={message} isStreaming />);

    expect(screen.getByRole('button', { expanded: false })).toHaveTextContent(
      /Searching .*vector databases/,
    );
  });

  it('reports the sources it actually received once the search is done', () => {
    const message = makeMessage({
      toolCalls: [searchCall('completed', 'vector databases')],
      webSearchResults: [source],
    });
    render(<WebSearchStatus message={message} isStreaming={false} />);

    const trigger = screen.getByRole('button', { expanded: false });
    expect(trigger).toHaveTextContent('Searched 1 site');
    expect(trigger).not.toHaveTextContent(/Searching/);
  });

  it('renders nothing for a turn that never searched', () => {
    const { container } = render(
      <WebSearchStatus message={makeMessage({ thinkingContent: 'no search here' })} isStreaming />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('does not claim an active search once the stream was interrupted', () => {
    const message = makeMessage({
      status: 'cancelled',
      toolCalls: [searchCall('executing', 'vector databases')],
      webSearchResults: [source],
    });
    render(<WebSearchStatus message={message} isStreaming={false} />);

    const trigger = screen.getByRole('button', { expanded: false });
    expect(trigger).not.toHaveTextContent(/Searching/);
    expect(trigger).toHaveTextContent('Searched 1 site');
  });

  it('embeds WebSearchStatus and Thinking cleanly inside MessageBubble status timeline without duplicating them', async () => {
    const { MemoryRouter } = await import('react-router-dom');
    const { MessageBubble } = await import('../components/chat/MessageBubble');
    const { taskStartedEvent, toolStartedEvent, toolResultEvent } = await import('../lib/execution-events');

    const call = searchCall('completed', 'vector databases');
    const message = makeMessage({
      id: 'msg-integrated',
      status: 'complete',
      latency: 2200,
      thinkingContent: 'First check vector index tradeoffs.',
      toolCalls: [call],
      toolResults: [{ toolCallId: call.id, isError: false, output: 'ok' }],
      webSearchResults: [source],
      content: [{ type: 'text', text: 'Here is what I found.' }],
      executionEvents: [
        taskStartedEvent('msg-integrated', 'Working…', 900),
        toolStartedEvent(call, 'msg-integrated', 1000),
        toolResultEvent(call, { toolCallId: call.id, isError: false, output: 'ok' }, 'msg-integrated', 1800, 1000),
      ],
    });

    const { waitFor } = await import('@testing-library/react');
    const { container } = render(
      <MemoryRouter>
        <MessageBubble message={message} />
      </MemoryRouter>,
    );

    // WebSearchStatus renders exactly once, embedded inside lazy ExecutionTimeline.
    await waitFor(() => {
      const searchWidgets = container.querySelectorAll('[data-slot="web-search"]');
      expect(searchWidgets).toHaveLength(1);
      expect(searchWidgets[0]).toHaveAttribute('data-embedded', 'true');
    });

    // Safe activity summary renders once inside the status timeline (not duplicated in StreamTimeline).
    expect(container.querySelectorAll('[data-slot="activity-summary"]')).toHaveLength(1);
    expect(screen.queryByText(/First check vector index tradeoffs/)).not.toBeInTheDocument();
    expect(screen.getByText('Here is what I found.')).toBeInTheDocument();
  });
});
