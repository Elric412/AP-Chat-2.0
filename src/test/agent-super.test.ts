// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import type { AgentExperience, ToolExperience } from '../agent/learning/types';
import { InMemoryExperienceStore } from '../agent/learning/store';
import { benchmarkPolicy, buildLearnedPolicy } from '../agent/learning/policy';
import { LearningEngine } from '../agent/learning/engine';
import { compileRecipe, validateRecipe, type ToolRecipe } from '../agent/toolsmith';
import { selectTools } from '../tools/registry';
import { ServerToolExecutor } from '../server/tools/server-tool-executor';
import { serverRecipeStore } from '../server/agent/recipe-store';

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

vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => 'test-key' }));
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
    maxIterations: 4,
    nativeTools: true,
    signal: controller.signal,
    ...overrides,
  });
}

function toolExperience(
  toolName: string,
  status: ToolExperience['status'],
  errorCategory?: ToolExperience['errorCategory'],
): ToolExperience {
  return { toolName, status, ...(errorCategory ? { errorCategory } : {}), durationMs: 10, attempts: 1 };
}

function experience(
  id: string,
  tools: ToolExperience[],
  outcome: AgentExperience['outcome'] = 'completed',
): AgentExperience {
  return {
    id,
    scope: 'test',
    goalKey: 'fix project',
    goalSummary: 'fix project',
    capabilityKey: tools.map((item) => item.toolName).join(','),
    outcome,
    verificationPassed: outcome === 'verified' ? true : outcome === 'failed' ? false : null,
    iterations: 2,
    dispatches: tools.length,
    tools,
    sequence: tools.map((item) => item.toolName),
    failureSignature: null,
    createdAt: 1,
    finishedAt: 2,
  };
}

afterEach(() => {
  harness.turns = [];
  harness.messages = [];
});

