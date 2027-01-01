// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import { GymEnvironment } from '../agent/gym/environment';
import { classifyToolCall, observationFromToolResult } from '../agent/gym/actions';
import { appendNode, compactTrajectory, createTrajectory, forkTrajectory } from '../agent/gym/trajectory';
import { evaluateVerification } from '../agent/gym/gate';
import type { GymObservation, GymPorts } from '../agent/gym/types';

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

const writeTool = tool(
  {
    name: 'write_file',
    description: 'writes a file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  async (call) => ({ toolCallId: call.id, output: 'Wrote file.', isError: false }),
);

const shellTool = tool(
  {
    name: 'run_shell',
    description: 'runs a command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
  async (call) => ({ toolCallId: call.id, output: `ran: ${String(call.arguments.command)}`, isError: false }),
);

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
    maxIterations: 5,
    nativeTools: true,
    signal: controller.signal,
    ...overrides,
  });
}

afterEach(() => {
  harness.turns = [];
  harness.messages = [];
});

function obs(overrides: Partial<GymObservation> = {}): GymObservation {
  return {
    actionId: 'a1',
    kind: 'bash',
    status: 'ok',
    exitCode: 0,
    stdout: '',
    stderr: '',
    summary: 'ok',
    changedFiles: [],
    durationMs: 1,
    at: 1,
    ...overrides,
  };
}

function fakePorts(): GymPorts & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    run: async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }),
    readFile: async (path) => files.get(path),
    writeFile: async (path, content) => { files.set(path, content); },
    search: async () => ({ markdown: '1. Result' }),
    now: () => 1_000,
  };
}

describe('formal action space', () => {
  it('classifies the tool surface into bash, editor, browser and evaluator actions', () => {
    expect(classifyToolCall({ id: '1', toolName: 'run_shell', arguments: { command: 'ls' }, status: 'executing' }))
      .toEqual({ kind: 'bash', command: 'ls', language: 'shell' });
    expect(classifyToolCall({ id: '2', toolName: 'edit_file', arguments: { path: 'a.ts', target: 'x', replacement: 'y' }, status: 'executing' }))
      .toMatchObject({ kind: 'editor', op: 'str_replace', path: 'a.ts' });
    expect(classifyToolCall({ id: '3', toolName: 'web_search', arguments: { query: 'react 19' }, status: 'executing' }))
      .toEqual({ kind: 'browser', query: 'react 19' });
    expect(classifyToolCall({ id: '4', toolName: 'evaluator', arguments: { suite: 'vitest', command: 'npx vitest run' }, status: 'executing' }))
      .toEqual({ kind: 'evaluator', suite: 'vitest', command: 'npx vitest run' });
    // Control-plane tools are recorded, not scored.
    expect(classifyToolCall({ id: '5', toolName: 'memory_write', arguments: {}, status: 'executing' }))
      .toEqual({ kind: 'control', tool: 'memory_write' });
  });

  it('extracts a real exit code and changed files from structured sandbox output', () => {
    const call: ToolCall = { id: 'call-9', toolName: 'run_code', arguments: { language: 'python', code: 'x' }, status: 'executing' };
    const ok = observationFromToolResult(classifyToolCall(call), {
      toolCallId: 'call-9',
      output: { status: 'success', stdout: '2', stderr: '', changedFiles: ['out.csv'] },
      isError: false,
    }, { durationMs: 12 });
    expect(ok).toMatchObject({ status: 'ok', exitCode: 0, changedFiles: ['out.csv'], durationMs: 12 });

    const failed = observationFromToolResult(classifyToolCall(call), {
      toolCallId: 'call-9',
      output: { status: 'error', stdout: '', stderr: 'boom' },
      isError: true,
    });
    expect(failed).toMatchObject({ status: 'error', exitCode: 1, stderr: 'boom' });
  });
});

