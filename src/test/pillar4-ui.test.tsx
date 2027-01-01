import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ModeSelector } from '../components/execution/ModeSelector';
import { ExecutionTimeline } from '../components/execution/ExecutionTimeline';
import { UnifiedDiffViewer } from '../components/execution/UnifiedDiffViewer';
import { useAppStore } from '../store';
import { syncArtifactsFromText } from '../lib/artifact-sync';
import { isLegacyComposerTier } from '../lib/model-catalog';
import {
  taskStartedEvent,
  toolResultEvent,
  toolStartedEvent,
} from '../lib/execution-events';
import type { MessageNode, ToolCall, ToolResult } from '../types/messages';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
global.ResizeObserver = MockResizeObserver;

const call: ToolCall = {
  id: 'call-1',
  toolName: 'run_shell',
  arguments: { command: 'pytest -q' },
  status: 'completed',
};

const result: ToolResult = {
  toolCallId: 'call-1',
  isError: false,
  output: {
    status: 'success',
    stdout: '3 passed',
    stderr: '',
    exitCode: 0,
    durationMs: 2400,
  },
};

function messageFixture(events: MessageNode['executionEvents']): MessageNode {
  return {
    id: 'm1',
    conversationId: 'c1',
    parentId: 'u1',
    branchId: 'm1',
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content: [{ type: 'text', text: 'All tests pass.' }],
    model: 'gemini-3.8-flash',
    provider: null,
    parameters: {} as MessageNode['parameters'],
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: {
      inputCost: 0,
      outputCost: 0,
      thinkingCost: 0,
      cachedDiscount: 0,
      totalCost: 0,
    },
    timestamp: 900,
    latency: 2500,
    status: 'complete',
    toolCalls: [call],
    toolResults: [result],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: 2,
    _deleted: false,
    executionEvents: events,
  };
}

beforeEach(() => {
  useAppStore.setState({
    interactionMode: 'chat',
    executionTerminalMessageId: null,
    canvasOpen: false,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ModeSelector', () => {
  it('opens the four modes as a radiogroup and checks the active one', async () => {
    render(<ModeSelector value="chat" onChange={() => {}} />);

    fireEvent.click(
      screen.getByRole('button', { name: /interaction mode/i }),
    );

    const radios = await screen.findAllByRole('radio');
    expect(radios).toHaveLength(4);
    expect(screen.getByRole('radio', { name: /chat mode/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('radiogroup', { name: /interaction mode/i })).toBeInTheDocument();
  });

  it('selects on click and closes the menu', async () => {
    const onChange = vi.fn();
    render(<ModeSelector value="chat" onChange={onChange} />);

    fireEvent.click(
      screen.getByRole('button', { name: /interaction mode/i }),
    );
    fireEvent.click(await screen.findByRole('radio', { name: /research mode/i }));

    expect(onChange).toHaveBeenCalledWith('research');
    await waitFor(() => {
      expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    });
  });

  it('moves the selection with arrow keys', async () => {
    const onChange = vi.fn();
    render(<ModeSelector value="chat" onChange={onChange} />);

    fireEvent.click(
      screen.getByRole('button', { name: /interaction mode/i }),
    );
    const chat = await screen.findByRole('radio', { name: /chat mode/i });
    fireEvent.keyDown(chat, { key: 'ArrowRight' });

    expect(onChange).toHaveBeenCalledWith('research');
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /research mode/i })).toHaveFocus();
    });
  });

  it('shows the search and thinking controls for the active model', async () => {
    const onSearchOnChange = vi.fn();
    render(
      <ModeSelector
        value="chat"
        onChange={() => {}}
        searchAvailable
        searchOn={false}
        onSearchOnChange={onSearchOnChange}
        thinking="low"
        thinkingLevels={['none', 'low', 'medium', 'high']}
        onThinkingChange={() => {}}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: /interaction mode/i }),
    );
    const search = await screen.findByRole('switch', { name: /search/i });
    fireEvent.click(search);

    expect(onSearchOnChange).toHaveBeenCalledWith(true);
    expect(screen.getByRole('slider', { name: /thinking level/i })).toBeInTheDocument();
    expect(screen.getAllByText('Low').length).toBeGreaterThanOrEqual(2);
  });

  it('shows search as enabled but locked in Research mode', async () => {
    const onSearchOnChange = vi.fn();
    render(
      <ModeSelector
        value="research"
        onChange={() => {}}
        searchAvailable
        searchOn
        searchLocked
        onSearchOnChange={onSearchOnChange}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /interaction mode/i }));
    const search = await screen.findByRole('switch', { name: /search/i });
    expect(search).toHaveAttribute('aria-checked', 'true');
    expect(search).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Required')).toBeInTheDocument();
    fireEvent.click(search);
    expect(onSearchOnChange).not.toHaveBeenCalled();
  });

  it('disables the trigger while the composer cannot switch', () => {
    render(<ModeSelector value="agent" onChange={() => {}} disabled />);
    expect(
      screen.getByRole('button', { name: /interaction mode/i }),
    ).toBeDisabled();
  });

  it('persists the chosen mode through the app store', () => {
    useAppStore.getState().setInteractionMode('swarm');
    expect(useAppStore.getState().interactionMode).toBe('swarm');
    useAppStore.getState().setInteractionMode('chat');
  });

  it('keeps legacy model tiers out of the model chooser', () => {
    for (const key of ['Auto', 'Fast', 'Heavy', 'Image', 'Max']) {
      expect(isLegacyComposerTier(key)).toBe(true);
    }
    expect(isLegacyComposerTier('gemini-3.8-flash')).toBe(false);
  });
});

