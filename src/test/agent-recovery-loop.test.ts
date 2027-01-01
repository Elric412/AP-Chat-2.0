// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolCall, ToolResult } from '../types/messages';
import { allToolDefinitions } from '../tools/registry';

// ─── Scripted provider edge ─────────────────────────────────────────
// The real loop runs; only the provider and the tool's work are fake.
const harness = vi.hoisted(() => ({
  turns: [] as Array<{
    text?: string;
    toolCalls?: Array<{ id: string; toolName: string; arguments: unknown }>;
  }>,
  messages: [] as StreamMessage[][],
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream(_key: string, request: { messages: StreamMessage[] }) {
      harness.messages.push(request.messages.map((message) => ({ ...message })));
      const turn = harness.turns.shift();
      if (!turn) {
        yield { type: 'delta_text', content: 'No more scripted turns.' };
        return;
      }
      if (turn.text) yield { type: 'delta_text', content: turn.text };
      for (const call of turn.toolCalls ?? []) {
        yield { type: 'tool_call', toolCall: call };
      }
    },
  }),
}));

vi.mock('../vault/vault-manager', () => ({
  getDecryptedKey: async () => 'test-key',
}));

vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

/** A registered tool whose implementation always fails the same way. */
function failingTool(name: string): AgentTool {
  const definition = allToolDefinitions().find((candidate) => candidate.name === name);
  if (!definition) throw new Error(`no registered definition for ${name}`);
  return {
    definition,
    execute: async (call: ToolCall): Promise<ToolResult> => ({
      toolCallId: call.id,
      output: 'missing required argument "path"',
      isError: true,
    }),
  };
}

