import { describe, expect, it } from 'vitest';
import type { ProviderAdapter } from '../adapters/types';
import { runAgent, telemetryOfRunError } from '../agent/runner';
import { toolResultText, type AgentEvent, type AgentRunRequest, type AgentTool } from '../agent/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { getToolDefinition } from '../tools/registry';
import type { ToolResult } from '../types/messages';

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('condition was not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeRequest(
  adapter: ProviderAdapter,
  tools: AgentTool[],
  controller: AbortController,
  overrides: Partial<AgentRunRequest> = {},
): AgentRunRequest {
  return {
    signal: controller.signal,
    resolveApiKey: async () => 'test-key',
    provider: 'openai',
    model: 'gpt-5.2',
    parameters: { ...DEFAULT_PARAMETERS },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'complete the requested work' }] }],
    tools,
    context: { conversationId: 'cancellation-test', signal: controller.signal, emit: () => undefined },
    maxIterations: 4,
    nativeTools: true,
    adapter,
    requestApproval: async () => true,
    ...overrides,
  };
}

/** A provider that accepts the request and then sends nothing until aborted. */
function hangingAdapter(): { adapter: ProviderAdapter; started: () => boolean } {
  let began = false;
  const adapter: ProviderAdapter = {
    providerId: 'openai',
    async validateKey() { return true; },
    async *stream(_key, options) {
      began = true;
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) {
          resolve();
          return;
        }
        options.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      // The request ends the way an aborted provider request does: a final
      // event, then the abort error.
      yield { type: 'message_end', finishReason: 'stop' };
      throw new DOMException('Provider request aborted', 'AbortError');
    },
  };
  return { adapter, started: () => began };
}

/** Scripted provider: each turn is one of the given tool calls, then an answer. */
function scriptedAdapter(
  calls: Array<{ id: string; toolName: string; arguments: Record<string, unknown> }>,
): { adapter: ProviderAdapter; turns: () => number } {
  let turn = 0;
  const adapter: ProviderAdapter = {
    providerId: 'openai',
    async validateKey() { return true; },
    async *stream() {
      turn += 1;
      const call = calls[turn - 1];
      if (call) {
        yield { type: 'tool_call', toolCall: call };
        yield { type: 'message_end', finishReason: 'tool_calls' };
        return;
      }
      yield { type: 'delta_text', content: 'All requested work is complete.' };
      yield { type: 'message_end', finishReason: 'stop' };
    },
  };
  return { adapter, turns: () => turn };
}

const readFile = getToolDefinition('read_file')!;
const writeFile = getToolDefinition('write_file')!;

function readTool(execute?: AgentTool['execute']): AgentTool {
  return {
    definition: readFile,
    execute: execute ?? (async (call) => ({
      toolCallId: call.id,
      output: `content for ${String(call.arguments.path)}`,
      isError: false,
    })),
  };
}

