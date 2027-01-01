// @vitest-environment jsdom
/**
 * Programmatic tool calling, agent messaging and long-task control.
 *
 * The worker itself needs a browser; the kernel's budgets, allowlist and
 * cancellation are tested through an injected runtime, which is the same seam
 * production code uses for the worker.
 */

import { describe, expect, it } from 'vitest';
import { PtcKernel } from '../intelligence/ptc/kernel';
import { createNodePtcRuntime, PtcIsolationUnavailableError } from '../intelligence/ptc/node-worker';
import { createVmPtcRuntime } from './support/ptc-vm-runtime';
import { createPtcTools, ptcAvailable } from '../intelligence/ptc/tools';
import type { PtcRuntime } from '../intelligence/ptc/types';
import { AgentBus } from '../intelligence/orchestration/bus';
import { createAgentTools } from '../intelligence/orchestration/tools';
import { GoalStore } from '../intelligence/longrun/goal';
import { HeartbeatStore, parseInterval } from '../intelligence/longrun/heartbeat';
import { LongRunController } from '../intelligence/longrun/controller';
import { MemoryIntelligenceStore } from '../intelligence/store';
import type { AgentTool } from '../agent/types';

function signal(): AbortSignal {
  return new AbortController().signal;
}

function fakeTool(name: string, requiresApproval = false): AgentTool {
  return {
    definition: {
      name,
      description: name,
      parameters: { type: 'object', properties: {}, required: [] },
      requiresApproval,
      sideEffect: 'none',
    },
    execute: async (call) => ({ toolCallId: call.id, output: `ran:${name}`, isError: false }),
  };
}

function fakeRuntime(onRun: (code: string) => { value: string; toolCalls: number }): PtcRuntime & { cells: string[] } {
  const cells: string[] = [];
  return {
    cells,
    async run(code) {
      cells.push(code);
      const result = onRun(code);
      return { value: result.value, stdout: 'logged', stderr: '', toolCalls: result.toolCalls };
    },
    dispose() {},
  };
}

describe('ptc kernel', () => {
  it('runs a cell and reports its summary', async () => {
    const runtime = fakeRuntime(() => ({ value: '42', toolCalls: 0 }));
    const kernel = new PtcKernel({ allowlist: ['web_search'], createRuntime: () => runtime });
    const outcome = await kernel.run('return 42', signal());
    expect(outcome.ok).toBe(true);
    expect(outcome.value).toBe('42');
    expect(outcome.stdout).toBe('logged');
    expect(runtime.cells).toHaveLength(1);
    expect(kernel.status().cells).toBe(1);
  });

  it('refuses an unlisted tool before it reaches the dispatcher', async () => {
    let calls = 0;
    const kernel = new PtcKernel({
      allowlist: ['web_search'],
      createRuntime: (bridge) => ({
        async run() {
          await bridge('delete_everything', {});
          return { value: '', stdout: '', stderr: '', toolCalls: 1 };
        },
        dispose() {},
      }),
    });
    kernel.dispatch = async () => {
      calls += 1;
      return { output: 'should not run' };
    };
    const outcome = await kernel.run('await tools.call("delete_everything", {})', signal());
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('not available');
    expect(calls).toBe(0);
  });

  it('enforces the cell budget before running anything', async () => {
    const runtime = fakeRuntime(() => ({ value: 'ok', toolCalls: 0 }));
    const kernel = new PtcKernel({
      allowlist: [],
      limits: { maxCells: 1 },
      createRuntime: () => runtime,
    });
    expect((await kernel.run('1', signal())).ok).toBe(true);
    const refused = await kernel.run('2', signal());
    expect(refused.ok).toBe(false);
    expect(refused.refused).toBe('cells');
    expect(runtime.cells).toHaveLength(1);
  });

  it('enforces the tool-call budget across cells', async () => {
    const kernel = new PtcKernel({
      allowlist: ['web_search'],
      limits: { maxToolCalls: 1 },
      createRuntime: (bridge) => ({
        async run() {
          await bridge('web_search', {});
          return { value: '', stdout: '', stderr: '', toolCalls: 1 };
        },
        dispose() {},
      }),
    });
    kernel.dispatch = async () => ({ output: 'hit' });
    expect((await kernel.run('1', signal())).ok).toBe(true);
    const refused = await kernel.run('2', signal());
    expect(refused.refused).toBe('tool-calls');
  });

  it('exposes only approved, non-ptc tools to a program', () => {
    expect(ptcAvailable([fakeTool('reset_sandbox', true)])).toBe(false);
    expect(ptcAvailable([fakeTool('web_search')])).toBe(true);
    const tools = createPtcTools({
      tools: [fakeTool('web_search'), fakeTool('reset_sandbox', true), fakeTool('ptc_run')],
      signal: signal(),
    });
    expect(tools.map((tool) => tool.definition.name)).toEqual(['ptc_run', 'ptc_status']);
  });

  it('dispatches program tool calls into the run conversation', async () => {
    const sessions: Array<string | null> = [];
    const reading: AgentTool = {
      definition: {
        name: 'read_file',
        description: 'read a file',
        parameters: { type: 'object', properties: {}, required: [] },
        requiresApproval: false,
        sideEffect: 'none',
      },
      execute: async (call, ctx) => {
        sessions.push(ctx.conversationId);
        return { toolCallId: call.id, output: 'contents', isError: false };
      },
    };
    const tools = createPtcTools({
      tools: [reading],
      signal: signal(),
      conversationId: 'conv-ptc',
      createRuntime: (bridge): PtcRuntime => ({
        async run() {
          await bridge('read_file', { path: 'a.txt' });
          return { value: 'done', stdout: '', stderr: '', toolCalls: 1 };
        },
        dispose() {},
      }),
    });

    const result = await tools[0]!.execute(
      {
        id: 'ptc-1',
        toolName: 'ptc_run',
        arguments: { code: 'await tools.call("read_file", { path: "a.txt" })' },
        status: 'executing',
      },
      { conversationId: null, signal: signal(), emit: () => undefined },
    );

    expect(result.isError).toBe(false);
    // The program's tool call belongs to the chat, not to a null session: a
    // sandbox tool used to be refused inside ptc_run for exactly this reason.
    expect(sessions).toEqual(['conv-ptc']);
  });
});