describe('gym environment step()', () => {
  it('executes editor actions deterministically through ports', async () => {
    const ports = fakePorts();
    const gym = new GymEnvironment({ ports, policy: 'off', now: () => 1_000 });

    const created = await gym.step({ kind: 'editor', op: 'create', path: 'src/a.ts', content: 'one\ntwo\n' });
    expect(created.observation).toMatchObject({ status: 'ok', changedFiles: ['src/a.ts'] });
    expect(ports.files.get('src/a.ts')).toBe('one\ntwo\n');

    const viewed = await gym.step({ kind: 'editor', op: 'view', path: 'src/a.ts', viewRange: [2, 2] });
    expect(viewed.observation.stdout).toBe('2: two');

    const inserted = await gym.step({ kind: 'editor', op: 'insert_at_line', path: 'src/a.ts', line: 2, content: 'middle' });
    expect(inserted.observation.status).toBe('ok');
    expect(ports.files.get('src/a.ts')).toBe('one\nmiddle\ntwo\n');

    const missing = await gym.step({ kind: 'editor', op: 'str_replace', path: 'src/a.ts', target: 'nope', replacement: 'x' });
    expect(missing.observation.status).toBe('error');
    expect(missing.observation.stderr).toMatch(/not found/i);
  });

  it('refuses control-plane and unattached actions instead of pretending to run them', async () => {
    const detached = new GymEnvironment({ policy: 'off' });
    const refused = await detached.step({ kind: 'bash', command: 'ls' });
    expect(refused.observation).toMatchObject({ status: 'refused' });

    const gym = new GymEnvironment({ ports: fakePorts(), policy: 'off' });
    const control = await gym.step({ kind: 'control', tool: 'memory_write' });
    expect(control.observation.status).toBe('refused');
    expect(gym.snapshot.nodes).toHaveLength(1);
  });

  it('runs bash, browser and evaluator steps and chains their hashes', async () => {
    const gym = new GymEnvironment({ ports: fakePorts(), policy: 'when-mutated' });
    const bash = await gym.step({ kind: 'bash', command: 'ls' });
    const browser = await gym.step({ kind: 'browser', query: 'docs' });
    const evaluated = await gym.step({ kind: 'evaluator', suite: 'vitest', command: 'npx vitest run' });

    expect([bash, browser, evaluated].map((node) => node.observation.status)).toEqual(['ok', 'ok', 'ok']);
    expect(browser.parentId).toBe(bash.id);
    expect(new Set([bash.stateHash, browser.stateHash, evaluated.stateHash]).size).toBe(3);
    expect(gym.verification()).toMatchObject({ required: false, passed: true });
  });
});

describe('trajectory rollouts', () => {
  const mutation = { kind: 'editor' as const, op: 'create' as const, path: 'a.ts', content: 'x' };
  const test = { kind: 'bash' as const, command: 'npx vitest run', language: 'shell' as const };

  it('forks a rollout without copying or mutating the shared prefix', () => {
    const base = appendNode(
      appendNode(createTrajectory('branch-a'), mutation, obs({ kind: 'editor', changedFiles: ['a.ts'] })),
      test,
      obs({ stdout: '2 passed' }),
    );
    const forked = forkTrajectory(base, base.nodes[0].id, 'branch-b');

    expect(forked.nodes).toHaveLength(1);
    expect(forked.nodes[0]).toBe(base.nodes[0]);
    expect(forked.fork).toEqual({ fromBranchId: 'branch-a', atNodeId: base.nodes[0].id });
    expect(base.nodes).toHaveLength(2);
    expect(() => forkTrajectory(base, 'missing')).toThrow(/no trajectory node/i);
  });

  it('compacts old observations into summaries while preserving identity and exit codes', () => {
    let trajectory = createTrajectory();
    for (let index = 0; index < 5; index++) {
      trajectory = appendNode(
        trajectory,
        { kind: 'bash', command: `echo ${index}`, language: 'shell' },
        obs({ stdout: 'x'.repeat(500), exitCode: index === 0 ? 1 : 0, status: index === 0 ? 'error' : 'ok' }),
      );
    }

    const compacted = compactTrajectory(trajectory.nodes, { keepRecent: 2 });
    expect(compacted.slice(0, 3).every((node) => node.observation.stdout === '')).toBe(true);
    expect(compacted[0].observation.exitCode).toBe(1);
    expect(compacted[0].stateHash).toBe(trajectory.nodes[0].stateHash);
    expect(compacted.slice(3)).toEqual(trajectory.nodes.slice(3));
  });
});

