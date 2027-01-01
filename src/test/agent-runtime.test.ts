// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentEvent, AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import {
  selectTools,
  providerToolSchemas,
  allToolDefinitions,
  SANDBOX_TOOL_NAMES,
} from '../tools/registry';
import { PathLeaseRegistry, normalizeResourcePath } from '../swarm/tools/path-lease';
import { discoverSkills, selectSkills, renderSkillInjection, toAppSkill } from '../server/skills/loader';
import {
  AgentTaskRuntime,
  InMemoryTaskStateStore,
  planTaskSteps,
} from '../agent/task-runtime';
import { uuidv7 } from '../lib/uuid';

// ─── Deterministic provider harness ──────────────────────────────────
// The runner is tested through its real loop; only the provider edge is fake.
const harness = vi.hoisted(() => ({
  turns: [] as Array<{
    text: string;
    thinking?: string;
    toolCalls?: Array<{ id: string; toolName: string; arguments: unknown }>;
    citation?: { title: string; url: string; snippet: string; source: string };
    error?: string;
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
      if (turn.error) {
        yield { type: 'error', error: { message: turn.error } };
        return;
      }
      if (turn.thinking) yield { type: 'delta_thinking', content: turn.thinking };
      if (turn.text) yield { type: 'delta_text', content: turn.text };
      for (const call of turn.toolCalls ?? []) {
        yield { type: 'tool_call', toolCall: call };
      }
      if (turn.citation) {
        yield { type: 'citation', citation: { ...turn.citation, fetchedAt: Date.now() } };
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

afterEach(() => {
  harness.turns = [];
  harness.messages = [];
});

describe('authoritative tool registry', () => {
  it('resolves exactly one definition per tool with no duplicates', () => {
    const names = allToolDefinitions().map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(['web_search', 'run_code', 'edit_file', 'reset_sandbox']));
  });

  it('does not offer gated tools when the gates are closed, and says why', () => {
    const selection = selectTools({ sandboxEnabled: false, webSearchEnabled: false });
    // Ungated tools stay readable with every gate off: read_spill exists only
    // because the runtime stored an oversized result; the skill catalog tools
    // are the progressive-disclosure entry points.
    expect(selection.definitions.map((d) => d.name)).toEqual(
      expect.arrayContaining(['read_spill', 'load_skill', 'read_skill_file']),
    );
    expect(selection.definitions.some((d) => d.name === 'web_search')).toBe(false);
    expect(selection.definitions.some((d) => d.name === 'run_code')).toBe(false);
    expect(selection.definitions.some((d) => d.name === 'view_file')).toBe(false);
    const code = selection.availability.find((t) => t.name === 'run_code');
    expect(code?.available).toBe(false);
    expect(code?.reason).toMatch(/off/i);

    const opened = selectTools({ sandboxEnabled: true, webSearchEnabled: false });
    // Browser surface: server-only background shell tools are not offered
    // (the browser cannot spawn native processes; server runs get them).
    const browserSandbox = SANDBOX_TOOL_NAMES.filter((n) => n !== 'run_shell_background' && n !== 'shell_status' && n !== 'pty_session');
    expect(opened.definitions.map((d) => d.name)).toEqual(['read_spill', 'tool_search', 'load_skill', 'read_skill_file', ...browserSandbox]);
    const serverOpened = selectTools({ sandboxEnabled: true, webSearchEnabled: false, surface: 'server' });
    const serverNames = serverOpened.definitions.map((d) => d.name);
    expect(serverNames).toContain('run_shell_background');
    expect(serverNames).toContain('shell_status');
    expect(serverNames).toContain('pty_session');
    expect(serverNames).not.toContain('web_search');
    // Server surface also carries skill/tool authoring tools; only sandbox order is asserted.
    expect(serverNames.filter((n) => (SANDBOX_TOOL_NAMES as readonly string[]).includes(n))).toEqual([...SANDBOX_TOOL_NAMES]);
    expect(opened.availability.find((t) => t.name === 'web_search')?.available).toBe(false);
  });

  it('honors an explicit allowlist (least privilege)', () => {
    const selection = selectTools({
      sandboxEnabled: true,
      webSearchEnabled: true,
      allow: ['read_file'],
    });
    expect(selection.definitions.map((d) => d.name)).toEqual(['read_file']);
    expect(selection.availability.find((t) => t.name === 'write_file')?.reason).toMatch(/not granted/i);
  });

  it('serializes provider-compatible schemas from the same definitions', () => {
    const defs = allToolDefinitions();
    const openai = providerToolSchemas('openai', defs) as Array<Record<string, unknown>>;
    expect(openai[0]).toMatchObject({ type: 'function' });
    const anthropic = providerToolSchemas('anthropic', defs) as Array<Record<string, unknown>>;
    expect(anthropic[0]).toHaveProperty('input_schema');
    const google = providerToolSchemas('google', defs) as Array<{ functionDeclarations: unknown[] }>;
    expect(google[0].functionDeclarations.length).toBe(defs.length);
    expect(providerToolSchemas('openai', [])).toBeUndefined();
  });
});

describe('agent loop tool execution', () => {
  it('A: executes a valid tool call, feeds the result back, and answers', async () => {
    const executed: Array<Record<string, unknown>> = [];
    harness.turns = [
      { text: '', toolCalls: [{ id: 'call-1', toolName: 'echo', arguments: { value: 'hello' } }] },
      { text: 'Echo said hello.' },
    ];

    const result = await run([
      tool(
        {
          name: 'echo',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        },
        async (call) => {
          executed.push(call.arguments);
          return { toolCallId: call.id, output: `echo:${call.arguments.value}`, isError: false };
        },
      ),
    ]);

    expect(executed).toEqual([{ value: 'hello' }]);
    expect(result.text).toBe('Echo said hello.');
    expect(result.invocations).toHaveLength(1);
    expect(result.invocations[0]).toMatchObject({ toolName: 'echo', status: 'success', attempts: 1 });
    // The model's second turn must contain the real observation, not a fabrication.
    const secondTurn = harness.messages[1];
    const toolMessage = secondTurn.find((m) => m.role === 'tool');
    expect(toolMessage?.content).toEqual([{ type: 'text', text: 'echo:hello' }]);
  });

  it('B: rejects malformed arguments without executing and reports the schema', async () => {
    const execute = vi.fn(async (call: ToolCall) => ({ toolCallId: call.id, output: 'should not run', isError: false }));
    harness.turns = [
      { text: '', toolCalls: [{ id: 'call-1', toolName: 'echo', arguments: {} }] },
      { text: 'I could not call the tool because the argument was missing.' },
    ];

    const result = await run([
      tool(
        {
          name: 'echo',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        },
        execute,
      ),
    ]);

    expect(execute).not.toHaveBeenCalled();
    expect(result.invocations[0]).toMatchObject({ status: 'error', errorCategory: 'validation' });
    const transcriptText = JSON.stringify(harness.messages[1]);
    expect(transcriptText.toLowerCase()).toContain('validation failed');
    expect(result.text).toContain('could not call the tool');
  });

  it('C: chains multiple tools whose arguments depend on earlier results', async () => {
    const calls: string[] = [];
    harness.turns = [
      { text: '', toolCalls: [{ id: 'c1', toolName: 'lookup', arguments: { key: 'price' } }] },
      { text: '', toolCalls: [{ id: 'c2', toolName: 'double', arguments: { amount: 21 } }] },
      { text: 'The doubled price is 42.' },
    ];
    const tools = [
      tool({ name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }, async (call) => {
        calls.push('lookup');
        return { toolCallId: call.id, output: '21', isError: false };
      }),
      tool({ name: 'double', parameters: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] } }, async (call) => {
        calls.push(`double:${call.arguments.amount}`);
        return { toolCallId: call.id, output: '42', isError: false };
      }),
    ];

    const result = await run(tools);
    expect(calls).toEqual(['lookup', 'double:21']);
    expect(result.invocations.map((i) => i.status)).toEqual(['success', 'success']);
    expect(result.text).toContain('42');
  });

  it('D: retries a retryable idempotent tool once and records the attempt count', async () => {
    let attempts = 0;
    harness.turns = [
      { text: '', toolCalls: [{ id: 'c1', toolName: 'flaky', arguments: {} }] },
      { text: 'Recovered.' },
    ];
    const result = await run([
      tool(
        {
          name: 'flaky',
          parameters: { type: 'object', properties: {}, required: [] },
          retryPolicy: { maxAttempts: 2, retryable: true, idempotent: true },
        },
        async (call) => {
          attempts += 1;
          return { toolCallId: call.id, output: attempts === 1 ? 'temporary failure' : 'ok', isError: attempts === 1 };
        },
      ),
    ]);

    expect(attempts).toBe(2);
    expect(result.invocations[0]).toMatchObject({ status: 'success', attempts: 2 });
  });

  it('D2: never replays a non-idempotent side effect', async () => {
    let attempts = 0;
    harness.turns = [
      { text: '', toolCalls: [{ id: 'c1', toolName: 'mutate', arguments: {} }] },
      { text: 'The write failed.' },
    ];
    await run([
      tool(
        {
          name: 'mutate',
          parameters: { type: 'object', properties: {}, required: [] },
          retryPolicy: { maxAttempts: 3, retryable: true, idempotent: false },
        },
        async (call) => {
          attempts += 1;
          return { toolCallId: call.id, output: 'failed', isError: true };
        },
      ),
    ]);
    expect(attempts).toBe(1);
  });

  it('M: refuses an approval-gated tool without an approval channel, and runs it when approved', async () => {
    const execute = vi.fn(async (call: ToolCall) => ({ toolCallId: call.id, output: 'wiped', isError: false }));
    const gated = tool(
      { name: 'reset_sandbox', parameters: { type: 'object', properties: {} }, requiresApproval: true },
      execute,
    );

    harness.turns = [
      { text: '', toolCalls: [{ id: 'c1', toolName: 'reset_sandbox', arguments: {} }] },
      { text: 'I need approval to do that.' },
    ];
    const denied = await run([gated]);
    expect(execute).not.toHaveBeenCalled();
    expect(denied.invocations[0]).toMatchObject({ status: 'denied', errorCategory: 'approval' });

    execute.mockClear();
    harness.turns = [
      { text: '', toolCalls: [{ id: 'c2', toolName: 'reset_sandbox', arguments: {} }] },
      { text: 'Sandbox reset.' },
    ];
    const approved = await run([gated], { requestApproval: async () => true });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(approved.invocations[0].status).toBe('success');

    harness.turns = [
      { text: '', toolCalls: [{ id: 'c3', toolName: 'reset_sandbox', arguments: {} }] },
      { text: 'Cancelled.' },
    ];
    const explicitDenial = await run([gated], { requestApproval: async () => false });
    expect(explicitDenial.invocations[0].status).toBe('denied');
  });

  it('uses an injected credential resolver (server has no browser vault)', async () => {
    harness.turns = [{ text: 'done' }];
    let resolutions = 0;
    const result = await run([], {
      resolveApiKey: async () => {
        resolutions += 1;
        return 'server-side-key';
      },
    });
    expect(resolutions).toBeGreaterThan(0);
    expect(result.text).toBe('done');
  });

  it('stops dispatching tools once the call budget is exhausted', async () => {
    let executions = 0;
    harness.turns = [
      {
        text: '',
        toolCalls: [
          { id: 'c1', toolName: 'tick', arguments: {} },
          { id: 'c2', toolName: 'tick', arguments: { n: 2 } },
          { id: 'c3', toolName: 'tick', arguments: { n: 3 } },
        ],
      },
      { text: 'Stopped after the budget.' },
    ];
    const tools = [
      tool({ name: 'tick', parameters: { type: 'object', properties: { n: { type: 'number' } } } }, async (call) => {
        executions += 1;
        return { toolCallId: call.id, output: 'ok', isError: false };
      }),
    ];

    const result = await run(tools, { maxToolCalls: 1 });
    expect(executions).toBe(1);
    expect(result.invocations.map((i) => i.status)).toEqual(['success', 'error', 'error']);
    expect(result.invocations.slice(1).every((i) => i.errorCategory === 'budget')).toBe(true);
  });

  it('forwards provider citations to the host', async () => {
    harness.turns = [{
      text: 'Grounded answer.',
      citation: { title: 'Official docs', url: 'https://example.com/docs', snippet: 'evidence', source: 'example.com' },
    }];
    const events: AgentEvent[] = [];
    const controller = new AbortController();

    await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
      context: {
        conversationId: 'conv-1',
        signal: controller.signal,
        emit: (event) => events.push(event),
      },
      maxIterations: 1,
      nativeTools: true,
      resolveApiKey: async () => 'test-key',
      signal: controller.signal,
    });

    const citationEvent = events.find((event) => event.type === 'citation');
    expect(citationEvent).toMatchObject({
      type: 'citation',
      citation: { url: 'https://example.com/docs', title: 'Official docs' },
    });
    expect(events.some((event) => event.type === 'text_delta')).toBe(true);
  });

  it('N: cancellation during a tool aborts the run instead of hanging', async () => {
    const controller = new AbortController();
    harness.turns = [{ text: '', toolCalls: [{ id: 'c1', toolName: 'slow', arguments: {} }] }];
    const slow = tool({ name: 'slow', parameters: { type: 'object', properties: {} } }, async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });

    await expect(run([slow], { signal: controller.signal })).rejects.toThrow(/aborted/i);
  });
});

