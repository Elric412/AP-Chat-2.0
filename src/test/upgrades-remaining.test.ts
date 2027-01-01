import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpConnectionManager } from '../mcp/manager';
import { MemoryMcpStore, type McpCredentialStore } from '../mcp/store';
import { StreamableHttpTransport, type McpTransport } from '../mcp/transport';
import { ProcessSupervisor } from '../harness/process-supervisor';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { ServerShellTaskStore } from '../server/shell/server-shell-tasks';
import { startFakeMcpServer, type FakeMcpServer } from './support/fake-mcp-server';

const servers: FakeMcpServer[] = [];

class MemoryCredentials implements McpCredentialStore {
  private values = new Map<string, string>();
  get(ref: string): string | null { return this.values.get(ref) ?? null; }
  set(ref: string, value: string): void { this.values.set(ref, value); }
  delete(ref: string): void { this.values.delete(ref); }
  has(ref: string): boolean { return this.values.has(ref); }
  refs(): string[] { return [...this.values.keys()]; }
}

async function fixture(opts: { manager?: Partial<ConstructorParameters<typeof McpConnectionManager>[0]> } = {}) {
  const server = await startFakeMcpServer({ era: 'modern' });
  servers.push(server);
  const store = new MemoryMcpStore();
  const credentials = new MemoryCredentials();
  const manager = new McpConnectionManager({ store, credentials, requestTimeoutMs: 5_000, ...opts.manager });
  return { server, manager, credentials, store };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('MCP reconnect retry + tenant filter', () => {
  it('retries connect with injected backoff until the transport succeeds', async () => {
    const delays: number[] = [];
    let attempts = 0;
    const { server, manager } = await fixture({
      manager: {
        transportFactory: ({ config }) => {
          attempts += 1;
          void config;
          if (attempts === 1) {
            return {
              kind: 'streamable-http' as const,
              sessionId: null,
              start: async () => { throw new Error('connection refused (simulated)'); },
              send: async () => undefined,
              request: async () => { throw new Error('connection refused (simulated)'); },
              onMessage: () => undefined,
              close: async () => undefined,
            } as McpTransport;
          }
          return new StreamableHttpTransport({ url: server.url, policy: { allowPrivateNetwork: true } });
        },
        sleepImpl: async (ms) => { delays.push(ms); },
        randomImpl: () => 0,
      },
    });
    manager.addServer({ name: 'Flaky', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'user-1' });
    const view = await manager.connect('flaky');
    expect(view.status).toBe('connected');
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(delays.length).toBeGreaterThanOrEqual(1);
    expect(delays[0]).toBeGreaterThanOrEqual(250);
    await manager.closeAll();
  });

  it('hides another tenant rows from listServers when a viewer is set', async () => {
    const { server, manager } = await fixture({ manager: { viewer: { ownerUserId: 'user-1' } } });
    manager.addServer({ name: 'Mine', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'user-1', ownerUserId: 'user-1' });
    manager.addServer({ name: 'Theirs', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'user-2', ownerUserId: 'user-2' });
    manager.addServer({ name: 'Shared', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'user-1' });
    const names = manager.listServers().map((entry) => entry.name);
    expect(names).toContain('Mine');
    expect(names).toContain('Shared');
    expect(names).not.toContain('Theirs');
  });

  it('refuses a tool outside the approved snapshot through callApprovedTool', async () => {
    const { server, manager } = await fixture();
    manager.addServer({ name: 'Tools', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'user-1' });
    await manager.connect('tools');
    manager.approve('tools', 'user-1');
    const ok = await manager.callApprovedTool('tools', 'echo', { text: 'hi' }, new AbortController().signal);
    expect(ok.ok).toBe(true);
    expect(ok.summary).toContain('echo:hi');
    const refused = await manager.callApprovedTool('tools', 'not_a_tool', {}, new AbortController().signal);
    expect(refused.ok).toBe(false);
    expect(refused.summary).toMatch(/approved snapshot/);
    // Remote change invalidates the approval: mutate then refresh.
    server.mutateTools([{ name: 'echo_v2', description: 'Changed.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }]);
    await manager.refreshCapabilities('tools');
    const after = await manager.callApprovedTool('tools', 'echo', { text: 'hi' }, new AbortController().signal);
    expect(after.ok).toBe(false);
    await manager.closeAll();
  });
});

describe('stdio sibling probe', () => {
  it('probes server/discover on a disposable sibling process without disturbing the main session', async () => {
    const probeUrl = new URL(import.meta.url);
    const fixturePath = path.join(path.dirname(probeUrl.pathname), 'support', 'fake-stdio-mcp-server.mjs');
    expect(fs.existsSync(fixturePath)).toBe(true);
    const store = new MemoryMcpStore();
    const manager = new McpConnectionManager({
      store,
      credentials: new MemoryCredentials(),
      requestTimeoutMs: 5_000,
      stdioPolicy: { allowedRoots: [path.dirname(fixturePath), os.tmpdir()] },
    });
    void manager;
    // Drive the client probe directly with a stdio probe transport.
    const { McpClient } = await import('../mcp/client');
    const { StdioTransport } = await import('../mcp/transport');
    const makeProbe = () => new StdioTransport({ command: process.execPath, args: [fixturePath], cwd: path.dirname(fixturePath), env: {}, maxLifetimeMs: 15_000 });
    const client = new McpClient({
      serverId: 'stdio-fixture',
      transport: makeProbe(),
      probeTransport: makeProbe,
      timeoutMs: 5_000,
    });
    const negotiated = await client.connect();
    expect(negotiated.protocolVersion).toBe('2026-07-28');
    expect(client.era).toBe('modern');
    const snapshot = await client.discover();
    expect(snapshot.tools.map((tool) => tool.remoteName)).toContain('echo');
    const called = await client.callTool('echo', { text: 'sibling' });
    expect(called.content.map((entry) => entry.text).join(' ')).toContain('echo:sibling');
    await client.close();
  }, 30_000);
});

describe('command hook stdin round trip', () => {
  let root: string;
  let supervisor: ProcessSupervisor;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-stdin-'));
    const manager = new ServerSandboxManager(path.join(root, 'sandboxes'));
    supervisor = new ProcessSupervisor(new ServerShellTaskStore(manager, null));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('cat echoes stdin through runOnceWithStdin', async () => {
    const result = await supervisor.runOnceWithStdin('conv-stdin', 'cat', [], '{"decision":"deny"}\n', 10_000);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('{"decision":"deny"}');
  });

  it('tr transforms stdin through runOnceWithStdin', async () => {
    const result = await supervisor.runOnceWithStdin('conv-stdin', 'tr', ['a-z', 'A-Z'], 'abc', 10_000);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('ABC');
  });

  it('honours an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(supervisor.runOnceWithStdin('conv-stdin', 'cat', [], 'x', 10_000, controller.signal)).rejects.toThrow(/cancelled/i);
  });
});

describe('runner lifecycle hooks', () => {
  it('dispatches user.prompt.submit and a deny blocks the run before any provider work', async () => {
    const { harnessHooks, resetHarnessHooksForTests } = await import('../harness/wiring');
    const seen: string[] = [];
    const engine = harnessHooks();
    engine.register({
      id: 'deny-prompt', version: '1', events: ['user.prompt.submit'], trust: 'core',
      priority: -1, timeoutMs: 1_000, failurePolicy: 'fail_closed',
      handler: async (event) => { seen.push(event.name); return { decision: 'deny', reason: 'test deny' }; },
    });

    const runAgent = (await import('../agent/runner')).runAgent;
    const { DEFAULT_PARAMETERS } = await import('../constants/default-parameters');
    const controller = new AbortController();
    await expect(runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
      context: { conversationId: 'conv-hooks', signal: controller.signal, emit: () => undefined },
      maxIterations: 2,
      nativeTools: false,
      signal: controller.signal,
    })).rejects.toThrow(/Blocked by a lifecycle hook|test deny/);
    expect(seen).toContain('user.prompt.submit');
    resetHarnessHooksForTests();
  }, 20_000);
});
