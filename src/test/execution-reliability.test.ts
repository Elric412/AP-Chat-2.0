// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentEvent, AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import { AgentTaskRuntime, InMemoryTaskStateStore } from '../agent/task-runtime';
import { planFromSteps, planOutcomeFromMessages } from '../lib/agent-plan';
import type { MessageNode } from '../types/messages';

// ─── Deterministic provider harness ──────────────────────────────────
// The loop is real; only the provider edge is scripted. A `stall` turn
// simulates a provider that accepted the request and then went silent.
type ScriptedTurn = {
  text?: string;
  toolCalls?: Array<{ id: string; toolName: string; arguments: unknown }>;
  stall?: boolean;
};

const harness = vi.hoisted(() => ({
  turns: [] as ScriptedTurn[],
  requests: [] as StreamMessage[][],
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream(_key: string, request: { messages: StreamMessage[]; signal?: AbortSignal }) {
      harness.requests.push(request.messages.map((message) => ({ ...message })));
      const turn = harness.turns.shift();
      if (!turn) {
        yield { type: 'delta_text', content: 'No more scripted turns.' };
        return;
      }
      if (turn.text) yield { type: 'delta_text', content: turn.text };
      for (const call of turn.toolCalls ?? []) {
        yield { type: 'tool_call', toolCall: call };
      }
      if (turn.stall) {
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) {
            resolve();
            return;
          }
          request.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new DOMException('Provider stream stalled', 'TimeoutError');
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

function tool(
  definition: Partial<ToolDefinition> & Pick<ToolDefinition, 'name'>,
  execute: (call: ToolCall) => Promise<ToolResult>,
): AgentTool {
  return {
    definition: {
      description: definition.name,
      parameters: { type: 'object', properties: {}, required: [] },
      requiresApproval: false,
      ...definition,
    },
    execute: (call) => execute(call),
  };
}

function run(
  tools: AgentTool[],
  overrides: Partial<Parameters<typeof runAgent>[0]> = {},
  events: AgentEvent[] = [],
) {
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
    context: { conversationId: 'conv-1', signal: controller.signal, emit: (event) => events.push(event) },
    maxIterations: 4,
    nativeTools: true,
    signal: controller.signal,
    ...overrides,
  });
}

const planStep = (
  id: string,
  title: string,
  status: 'pending' | 'active' | 'done' | 'blocked',
) => ({ id, title, status });

function invocation(
  invocationId: string,
  status: 'success' | 'error' | 'timeout',
  toolName = 'run_code',
) {
  return {
    invocationId,
    toolName,
    taskId: null,
    agentId: null,
    startedAt: 1,
    finishedAt: 2,
    durationMs: 1,
    status,
    attempts: 1,
    outputSummary: '',
    ...(status === 'success' ? {} : { errorCategory: 'execution' as const }),
  };
}

afterEach(() => {
  harness.turns = [];
  harness.requests = [];
});

describe('provider stream reliability', () => {
  it('closes a stalled turn with what it streamed and continues the run', async () => {
    harness.turns = [
      { text: 'Checking the project.', toolCalls: [{ id: 'c1', toolName: 'probe', arguments: {} }], stall: true },
      { text: 'Finished the task.' },
    ];
    const events: AgentEvent[] = [];
    let executions = 0;

    const result = await run(
      [tool({ name: 'probe', sideEffect: 'none' }, async (call) => {
        executions += 1;
        return { toolCallId: call.id, output: 'ok', isError: false };
      })],
      { turnStallMs: 40, maxIterations: 3 },
      events,
    );

    // The stalled turn is not a failed run: its tool call still executed and
    // the next turn produced the answer.
    expect(executions).toBe(1);
    expect(result.text).toBe('Finished the task.');
    expect(events.some((event) => event.type === 'turn_stalled' && event.partial)).toBe(true);
    expect(events.some((event) => event.type === 'turn_started')).toBe(true);
  });

  it('retries a stall that produced nothing instead of failing the plan', async () => {
    harness.turns = [{ stall: true }, { text: 'Recovered after the stall.' }];
    const events: AgentEvent[] = [];

    const result = await run([], { turnStallMs: 30, maxIterations: 2 }, events);

    expect(result.text).toBe('Recovered after the stall.');
    expect(events.some((event) => event.type === 'provider_retry')).toBe(true);
    expect(events.some((event) => event.type === 'turn_stalled' && !event.partial)).toBe(true);
  }, 10_000);
});

describe('repeated work', () => {
  it('bounds identical pure reads instead of letting a loop spend the budget', async () => {
    harness.turns = Array.from({ length: 10 }, (_, index) => ({
      toolCalls: [{ id: `read-${index}`, toolName: 'read_thing', arguments: { path: 'same' } }],
    }));
    let executions = 0;

    const result = await run(
      [tool({ name: 'read_thing', sideEffect: 'none' }, async (call) => {
        executions += 1;
        return { toolCallId: call.id, output: 'unchanged', isError: false };
      })],
      { maxIterations: 12 },
    );

    // The first identical result establishes the answer; a second identical
    // observation proves it is stable, and every later call is answered from
    // the earlier observation instead of re-running the tool.
    expect(executions).toBe(2);
    expect(result.invocations.filter((record) => record.status === 'reused').length).toBeGreaterThan(0);
    expect(result.telemetry?.loop.suppressedCalls).toBeGreaterThan(0);
  });

  it('still refuses to replay a side-effecting call that cannot change', async () => {
    harness.turns = Array.from({ length: 4 }, (_, index) => ({
      toolCalls: [{ id: `send-${index}`, toolName: 'send_report', arguments: { to: 'team' } }],
    }));
    let executions = 0;

    await run(
      [tool({ name: 'send_report', sideEffect: 'external' }, async (call) => {
        executions += 1;
        return { toolCallId: call.id, output: 'sent', isError: false };
      })],
      { maxIterations: 5 },
    );

    expect(executions).toBe(2);
  });
});

describe('tool execution reliability', () => {
  it('returns a timeout result and lets the run finish', async () => {
    harness.turns = [
      { toolCalls: [{ id: 'slow', toolName: 'slow_tool', arguments: {} }] },
      { text: 'Continued without the slow tool.' },
    ];

    const result = await run(
      [tool({ name: 'slow_tool', timeoutMs: 20 }, () => new Promise<ToolResult>(() => undefined))],
      { maxIterations: 3 },
    );

    expect(result.text).toBe('Continued without the slow tool.');
    expect(result.invocations[0]?.status).toBe('timeout');
    expect(result.toolInvocations[0]?.result.isError).toBe(true);
  }, 10_000);
});

describe('durable task lifecycle', () => {
  async function fiveStepTask(store = new InMemoryTaskStateStore()) {
    const task = await AgentTaskRuntime.create({
      goal: 'Research the latest React version and build a demo page with code',
      canWebSearch: true,
      canExecuteCode: true,
      canUseFiles: true,
      agentMode: true,
      store,
    });
    return { task, store };
  }

  it('executes a five-step plan to completion, one step at a time', async () => {
    const { task, store } = await fiveStepTask();
    expect(task.snapshot.steps).toHaveLength(5);

    await task.start();
    expect(task.snapshot.steps[0].status).toBe('running');

    const steps = task.snapshot.steps;
    for (let index = 0; index < steps.length; index += 1) {
      if (index > 0) await task.beginStep(steps[index].id);
      expect(task.snapshot.steps[index].status).toBe('running');
      await task.completeStep(steps[index].id, 'done');
      expect(task.snapshot.steps[index].status).toBe('completed');
    }

    const verification = await task.verify('A complete answer grounded in the evidence.');
    expect(verification.passed).toBe(true);
    expect(verification.issues).toHaveLength(0);
    expect(task.snapshot.status).toBe('completed');
    expect((await store.load(task.id))?.status).toBe('completed');
  });

  it('lets a sandbox step be satisfied by either code or file tools', async () => {
    const { task } = await fiveStepTask();
    const sandbox = task.snapshot.steps.find((step) => step.title === 'Execute the work in the sandbox');

    // The old plan required `code` only, so write_file/edit_file work never
    // satisfied the step and the run failed verification after doing it.
    expect(sandbox?.requires).toEqual(['code', 'files']);
  });

  it('treats a recovered tool failure as a warning, not a failed task', async () => {
    const { task } = await fiveStepTask();
    await task.start();

    await task.recordToolInvocations([
      invocation('1', 'error'),
      invocation('2', 'success'),
    ]);

    for (const step of task.snapshot.steps) {
      if (step.status === 'pending') await task.beginStep(step.id);
      if (step.title !== 'Verify against the request') {
        await task.completeStep(step.id, 'done');
      }
    }

    const verification = await task.verify('The deliverable, with the failure reported honestly.');
    expect(verification.passed).toBe(true);
    expect(verification.warnings?.join(' ')).toMatch(/1 tool call\(s\) failed/);
    expect(task.snapshot.status).toBe('completed');
  });

  it('never completes a step the run did not do', async () => {
    const { task } = await fiveStepTask();
    await task.start();

    const verification = await task.verify('');

    expect(verification.passed).toBe(false);
    expect(task.snapshot.status).toBe('failed');
    expect(task.snapshot.steps.some((step) => step.status === 'completed')).toBe(false);
  });

  it('closes a cancelled task so nothing is left running', async () => {
    const { task } = await fiveStepTask();
    await task.start();
    await task.cancel('Stopped by the user.');

    expect(task.snapshot.status).toBe('cancelled');
    expect(task.snapshot.steps.every((step) => step.status === 'skipped' || step.status === 'completed')).toBe(true);
    expect(task.snapshot.steps.some((step) => step.status === 'running')).toBe(false);
  });

  it('keeps concurrent task plans independent', async () => {
    const { task: first } = await fiveStepTask();
    const { task: second } = await fiveStepTask();

    await first.start();
    await second.start();
    await first.completeStep(first.snapshot.steps[0].id, 'done');
    await first.cancel('stopped');

    expect(first.snapshot.status).toBe('cancelled');
    expect(second.snapshot.status).toBe('running');
    expect(second.snapshot.steps[0].status).toBe('running');
  });
});

describe('plan termination', () => {
  const steps = [
    planStep('a', 'Define the direction', 'done'),
    planStep('b', 'Build the page', 'active'),
    planStep('c', 'Verify the result', 'pending'),
  ];

  it('reports a step left active after a failed run as failed, never as running', () => {
    const plan = planFromSteps(steps, 'failed');
    expect(plan.tasks.map((task) => task.status)).toEqual(['done', 'failed', 'pending']);
    expect(plan.activeCount).toBe(0);
    expect(plan.failedCount).toBe(1);
  });

  it('reports a stopped run as skipped and a completed run as interrupted', () => {
    expect(planFromSteps(steps, 'cancelled').tasks[1]?.status).toBe('skipped');

    const completed = planFromSteps(steps, 'completed');
    expect(completed.tasks[1]?.status).toBe('interrupted');
    expect(completed.done).toBe(1);
    expect(completed.activeCount).toBe(0);
    expect(completed.interruptedCount).toBe(1);
  });

  it('reads the outcome from the transcript the panel already subscribes to', () => {
    const node = (status: MessageNode['status']) => ([
      { role: 'assistant', status } as unknown as MessageNode,
    ]);
    expect(planOutcomeFromMessages(node('streaming'))).toBe('running');
    expect(planOutcomeFromMessages(node('error'))).toBe('failed');
    expect(planOutcomeFromMessages(node('cancelled'))).toBe('cancelled');
    expect(planOutcomeFromMessages(node('complete'))).toBe('completed');
    expect(planOutcomeFromMessages([])).toBe('running');
  });
});
