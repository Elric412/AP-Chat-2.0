// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import { callSignature } from '../agent/validate';
import { AgentTaskRuntime, InMemoryTaskStateStore } from '../agent/task-runtime';
import { runManager } from '../server/runtime/run-manager';

// The runner is exercised through its real loop; only the provider edge is fake.
const harness = vi.hoisted(() => ({
  turns: [] as Array<{
    text: string;
    toolCalls?: Array<{ id: string; toolName: string; arguments: unknown }>;
  }>,
  messages: [] as StreamMessage[][],
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream(_key: string, request: { messages: StreamMessage[] }) {
      harness.messages.push(request.messages.map((m) => ({ ...m })));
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

vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => 'test-key' }));
vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

function tool(
  definition: Pick<ToolDefinition, 'name' | 'description' | 'parameters'> & Partial<ToolDefinition>,
  execute: (call: ToolCall) => Promise<ToolResult>,
): AgentTool {
  return {
    definition: { requiresApproval: false, ...definition },
    execute: (call) => execute(call),
  };
}

function run(tools: AgentTool[], overrides: Partial<Parameters<typeof runAgent>[0]> = {}) {
  const controller = new AbortController();
  return runAgent({
    provider: 'openai',
    model: 'test-model',
    parameters: DEFAULT_PARAMETERS,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'test' }] },
      { role: 'user', content: [{ type: 'text', text: 'do the task' }] },
    ],
    tools,
    context: { conversationId: 'conv-1', signal: controller.signal, emit: () => undefined },
    maxIterations: 3,
    nativeTools: true,
    signal: controller.signal,
    ...overrides,
  });
}

afterEach(() => {
  harness.turns = [];
  harness.messages = [];
});

describe('resume without replaying side effects', () => {
  it('reuses a recorded non-idempotent external result instead of executing again', async () => {
    const execute = vi.fn(async (call: ToolCall): Promise<ToolResult> => ({
      toolCallId: call.id,
      output: 'duplicate charge created',
      isError: false,
    }));
    const send = tool(
      {
        name: 'send_report',
        description: 'Sends a report to an external system.',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        sideEffect: 'external',
        retryPolicy: { maxAttempts: 1, retryable: false, idempotent: false },
      },
      execute,
    );

    harness.turns = [
      { text: '', toolCalls: [{ id: 'c1', toolName: 'send_report', arguments: { id: '42' } }] },
      { text: 'Report already delivered.' },
    ];

    const result = await run([send], {
      priorInvocations: [{
        signature: callSignature('send_report', { id: '42' }),
        toolName: 'send_report',
        output: 'delivered:ok (receipt 7781)',
        isError: false,
      }],
    });

    expect(execute).not.toHaveBeenCalled();
    expect(result.invocations).toHaveLength(1);
    expect(result.invocations[0].status).toBe('reused');
    expect(result.invocations[0].outputSummary).toContain('delivered:ok');
    expect(result.toolInvocations[0].result.output).toContain('NOT executed again');

    // The model receives the recorded observation, so it can continue honestly.
    const followUp = harness.messages[1].map((m) => JSON.stringify(m.content)).join('\n');
    expect(followUp).toContain('receipt 7781');
  });

  it('re-executes sandbox effects, because that state was lost on restart', async () => {
    const execute = vi.fn(async (call: ToolCall): Promise<ToolResult> => ({
      toolCallId: call.id,
      output: 'Successfully wrote 12 bytes to "notes.txt".',
      isError: false,
    }));
    const write = tool(
      {
        name: 'write_file',
        description: 'Writes a file in the sandbox.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
        sideEffect: 'filesystem',
        retryPolicy: { maxAttempts: 1, retryable: false, idempotent: false },
      },
      execute,
    );

    harness.turns = [
      { text: '', toolCalls: [{ id: 'c1', toolName: 'write_file', arguments: { path: 'notes.txt', content: 'hello' } }] },
      { text: 'Done.' },
    ];

    const result = await run([write], {
      priorInvocations: [{
        signature: callSignature('write_file', { path: 'notes.txt', content: 'hello' }),
        toolName: 'write_file',
        output: 'Successfully wrote 12 bytes to "notes.txt".',
        isError: false,
      }],
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.invocations[0].status).toBe('success');
  });
});

describe('task-level idempotency ledger', () => {
  it('keeps completed calls across a resume and deduplicates by signature', async () => {
    const store = new InMemoryTaskStateStore();
    const init = {
      goal: 'Produce a report with current figures.',
      store,
      agentMode: true,
    };
    const task = await AgentTaskRuntime.create({ ...init, canWebSearch: true, canExecuteCode: false, canUseFiles: false });
    await task.start();

    const signature = callSignature('send_report', { id: '42' });
    await task.recordCompletedCall({ signature, toolName: 'send_report', output: 'delivered:ok', isError: false });
    await task.recordCompletedCall({ signature, toolName: 'send_report', output: 'delivered:ok (retry)', isError: false });
    await task.recordCompletedCall({ signature: 'other:1', toolName: 'web_search', output: 'results', isError: false });

    const resumed = await AgentTaskRuntime.resume(task.id, init);
    expect(resumed).not.toBeNull();
    const prior = resumed!.priorCalls;
    expect(prior).toHaveLength(2);
    expect(prior.find((call) => call.signature === signature)?.output).toBe('delivered:ok (retry)');
  });
});

describe('approval audit trail', () => {
  it('records a timeout as a non-approval so it can never read as consent', async () => {
    const spy = vi.spyOn(runManager, 'appendEvent');
    const approved = await runManager.requestApproval(
      'run-timeout',
      'call-timeout',
      { toolName: 'reset_sandbox', reason: 'destructive' },
      5,
    );
    expect(approved).toBe(false);
    const resolved = spy.mock.calls.find(([, type]) => type === 'tool_approval_resolved');
    expect(resolved?.[1]).toBe('tool_approval_resolved');
    expect(resolved?.[2]).toMatchObject({ approved: false, outcome: 'timeout', toolCallId: 'call-timeout' });
    spy.mockRestore();
  });

  it('records an explicit decision and an abort with their real outcome', async () => {
    const spy = vi.spyOn(runManager, 'appendEvent');

    const pending = runManager.requestApproval('run-ok', 'call-ok', { toolName: 'reset_sandbox', reason: 'destructive' }, 5_000);
    expect(runManager.resolveApproval('run-ok', 'call-ok', true)).toBe(true);
    await expect(pending).resolves.toBe(true);

    const controller = new AbortController();
    const aborted = runManager.requestApproval(
      'run-abort',
      'call-abort',
      { toolName: 'reset_sandbox', reason: 'destructive' },
      5_000,
      controller.signal,
    );
    controller.abort();
    await expect(aborted).resolves.toBe(false);

    const outcomes = spy.mock.calls
      .filter(([, type]) => type === 'tool_approval_resolved')
      .map(([, , payload]) => (payload as { outcome: string }).outcome);
    expect(outcomes).toContain('approved');
    expect(outcomes).toContain('aborted');
    spy.mockRestore();
  });

  it('refuses a second resolve for the same call', async () => {
    const spy = vi.spyOn(runManager, 'appendEvent');
    const pending = runManager.requestApproval('run-once', 'call-once', { toolName: 'reset_sandbox', reason: 'x' }, 5_000);
    expect(runManager.resolveApproval('run-once', 'call-once', false)).toBe(true);
    expect(runManager.resolveApproval('run-once', 'call-once', true)).toBe(false);
    await expect(pending).resolves.toBe(false);
    spy.mockRestore();
  });
});
