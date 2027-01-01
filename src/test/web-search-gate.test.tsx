import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { getToolDefinitions, getToolDefinition, executeTool } from '../engine/tool-executor';
import { ServerToolExecutor } from '../server/tools/server-tool-executor';
import { useAppStore } from '../store';

// JSDOM has no ResizeObserver; the model menu measures its own height.
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(global as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;

const SEARCH_TOOL = 'web_search';

const before = useAppStore.getState().webSearchEnabled;

beforeEach(() => {
  useAppStore.setState({ webSearchEnabled: false, sandboxEnabled: false });
});

afterEach(() => {
  useAppStore.setState({ webSearchEnabled: before });
});

describe('local tool catalog', () => {
  it('offers search only to turns that asked for it', () => {
    expect(getToolDefinitions({ webSearchEnabled: false }).map((t) => t.name)).not.toContain(
      SEARCH_TOOL,
    );
    expect(getToolDefinitions({ webSearchEnabled: true }).map((t) => t.name)).toContain(
      SEARCH_TOOL,
    );
    // The default catalog (approval UI, name resolution) stays complete.
    expect(getToolDefinitions().map((t) => t.name)).toContain(SEARCH_TOOL);
    expect(getToolDefinition(SEARCH_TOOL)?.name).toBe(SEARCH_TOOL);
  });
});

describe('local search execution', () => {
  const call = {
    id: 'call-1',
    toolName: SEARCH_TOOL,
    arguments: { query: 'news' },
    status: 'pending_approval' as const,
  };

  it('refuses to search when the toggle is off', async () => {
    useAppStore.setState({ webSearchEnabled: false });

    const result = await executeTool(call);

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/off/i);
  });

  it('searches when the toggle is on', async () => {
    // The real WebSearchResponse contract: a search that returns nothing is a
    // failed search, so a successful case has to carry a hit.
    const performWebSearch = vi.fn(async () => ({
      query: 'news',
      provider: 'test-search',
      results: [{
        title: 'Today',
        url: 'https://example.com/news',
        snippet: 'Latest news.',
        source: 'test-search',
        fetchedAt: Date.now(),
      }],
      warnings: [],
    }));
    vi.doMock('../engine/web-search-client', () => ({
      performWebSearch,
      formatSearchObservation: () => 'Search result',
    }));
    useAppStore.setState({ webSearchEnabled: true });

    try {
      const result = await executeTool(call);

      expect(performWebSearch).toHaveBeenCalledWith('news', { limit: 6 });
      expect(result.isError).toBe(false);
    } finally {
      vi.doUnmock('../engine/web-search-client');
    }
  });
});

describe('server tool catalog + execution', () => {
  const server = new ServerToolExecutor();
  const call = {
    id: 'call-2',
    toolName: SEARCH_TOOL,
    arguments: { query: 'news' },
    status: 'pending_approval' as const,
  };

  it('drops every web-grounding tool from the offered tools when the run gate is off', () => {
    const off = server.getDefinitions(true, false).map((t) => t.name);
    const on = server.getDefinitions(true, true).map((t) => t.name);
    const webTools = [
      SEARCH_TOOL,
      'web_open',
      'web_find',
      'web_plan',
      'web_research',
      'research_inspect',
      'research_continue',
      'research_control',
    ];

    for (const tool of webTools) {
      expect(off).not.toContain(tool);
      expect(on).toContain(tool);
    }
    // Sandbox tools keep their own switch and are unaffected by the search gate.
    expect(off.length).toBe(on.length - webTools.length);
  });

  it('refuses a search call the run did not allow', async () => {
    const result = await server.executeTool(call, 'conv-1', 'run-1', { webSearchEnabled: false });

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/off/i);
  });
});

describe('composer search pill', () => {
  it('writes the same pref the request is built from', async () => {
    const { render, screen, fireEvent } = await import('@testing-library/react');
    const { ModelSelect } = await import('../components/whirl/model-select');
    const { useSearchPref } = await import('../lib/composer-gates');

    function Pill() {
      const [searchOn, setSearchOn] = useSearchPref();
      return (
        <ModelSelect
          value="Fast"
          onValueChange={() => {}}
          searchOn={searchOn}
          onSearchOnChange={setSearchOn}
          thinking="low"
          onThinkingChange={() => {}}
        />
      );
    }

    render(<Pill />);
    fireEvent.click(screen.getByRole('button', { name: /choose model/i }));

    // The pill flips the store pref — the same one the request is built from.
    fireEvent.click(await screen.findByText('Search'));
    expect(useAppStore.getState().webSearchEnabled).toBe(true);

    fireEvent.click(screen.getByText('Search'));
    expect(useAppStore.getState().webSearchEnabled).toBe(false);
  });
});