describe('agent task runtime', () => {
  it('plans research and execution steps only when the capabilities exist', () => {
    const steps = planTaskSteps({
      goal: 'Research the latest React release and benchmark a small script',
      canWebSearch: true,
      canExecuteCode: true,
      canUseFiles: true,
      agentMode: true,
    });
    expect(steps.map((s) => s.requires)).toEqual([undefined, ['web_search'], ['code', 'files'], undefined, undefined]);

    const simple = planTaskSteps({
      goal: 'Say hello',
      canWebSearch: false,
      canExecuteCode: false,
      canUseFiles: false,
      agentMode: false,
    });
    expect(simple).toHaveLength(2);
  });

  it('F/O: only verifies as completed when required work succeeded; failures are explicit', async () => {
    const store = new InMemoryTaskStateStore();
    const task = await AgentTaskRuntime.create({
      goal: 'Run the calculation',
      canWebSearch: false,
      canExecuteCode: true,
      canUseFiles: false,
      agentMode: true,
      store,
    });
    await task.start();
    const executeStep = task.snapshot.steps.find((s) => s.requires?.includes('code'));
    expect(executeStep).toBeDefined();
    await task.failStep(executeStep!.id, 'run_code returned exit status 1');

    const verification = await task.verify('Here is an answer I guessed anyway.');
    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/Required step .* failed/);
    expect(task.snapshot.status).toBe('failed');
    await expect(store.load(task.id)).resolves.toMatchObject({ status: 'failed' });
  });

  it('G: resumes a task after interruption from a valid checkpoint', async () => {
    const store = new InMemoryTaskStateStore();
    const task = await AgentTaskRuntime.create({
      goal: 'Produce a report',
      canWebSearch: false,
      canExecuteCode: false,
      canUseFiles: false,
      agentMode: true,
      store,
    });
    await task.start();
    const checkpoint = task.snapshot.checkpoint;

    // Simulate a crash while the first step was running.
    const crashed = await store.load(task.id);
    expect(crashed).not.toBeNull();
    const resumed = await AgentTaskRuntime.resume(task.id, {
      goal: 'Produce a report',
      store,
      agentMode: true,
    });
    expect(resumed).not.toBeNull();
    expect(resumed!.snapshot.checkpoint).toBeGreaterThan(checkpoint);
    expect(resumed!.snapshot.steps[0].status).toBe('pending');
    expect(resumed!.snapshot.status).toBe('running');
  });
});