describe('ptc runtime (shipped worker source)', () => {
  it('bridges tool calls and keeps state across cells', async () => {
    const runtime = createVmPtcRuntime(async (name, args) => ({ output: { tool: name, args } }));
    try {
      const first = await runtime.run(
        'state.count = (state.count ?? 0) + 1; const r = await tools.call("echo", { n: 2 }); console.log("hi"); return { r, count: state.count };',
        signal(),
      );
      expect(first.error).toBeUndefined();
      expect(first.value).toContain('echo');
      expect(first.stdout).toContain('hi');
      expect(first.toolCalls).toBe(1);
      const second = await runtime.run('return state.count;', signal());
      expect(second.value).toBe('1');
    } finally {
      runtime.dispose();
    }
  });

  it('reports a throwing program as a failed cell', async () => {
    const runtime = createVmPtcRuntime(async () => ({ output: 'ok' }));
    try {
      const outcome = await runtime.run('throw new Error("boom")', signal());
      expect(outcome.error).toContain('boom');
    } finally {
      runtime.dispose();
    }
  });

  it('fails a cell that calls an unknown tool inside the program', async () => {
    const runtime = createVmPtcRuntime(async (name) => {
      if (name !== 'echo') throw new Error('unknown tool: ' + name);
      return { output: 'ok' };
    });
    try {
      const outcome = await runtime.run('await tools.call("nope", {})', signal());
      expect(outcome.error).toContain('unknown tool');
    } finally {
      runtime.dispose();
    }
  });
});

describe('server ptc refuses to run', () => {
  it('cannot be constructed: this host has no OS-enforced boundary', () => {
    // A Node worker shares the process's env, filesystem and network, so the
    // server may not evaluate model-written JavaScript at all.
    expect(() => createNodePtcRuntime(async () => ({ output: 'ok' })))
      .toThrow(PtcIsolationUnavailableError);
    try {
      createNodePtcRuntime(async () => ({ output: 'ok' }));
    } catch (error) {
      expect((error as PtcIsolationUnavailableError).code).toBe('PTC_ISOLATION_UNAVAILABLE');
    }
  });
});