describe('ExecutionTimeline', () => {
  it('renders real events, duration and an expandable terminal', async () => {
    const events = [
      taskStartedEvent('m1', 'Working…', 900),
      toolStartedEvent(call, 'm1', 1000),
      toolResultEvent(call, result, 'm1', 3400, 1000),
    ];
    const message = messageFixture(events);
    render(<ExecutionTimeline message={message} />);

    expect(screen.getByText('Run activity')).toBeInTheDocument();
    expect(screen.getByText('Command finished')).toBeInTheDocument();
    expect(screen.getByText('2.4s')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /terminal/i }));
    expect(await screen.findByLabelText('Execution terminal')).toBeInTheDocument();
    expect(screen.getByText('3 passed')).toBeInTheDocument();
    expect(screen.getByText('exit 0')).toBeInTheDocument();
    expect(screen.getByText('pytest -q')).toBeInTheDocument();
  });

  it('shows the argument summary when a pill is expanded', () => {
    const events = [toolStartedEvent(call, 'm1', 1000)];
    render(<ExecutionTimeline message={messageFixture(events)} />);

    fireEvent.click(screen.getByRole('button', { name: /running command/i }));
    expect(screen.getByText('State')).toBeInTheDocument();
    expect(screen.getAllByText(/pytest -q/).length).toBeGreaterThan(0);
  });

  it('renders custom SVGs per status, Thinking row, write diff counts, and collapsible recap', async () => {
    const readCall: ToolCall = {
      id: 'c-read',
      toolName: 'read_file',
      arguments: { path: 'skills/dev/SKILL.md' },
      status: 'completed',
    };
    const writeCall: ToolCall = {
      id: 'c-write',
      toolName: 'write_file',
      arguments: { path: 'plugin/client.js' },
      status: 'completed',
    };
    const inspectCall: ToolCall = {
      id: 'c-inspect',
      toolName: 'memory_search',
      arguments: { query: 'slot architecture' },
      status: 'completed',
    };
    const pluginCall: ToolCall = {
      id: 'c-plugin',
      toolName: 'plugin_manager',
      arguments: { action: 'install_bundle' },
      status: 'completed',
    };

    const events = [
      taskStartedEvent('m2', 'Deep diving…', 900),
      toolStartedEvent(readCall, 'm2', 950),
      toolResultEvent(readCall, { toolCallId: 'c-read', isError: false, output: 'ok' }, 'm2', 1050, 950),
      toolStartedEvent(inspectCall, 'm2', 1100),
      toolResultEvent(inspectCall, { toolCallId: 'c-inspect', isError: false, output: 'ok' }, 'm2', 1200, 1100),
      toolStartedEvent(writeCall, 'm2', 1250),
      {
        ...toolResultEvent(writeCall, { toolCallId: 'c-write', isError: false, output: 'ok' }, 'm2', 1400, 1250),
        kind: 'file_modified' as const,
        label: 'Updated file',
        detail: 'plugin/client.js',
        metadata: { toolName: 'write_file', toolCallId: 'c-write', path: 'plugin/client.js', additions: 35, deletions: 2 },
      },
      toolStartedEvent(pluginCall, 'm2', 1450),
      toolResultEvent(pluginCall, { toolCallId: 'c-plugin', isError: false, output: 'ok' }, 'm2', 1550, 1450),
    ];

    const fullThought =
      'shell.overlay spans the full viewport — check slot bounds first before registering floating panel anchors and keyboard focus traps.';
    const message: MessageNode = {
      ...messageFixture(events),
      id: 'm2',
      thinkingContent: fullThought,
      toolCalls: [readCall, inspectCall, writeCall, pluginCall],
      toolResults: [],
    };

    const { container } = render(<ExecutionTimeline message={message} />);

    // Semantic verb labels, file target, diff counts, and safe activity summary.
    expect(screen.getByText('Deep diving…')).toBeInTheDocument();
    expect(screen.getByText('Inspected')).toBeInTheDocument();
    expect(screen.getByText('skills/dev/SKILL.md')).toBeInTheDocument();
    expect(screen.getByText('Reviewed implementation requirements')).toBeInTheDocument();
    expect(screen.getByText('Created')).toBeInTheDocument();
    expect(screen.getByText('client.js')).toBeInTheDocument();
    expect(screen.getByText('+35')).toBeInTheDocument();
    expect(screen.getByText('−2')).toBeInTheDocument();
    expect(screen.getByText('plugin_manager')).toBeInTheDocument();

    // Phase groups appear automatically when 5+ events span 2+ distinct phases.
    expect(screen.getByRole('button', { name: /Understanding/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Implementation/i })).toBeInTheDocument();

    // Raw chain-of-thought prose must not be rendered or expandable.
    expect(screen.queryByText(fullThought)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /thought/i })).not.toBeInTheDocument();

    // Every rendered listitem has a custom inline SVG icon.
    const rowIcons = container.querySelectorAll('[role="listitem"] svg');
    expect(rowIcons.length).toBeGreaterThanOrEqual(5);

    // Collapsing the header hides the detailed list via aria-expanded and reveals recap.
    const headerToggle = screen.getByRole('button', { name: /deep diving/i });
    expect(headerToggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(headerToggle);
    expect(headerToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/Inspected ·/)).toBeInTheDocument();
  });

  it('uses real plan progress and honest status labels in the header', () => {
    useAppStore.getState().setPlan(
      [
        { id: 'p1', title: 'Inspect project', status: 'done' },
        { id: 'p2', title: 'Implement changes', status: 'active' },
        { id: 'p3', title: 'Verify build', status: 'pending' },
      ],
      'c-plan',
    );
    const waitingMessage: MessageNode = {
      ...messageFixture([taskStartedEvent('m-wait', 'Working…', 900)]),
      id: 'm-wait',
      conversationId: 'c-plan',
      status: 'streaming',
      toolCalls: [{ id: 'tc-1', toolName: 'run_shell', arguments: { command: 'rm -rf dist' }, status: 'pending_approval' }],
    };

    render(<ExecutionTimeline message={waitingMessage} isStreaming />);
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    expect(screen.getByText('Waiting for approval')).toBeInTheDocument();
    expect(screen.getByText('1 / 3')).toBeInTheDocument();
  });

  it('expands tool arguments and output preview on click', () => {
    const events = [
      toolStartedEvent(call, 'm1', 1000),
      toolResultEvent(call, result, 'm1', 3400, 1000),
    ];
    render(<ExecutionTimeline message={messageFixture(events)} />);

    fireEvent.click(screen.getByRole('button', { name: /command finished/i }));
    expect(screen.getByText('Arguments')).toBeInTheDocument();
    expect(screen.getByText('Output')).toBeInTheDocument();
    expect(screen.getByText(/3 passed/)).toBeInTheDocument();
  });

  it('embeds WebSearchStatus inline inside ExecutionTimeline when web search ran', async () => {
    const searchCall: ToolCall = {
      id: 'c-search',
      toolName: 'web_search',
      arguments: { query: 'pgvector indexing' },
      status: 'completed',
    };
    const events = [
      taskStartedEvent('m3', 'Researching…', 900),
      toolStartedEvent(searchCall, 'm3', 950),
      toolResultEvent(searchCall, { toolCallId: 'c-search', isError: false, output: 'done' }, 'm3', 1400, 950),
    ];
    const message: MessageNode = {
      ...messageFixture(events),
      id: 'm3',
      toolCalls: [searchCall],
      toolResults: [{ toolCallId: 'c-search', isError: false, output: 'done' }],
      webSearchResults: [
        {
          title: 'pgvector Guide',
          url: 'https://example.com/pgvector',
          snippet: 'Indexing vectors cleanly.',
          source: 'example.com',
          fetchedAt: 1000,
        },
      ],
    };

    const { container } = render(<ExecutionTimeline message={message} />);

    // Uses the existing WebSearch UI component (embedded variant) inside the status list
    const webSearchRoot = container.querySelector('[data-slot="web-search"]');
    expect(webSearchRoot).toBeInTheDocument();
    expect(webSearchRoot).toHaveAttribute('data-embedded', 'true');
    const searchTrigger = webSearchRoot!.querySelector('[data-slot="web-search-trigger"]');
    expect(searchTrigger).toHaveTextContent('Searched 1 site');
  });

  it('uses ThinkingOrb in the status header while streaming instead of a spinner loader', async () => {
    const events = [taskStartedEvent('m4', 'Working…', 900)];
    const message: MessageNode = {
      ...messageFixture(events),
      id: 'm4',
      status: 'streaming',
    };

    const { container, rerender } = render(<ExecutionTimeline message={message} isStreaming />);
    const orbSlot = container.querySelector('[data-slot="execution-header-orb"]');
    expect(orbSlot).toBeInTheDocument();
    expect(orbSlot?.querySelector('canvas')).toBeInTheDocument();

    rerender(<ExecutionTimeline message={{ ...message, status: 'complete' }} isStreaming={false} />);
    await waitFor(() => {
      expect(container.querySelector('[data-slot="execution-header-orb"]')).not.toBeInTheDocument();
    });
  });
});