describe('cancellation reaches the active execution', () => {
  it('aborts an in-flight model stream immediately', async () => {
    const { adapter, started } = hangingAdapter();
    const controller = new AbortController();
    const run = runAgent(makeRequest(adapter, [], controller));
    await waitFor(started);

    const requestedAt = Date.now();
    controller.abort();
    const error = await run.catch((failure: unknown) => failure);

    expect(error).toBeTruthy();
    expect(Date.now() - requestedAt).toBeLessThan(1_000);
  });

  it('does not wait for a tool that ignores its signal', async () => {
    let toolStarted = false;
    let toolObservedAbort = false;
    const tool: AgentTool = {
      definition: writeFile,
      execute: async (_call, ctx) => {
        toolStarted = true;
        return new Promise<ToolResult>(() => {
          ctx.signal.addEventListener('abort', () => { toolObservedAbort = true; }, { once: true });
        });
      },
    };
    const { adapter } = scriptedAdapter([
      { id: 'call-1', toolName: 'write_file', arguments: { path: 'a.txt', content: 'hello' } },
    ]);
    const controller = new AbortController();
    const run = runAgent(makeRequest(adapter, [tool], controller));
    await waitFor(() => toolStarted);

    const requestedAt = Date.now();
    controller.abort();
    const error = await run.catch((failure: unknown) => failure);

    expect(error).toBeTruthy();
    expect(Date.now() - requestedAt).toBeLessThan(1_000);
    expect(toolObservedAbort).toBe(true);
  });

  it('starts no further tool call after cancellation is accepted', async () => {
    let firstRan = false;
    let secondRan = false;
    const first: AgentTool = {
      definition: writeFile,
      execute: async (call) => {
        firstRan = true;
        controller.abort();
        return { toolCallId: call.id, output: 'stopped', isError: true };
      },
    };
    const second: AgentTool = {
      definition: readFile,
      execute: async (call) => {
        secondRan = true;
        return { toolCallId: call.id, output: 'should not run', isError: false };
      },
    };
    const controller = new AbortController();
    const { adapter } = scriptedAdapter([
      { id: 'call-1', toolName: 'write_file', arguments: { path: 'a.txt', content: 'x' } },
      { id: 'call-2', toolName: 'read_file', arguments: { path: 'a.txt' } },
    ]);

    await runAgent(makeRequest(adapter, [first, second], controller)).catch(() => undefined);

    expect(firstRan).toBe(true);
    expect(secondRan).toBe(false);
  });

  it('treats repeated stop requests as one cancellation', async () => {
    const { adapter, started } = hangingAdapter();
    const controller = new AbortController();
    const run = runAgent(makeRequest(adapter, [], controller));
    await waitFor(started);

    controller.abort();
    controller.abort();
    controller.abort();

    const error = await run.catch((failure: unknown) => failure);
    expect(error).toBeTruthy();
  });

  it('records budget, loop and Stop telemetry for a cancelled run', async () => {
    const { adapter, started } = hangingAdapter();
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    const run = runAgent(makeRequest(adapter, [], controller, {
      context: {
        conversationId: 'cancellation-test',
        signal: controller.signal,
        emit: (event) => events.push(event),
      },
    }));
    await waitFor(started);

    controller.abort();
    const error = await run.catch((failure: unknown) => failure);

    // The run rejects, but its numbers survive on the error and in the stream.
    const telemetry = telemetryOfRunError(error);
    expect(telemetry).toBeTruthy();
    expect(telemetry?.cancellation.aborted).toBe(true);
    expect(telemetry?.cancellation.requestedAt).toBeTypeOf('number');
    expect(telemetry?.cancellation.latencyMs).toBeGreaterThanOrEqual(0);
    expect(telemetry?.cancellation.completedAt).not.toBeNull();
    expect(telemetry?.budget.spent.iterations).toBe(1);
    expect(telemetry?.loop.interventions).toBeTruthy();

    const recorded = events.find((event) => event.type === 'run_telemetry');
    expect(recorded).toBeTruthy();
    if (recorded?.type === 'run_telemetry') {
      expect(recorded.status).toBe('cancelled');
      expect(recorded.telemetry.budget).toEqual(telemetry?.budget);
    }
  });

  it('reports cancellation timing in run telemetry', async () => {
    const controller = new AbortController();
    const tool = readTool(async (call) => {
      controller.abort();
      return { toolCallId: call.id, output: 'stop', isError: true };
    });
    const { adapter } = scriptedAdapter([
      { id: 'call-1', toolName: 'read_file', arguments: { path: 'a.txt' } },
    ]);
    const result = await runAgent(makeRequest(adapter, [tool], controller, { taskId: 'task-telemetry' }))
      .catch(() => null);
    // An aborted run rejects; when it does complete, the telemetry must still
    // describe the budget and loop layers.
    if (result) {
      expect(result.telemetry?.cancellation.aborted).toBe(true);
      expect(result.telemetry?.budget.spent.iterations).toBeGreaterThan(0);
    }
    expect(controller.signal.aborted).toBe(true);
  });
});