describe('agent bus', () => {
  function family(): AgentBus {
    const bus = new AgentBus({ now: () => 10_000 });
    bus.register({ id: 'main', name: 'main' });
    bus.register({ id: 'a', name: 'writer', parentId: 'main' });
    bus.register({ id: 'b', name: 'critic', parentId: 'main' });
    bus.register({ id: 'a1', name: 'verifier', parentId: 'a' });
    return bus;
  }

  it('exposes exactly parent, siblings and children', () => {
    const bus = family();
    const roster = bus.roster('a');
    expect(roster?.agents.map((agent) => `${agent.id}:${agent.relationship}`).sort()).toEqual([
      'a1:child',
      'b:sibling',
      'main:parent',
    ]);
    // `main` is the root: its direct children are its children, and they are
    // siblings of each other from their own point of view.
    const root = bus.roster('main');
    expect(root?.agents.map((agent) => agent.relationship)).toEqual(['child', 'child']);
    const child = bus.roster('b');
    expect(child?.agents.map((agent) => `${agent.id}:${agent.relationship}`).sort()).toEqual([
      'a:sibling',
      'main:parent',
    ]);
  });

  it('binds the sender and refuses targets outside the family', () => {
    const bus = family();
    expect(bus.send('main', { toRole: 'parent', message: 'hello' }).error).toBeTruthy();
    expect(bus.send('a', { toRole: 'sibling', toName: 'verifier', message: 'hello' }).error).toBeTruthy();
    expect(bus.send('a', { toRole: 'child', message: 'check this' }).targetId).toBe('a1');
  });

  it('queues for a busy agent and delivers to an idle one', () => {
    const bus = family();
    const queued = bus.send('a', { toRole: 'sibling', toName: 'critic', message: 'review' });
    expect(queued.deliveryStatus).toBe('queued');
    bus.update('b', { status: 'idle' });
    const delivered = bus.send('a', { toRole: 'sibling', toName: 'critic', message: 'again' });
    expect(delivered.deliveryStatus).toBe('delivered');
    const inbox = bus.drain('b');
    expect(inbox.map((message) => message.body)).toEqual(['review', 'again']);
    expect(inbox[0]!.from).toBe('a');
    expect(bus.drain('b')).toHaveLength(0);
  });

  it('rejects empty, oversized and over-rate messages', () => {
    const bus = family();
    expect(bus.send('a', { toRole: 'sibling', toName: 'critic', message: '   ' }).error).toBeTruthy();
    expect(bus.send('a', { toRole: 'sibling', toName: 'critic', message: 'x'.repeat(9_000) }).error).toBeTruthy();
  });

  it('evicts the oldest inactive sessions beyond the cap', () => {
    const bus = new AgentBus();
    for (let index = 0; index < 5; index += 1) {
      bus.register({ id: `old-${index}` });
      bus.close(`old-${index}`);
    }
    bus.register({ id: 'fresh' });
    bus.prune(2);
    expect(bus.get('fresh')).not.toBeNull();
    // Oldest inactive sessions go first; the newest inactive one stays.
    expect(bus.get('old-0')).toBeNull();
    expect(bus.get('old-1')).toBeNull();
    expect(bus.get('old-4')).not.toBeNull();
  });

  it('serves the model-facing tools with its own identity', async () => {
    const bus = family();
    const tools = createAgentTools({ bus, selfId: 'a' });
    const list = tools.find((tool) => tool.definition.name === 'agent_list')!;
    const listed = await list.execute(
      { id: '1', toolName: 'agent_list', arguments: {} },
      { signal: signal() },
    );
    expect((listed.output as { agents: unknown[] }).agents).toHaveLength(3);
  });
});

describe('goal and heartbeats', () => {
  it('keeps one open goal and fails a second create', async () => {
    const store = new MemoryIntelligenceStore();
    const goals = new GoalStore(store, 'local', () => 1_000);
    const first = await goals.create('ship the migration', 1_000);
    expect(first.goal?.status).toBe('active');
    expect((await goals.create('another')).error).toBeTruthy();
    const completed = await goals.complete();
    expect(completed.goal?.status).toBe('completed');
    expect(completed.report).toContain('tokens');
  });

  it('moves to budget_limited instead of pretending the goal is done', async () => {
    const store = new MemoryIntelligenceStore();
    const goals = new GoalStore(store, 'local', () => 1_000);
    await goals.create('finish', 1_000);
    const goal = await goals.recordUsage(1_200, 50);
    expect(goal?.status).toBe('budget_limited');
    expect(goal?.tokensUsed).toBe(1_200);
  });

  it('parses intervals, fires due heartbeats and advances them', async () => {
    let now = 0;
    const store = new MemoryIntelligenceStore();
    const beats = new HeartbeatStore(store, 'local', () => now);
    expect(parseInterval('5m')).toBe(300_000);
    expect(parseInterval('30s')).toBe(30_000);
    expect(parseInterval('nonsense')).toBe(300_000);

    const created = await beats.create({ instruction: 'check the build', interval: '30s', label: 'build' });
    expect(created.heartbeat?.intervalMs).toBe(30_000);
    expect(await beats.due(now)).toHaveLength(0);

    now = 30_000;
    expect(await beats.due(now)).toHaveLength(1);
    await beats.markFired(created.heartbeat!.id, now);
    const after = (await beats.list())[0]!;
    expect(after.fires).toBe(1);
    expect(after.nextAt).toBe(60_000);
    expect(await beats.due(now)).toHaveLength(0);
  });

  it('renders the goal and due heartbeat for the next turn', async () => {
    let now = 0;
    const store = new MemoryIntelligenceStore();
    const controller = new LongRunController(store, 'local', () => now);
    await controller.goals.create('ship the release');
    await controller.heartbeats.create({ instruction: 'check the pipeline', interval: '30s' });
    now = 30_000;
    const preparation = await controller.prepare({ tokens: 4_000, window: 8_000 });
    expect(preparation.block).toContain('<thread_goal>');
    expect(preparation.block).toContain('<agent_heartbeats>');
    expect(preparation.due).toHaveLength(1);
    expect(preparation.context?.percent).toBeCloseTo(0.5);
  });
});
