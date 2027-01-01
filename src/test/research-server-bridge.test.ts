import { describe, it, expect, vi } from 'vitest';

import type { ResearchEvent } from '../research/types';
import type { LiveResearchEvent } from '../research/event-bus';

const bridge = vi.hoisted(() => ({ events: [] as ResearchEvent[] }));

vi.mock('../web/tools', () => ({
  executeWebTool: async () => {
    const { publishResearchEvent } = await import('../research/event-bus');
    for (const event of bridge.events) {
      publishResearchEvent(event, event.data?.conversationId as string | undefined);
    }
    return { output: 'Search completed.', isError: false };
  },
}));

const event = (id: string, message: string, conversationId: string): ResearchEvent => ({
  id,
  runId: 'research-1',
  seq: 1,
  type: 'STAGE_CHANGED',
  at: 1,
  message,
  stage: 'researching',
  data: { conversationId },
});

describe('server research event bridge', () => {
  it('forwards research events to the run and filters other conversations', async () => {
    const { ServerToolExecutor } = await import('../server/tools/server-tool-executor');
    const received: LiveResearchEvent[] = [];
    bridge.events = [
      event('evt-1', 'Opening a source.', 'conv-1'),
      event('evt-2', 'A different conversation.', 'conv-2'),
    ];

    const result = await new ServerToolExecutor().executeTool(
      {
        id: 'call-1',
        toolName: 'web_search',
        arguments: { query: 'research' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      {
        webSearchEnabled: true,
        onResearchEvent: (research) => received.push(research),
      },
    );

    expect(result.isError).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0].id).toBe('evt-1');
    expect(received[0].conversationId).toBe('conv-1');
    expect(received[0].stage).toBe('researching');
    expect(received[0].message).toBe('Opening a source.');
  });

  it('does not subscribe when the run has no research event listener', async () => {
    const { ServerToolExecutor } = await import('../server/tools/server-tool-executor');
    const received: LiveResearchEvent[] = [];
    bridge.events = [event('evt-3', 'No listener.', 'conv-1')];

    const result = await new ServerToolExecutor().executeTool(
      {
        id: 'call-2',
        toolName: 'web_search',
        arguments: { query: 'research' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      { webSearchEnabled: true },
    );

    expect(result.isError).toBe(false);
    expect(received).toHaveLength(0);
  });
});