describe('learned execution policy', () => {
  it('promotes measured tool preferences and avoidance only after enough samples', async () => {
    const store = new InMemoryExperienceStore();
    const experiences = [
      experience('a', [toolExperience('run_shell', 'error', 'timeout'), toolExperience('run_code', 'success')]),
      experience('b', [toolExperience('run_shell', 'timeout', 'timeout'), toolExperience('run_code', 'success')]),
      experience('c', [toolExperience('run_shell', 'error', 'execution'), toolExperience('run_code', 'success')]),
    ];
    for (const item of experiences) await store.append(item);

    const policy = buildLearnedPolicy(experiences, 2);
    expect(policy.promoted).toBe(true);
    expect(policy.preferred.map((item) => item.name)).toContain('run_code');
    expect(policy.avoid.map((item) => item.name)).toContain('run_shell');

    const engine = new LearningEngine(store, { scope: 'test', minSamples: 2 });
    const advice = await engine.advise('fix the project', ['run_shell', 'run_code']);
    expect(advice.applied).toBe(true);
    expect(advice.preferredTools).toContain('run_code');
    expect(advice.avoidTools).toContain('run_shell');
    expect(advice.prompt).toContain('Learned execution policy');

    const early = buildLearnedPolicy(experiences.slice(0, 1), 2);
    expect(early.promoted).toBe(false);
  });

  it('injects learned policy into the real runner and records the new outcome', async () => {
    const store = new InMemoryExperienceStore();
    const engine = new LearningEngine(store, { scope: 'test', minSamples: 2 });
    for (let index = 0; index < 2; index += 1) {
      await store.append(experience(`seed-${index}`, [
        toolExperience('slow_tool', 'timeout', 'timeout'),
        toolExperience('fast_tool', 'success'),
      ]));
    }

    harness.turns = [{ text: 'done' }];
    const result = await run([], {
      learning: { store, scope: 'test', minSamples: 2 },
    });

    expect(JSON.stringify(harness.messages[0])).toContain('Learned execution policy');
    expect(result.learning?.advice?.avoidTools).toContain('slow_tool');
    expect(result.learning?.experienceId).toBeTruthy();
    expect((await store.list('test')).length).toBe(3);
  });

  it('uses a held-out slice to veto advice that does not reproduce its lift', async () => {
    const training = [
      experience('t1', [toolExperience('slow_tool', 'timeout', 'timeout'), toolExperience('fast_tool', 'success')]),
      experience('t2', [toolExperience('slow_tool', 'timeout', 'timeout'), toolExperience('fast_tool', 'success')]),
      experience('t3', [toolExperience('slow_tool', 'timeout', 'timeout'), toolExperience('fast_tool', 'success')]),
    ];
    const heldOut = [
      experience('v1', [toolExperience('slow_tool', 'success')]),
      experience('v2', [toolExperience('slow_tool', 'success')]),
    ];
    const policy = buildLearnedPolicy(training, 2);
    const benchmark = benchmarkPolicy(policy, heldOut, 2);
    expect(benchmark.passed).toBe(false);

    const store = new InMemoryExperienceStore();
    for (const item of [...training, ...heldOut]) await store.append(item);
    const engine = new LearningEngine(store, { scope: 'test', minSamples: 2 });
    const advice = await engine.advise('fix the project', ['slow_tool', 'fast_tool']);
    expect(advice.validation?.passed).toBe(false);
    expect(advice.applied).toBe(false);
    expect(advice.prompt).toBe('');
  });

  it('keeps server-only tool creation out of the browser surface', () => {
    const browser = selectTools({ sandboxEnabled: true, webSearchEnabled: true });
    const server = selectTools({ sandboxEnabled: true, webSearchEnabled: true, surface: 'server' });
    expect(browser.definitions.some((tool) => tool.name === 'create_tool')).toBe(false);
    expect(server.definitions.some((tool) => tool.name === 'create_tool')).toBe(true);
  });

  it('ignores the policy when apply is false while still recording experience', async () => {
    const store = new InMemoryExperienceStore();
    for (let index = 0; index < 3; index += 1) {
      await store.append(experience(`seed-${index}`, [toolExperience('slow_tool', 'timeout', 'timeout')]));
    }
    harness.turns = [{ text: 'done' }];
    const result = await run([], {
      learning: { store, scope: 'test', minSamples: 2, apply: false },
    });
    expect(JSON.stringify(harness.messages[0])).not.toContain('Learned execution policy');
    expect(result.learning?.advice?.applied).toBe(false);
    expect((await store.list('test')).length).toBe(4);
  });
});

