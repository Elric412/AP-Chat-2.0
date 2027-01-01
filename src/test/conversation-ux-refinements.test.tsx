// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CodeBlock } from '../components/chat/CodeBlock';
import { ChatBreadcrumb } from '../components/chat/ChatBreadcrumb';
import { AgentPlanPanel } from '../components/chat/AgentPlanPanel';
import { PromptSuggestionChips, deriveSuggestions } from '../components/chat/PromptSuggestionChips';
import { MessageBubble } from '../components/chat/MessageBubble';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { useAppStore } from '../store';
import type { MessageNode } from '../types/messages';
import type { PlanStep } from '../types/plan';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
  useAppStore.setState({
    interactionMode: 'chat',
    conversations: [],
    activeConversationId: null,
    messageMap: new Map(),
  });
});

function makeMessage(overrides: Partial<MessageNode>): MessageNode {
  return {
    id: 'msg-1',
    conversationId: 'conv-1',
    parentId: null,
    branchId: 'main',
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    model: 'nvidia/nemotron-3-ultra',
    provider: 'openrouter',
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 10, output: 20, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: 1_700_000_000_000,
    latency: 500,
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

describe('CodeBlock syntax highlighting, wrapping, and inline expansion', () => {
  it('tokenizes TypeScript lines without altering exact code text and supports wrap and expand toggles', () => {
    const code = Array.from(
      { length: 26 },
      (_, i) => `const value${i + 1} = config.maxRetriesPerRequest ?? ${i + 1}; // line ${i + 1}`,
    ).join('\n');

    const { container } = render(
      <CodeBlock
        language="ts"
        code={code}
        messageId="m-ux"
        conversationId="c-ux"
      />,
    );

    const codeEls = Array.from(container.querySelectorAll('code'));
    expect(codeEls).toHaveLength(26);
    expect(codeEls[0]?.textContent).toBe('const value1 = config.maxRetriesPerRequest ?? 1; // line 1');
    expect(codeEls[0]?.querySelectorAll('span').length).toBeGreaterThan(1);

    const root = container.firstElementChild as HTMLElement;
    expect(root.getAttribute('data-wrap')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Wrap long lines' }));
    expect(root.getAttribute('data-wrap')).toBe('true');

    expect(root.getAttribute('data-expanded')).toBeNull();
    const expandBtn = screen.getByRole('button', { name: /expand \(26 lines\)/i });
    fireEvent.click(expandBtn);
    expect(root.getAttribute('data-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /collapse/i })).toBeInTheDocument();
  });
});

describe('ChatBreadcrumb deduplication', () => {
  it('does not repeat the conversation title when the first user turn matches it', () => {
    const convId = 'conv-crumb';
    const user1 = makeMessage({
      id: 'u-1',
      conversationId: convId,
      role: 'user',
      content: [{ type: 'text', text: 'Design a high-throughput, low-latency Redis client' }],
      childIds: ['a-1'],
    });
    const asst1 = makeMessage({
      id: 'a-1',
      conversationId: convId,
      parentId: 'u-1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Here is the implementation.' }],
      childIds: [],
    });

    useAppStore.setState({
      activeConversationId: convId,
      conversations: [
        {
          id: convId,
          title: 'Design a high-throughput, low-latency Redis client',
          rootNodeId: 'u-1',
          activeLeafId: 'a-1',
          createdAt: 1,
          updatedAt: 2,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          isArchived: false,
          _clock: 1,
          _deleted: false,
        },
      ],
      messageMap: new Map([
        ['u-1', user1],
        ['a-1', asst1],
      ]),
    });

    render(<ChatBreadcrumb conversationId={convId} />);
    const matches = screen.getAllByText('Design a high-throughput, low-latency Redis client');
    expect(matches).toHaveLength(1);
    expect(screen.getByText('Here is the implementation.')).toBeInTheDocument();
  });
});

describe('AgentPlanPanel lifecycle honesty and real actions', () => {
  const step = (id: string, title: string, status: PlanStep['status']): PlanStep => ({
    id,
    title,
    status,
  });

  it('renders stopped plans without an animated dashed spinner, empty 0% bar, or fake resume button', () => {
    const convId = 'conv-stopped';
    const asst = makeMessage({
      id: 'a-stopped',
      conversationId: convId,
      role: 'assistant',
      status: 'cancelled',
      content: [{ type: 'text', text: '' }],
    });

    useAppStore.setState({
      interactionMode: 'agent',
      activeConversationId: convId,
      conversations: [
        {
          id: convId,
          title: 'Stopped run',
          rootNodeId: 'a-stopped',
          activeLeafId: 'a-stopped',
          createdAt: 1,
          updatedAt: 2,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          isArchived: false,
          _clock: 1,
          _deleted: false,
        },
      ],
      messageMap: new Map([['a-stopped', asst]]),
    });
    useAppStore.getState().setPlan(
      [
        step('s1', 'Inspect codebase', 'pending'),
        step('s2', 'Implement changes', 'pending'),
      ],
      convId,
    );

    const { container } = render(<AgentPlanPanel conversationId={convId} />);
    fireEvent.click(screen.getByRole('button', { expanded: true }));

    const collapsed = screen.getByRole('button', { expanded: false });
    expect(collapsed).toHaveTextContent('Plan stopped');
    expect(collapsed).toHaveTextContent('0 of 2 done');

    const progSvg = container.querySelector('svg[data-outcome="cancelled"]');
    expect(progSvg).not.toBeNull();
    expect(progSvg?.querySelector('rect')).not.toBeNull();
    expect(progSvg?.querySelectorAll('circle')).toHaveLength(1);
    expect(container.querySelector('[style*="width: 0%"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /resume/i })).toBeNull();
  });

  it('exposes real Approve and Deny controls only when a pending tool approval exists', () => {
    const convId = 'conv-approval';
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const asst = makeMessage({
      id: 'a-wait',
      conversationId: convId,
      role: 'assistant',
      status: 'streaming',
      toolCalls: [
        {
          id: 'tc-1',
          toolName: 'run_shell',
          arguments: { command: 'npm test' },
          status: 'pending_approval',
        },
      ],
    });

    useAppStore.setState({
      interactionMode: 'agent',
      activeConversationId: convId,
      conversations: [
        {
          id: convId,
          title: 'Approval run',
          rootNodeId: 'a-wait',
          activeLeafId: 'a-wait',
          createdAt: 1,
          updatedAt: 2,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          isArchived: false,
          _clock: 1,
          _deleted: false,
        },
      ],
      messageMap: new Map([['a-wait', asst]]),
    });
    useAppStore.getState().setPlan(
      [step('s1', 'Run test suite', 'waiting'), step('s2', 'Summarize', 'pending')],
      convId,
    );

    render(
      <AgentPlanPanel
        conversationId={convId}
        onApproveToolCall={onApprove}
        onDenyToolCall={onDeny}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /approve run_shell/i }));
    expect(onApprove).toHaveBeenCalledWith('a-wait', 'tc-1');

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onDeny).toHaveBeenCalledWith('a-wait', 'tc-1');
  });

  it('exposes Retry run when an assistant message fails and is retryable', () => {
    const convId = 'conv-retry';
    const onRetry = vi.fn();
    const user = makeMessage({
      id: 'u-1',
      conversationId: convId,
      role: 'user',
      childIds: ['a-fail'],
    });
    const asst = makeMessage({
      id: 'a-fail',
      conversationId: convId,
      parentId: 'u-1',
      role: 'assistant',
      status: 'error',
      error: { type: 'network', message: 'Upstream timeout', retryable: true },
    });

    useAppStore.setState({
      interactionMode: 'agent',
      activeConversationId: convId,
      conversations: [
        {
          id: convId,
          title: 'Failed run',
          rootNodeId: 'u-1',
          activeLeafId: 'a-fail',
          createdAt: 1,
          updatedAt: 2,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          isArchived: false,
          _clock: 1,
          _deleted: false,
        },
      ],
      messageMap: new Map([
        ['u-1', user],
        ['a-fail', asst],
      ]),
    });
    useAppStore.getState().setPlan([step('s1', 'Call API', 'blocked')], convId);

    render(<AgentPlanPanel conversationId={convId} onRetry={onRetry} />);
    expect(screen.getByText('Upstream timeout')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry run/i }));
    expect(onRetry).toHaveBeenCalledWith('a-fail');
  });
});

