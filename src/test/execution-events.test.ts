import { describe, expect, it } from 'vitest';

import type { ToolCall, ToolResult } from '../types/messages';
import {
  EXECUTION_EVENT_LIMIT,
  formatDuration,
  makeExecutionEvent,
  mergeExecutionEvent,
  parseToolOutput,
  sortExecutionEvents,
  sourceDiscoveredEvents,
  taskFinishedEvent,
  toolResultEvent,
  toolStartedEvent,
  type ExecutionEvent,
} from '../lib/execution-events';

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

describe('execution events', () => {
  it('merges a start and its completion into one evolving event', () => {
    let events = [toolStartedEvent(call, 'run-1', 1000)];
    expect(events[0].status).toBe('running');
    expect(events[0].label).toBe('Running command');

    events = mergeExecutionEvent(events, toolResultEvent(call, result, 'run-1', 3400, 1000));

    expect(events).toHaveLength(1);
    expect(events[0].status).toBe('success');
    expect(events[0].durationMs).toBe(2400);
    expect(events[0].kind).toBe('tool_completed');
    expect(events[0].metadata?.toolCallId).toBe('call-1');
  });

  it('never lets a late duplicate start downgrade a finished event', () => {
    let events = [toolStartedEvent(call, 'run-1', 1000)];
    events = mergeExecutionEvent(events, toolResultEvent(call, result, 'run-1', 3400, 1000));
    const afterLateStart = mergeExecutionEvent(events, toolStartedEvent(call, 'run-1', 1500));

    expect(afterLateStart).toHaveLength(1);
    expect(afterLateStart[0].status).toBe('success');
    expect(afterLateStart[0].durationMs).toBe(2400);
  });

  it('creates one finished event when the completion arrives without a start', () => {
    const events = mergeExecutionEvent(
      [],
      toolResultEvent(call, result, 'run-1', 4200),
    );
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe('success');
    expect(events[0].durationMs).toBeUndefined();
  });

  it('keeps concurrent tool executions isolated by call id', () => {
    const otherCall: ToolCall = {
      id: 'call-2',
      toolName: 'web_search',
      arguments: { query: 'whirl composer' },
      status: 'executing',
    };
    let events = mergeExecutionEvent([], toolStartedEvent(call, 'run-1', 1000));
    events = mergeExecutionEvent(events, toolStartedEvent(otherCall, 'run-1', 1100));

    expect(events).toHaveLength(2);
    expect(events.map((event) => event.id)).toEqual([
      'tool:run-1:call-1',
      'tool:run-1:call-2',
    ]);
  });

  it('sorts out-of-order delivery by timestamp without dropping anything', () => {
    const later = makeExecutionEvent({
      id: 'b',
      kind: 'tool_completed',
      executionId: 'run-1',
      label: 'later',
      at: 300,
      status: 'success',
    });
    const earlier = makeExecutionEvent({
      id: 'a',
      kind: 'task_started',
      executionId: 'run-1',
      label: 'earlier',
      at: 100,
      status: 'running',
    });

    expect(sortExecutionEvents([later, earlier]).map((event) => event.id)).toEqual(['a', 'b']);
  });

  it('maps real search results to deduplicated source events', () => {
    const searchResult: ToolResult = {
      toolCallId: 'search-1',
      isError: false,
      output: {},
      searchResults: [
        {
          title: 'Whirl',
          url: 'https://example.com/whirl',
          snippet: 'A composer',
          source: 'Example',
          fetchedAt: 1,
        },
        {
          title: 'Composer',
          url: 'https://example.com/composer',
          snippet: 'Architecture',
          source: 'Example',
          fetchedAt: 2,
        },
      ],
    };

    const first = sourceDiscoveredEvents(searchResult, 'run-1', 500);
    expect(first).toHaveLength(2);
    const second = sourceDiscoveredEvents(searchResult, 'run-1', 900);
    expect(second.map((event) => event.id)).toEqual(first.map((event) => event.id));
  });

  it('bounds a long run without losing its newest events', () => {
    let events: ExecutionEvent[] = [];
    for (let index = 0; index < EXECUTION_EVENT_LIMIT + 8; index += 1) {
      events = mergeExecutionEvent(
        events,
        makeExecutionEvent({
          id: `event-${index}`,
          kind: 'tool_progress',
          executionId: 'run-1',
          label: `step ${index}`,
          at: index,
        }),
      );
    }
    expect(events).toHaveLength(EXECUTION_EVENT_LIMIT);
    expect(events[events.length - 1].label).toBe(`step ${EXECUTION_EVENT_LIMIT + 7}`);
  });

  it('marks a failed tool with a failed terminal state', () => {
    const failed: ToolResult = {
      toolCallId: 'call-1',
      isError: true,
      output: 'command not found',
    };
    let events = [toolStartedEvent(call, 'run-1', 1000)];
    events = mergeExecutionEvent(events, toolResultEvent(call, failed, 'run-1', 2000, 1000));
    expect(events[0].status).toBe('failed');
    expect(events[0].kind).toBe('tool_failed');
  });

  it('maps a finished run to a single terminal event', () => {
    const event = taskFinishedEvent('run-1', 'cancelled', 5000);
    expect(event.kind).toBe('task_cancelled');
    expect(event.status).toBe('cancelled');
    expect(event.durationMs).toBeUndefined();
  });

  it('separates stdout and stderr only when the result provides them', () => {
    const view = parseToolOutput(result.output);
    expect(view.stdout).toBe('3 passed');
    expect(view.stderr).toBe('');
    expect(view.exitCode).toBe(0);
    expect(view.durationMs).toBe(2400);
    expect(view.text).toBe('');
    expect(view.diffs).toEqual([]);
  });

  it('reads a real unified diff out of a tool result', () => {
    const diff = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      '-old',
      '+new',
      '+extra',
    ].join('\n');
    const view = parseToolOutput({ path: 'src/a.ts', diff });
    expect(view.diffs).toHaveLength(1);
    expect(view.diffs[0].path).toBe('src/a.ts');
    expect(view.diffs[0].diff).toContain('+extra');
  });

  it('formats durations without fake precision', () => {
    expect(formatDuration(240)).toBe('240ms');
    expect(formatDuration(2400)).toBe('2.4s');
    expect(formatDuration(65_000)).toBe('1m 5s');
    expect(formatDuration(undefined)).toBeNull();
  });
});
