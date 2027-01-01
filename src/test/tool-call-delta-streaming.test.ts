// @vitest-environment jsdom
/**
 * Tool-call arguments arrive as fragments. The adapter reports them as
 * structured deltas, the runner exposes assembly progress, and only the
 * completed tool_call is ever executed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentEvent, AgentTool } from '../agent/types';
import type { ToolCall, ToolResult } from '../types/messages';
import type { ToolDefinition } from '../types/tools';

const harness = vi.hoisted(() => ({ turns: [] as Array<'fragments' | 'final'> }));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream() {
      const turn = harness.turns.shift();
      if (turn === 'fragments') {
        yield { type: 'tool_call_delta', toolCall: { id: 'call_1', toolName: 'read_file', argumentsDelta: '{"pa', index: 0 } };
        yield { type: 'tool_call_delta', toolCall: { id: 'call_1', toolName: 'read_file', argumentsDelta: 'th":', index: 0 } };
        yield { type: 'tool_call_delta', toolCall: { id: 'call_1', toolName: 'read_file', argumentsDelta: '"a.ts"}', index: 0 } };
        yield {
          type: 'tool_call',
          toolCall: { id: 'call_1', toolName: 'read_file', arguments: { path: 'a.ts' }, rawArguments: '{"path":"a.ts"}', status: 'pending_approval' },
        };
        yield { type: 'message_end', finishReason: 'tool_calls' };
        return;
      }
      yield { type: 'delta_text', content: 'Read complete.' };
      yield { type: 'message_end', finishReason: 'stop' };
    },
  }),
}));

vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => 'test-key' }));
vi.mock('../engine/resilience', () => ({ getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }) }));

import { runAgent } from '../agent/runner';

function fileTool(onCall: (call: ToolCall) => void): AgentTool {
  const definition: ToolDefinition = {
    name: 'read_file',
    description: 'read file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    requiresApproval: false,
  };
  return {
    definition,
    execute: async (call): Promise<ToolResult> => {
      onCall(call);
      return { toolCallId: call.id, output: 'contents', isError: false };
    },
  };
}

afterEach(() => {
  harness.turns = [];
});

describe('incremental tool-call streaming', () => {
  it('shows assembly progress, never runs partial JSON, and executes exactly one complete call', async () => {
    harness.turns = ['fragments', 'final'];
    const events: AgentEvent[] = [];
    const executed: ToolCall[] = [];
    const controller = new AbortController();
    const result = await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: DEFAULT_PARAMETERS,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'test' }] },
        { role: 'user', content: [{ type: 'text', text: 'Read a.ts.' }] },
      ],
      tools: [fileTool((call) => executed.push(call))],
      context: {
        conversationId: 'conv-stream',
        signal: controller.signal,
        emit: (event) => events.push(event),
      },
      maxIterations: 4,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(result.text).toContain('Read complete.');
    const assembling = events.filter((event) => event.type === 'tool_call_assembling');
    expect(assembling.length).toBeGreaterThanOrEqual(1);
    expect(assembling[0]).toMatchObject({ callId: 'call_1', toolName: 'read_file' });

    // No partial JSON text leaks into assistant prose.
    const streamedText = events.filter((event) => event.type === 'text_delta').map((event) => event.text).join('');
    expect(streamedText).not.toContain('{"pa');
    expect(streamedText).not.toContain('argumentsDelta');

    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({ id: 'call_1', toolName: 'read_file', arguments: { path: 'a.ts' } });
  });
});
