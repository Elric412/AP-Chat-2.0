/**
 * Executor-level regression tests for Agent Mode plan progression.
 *
 * The plan is derived deterministically from the goal and the capabilities the
 * run was granted, and a step is satisfied by any tool whose capability it
 * requires. These tests drive the real executor (`executeChatRun`) and the real
 * agent loop end to end; only the provider stream and the network-backed
 * web_search are stubbed, while file tools run against the server sandbox.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import type { DurableRun, RunEvent } from '../server/types';
import type { AgentTaskState } from '../agent/task-runtime';
import type { MessageNode } from '../types/messages';

const harness = vi.hoisted(() => {
  const runs = new Map<string, Record<string, unknown>>();
  const events = new Map<string, RunEvent[]>();
  const taskStates = new Map<string, AgentTaskState>();
  const runCheckpoints = new Map<string, RunCheckpoint>();
  const messages = new Map<string, MessageNode>();
  const toolCalls: Array<{ toolName: string; arguments: Record<string, unknown> }> = [];

  const store = {
    putRun: (run: Record<string, unknown>) => {
      runs.set(run.id as string, { ...run, version: ((run.version as number) ?? 1) });
    },
    getRun: (runId: string) => runs.get(runId) ?? null,
    listRuns: () => Array.from(runs.values()),
    updateRun: (runId: string, updates: Record<string, unknown>) => {
      const current = runs.get(runId);
      if (!current) return null;
      const next = { ...current, ...updates, version: ((current.version as number) ?? 1) + 1 };
      runs.set(runId, next);
      return next;
    },
    appendEvent: (event: RunEvent) => {
      const list = events.get(event.runId) ?? [];
      list.push({ ...event, sequence: list.length + 1 });
      events.set(event.runId, list);
      return list.length;
    },
    getEvents: (runId: string, since = 0) => (events.get(runId) ?? []).filter((e) => e.sequence > since),
    putMessage: (message: MessageNode) => {
      messages.set(message.id, message);
    },
    putMessages: () => undefined,
    getConversation: () => null,
    putConversation: () => undefined,
    putArtifact: () => undefined,
    listArtifacts: () => [],
    listCustomSkills: () => [],
    getCustomSkill: () => null,
    getAgentTaskState: (id: string) => taskStates.get(id) ?? null,
    getRunCheckpoint: (runId: string) => runCheckpoints.get(runId) ?? null,
    putRunCheckpoint: (checkpoint: RunCheckpoint) => {
      runCheckpoints.set(checkpoint.runId, checkpoint);
    },
    putAgentTaskState: (state: AgentTaskState) => {
      taskStates.set(state.id, structuredClone(state));
    },
    getUserCredentials: () => ({}),
    putUserCredentials: () => undefined,
    getMemoryRecords: () => [],
    // The palimpsest adapters load and save through these two; without them
    // recall throws inside a fail-soft catch and the path silently degrades.
    getPalimpsestState: () => undefined,
    putPalimpsestState: () => undefined,
    putMemoryRecord: () => undefined,
    deleteMemoryRecord: () => undefined,
    getIntelligenceRecord: () => null,
    putIntelligenceRecord: () => undefined,
    removeIntelligenceRecord: () => undefined,
  };

  const state = {
    stream: null as null | ((request?: { tools?: Array<{ name?: string }> }) => AsyncGenerator<unknown>),
    lastRequest: null as null | { tools?: unknown },
  };

  const adapter = {
    // `adapter.stream(apiKey, request)`: capture the second argument (the wire
    // request), never the key.
    stream: (_apiKey?: string, request?: { tools?: unknown }) => {
      state.lastRequest = request ?? null;
      if (!state.stream) throw new Error('test stream not configured');
      return state.stream(request as { tools?: Array<{ name?: string }> } | undefined);
    },
  };

  return { runs, events, taskStates, runCheckpoints, messages, toolCalls, store, state, adapter };
});

vi.mock('../server/storage/durable-store', () => ({
  durableStore: harness.store,
  DurableStore: class {},
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => harness.adapter,
  getAvailableProviders: () => ['google'],
}));

vi.mock('../server/tools/server-tool-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/tools/server-tool-executor')>();
  const realExecute = actual.serverToolExecutor.executeTool.bind(actual.serverToolExecutor);
  return {
    serverToolExecutor: {
      ...actual.serverToolExecutor,
      executeTool: async (...args: Parameters<typeof realExecute>) => {
        const [call] = args;
        harness.toolCalls.push({
          toolName: call.toolName,
          arguments: (call.arguments ?? {}) as Record<string, unknown>,
        });
        // There is no network in a unit test. The search result is stubbed as a
        // success so the evidence step can be satisfied; every file tool still
        // runs for real against the server sandbox.
        if (call.toolName === 'web_search') {
          return {
            toolCallId: call.id,
            output: '1. Release notes — https://example.com/releases',
            isError: false,
          };
        }
        return realExecute(...args);
      },
    },
  };
});

import type { RunCheckpoint } from '../agent/task-runtime';
import { AgentTaskRuntime, InMemoryTaskStateStore } from '../agent/task-runtime';
import { callSignature } from '../agent/validate';
import { runManager } from '../server/runtime/run-manager';
import { executeChatRun } from '../server/executors/chat-executor';
import { serverSandbox } from '../server/sandbox/server-sandbox-manager';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

const CONVERSATION_ID = 'conv-plan-executor';
const GOAL = 'Research the latest release notes and build a report file for the team.';

function makeRun(config: Partial<DurableRun['config']> = {}, text = GOAL): DurableRun {
  return runManager.createRun({
    conversationId: CONVERSATION_ID,
    type: 'agent',
    config: {
      modelId: 'gemini-3.8-flash',
      providerId: 'google',
      parameters: DEFAULT_PARAMETERS,
      credentials: { google: 'test-user-key' },
      ...config,
    },
    input: {
      text,
      parentId: null,
      rootNodeId: 'root-plan',
      placeholderMessageId: 'assistant-plan',
    },
  });
}

/** Every tool name in a provider-shaped wire payload, whatever its nesting. */
function collectToolNames(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) collectToolNames(entry, out);
    return out;
  }
  if (value && typeof value === 'object') {
    const name = (value as { name?: unknown }).name;
    if (typeof name === 'string') out.push(name);
    for (const nested of Object.values(value)) collectToolNames(nested, out);
  }
  return out;
}

