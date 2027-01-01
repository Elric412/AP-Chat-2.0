/**
 * End-to-end executor test: a real Agent run must provision its workspace
 * before the first model call, expose workspace tools on the wire, and execute
 * them against that same workspace. Only the provider stream is scripted.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableRun, RunEvent } from '../server/types';
import type { AgentTaskState, RunCheckpoint } from '../agent/task-runtime';
import type { MessageNode } from '../types/messages';

const harness = vi.hoisted(() => {
  const runs = new Map<string, Record<string, unknown>>();
  const events = new Map<string, RunEvent[]>();
  const taskStates = new Map<string, AgentTaskState>();
  const runCheckpoints = new Map<string, RunCheckpoint>();
  const messages = new Map<string, MessageNode>();
  const intelligenceRecords = new Map<string, Record<string, unknown>>();
  const toolCalls: Array<{ toolName: string; arguments: Record<string, unknown> }> = [];
  const toolResults: Array<{ toolName: string; isError: boolean; output: string }> = [];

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
    putMessage: (message: MessageNode) => { messages.set(message.id, message); },
    putMessages: () => undefined,
    getConversation: () => null,
    putConversation: () => undefined,
    putArtifact: () => undefined,
    listArtifacts: () => [],
    listCustomSkills: () => [],
    getCustomSkill: () => null,
    getBuiltinPluginState: () => ({ packages: {}, skills: {} }),
    putBuiltinPluginState: () => undefined,
    getAgentTaskState: (id: string) => taskStates.get(id) ?? null,
    getRunCheckpoint: (runId: string) => runCheckpoints.get(runId) ?? null,
    putRunCheckpoint: (checkpoint: RunCheckpoint) => { runCheckpoints.set(checkpoint.runId, checkpoint); },
    putAgentTaskState: (state: AgentTaskState) => { taskStates.set(state.id, structuredClone(state)); },
    getUserCredentials: () => ({}),
    putUserCredentials: () => undefined,
    getMemoryRecords: () => [],
    getPalimpsestState: () => undefined,
    putPalimpsestState: () => undefined,
    putMemoryRecord: () => undefined,
    deleteMemoryRecord: () => undefined,
    listIntelligenceRecords: () => [...intelligenceRecords.values()],
    getIntelligenceRecord: (_ns: string, id: string) => intelligenceRecords.get(id) ?? null,
    putIntelligenceRecord: (_ns: string, id: string, record: Record<string, unknown>) => { intelligenceRecords.set(id, record); },
    removeIntelligenceRecord: (_ns: string, id: string) => { intelligenceRecords.delete(id); },
  };

  const state = {
    stream: null as null | ((request?: { tools?: unknown }) => AsyncGenerator<unknown>),
    lastRequest: null as null | { tools?: unknown },
  };

  const adapter = {
    stream: (_apiKey?: string, request?: { tools?: unknown }) => {
      state.lastRequest = request ?? null;
      if (!state.stream) throw new Error('test stream not configured');
      return state.stream(request);
    },
  };

  return { runs, events, taskStates, runCheckpoints, messages, intelligenceRecords, toolCalls, toolResults, store, state, adapter };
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
        const result = await realExecute(...args);
        harness.toolResults.push({
          toolName: call.toolName,
          isError: result.isError,
          output: typeof result.output === 'string' ? result.output : JSON.stringify(result.output),
        });
        return result;
      },
    },
  };
});

import { runManager } from '../server/runtime/run-manager';
import { executeChatRun } from '../server/executors/chat-executor';
import { workspaceService } from '../server/workspace/workspace-service';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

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

const CONVERSATION_ID = `conv-ws-e2e-${Date.now().toString(36)}`;
let createdWorkspaceId: string | null = null;

function makeRun(config: Partial<DurableRun['config']> = {}): DurableRun {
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
      text: 'Create a simple React application with a landing page.',
      parentId: null,
      rootNodeId: 'root-ws-e2e',
      placeholderMessageId: 'assistant-ws-e2e',
    },
  });
}

describe('agent executor: autonomous workspace execution', () => {
  beforeEach(() => {
    harness.events.clear();
    harness.messages.clear();
    harness.toolCalls.length = 0;
    harness.toolResults.length = 0;
    harness.state.lastRequest = null;
    process.env.AP_INTELLIGENCE = 'off';
    process.env.AP_CHAT_WORKSPACE_PROFILE = 'trusted-local';
    delete process.env.AP_CHAT_TOOL_PROFILE;
  });

  afterAll(() => {
    delete process.env.AP_INTELLIGENCE;
    delete process.env.AP_CHAT_WORKSPACE_PROFILE;
    if (createdWorkspaceId) {
      try { workspaceService.delete('default-user', createdWorkspaceId); } catch { /* already gone */ }
    }
  });

  it('provisions before the first model call, offers workspace tools and executes them in the same workspace', async () => {
    let turn = 0;
    harness.state.stream = async function* () {
      turn += 1;
      if (turn === 1) {
        yield {
          type: 'tool_call',
          toolCall: {
            id: 'call-write',
            toolName: 'write_file',
            arguments: { path: 'public/hello.txt', content: 'from-model-workspace-tool' },
          },
        };
        return;
      }
      if (turn === 2) {
        yield {
          type: 'tool_call',
          toolCall: {
            id: 'call-dev',
            toolName: 'workspace_dev',
            arguments: { action: 'shell', command: 'ls public' },
          },
        };
        return;
      }
      yield { type: 'delta_text', content: 'Workspace project created and verified.' };
    };

    // Agent mode is selected without an explicit sandbox flag: Agent implies it.
    const run = makeRun({ agentMode: true, webSearchEnabled: false, memoryEnabled: false });
    await executeChatRun(runManager.hydrateRun(run), new AbortController().signal);

    const progress = (harness.events.get(run.id) ?? [])
      .filter((event) => event.type === 'run_progress')
      .map((event) => event.payload as Record<string, unknown>);

    const lifecycle = progress.find((event) => event.status === 'workspace_lifecycle') as
      | { workspace?: { state?: string; ready?: boolean; workspaceId?: string; revision?: string; provisioned?: boolean; intent?: string } }
      | undefined;
    expect(lifecycle?.workspace?.intent).toBe('required');
    expect(lifecycle?.workspace?.provisioned).toBe(true);
    expect(lifecycle?.workspace?.state).toBe('ready');
    expect(lifecycle?.workspace?.workspaceId).toMatch(/^ws_/);
    expect(lifecycle?.workspace?.revision).toMatch(/^rev_/);
    createdWorkspaceId = lifecycle?.workspace?.workspaceId ?? null;
    expect(createdWorkspaceId).toBeTruthy();

    // What the model actually saw on the wire includes the workspace tools.
    const wireNames = collectToolNames(harness.state.lastRequest?.tools);
    for (const expected of [
      'workspace_info', 'workspace_dev', 'workspace_tool',
      'write_file', 'edit_file', 'read_file', 'list_files',
      'run_shell', 'pty_session', 'shell_status', 'run_shell_background',
    ]) {
      expect(wireNames).toContain(expected);
    }
    const exposure = progress.find((event) => event.status === 'model_tool_exposure') as
      | { workspaceToolsOffered?: string[]; workspaceId?: string }
      | undefined;
    expect(exposure?.workspaceId).toBe(createdWorkspaceId);
    expect(exposure?.workspaceToolsOffered).toEqual(expect.arrayContaining([
      'workspace_dev', 'write_file', 'edit_file', 'run_shell', 'pty_session',
    ]));

    // The real dispatcher ran both workspace tools against that workspace.
    expect(harness.toolCalls.map((call) => call.toolName)).toEqual(['write_file', 'workspace_dev']);
    const devResult = harness.toolResults.find((result) => result.toolName === 'workspace_dev');
    expect(devResult?.isError).toBe(false);
    expect(devResult?.output).toContain('hello.txt');

    // The file written by the file tool exists in the same workspace root.
    const { runtime } = workspaceService.runtimeForUser('default-user', createdWorkspaceId!);
    const file = await runtime.readText('public/hello.txt');
    expect(file.binary).toBe(false);
    if (!file.binary) expect(file.content).toContain('from-model-workspace-tool');
  });
});