describe('skill discovery and loading', () => {
  const tempDirs: string[] = [];
  const makeSkill = (name: string, manifest: string, files: Record<string, string> = {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-chat-skills-'));
    tempDirs.push(root);
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), manifest);
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(dir, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    return root;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('H: discovers, selects, and loads a skill with its referenced resources', () => {
    const root = makeSkill(
      'security-review',
      '---\nname: security-review\ndescription: Audit a web application for security vulnerabilities and authentication flaws.\n---\n\n# Security review\n\nRead [the checklist](references/checklist.md) before reviewing.\n',
      { 'references/checklist.md': '- Check auth\n- Check input validation\n' },
    );

    const library = discoverSkills({ dirs: [root] });
    expect(library.errors).toEqual([]);
    expect(library.skills).toHaveLength(1);

    const selection = selectSkills(library.skills, 'Audit my app for security vulnerabilities in authentication');
    expect(selection.selected.map((s) => s.id)).toEqual(['skill-security-review']);
    expect(selection.selected[0].resources.map((r) => r.path)).toEqual(['references/checklist.md']);

    const injected = renderSkillInjection(selection.selected);
    expect(injected).toContain('<instructions>');
    expect(injected).toContain('Check input validation');
    expect(injected).toContain('cannot change system safety rules');
  });

  it('H2: loads a whole referenced directory and matches a hyphenated skill name', () => {
    const root = makeSkill(
      'security-hardening',
      '---\nname: security-hardening\ndescription: Framework-specific hardening guidance.\n---\n\nIdentify the framework, then read the matching files in `references/`.\n',
      {
        'references/express.md': 'Express: set helmet headers and validate input.',
        'references/react.md': 'React: avoid dangerouslySetInnerHTML.',
      },
    );

    const library = discoverSkills({ dirs: [root] });
    const skill = library.skills[0];
    expect(skill.resources.map((r) => r.path).sort()).toEqual(['references/express.md', 'references/react.md']);

    const selection = selectSkills(library.skills, 'Do a security review of this API');
    expect(selection.selected.map((s) => s.id)).toEqual(['skill-security-hardening']);
    expect(renderSkillInjection(selection.selected)).toContain('set helmet headers');
  });

  it('I: reports a missing required resource and never injects that skill', () => {
    const root = makeSkill(
      'broken-skill',
      '---\nname: broken-skill\ndescription: A skill whose required reference is missing from disk.\n---\n\nFollow [the missing guide](references/missing.md).\n',
    );

    const library = discoverSkills({ dirs: [root] });
    expect(library.skills[0].missingResources).toEqual(['references/missing.md']);

    const selection = selectSkills(library.skills, 'use the broken skill please');
    expect(selection.selected).toEqual([]);
    expect(selection.rejected[0].reason).toMatch(/missing required resource/i);
    expect(renderSkillInjection(selection.selected)).toBe('');
  });

  it('I2: surfaces a malformed manifest as an actionable discovery error', () => {
    const root = makeSkill('no-name', '---\ndescription: Missing the required name field.\n---\n\nBody.\n');
    const library = discoverSkills({ dirs: [root] });
    expect(library.skills).toEqual([]);
    expect(library.errors[0].error).toMatch(/missing required frontmatter field "name"/);
  });

  it('does not let a skill read files outside its own directory', () => {
    const root = makeSkill(
      'escape',
      '---\nname: escape\ndescription: Attempts to traverse outside the skill directory.\n---\n\nSee [secret](../../etc/passwd).\n',
    );
    const library = discoverSkills({ dirs: [root] });
    expect(library.skills[0].missingResources[0]).toMatch(/escapes the skill directory/);
    expect(toAppSkill(library.skills[0]).name).toBe('escape');
  });
});

describe('swarm write-conflict leases', () => {
  it('L: prevents two agents from claiming the same path and normalizes traversal', () => {
    const leases = new PathLeaseRegistry();
    const a = uuidv7() as never;
    const b = uuidv7() as never;

    expect(leases.tryAcquire('/sandbox/out/report.md', a)).toEqual({ ok: true });
    const conflict = leases.tryAcquire('out/report.md', b);
    expect(conflict).toEqual({ ok: false, path: 'out/report.md', heldBy: a });

    leases.release('/sandbox/out/report.md', a);
    expect(leases.tryAcquire('out/report.md', b)).toEqual({ ok: true });
    expect(normalizeResourcePath('/sandbox/../etc/passwd')).toBe('etc/passwd');
  });
});

describe('final answer accumulation', () => {
  it('keeps the prose from an earlier turn when the closing turn is empty', async () => {
    // The model wrote its answer, then made one tool call, then ended with no
    // prose. The run used to report empty text here, which the UI rendered as
    // "the run finished without producing a reply".
    harness.turns = [
      { text: 'Here is what I found. ', toolCalls: [{ id: 'c1', toolName: 'probe', arguments: {} }] },
      { text: '' },
    ];

    const result = await run([
      tool({ name: 'probe' }, async (call) => ({ toolCallId: call.id, output: 'ok', isError: false })),
    ]);

    expect(result.text).toContain('Here is what I found');
  });

  it('asks for a closing answer when every turn was a tool call', async () => {
    harness.turns = [
      { text: '', toolCalls: [{ id: 'c1', toolName: 'probe', arguments: {} }] },
      { text: '', toolCalls: [{ id: 'c2', toolName: 'probe', arguments: {} }] },
      { text: 'The probe returned ok.' },
    ];

    const result = await run(
      [tool({ name: 'probe' }, async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }))],
      { maxIterations: 1 },
    );

    expect(result.text).toContain('The probe returned ok');
  });
});