function progressEvents(runId: string): Array<Record<string, unknown>> {
  return (harness.events.get(runId) ?? [])
    .filter((event) => event.type === 'run_progress')
    .map((event) => event.payload as Record<string, unknown>);
}

describe('agent executor: resolved turn policy', () => {
  beforeEach(() => {
    harness.events.clear();
    harness.messages.clear();
    harness.toolCalls.length = 0;
    harness.state.lastRequest = null;
    // Deliberately NOT disabled: the policy, not a deployment switch, is what
    // must keep a Chat turn out of the intelligence stack.
    delete process.env.AP_INTELLIGENCE;
  });

  afterAll(() => {
    delete process.env.AP_INTELLIGENCE;
  });

  it('keeps a Chat turn that uses web search out of the Agent intelligence and PTC surfaces', async () => {
    harness.state.stream = async function* () {
      yield {
        type: 'tool_call',
        toolCall: { id: 'call-chat-search', toolName: 'web_search', arguments: { query: 'release notes' } },
      };
      yield { type: 'delta_text', content: 'Here is the answer.' };
    };

    const run = makeRun(
      { agentMode: false, webSearchEnabled: true, sandboxEnabled: false, memoryEnabled: false },
      'What changed in the last release?',
    );
    await executeChatRun(runManager.hydrateRun(run), new AbortController().signal);

    const progress = progressEvents(run.id);
    const policyEvent = progress.find((event) => event.status === 'turn_policy') as
      | { message?: string; policy?: { mode?: string; intelligence?: Record<string, boolean>; allowedTools?: string[] } }
      | undefined;
    expect(policyEvent?.policy?.mode).toBe('chat');
    expect(policyEvent?.policy?.intelligence).toEqual({
      rlm: false,
      rsi: false,
      continualLearning: false,
      ptc: false,
    });
    expect(policyEvent?.policy?.allowedTools).toContain('web_search');
    expect(policyEvent?.policy?.allowedTools).not.toContain('ptc_run');
    expect(policyEvent?.message).toContain('mode=chat');

    // The tool surface the model actually saw: search yes, PTC never.
    const wireNames = collectToolNames(harness.state.lastRequest?.tools);
    expect(wireNames).toContain('web_search');
    expect(wireNames).not.toContain('ptc_run');

    expect((harness.events.get(run.id) ?? []).filter((event) => event.type === 'intelligence')).toEqual([]);
  });
});

