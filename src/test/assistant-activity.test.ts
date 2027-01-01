import { describe, it, expect } from 'vitest';
import { deriveAssistantActivity, deriveSearchActivity } from '../lib/assistant-activity';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { MessageNode, ToolCall, WebSearchResult } from '../types/messages';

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

function searchCall(status: ToolCall['status'], query = 'vector databases'): ToolCall {
  return {
    id: 'call-1',
    toolName: 'web_search',
    arguments: { query },
    status,
  };
}

const source: WebSearchResult = {
  title: 'Postgres pgvector',
  url: 'https://example.com/pgvector',
  snippet: 'Extensions for vector search',
  source: 'example.com',
  fetchedAt: 1_000,
};

describe('deriveAssistantActivity', () => {
  it('reports nothing while the turn has produced no events yet', () => {
    expect(deriveAssistantActivity(makeMessage(), true)).toBeNull();
  });

  it('reports reasoning only once thinking content exists', () => {
    const message = makeMessage({ thinkingContent: 'Weighing the options' });
    expect(deriveAssistantActivity(message, true)).toMatchObject({
      state: 'thinking',
      active: true,
    });
  });

  it('reports writing once text is streaming', () => {
    const message = makeMessage({ content: [{ type: 'text', text: 'Here is the answer' }] });
    expect(deriveAssistantActivity(message, true)).toMatchObject({
      state: 'writing',
      active: true,
    });
  });

  it('reports tool execution from a real in-flight tool call', () => {
    const message = makeMessage({ toolCalls: [searchCall('executing')] });
    expect(deriveAssistantActivity(message, true)).toMatchObject({
      state: 'tool',
      label: 'Searching',
      detail: 'Web Search',
      active: true,
    });
  });

  it('never reports an activity the turn did not reach', () => {
    // A completed turn with no reasoning and no tools stays quiet.
    const message = makeMessage({ status: 'complete', latency: 900, _clock: 3 });
    expect(deriveAssistantActivity(message, false)).toBeNull();
  });

  it('summarises finished turns with measured latency', () => {
    const message = makeMessage({
      status: 'complete',
      latency: 12_400,
      thinkingContent: 'Drafted a plan',
    });
    expect(deriveAssistantActivity(message, false)).toEqual({
      state: 'done',
      elapsedSeconds: 12,
      active: false,
    });
  });

  it('reports cancellation instead of leaving a stale working state', () => {
    const message = makeMessage({ status: 'cancelled', latency: 3_100 });
    expect(deriveAssistantActivity(message, true)).toEqual({
      state: 'cancelled',
      elapsedSeconds: 3,
      active: false,
    });
  });

  it('stays quiet on errors so the message error card owns the message', () => {
    const message = makeMessage({ status: 'error' });
    expect(deriveAssistantActivity(message, false)).toBeNull();
  });
});

describe('deriveSearchActivity', () => {
  it('returns null for a turn that never searched', () => {
    expect(deriveSearchActivity(makeMessage(), true)).toBeNull();
  });

  it('is searching only while a search call is in flight', () => {
    const message = makeMessage({ toolCalls: [searchCall('executing')] });
    expect(deriveSearchActivity(message, true)).toMatchObject({
      searching: true,
      query: 'vector databases',
    });
  });

  it('stops reporting a search once the call finishes', () => {
    const message = makeMessage({
      toolCalls: [searchCall('completed')],
      webSearchResults: [source],
    });
    const activity = deriveSearchActivity(message, true);
    expect(activity).toMatchObject({ searching: false, progress: 1, completed: 1 });
    expect(activity?.sources).toHaveLength(1);
  });

  it('reports no search for a cancelled stream even with an unfinished call', () => {
    const message = makeMessage({
      status: 'cancelled',
      toolCalls: [searchCall('executing')],
    });
    expect(deriveSearchActivity(message, false)?.searching).toBe(false);
  });

  it('tracks progress across several searches', () => {
    const message = makeMessage({
      toolCalls: [
        searchCall('completed', 'first'),
        { ...searchCall('completed', 'second'), id: 'call-2' },
        { ...searchCall('executing', 'third'), id: 'call-3' },
        { ...searchCall('executing', 'fourth'), id: 'call-4' },
      ],
    });
    const activity = deriveSearchActivity(message, true);
    expect(activity?.searching).toBe(true);
    expect(activity?.progress).toBe(0.5);
  });
});