describe('text-rendered calls on a native provider', () => {
  it('runs the XML <function> call instead of showing its markup', async () => {
    // Ollama and some OpenRouter models render the call with their chat
    // template instead of sending it through the provider's tool_calls field.
    const call = [
      '<tool_call>',
      '<function=save_note>',
      '<parameter=value>',
      'hello from the template',
      '</parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n');
    harness.turns = [{ text: call }, { text: 'Saved the note.' }];

    let executed: Record<string, unknown> | null = null;
    const result = await run([
      tool(
        {
          name: 'save_note',
          parameters: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
          },
        },
        async (toolCall) => {
          executed = toolCall.arguments;
          return { toolCallId: toolCall.id, output: 'saved', isError: false };
        },
      ),
    ], { provider: 'openrouter' });

    expect(executed).toEqual({ value: 'hello from the template' });
    expect(result.text).toBe('Saved the note.');
    expect(result.text).not.toContain('tool_call');
    // The recovered call must be attached to the assistant turn, or the
    // provider sees a tool result with no call to answer.
    const assistantTurn = harness.messages[1]?.find(
      (message) => message.role === 'assistant' && message.toolCalls?.length,
    );
    expect(assistantTurn?.toolCalls?.[0]).toMatchObject({
      name: 'save_note',
      arguments: '{"value":"hello from the template"}',
    });
  });

  it('runs a whole-answer XML call on a provider not known to render text calls', async () => {
    // A native provider's model can still answer with its chat template's call
    // form. The registry only lists Ollama/OpenRouter as known offenders, so a
    // Groq/Together/OpenCode model used to have its call dropped: the raw block
    // became the whole reply and the plan never ran.
    const leaked = [
      '<tool_call>',
      '<function=update_plan>',
      '<parameter=steps>',
      '[{"id": "design-concept", "status": "done", "title": "Define retro-futuristic terminal aesthetic"},',
      ' {"id": "hero-section", "status": "active", "title": "Build terminal-style hero"}]',
      '</parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n');
    harness.turns = [{ text: leaked }, { text: 'The plan is underway.' }];

    let plan: Record<string, unknown> | null = null;
    const result = await run([
      tool(
        {
          name: 'update_plan',
          parameters: {
            type: 'object',
            properties: { steps: { type: 'array', items: { type: 'object' } } },
            required: ['steps'],
          },
        },
        async (toolCall) => {
          plan = toolCall.arguments;
          return { toolCallId: toolCall.id, output: 'Plan updated.', isError: false };
        },
      ),
    ], { provider: 'groq', model: 'moonshotai/kimi-k2-instruct' });

    expect(plan).toEqual({
      steps: [
        { id: 'design-concept', status: 'done', title: 'Define retro-futuristic terminal aesthetic' },
        { id: 'hero-section', status: 'active', title: 'Build terminal-style hero' },
      ],
    });
    expect(result.invocations[0]).toMatchObject({ toolName: 'update_plan', status: 'success' });
    expect(result.text).toBe('The plan is underway.');
  });

  it('leaves a call block quoted inside prose inert on that provider', async () => {
    const execute = vi.fn(async (call: ToolCall) => ({
      toolCallId: call.id,
      output: 'should not run',
      isError: false,
    }));
    harness.turns = [{
      text: 'To save a note, send this block: <tool_call>\n<function=save_note>\n<parameter=value>hi</parameter>\n</function>\n</tool_call>',
    }];

    const result = await run([
      tool(
        {
          name: 'save_note',
          parameters: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
          },
        },
        execute,
      ),
    ], { provider: 'groq', model: 'moonshotai/kimi-k2-instruct' });

    expect(execute).not.toHaveBeenCalled();
    expect(result.invocations).toHaveLength(0);
  });

  it('runs the exact leaked update_plan block and keeps it out of the answer', async () => {
    // The failing run came through OpenRouter, whose upstream can pass a Qwen3
    // model's chat template through as plain text (the registry's two Qwen3
    // entries are qwen/qwen3-coder:free and qwen/qwen3-next-80b-a3b-instruct:free).
    // This is the block that reached the user verbatim: the JSON brace scanner
    // read the first `{` inside the steps array, found no tool name, and
    // dropped the call, so no plan was recorded.
    const leaked = [
      '<tool_call>',
      '<function=update_plan>',
      '<parameter=steps>',
      '[{"id":"design-direction","title":"Define the direction","status":"done"},',
      ' {"id":"verify","title":"Verify the file works","status":"active"}]',
      '</parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n');
    // The incident ended with the raw block as the assistant's whole message.
    harness.turns = [{ text: leaked }, { text: 'The debugger page is ready.' }];

    let plan: Record<string, unknown> | null = null;
    const result = await run([
      tool(
        {
          name: 'update_plan',
          parameters: {
            type: 'object',
            properties: { steps: { type: 'array', items: { type: 'object' } } },
            required: ['steps'],
          },
        },
        async (toolCall) => {
          plan = toolCall.arguments;
          return { toolCallId: toolCall.id, output: 'Plan updated.', isError: false };
        },
      ),
    ], {
      provider: 'openrouter',
      model: 'qwen/qwen3-coder:free',
    });

    // The plan actually ran with the steps the model emitted.
    expect(plan).toEqual({
      steps: [
        { id: 'design-direction', title: 'Define the direction', status: 'done' },
        { id: 'verify', title: 'Verify the file works', status: 'active' },
      ],
    });
    expect(result.invocations[0]).toMatchObject({ toolName: 'update_plan', status: 'success' });

    // And no scaffolding leaked into the final answer.
    expect(result.text).toBe('The debugger page is ready.');
    expect(result.text).not.toContain('tool_call');
    expect(result.text).not.toContain('function=update_plan');
  });
});