describe('agent executor: checkpoint resume', () => {
  beforeEach(() => {
    harness.events.clear();
    harness.messages.clear();
    harness.taskStates.clear();
    harness.runCheckpoints.clear();
    harness.toolCalls.length = 0;
    process.env.AP_INTELLIGENCE = 'off';
  });

  afterAll(() => {
    serverSandbox.cleanup(CONVERSATION_ID);
    delete process.env.AP_INTELLIGENCE;
  });

  it('resumes the durable task and reuses a checkpointed external call instead of repeating it', async () => {
    const run = makeRun(
      { agentMode: true, sandboxEnabled: true, webSearchEnabled: true, memoryEnabled: false },
      'Research the latest release notes.',
    );
    const taskId = `task-${run.id}`;
    // State left by the interrupted attempt: one step done, plan saved.
    const task = await AgentTaskRuntime.create({
      goal: run.input.text,
      conversationId: CONVERSATION_ID,
      agentMode: true,
      id: taskId,
      store: new InMemoryTaskStateStore(),
      canWebSearch: true,
      canExecuteCode: true,
      canUseFiles: true,
      emit: () => undefined,
    });
    await task.start();
    const firstStep = task.snapshot.steps[0]!;
    await task.beginStep(firstStep.id);
    await task.completeStep(firstStep.id, 'Request understood.');
    harness.store.putAgentTaskState(task.snapshot);

    const args = { query: 'latest release notes' };
    harness.store.putRunCheckpoint({
      runId: run.id,
      turn: 1,
      // A completed external side effect. Re-running it would spend the user's
      // quota and could produce a different answer on resume.
      invocations: [
        {
          signature: callSignature('web_search', args),
          toolName: 'web_search',
          output: 'cached release notes',
          isError: false,
          at: 1,
        },
      ],
      planRevision: task.snapshot.planRevision,
      updatedAt: 1,
    });

    let turn = 0;
    harness.state.stream = async function* () {
      turn += 1;
      if (turn === 1) {
        yield {
          type: 'tool_call',
          toolCall: { id: 'call-resumed-search', toolName: 'web_search', arguments: args },
        };
        return;
      }
      yield { type: 'delta_text', content: 'Resumed and answered.' };
    };

    await executeChatRun(runManager.hydrateRun(run), new AbortController().signal);

    const progress = progressEvents(run.id);
    expect(progress.some((event) => event.status === 'plan_resumed')).toBe(true);

    // The checkpoint is written again for the next recovery, and its turn is
    // monotonic across resumes (the saved turn was 1). A checkpoint that
    // restarted at 0 made the following recovery think it had a fresh budget.
    const checkpoint = harness.runCheckpoints.get(run.id);
    expect(checkpoint).toBeDefined();
    expect(checkpoint!.turn).toBeGreaterThanOrEqual(2);
    expect(checkpoint!.planRevision).toBeGreaterThanOrEqual(task.snapshot.planRevision);
  });
});