describe('PromptSuggestionChips derivation and approval distinction', () => {
  it('ignores ?? inside code blocks, caps at 3 items, and distinguishes executable suggestions', () => {
    const replyWithCode = [
      'Here is your Redis client configuration:',
      '```ts',
      'const options = { lazyConnect: config.lazyConnect ?? true };',
      '```',
      'Let me know if you want changes.',
    ].join('\n');

    const suggestions = deriveSuggestions(replyWithCode);
    expect(suggestions.length).toBeLessThanOrEqual(3);
    expect(suggestions.some((s) => s.text === 'Yes, go ahead.')).toBe(false);

    const execItem = suggestions.find((s) => s.text === 'Run this code and show the output.');
    expect(execItem?.kind).toBe('approval_sensitive');
    expect(execItem?.badge).toBe('Runs code');
  });

  it('renders interactive suggestion buttons with data-kind and triggers onPick', () => {
    const convId = 'conv-chips';
    const onPick = vi.fn();
    const asst = makeMessage({
      id: 'a-code',
      conversationId: convId,
      role: 'assistant',
      content: [{ type: 'text', text: 'Example:\n```ts\nconst x = 1;\n```' }],
    });

    useAppStore.setState({
      activeConversationId: convId,
      conversations: [
        {
          id: convId,
          title: 'Code chat',
          rootNodeId: 'a-code',
          activeLeafId: 'a-code',
          createdAt: 1,
          updatedAt: 2,
          tags: [],
          totalCost: 0,
          totalTokens: { input: 0, output: 0, thinking: 0 },
          isArchived: false,
          _clock: 1,
          _deleted: false,
        },
      ],
      messageMap: new Map([['a-code', asst]]),
    });

    render(<PromptSuggestionChips onPick={onPick} />);
    const runChip = screen.getByRole('button', { name: /run this code and show the output/i });
    expect(runChip.getAttribute('data-kind')).toBe('approval_sensitive');
    fireEvent.click(runChip);
    expect(onPick).toHaveBeenCalledWith('Run this code and show the output.');
  });
});

describe('MessageBubble action states', () => {
  it('disables Copy and Read aloud when assistant reply has no text', () => {
    const emptyMsg = makeMessage({
      id: 'a-empty',
      conversationId: 'conv-msg',
      role: 'assistant',
      status: 'complete',
      content: [{ type: 'text', text: '' }],
    });

    render(
      <MemoryRouter>
        <MessageBubble message={emptyMsg} index={0} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('button', { name: 'Copy message text' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Read aloud' })).toBeDisabled();
  });
});
