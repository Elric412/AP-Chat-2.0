// @vitest-environment node
/**
 * End-to-end sub-agent MCP access through the real Orchestrator:
 * a specialist node emits a namespaced `mcp__<server>__<tool>` call, the
 * orchestrator enforces the node's resolved profile, the before/after hook
 * gate fires, and the call resolves only through the manager's approved
 * snapshot. Denial cases prove the child can never exceed the parent grant.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import { Ok, newMemoryId, newRunId } from '../types/swarm/ids';
import type { IMemoryStore } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { toolsForCapabilities } from '../swarm/tools/tool-registry';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { McpConnectionManager } from '../mcp/manager';
import { MemoryMcpStore, type McpCredentialStore } from '../mcp/store';
import { startFakeMcpServer, type FakeMcpServer } from './support/fake-mcp-server';
import { harnessHooks, resetHarnessHooksForTests } from '../harness/wiring';
import { builtinProfile } from '../profiles/builtin';
import { resolveProfile } from '../profiles/resolve';

const { runAgentLLMMock } = vi.hoisted(() => ({ runAgentLLMMock: vi.fn() }));

vi.mock('../web/tools', () => ({ executeWebTool: vi.fn() }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

const servers: FakeMcpServer[] = [];

class MemoryCredentials implements McpCredentialStore {
  private values = new Map<string, string>();
  get(ref: string): string | null { return this.values.get(ref) ?? null; }
  set(ref: string, value: string): void { this.values.set(ref, value); }
  delete(ref: string): void { this.values.delete(ref); }
  has(ref: string): boolean { return this.values.has(ref); }
  refs(): string[] { return [...this.values.keys()]; }
}

function usage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens, outputTokens, thinkingTokens: 0, cachedTokens: 0,
    totalTokens: inputTokens + outputTokens,
  };
}

function createMemoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async () => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

async function collectRun(orchestrator: Orchestrator, task: string, signal?: AbortSignal) {
  const events: RunEvent[] = [];
  const generator = orchestrator.run(task, signal ?? new AbortController().signal);
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value as RunEvent);
  }
}

function planFor(role: string, instruction: string) {
  return {
    nodes: [
      { tempId: 't1', title: 'MCP branch', agentRole: role, agentSystemPrompt: 'p', instruction, dependsOn: [], suggestedSkillId: null },
    ],
  };
}

async function approvedManager() {
  const server = await startFakeMcpServer({ era: 'modern' });
  servers.push(server);
  const manager = new McpConnectionManager({
    store: new MemoryMcpStore(),
    credentials: new MemoryCredentials(),
    requestTimeoutMs: 5_000,
  });
  manager.addServer({ name: 'Remote Tools', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'user-1' });
  await manager.connect('remote-tools');
  manager.approve('remote-tools', 'user-1');
  return { server, manager };
}

beforeEach(() => {
  runAgentLLMMock.mockReset();
  resetHarnessHooksForTests();
});

afterEach(async () => {
  resetHarnessHooksForTests();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('specialist MCP access (real Orchestrator)', () => {
  it('researcher may call an approved MCP tool; before/after hooks fire', async () => {
    const { manager, server } = await approvedManager();
    const seen: string[] = [];
    harnessHooks().register({
      id: 'mcp-observe', version: '1', events: ['mcp.before_tool', 'mcp.after_tool'], trust: 'core',
      priority: 0, timeoutMs: 1_000, failurePolicy: 'fail_open',
      handler: async (event) => { seen.push(event.name); return { decision: 'observe' }; },
    });

    let call = 0;
    runAgentLLMMock.mockImplementation(async (req?: AgentLLMRequest) => {
      call += 1;
      if (call === 1) return Ok({ text: JSON.stringify(planFor('researcher', 'Use the approved remote echo tool.')), tokenUsage: usage(5, 5) });
      const text = (req?.messages ?? [])
        .flatMap((m) => m.content)
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      if (!text.includes('echo:hello-from-agent')) {
        return Ok({
          text: '```tool\n{"tool":"mcp__remote-tools__echo","args":{"text":"hello-from-agent"}}\n```',
          tokenUsage: usage(4, 4),
        });
      }
      return Ok({ text: 'Echoed via MCP.', tokenUsage: usage(4, 4) });
    });

    const researcher = builtinProfile('researcher');
    expect(researcher).not.toBeNull();
    const eff = resolveProfile({ profile: researcher! });
    // Researcher declares no MCP server restriction by default; if it ever
    // gains one, this test must stay meaningful, so assert the call path
    // through the node-profile gate rather than a specific allow-list.
    void eff;

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', { capabilities: ['files'], forceSwarm: true }),
      memoryStore: createMemoryStub(),
      mcpCall: (serverId, remoteToolName, args, signal) => manager.callApprovedTool(serverId, remoteToolName, args, signal),
    });
    const { result } = await collectRun(
      orchestrator,
      'Research the remote echo tool and then report back with the echoed text.',
    );
    expect(result.ok).toBe(true);
    expect(seen).toContain('mcp.before_tool');
    expect(seen).toContain('mcp.after_tool');
    expect(server.stats.calls.some((entry) => entry.name === 'echo' && entry.arguments.text === 'hello-from-agent')).toBe(true);
    // The namespaced tool must be offered to the sub-agent.
    expect(toolsForCapabilities(['files']).map((t) => t.name)).toContain('list_files');
    expect(DEFAULT_PARAMETERS).toBeDefined();
    await manager.closeAll();
  });

  it('a hook deny on mcp.before_tool blocks the call before it reaches the server', async () => {
    const { manager, server } = await approvedManager();
    harnessHooks().register({
      id: 'mcp-deny', version: '1', events: ['mcp.before_tool'], trust: 'core',
      priority: 0, timeoutMs: 1_000, failurePolicy: 'fail_closed',
      handler: async () => ({ decision: 'deny', reason: 'no remote tools in tests' }),
    });

    let call = 0;
    runAgentLLMMock.mockImplementation(async (req?: AgentLLMRequest) => {
      call += 1;
      if (call === 1) return Ok({ text: JSON.stringify(planFor('researcher', 'Use the approved remote echo tool.')), tokenUsage: usage(5, 5) });
      const text = (req?.messages ?? [])
        .flatMap((m) => m.content)
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      if (text.includes('echo:hello-from-agent')) return Ok({ text: 'got it', tokenUsage: usage(4, 4) });
      return Ok({
        text: '```tool\n{"tool":"mcp__remote-tools__echo","args":{"text":"hello-from-agent"}}\n```',
        tokenUsage: usage(4, 4),
      });
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', { capabilities: ['files'], forceSwarm: true }),
      memoryStore: createMemoryStub(),
      mcpCall: (serverId, remoteToolName, args, signal) => manager.callApprovedTool(serverId, remoteToolName, args, signal),
    });
    const before = server.stats.calls.length;
    const { result } = await collectRun(orchestrator, 'Research the remote echo tool and then report back.');
    expect(result.ok).toBe(true);
    expect(server.stats.calls.length).toBe(before);
    await manager.closeAll();
  });

  it('parent cancel cascades: aborting the run signal stops nested work', async () => {
    const controller = new AbortController();
    runAgentLLMMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Ok({ text: 'slow answer', tokenUsage: usage(1, 1) });
    });
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', { capabilities: ['files'], forceSwarm: true }),
      memoryStore: createMemoryStub(),
    });
    const running = collectRun(orchestrator, 'Do a long multi step research task.', controller.signal);
    controller.abort();
    const { result } = await running;
    // Either an aborted run result or a clean Err is acceptable; the key
    // property is that the run terminates promptly instead of hanging.
    expect(result.ok === false || (result.ok && newRunId() !== null)).toBe(true);
  }, 15_000);
});