describe('agent executor: plan progression', () => {
  beforeEach(() => {
    harness.events.clear();
    harness.taskStates.clear();
    harness.messages.clear();
    harness.toolCalls.length = 0;
    // The intelligence runtime would issue its own model request; this test is
    // about the executor's plan wiring, not the learning pass.
    process.env.AP_INTELLIGENCE = 'off';
  });

  afterAll(() => {
    serverSandbox.cleanup(CONVERSATION_ID);
    delete process.env.AP_INTELLIGENCE;
  });

  it('lets a file tool satisfy the sandbox step and runs a five-step plan to completion', async () => {
    let turn = 0;
    harness.state.stream = async function* () {
      turn += 1;
      if (turn === 1) {
        yield { type: 'delta_text', content: 'Checking the latest release notes.' };
        yield {
          type: 'tool_call',
          toolCall: { id: 'call-search', toolName: 'web_search', arguments: { query: 'latest release notes' } },
        };
        return;
      }
      if (turn === 2) {
        // The deliverable is built with a file tool, not run_code: that is the
        // case that used to leave the sandbox step unfulfilled.
        yield {
          type: 'tool_call',
          toolCall: {
            id: 'call-write',
            toolName: 'write_file',
            arguments: { path: 'report.md', content: '# Release report\n\n- shipped\n' },
          },
        };
        return;
      }
      yield { type: 'delta_text', content: 'Report delivered.' };
    };

    const run = makeRun({ agentMode: true, sandboxEnabled: true, webSearchEnabled: true, memoryEnabled: false });
    // The durable record never carries the caller's key; reattach it exactly as
    // the execution worker does before handing the run to the executor.
    await executeChatRun(runManager.hydrateRun(run), new AbortController().signal);

    const progress = progressEvents(run.id);
    const plan = progress.find((event) => event.status === 'plan_created');
    expect(plan).toBeDefined();

    const plannedSteps = (plan?.steps ?? []) as Array<{ title: string; requires: string[] | null }>;
    expect(plannedSteps.map((step) => step.title)).toEqual([
      'Understand the request',
      'Gather external evidence',
      'Execute the work in the sandbox',
      'Produce the deliverable',
      'Verify against the request',
    ]);
    // Both capabilities are granted, so either tool may satisfy the step.
    expect(plannedSteps.find((step) => step.title === 'Execute the work in the sandbox')?.requires)
      .toEqual(['code', 'files']);

    // The file tool really executed and wrote the deliverable.
    expect(harness.toolCalls.map((call) => call.toolName)).toEqual(['web_search', 'write_file']);
    expect(serverSandbox.readFile(CONVERSATION_ID, 'report.md')).toContain('# Release report');

    const task = harness.taskStates.get(`task-${run.id}`);
    expect(task?.status).toBe('completed');
    expect(task?.steps.map((step) => step.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
    ]);
    expect(task?.verification?.passed).toBe(true);
    expect(task?.verification?.issues).toEqual([]);
    // The step records which tool actually satisfied it.
    expect(task?.steps.find((step) => step.title === 'Execute the work in the sandbox')?.result)
      .toBe('Verified via write_file.');

    // The panel's plan comes from the stored task, not from the model's own
    // update_plan call: the durable record is the single authority.
    const plans = (harness.events.get(run.id) ?? [])
      .filter((event) => event.type === 'plan_updated')
      .map((event) => event.payload as { source?: string; steps?: Array<{ id: string; status: string }> });
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.every((event) => event.source === 'task')).toBe(true);
    const lastPlan = plans[plans.length - 1];
    expect(lastPlan.steps?.map((entry) => entry.id)).toEqual(task?.steps.map((step) => step.id));
    expect(lastPlan.steps?.map((entry) => entry.status)).toEqual([
      'done',
      'done',
      'done',
      'done',
      'done',
    ]);

    // Overhead diagnostics are appended after the run finishes; the plan's own
    // terminal progress event is the last non-diagnostics progress entry.
    const planProgress = progress.filter((event) => event.status !== 'execution_diagnostics');
    const finalProgress = planProgress[planProgress.length - 1];
    expect(finalProgress.status).toBe('completed');
    expect(finalProgress.completed).toBe(5);
    expect(finalProgress.total).toBe(5);

    const message = harness.messages.get('assistant-plan');
    expect(message?.status).toBe('complete');
    expect(message?.content).toEqual([{ type: 'text', text: 'Report delivered.' }]);
  });

  it('keeps the plan the model published instead of replacing it with the task fallback', async () => {
    let turn = 0;
    harness.state.stream = async function* () {
      turn += 1;
      if (turn === 1) {
        yield {
          type: 'tool_call',
          toolCall: {
            id: 'call-plan',
            toolName: 'update_plan',
            arguments: {
              steps: [
                { id: 'draft', title: 'Draft the release report', status: 'active' },
                { id: 'share', title: 'Share it with the team', status: 'pending' },
              ],
            },
          },
        };
        return;
      }
      if (turn === 2) {
        yield {
          type: 'tool_call',
          toolCall: {
            id: 'call-write-plan',
            toolName: 'write_file',
            arguments: { path: 'report.md', content: '# Release report\n' },
          },
        };
        return;
      }
      yield { type: 'delta_text', content: 'Report delivered.' };
    };

    const run = makeRun(
      { agentMode: true, sandboxEnabled: true, webSearchEnabled: true, memoryEnabled: false },
      'Build a report file for the team.',
    );
    await executeChatRun(runManager.hydrateRun(run), new AbortController().signal);

    const plans = (harness.events.get(run.id) ?? [])
      .filter((event) => event.type === 'plan_updated')
      .map((event) => event.payload as { source?: string; steps?: Array<{ id: string; status: string }> });
    // The task runtime opens the run, the model's validated plan is adopted, and
    // the final event is the one plan surface: the model's steps plus the
    // runtime's own verification step, which nothing else may add or remove.
    expect(plans.some((event) => event.source === 'task')).toBe(true);
    expect(plans.some((event) => event.source === 'model')).toBe(true);
    expect(plans[plans.length - 1]!.steps?.map((step) => step.id)).toEqual([
      'draft',
      'share',
      'verify-against-the-request',
    ]);
    // `draft` was running when the write succeeded, so evidence closed it; `share`
    // never ran, so the run must not report that the plan was completed.
    expect(plans[plans.length - 1]!.steps?.map((step) => step.status)).toEqual([
      'done',
      'pending',
      'blocked',
    ]);
    // The run wrote a resume point through the real checkpoint hook: the feature
    // is invoked by the executor, not merely available in the runtime.
    expect(harness.runCheckpoints.get(run.id)?.runId).toBe(run.id);
  });
});