function userTexts(): string {
  return harness.messages
    .flat()
    .filter((message) => message.role === 'user')
    .flatMap((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')))
    .join('\n');
}

afterEach(() => {
  harness.turns = [];
  harness.messages = [];
});

describe('recovery in the agent loop', () => {
  it('names a concrete strategy and escalates to a new mechanism instead of repeating itself', async () => {
    const failingCalls = [
      { id: 'call_a', toolName: 'read_file', arguments: { path: 'a.txt' } },
      { id: 'call_b', toolName: 'read_file', arguments: { path: 'b.txt' } },
    ];
    harness.turns = [
      { toolCalls: failingCalls },
      { toolCalls: failingCalls.map((call) => ({ ...call, id: `${call.id}_again` })) },
      { text: 'Those files could not be read.' },
    ];
    const controller = new AbortController();

    await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: DEFAULT_PARAMETERS,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'test' }] },
        { role: 'user', content: [{ type: 'text', text: 'read both files' }] },
      ],
      tools: [failingTool('read_file')],
      context: { conversationId: 'conv-recovery', signal: controller.signal, emit: () => undefined },
      maxIterations: 6,
      nativeTools: true,
      signal: controller.signal,
    });

    const prompts = userTexts();
    // A MISSING_ARGUMENT failure starts with the cheapest correction: ask for
    // the value rather than rewording the call.
    expect(prompts).toContain('[recovery:slot_fill]');
    expect(prompts).toContain('specific missing value');
    // The same mechanism must not be proposed twice; the next strategy is used.
    expect(prompts).toContain('[recovery:repair_arguments]');
    expect(prompts).not.toContain('[replan]');
  });

  it('stops a run that fails one call per turn instead of spending its whole budget', async () => {
    // One failing call per turn is never "clustered", so the recovery
    // controller never fires. This is the shape that used to run to the
    // iteration cap and only then fail: minutes of retries, no answer.
    harness.turns = [
      ...Array.from({ length: 3 }, (_, index) => ({
        toolCalls: [{
          id: `call_${index}`,
          toolName: 'read_file',
          arguments: { path: `file_${index}.txt` },
        }],
      })),
      { text: 'Nothing could be read. ## Not finished — every read_file call failed.' },
    ];
    const controller = new AbortController();

    const result = await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: DEFAULT_PARAMETERS,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'test' }] },
        { role: 'user', content: [{ type: 'text', text: 'summarise these files' }] },
      ],
      tools: [failingTool('read_file')],
      context: { conversationId: 'conv-watchdog', signal: controller.signal, emit: () => undefined },
      maxIterations: 12,
      nativeTools: true,
      signal: controller.signal,
    });

    // Three failing turns, then the closing answer — not the twelve allowed.
    expect(result.iterations).toBeLessThanOrEqual(5);
    expect(result.stopReason).toBe('stuck');
    // The run was told what was blocked before it was stopped.
    const prompts = userTexts();
    expect(prompts).toContain('[stuck]');
    expect(prompts).toContain('read_file');
    // …and it still ends in prose naming the blocked step.
    expect(result.text).toContain('## Not finished');
  });

  it('stops when a single streak spends the failed-call ceiling', async () => {
    // Many failures per turn reach the ceiling before the turn limit, so a run
    // that fans out broken calls cannot burn the budget either.
    harness.turns = [
      {
        toolCalls: [1, 2, 3].map((index) => ({
          id: `burst_a_${index}`,
          toolName: 'read_file',
          arguments: { path: `a${index}.txt` },
        })),
      },
      {
        toolCalls: [1, 2, 3].map((index) => ({
          id: `burst_b_${index}`,
          toolName: 'read_file',
          arguments: { path: `b${index}.txt` },
        })),
      },
      { text: 'The files are unavailable. ## Not finished — reads fail.' },
    ];
    const controller = new AbortController();

    const result = await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: DEFAULT_PARAMETERS,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'test' }] },
        { role: 'user', content: [{ type: 'text', text: 'read all six files' }] },
      ],
      tools: [failingTool('read_file')],
      context: { conversationId: 'conv-watchdog-burst', signal: controller.signal, emit: () => undefined },
      maxIterations: 12,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(result.stopReason).toBe('stuck');
    expect(result.toolInvocations).toHaveLength(6);
    expect(result.text).toContain('## Not finished');
  });

  it('tracks validation failure details, triggers recovery, and avoids raw JSON slicing in fallback summaries', async () => {
    const writeDef = allToolDefinitions().find((candidate) => candidate.name === 'write_file')!;
    const writeTool: AgentTool = {
      definition: writeDef,
      execute: async (call: ToolCall): Promise<ToolResult> => ({
        toolCallId: call.id,
        output: JSON.stringify({
          path: String(call.arguments?.path ?? 'out.txt'),
          bytes: 42,
          lines: 3,
          created: true,
          updated: false,
          changedFiles: [String(call.arguments?.path ?? 'out.txt')],
        }),
        isError: false,
      }),
    };

    harness.turns = [
      {
        toolCalls: [
          { id: 'c_ok', toolName: 'write_file', arguments: { path: 'rate-limiter/a.lua', content: 'return 1' } },
        ],
      },
      {
        toolCalls: [
          { id: 'c_bad_1', toolName: 'write_file', arguments: { path: { nested: true }, content: 'x' } },
          { id: 'c_bad_2', toolName: 'write_file', arguments: { path: { nested: true }, content: 'y' } },
        ],
      },
      {
        toolCalls: [
          { id: 'c_bad_3', toolName: 'write_file', arguments: { path: { nested: true }, content: 'z' } },
        ],
      },
      {
        toolCalls: [
          { id: 'c_bad_4', toolName: 'write_file', arguments: { path: { nested: true }, content: 'w' } },
        ],
      },
      { text: '' },
    ];
    const controller = new AbortController();

    const result = await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: DEFAULT_PARAMETERS,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'test' }] },
        { role: 'user', content: [{ type: 'text', text: 'write files' }] },
      ],
      tools: [writeTool],
      context: { conversationId: 'conv-validation-fallback', signal: controller.signal, emit: () => undefined },
      maxIterations: 10,
      nativeTools: true,
      signal: controller.signal,
    });

    const prompts = userTexts();
    expect(prompts).toContain('[recovery:repair_arguments]');
    expect(prompts).toContain('[stuck]');
    expect(prompts).toContain('"path" must be a string');
    expect(prompts).not.toContain('no error text was returned');
    expect(result.stopReason).toBe('stuck');
    expect(result.text).toContain('Completed tool execution summary:');
    expect(result.text).toContain('wrote rate-limiter/a.lua (3 lines)');
    expect(result.text).toContain('## Not finished');
    expect(result.text).not.toContain('Expected schema for "write_file"');
    expect(result.text).not.toContain('[tool_validation_error');
  });
});