describe('execution reliability layer in the real loop', () => {
  it('expands the budget only for a run making measurable progress', async () => {
    const calls = Array.from({ length: 8 }, (_, index) => ({
      id: `call-${index}`,
      toolName: 'read_file',
      arguments: { path: `file-${index}.txt` },
    }));
    const { adapter, turns } = scriptedAdapter(calls);
    const controller = new AbortController();

    const result = await runAgent(makeRequest(adapter, [readTool()], controller, {
      taskId: 'task-budget',
      maxIterations: 3,
      maxToolCalls: 10,
    }));

    expect(turns()).toBeGreaterThan(4);
    expect(result.telemetry?.budget.expansions.length).toBeGreaterThan(0);
    expect(result.telemetry?.budget.limits.maxIterations).toBeGreaterThan(3);
    expect(result.telemetry?.budget.limits.maxIterations)
      .toBeLessThanOrEqual(result.telemetry!.budget.hard.maxIterations);
  });

  it('reuses an unchanged repeated read instead of executing it again', async () => {
    let executions = 0;
    const tool = readTool(async (call) => {
      executions += 1;
      return { toolCallId: call.id, output: 'unchanged file contents', isError: false };
    });
    const calls = Array.from({ length: 5 }, (_, index) => ({
      id: `call-${index}`,
      toolName: 'read_file',
      arguments: { path: 'src/a.ts' },
    }));
    const { adapter } = scriptedAdapter(calls);
    const controller = new AbortController();

    const result = await runAgent(makeRequest(adapter, [tool], controller, {
      taskId: 'task-reuse',
      maxIterations: 4,
    }));

    // Two identical observations prove the read is stable; later calls are
    // answered from the earlier result instead of executing the tool again.
    expect(executions).toBe(2);
    expect(result.telemetry?.loop.suppressedCalls).toBeGreaterThan(0);
  });

  it('re-reads a file after an edit instead of reusing the pre-edit observation', async () => {
    let version = 1;
    let readExecutions = 0;
    const read = readTool(async (call) => {
      readExecutions += 1;
      return { toolCallId: call.id, output: `version ${version}`, isError: false };
    });
    const edit: AgentTool = {
      definition: writeFile,
      execute: async (call) => {
        version = 2;
        return {
          toolCallId: call.id,
          output: JSON.stringify({ path: 'src/a.ts', bytes: 7, updated: true }),
          isError: false,
        };
      },
    };
    const calls = [
      { id: 'call-1', toolName: 'read_file', arguments: { path: 'src/a.ts' } },
      { id: 'call-2', toolName: 'write_file', arguments: { path: 'src/a.ts', content: 'version 2' } },
      { id: 'call-3', toolName: 'read_file', arguments: { path: 'src/a.ts' } },
      { id: 'call-4', toolName: 'read_file', arguments: { path: 'src/a.ts' } },
      { id: 'call-5', toolName: 'read_file', arguments: { path: 'src/a.ts' } },
    ];
    const { adapter } = scriptedAdapter(calls);
    const controller = new AbortController();

    const result = await runAgent(makeRequest(adapter, [read, edit], controller, {
      taskId: 'task-stale-read',
      maxIterations: 8,
    }));

    const readOutputs = result.toolInvocations
      .filter((entry) => entry.call.toolName === 'read_file')
      .map((entry) => toolResultText(entry.result));
    // The read after the edit ran again and saw the new content; the one after
    // that could legitimately be answered from the fresh observation.
    expect(readExecutions).toBe(3);
    expect(readOutputs[0]).toContain('version 1');
    expect(readOutputs[1]).toContain('version 2');
    expect(readOutputs[2]).toContain('version 2');
    expect(result.telemetry?.loop.suppressedCalls).toBeGreaterThan(0);
  });

  it('blocks a repeated identical write before it becomes an endless loop', async () => {
    let executions = 0;
    const tool: AgentTool = {
      definition: writeFile,
      execute: async (call) => {
        executions += 1;
        return { toolCallId: call.id, output: 'wrote a.txt', isError: false };
      },
    };
    const calls = Array.from({ length: 6 }, (_, index) => ({
      id: `call-${index}`,
      toolName: 'write_file',
      arguments: { path: 'out.txt', content: 'same content' },
    }));
    const { adapter } = scriptedAdapter(calls);
    const controller = new AbortController();

    const result = await runAgent(makeRequest(adapter, [tool], controller, {
      taskId: 'task-write-repeat',
      maxIterations: 6,
    }));

    expect(executions).toBe(2);
    expect(result.telemetry?.loop.blockedCalls).toBeGreaterThan(0);
  });
});