describe('UnifiedDiffViewer', () => {
  const diff = [
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,2 @@',
    '-old line',
    '+new line',
    '+extra line',
  ].join('\n');

  it('renders added and removed lines with real numbers', () => {
    render(<UnifiedDiffViewer path="src/a.ts" diff={diff} />);
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
    expect(screen.getByText('new line')).toBeInTheDocument();
    expect(screen.getByText('old line')).toBeInTheDocument();
    expect(screen.getByText('applied')).toBeInTheDocument();
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(screen.getByText('−1')).toBeInTheDocument();
  });

  it('collapses and expands the diff body', () => {
    render(<UnifiedDiffViewer path="src/a.ts" diff={diff} />);
    const toggle = screen.getByRole('button', { name: /src\/a\.ts.*applied/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('new line')).not.toBeInTheDocument();
  });
});

describe('Canvas artifact sync', () => {
  it('adds a detected HTML artifact once and opens the canvas', () => {
    useAppStore.setState({ artifacts: new Map(), activeArtifactId: null, canvasOpen: false });
    const text = '```html\n<!DOCTYPE html>\n<html><body><h1>Hello</h1></body></html>\n```';

    syncArtifactsFromText({ conversationId: 'c1', messageNodeId: 'm1', text });
    const created = [...useAppStore.getState().artifacts.values()];
    expect(created).toHaveLength(1);
    expect(created[0].type).toBe('html');
    expect(useAppStore.getState().canvasOpen).toBe(true);

    syncArtifactsFromText({ conversationId: 'c1', messageNodeId: 'm1', text });
    expect(useAppStore.getState().artifacts.size).toBe(1);
  });

  it('does not auto-open for a plain code artifact', () => {
    useAppStore.setState({ artifacts: new Map(), activeArtifactId: null, canvasOpen: false });
    syncArtifactsFromText({
      conversationId: 'c2',
      messageNodeId: 'm2',
      text: '```ts\nconst x = 1;\nconst y = 2;\nconsole.log(x + y);\n```',
    });
    expect(useAppStore.getState().artifacts.size).toBe(1);
    expect(useAppStore.getState().canvasOpen).toBe(false);
  });
});