describe('reward gate', () => {
  const mutation = { kind: 'editor' as const, op: 'create' as const, path: 'a.ts', content: 'x' };
  const failingCheck = { kind: 'bash' as const, command: 'npx vitest run', language: 'shell' as const };
  const mutationObs = () => obs({ kind: 'editor', changedFiles: ['a.ts'] });

  it('requires a passing verification that ran after the last mutation', () => {
    const stale = appendNode(
      appendNode(createTrajectory(), test(), obs({ stdout: '2 passed' })),
      mutation,
      mutationObs(),
    );
    expect(evaluateVerification(stale, 'when-mutated')).toMatchObject({ required: true, passed: false });

    const verified = appendNode(
      stale,
      failingCheck,
      obs({ stdout: '1 failed', exitCode: 1, status: 'error', stderr: 'a.ts: assertion failed' }),
    );
    const stillFailing = evaluateVerification(verified, 'when-mutated');
    expect(stillFailing.passed).toBe(false);
    expect(stillFailing.issues.join(' ')).toMatch(/did not pass/i);

    const passing = appendNode(verified, failingCheck, obs({ stdout: '2 passed' }));
    const result = evaluateVerification(passing, 'when-mutated');
    expect(result.passed).toBe(true);
    expect(result.evidenceNodeId).toBe(passing.nodes[passing.nodes.length - 1].id);
  });

  it('is inert when off or when nothing changed, and strict when always', () => {
    expect(evaluateVerification(createTrajectory(), 'when-mutated')).toMatchObject({ required: false, passed: true });
    expect(evaluateVerification(createTrajectory(), 'always')).toMatchObject({ required: true, passed: false });
    expect(evaluateVerification(createTrajectory(), 'off')).toMatchObject({ required: false, passed: true });
  });

  function test() {
    return { kind: 'evaluator' as const, suite: 'vitest', command: 'npx vitest run' };
  }
});

describe('runner integration', () => {
  it('refuses to finish after a mutation and accepts the run once verification passes', async () => {
    harness.turns = [
      { text: '', toolCalls: [{ id: 'w1', toolName: 'write_file', arguments: { path: 'a.py', content: 'x = 1' } }] },
      { text: 'Done.' },
      { text: '', toolCalls: [{ id: 'v1', toolName: 'run_shell', arguments: { command: 'pytest -q' } }] },
      { text: 'Verified: the tests pass.' },
    ];

    const result = await run([writeTool, shellTool], { gym: { policy: 'when-mutated' } });

    expect(result.text).toBe('Verified: the tests pass.');
    expect(result.verification).toMatchObject({ required: true, passed: true });
    expect(result.trajectory?.nodes).toHaveLength(2);
    expect(result.trajectory?.nodes[1].action).toMatchObject({ kind: 'bash', command: 'pytest -q' });
    // The model was actually asked to verify, not merely ignored.
    expect(JSON.stringify(harness.messages[2])).toContain('verification required');
  });

  it('reports an unverified answer honestly when the model never runs a check', async () => {
    harness.turns = [
      { text: '', toolCalls: [{ id: 'w1', toolName: 'write_file', arguments: { path: 'a.py', content: 'x = 1' } }] },
      { text: 'Done.' },
      { text: 'Still done.' },
    ];

    const result = await run([writeTool, shellTool], { gym: { policy: 'when-mutated' } });

    expect(result.verification?.passed).toBe(false);
    expect(result.verification?.issues.join(' ')).toMatch(/no passing verification/i);
    expect(result.trajectory?.nodes).toHaveLength(1);
  });

  it('adds no trajectory or gate to runs that did not opt in', async () => {
    harness.turns = [{ text: 'Just an answer.' }];
    const result = await run([], {});
    expect(result.trajectory).toBeUndefined();
    expect(result.verification).toBeUndefined();
  });
});