describe('create_tool integration', () => {
  it('validates, persists and rejects a duplicate composite tool', async () => {
    const name = `test_recipe_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const executor = new ServerToolExecutor();
    const create = (id: string) => executor.executeTool(
      {
        id,
        toolName: 'create_tool',
        status: 'executing',
        arguments: {
          name,
          description: 'Read a file through a validated composite.',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
          steps: [{ tool: 'read_file', arguments: { path: '{{input.path}}' } }],
          output: '{{steps.0.output}}',
        },
      },
      'conv-1',
      'run-1',
      { webSearchEnabled: false, sandboxEnabled: true },
      true,
      undefined,
      'test-user',
    );

    try {
      const first = await create('create-1');
      expect(first.isError).toBe(false);
      const stored = await serverRecipeStore.list('user:test-user');
      expect(stored.some((recipe) => recipe.name === name)).toBe(true);

      const duplicate = await create('create-2');
      expect(duplicate.isError).toBe(true);
      expect(String(duplicate.output)).toMatch(/already exists/i);
    } finally {
      const stored = await serverRecipeStore.list('user:test-user');
      for (const recipe of stored.filter((item) => item.name === name)) {
        await serverRecipeStore.remove(recipe.id);
      }
    }
  });
});

describe('parallel dispatch', () => {
  it('starts independent parallel-safe tools together and preserves result order', async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const makeReader = (name: string) => tool(
      { name, parallelSafe: true, sideEffect: 'none' },
      async (call) => {
        started.push(name);
        if (started.length === 2) release();
        await gate;
        return { toolCallId: call.id, output: `${name}:ok`, isError: false };
      },
    );

    harness.turns = [
      {
        text: '',
        toolCalls: [
          { id: 'a', toolName: 'read_a', arguments: {} },
          { id: 'b', toolName: 'read_b', arguments: {} },
        ],
      },
      { text: 'Both reads completed.' },
    ];

    const result = await run([makeReader('read_a'), makeReader('read_b')]);
    expect(started.sort()).toEqual(['read_a', 'read_b']);
    expect(result.toolInvocations.map((item) => item.result.output)).toEqual(['read_a:ok', 'read_b:ok']);
    expect(result.invocations.every((item) => item.status === 'success')).toBe(true);
  });

  it('keeps side-effecting tools sequential', async () => {
    const started: string[] = [];
    const makeWriter = (name: string) => tool(
      { name, parallelSafe: false, sideEffect: 'filesystem' },
      async (call) => {
        started.push(name);
        return { toolCallId: call.id, output: `${name}:ok`, isError: false };
      },
    );
    harness.turns = [
      {
        text: '',
        toolCalls: [
          { id: 'a', toolName: 'write_a', arguments: {} },
          { id: 'b', toolName: 'write_b', arguments: {} },
        ],
      },
      { text: 'Writes completed.' },
    ];
    const result = await run([makeWriter('write_a'), makeWriter('write_b')]);
    expect(started).toEqual(['write_a', 'write_b']);
    expect(result.invocations.map((item) => item.status)).toEqual(['success', 'success']);
  });
});

describe('task plan context', () => {
  it('puts the durable plan into the system context before the first turn', async () => {
    harness.turns = [{ text: 'done' }];
    await run([], { taskPlan: '1. Inspect the failure\n2. Apply the smallest fix\n3. Run the check' });
    expect(JSON.stringify(harness.messages[0])).toContain('Active task plan');
    expect(JSON.stringify(harness.messages[0])).toContain('Run the check');
  });
});

describe('composite tool recipes', () => {
  const readTool = tool(
    {
      name: 'read_note',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    async (call) => ({ toolCallId: call.id, output: `note:${String(call.arguments.path)}`, isError: false }),
  );
  const upperTool = tool(
    {
      name: 'upper',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
    async (call) => ({ toolCallId: call.id, output: String(call.arguments.text).toUpperCase(), isError: false }),
  );

  const recipe: ToolRecipe = {
    id: 'recipe-1',
    scope: 'test',
    name: 'read_note_upper',
    description: 'Read a note and uppercase it.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    steps: [
      { tool: 'read_note', arguments: { path: '{{input.path}}' } },
      { tool: 'upper', arguments: { text: '{{steps.0.output}}' } },
    ],
    output: 'RESULT={{steps.1.output}}',
    createdAt: 1,
  };

  it('validates, compiles and executes a multi-step recipe', async () => {
    expect(validateRecipe(recipe, [readTool.definition, upperTool.definition]).ok).toBe(true);
    const compiled = compileRecipe(recipe, [readTool, upperTool]);
    expect(compiled).not.toBeNull();
    const result = await compiled!.execute(
      { id: 'call-1', toolName: recipe.name, arguments: { path: 'todo' }, status: 'executing' },
      { conversationId: 'conv-1', signal: new AbortController().signal, emit: () => undefined },
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('RESULT=NOTE:TODO');
  });

  it('refuses recipes that wrap approval-gated tools or create_tool', () => {
    const gated = tool(
      { name: 'danger', requiresApproval: true, parameters: { type: 'object', properties: {} } },
      async (call) => ({ toolCallId: call.id, output: 'no', isError: false }),
    );
    const gatedRecipe = { ...recipe, steps: [{ tool: 'danger', arguments: {} }] };
    expect(validateRecipe(gatedRecipe, [gated.definition]).errors.join(' ')).toMatch(/approval-gated/i);

    const recursive = { ...recipe, steps: [{ tool: 'create_tool', arguments: {} }] };
    expect(validateRecipe(recursive, []).errors.join(' ')).toMatch(/create_tool|unknown tool/i);
  });
});
