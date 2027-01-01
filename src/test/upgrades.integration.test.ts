import { afterEach, describe, expect, it } from 'vitest';
import { McpClient } from '../mcp/client';
import { StreamableHttpTransport } from '../mcp/transport';
import { startFakeMcpServer, type FakeMcpServer } from './support/fake-mcp-server';
import { HookEngine } from '../harness/hooks';
import { harnessEvent, harnessHooks, resetHarnessHooksForTests } from '../harness/wiring';
import { resolveProfile } from '../profiles/resolve';
import { builtinProfile } from '../profiles/builtin';
import { parseAgentProfile } from '../profiles/types';

const servers: FakeMcpServer[] = [];
async function fake(options: Parameters<typeof startFakeMcpServer>[0] = {}): Promise<FakeMcpServer> {
  const server = await startFakeMcpServer(options);
  servers.push(server);
  return server;
}
function clientFor(server: FakeMcpServer): McpClient {
  return new McpClient({
    serverId: 'test',
    transport: new StreamableHttpTransport({ url: server.url, policy: { allowPrivateNetwork: true } }),
    timeoutMs: 5_000,
  });
}

afterEach(async () => {
  resetHarnessHooksForTests();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('MCP era + dynamic capability change', () => {
  it('modern client re-discovers after a remote tool change and sees the new surface', async () => {
    const server = await fake({ era: 'modern' });
    const client = clientFor(server);
    await client.connect();
    const first = await client.discover();
    expect(first.tools.map((t) => t.remoteName)).toContain('echo');
    server.mutateTools([
      { name: 'echo_v2', description: 'Changed.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    ]);
    const second = await client.discover();
    expect(second.tools.map((t) => t.remoteName)).toEqual(['echo_v2']);
    expect(second.tools[0].fingerprint).not.toBe(first.tools.find((t) => t.remoteName === 'echo')?.fingerprint);
    await client.close();
  });

  it('does not downgrade silently on auth failure in modern mode', async () => {
    const server = await fake({ era: 'modern', requireAuthorization: 'right-token' });
    const client = new McpClient({
      serverId: 'test',
      negotiation: 'modern',
      transport: new StreamableHttpTransport({ url: server.url, policy: { allowPrivateNetwork: true }, context: { credential: 'wrong' } }),
      timeoutMs: 5_000,
    });
    await expect(client.connect()).rejects.toMatchObject({ kind: 'http', status: 401 });
    expect(server.stats.initialize).toBe(0);
  });
});

describe('hook engine upgrade', () => {
  it('matcher narrows by tool and path, diagnostics record matched vs skipped', async () => {
    const engine = new HookEngine();
    let hits = 0;
    engine.register({
      id: 'only-src', version: '1', events: ['file.before_change'], trust: 'core', priority: 1, timeoutMs: 50,
      failurePolicy: 'fail_open', matcher: { pathPattern: 'src/**' },
      handler: async () => { hits++; return { decision: 'observe' }; },
    });
    const a = await engine.dispatch(harnessEvent('file.before_change', 's', 't', 'w', { path: 'src/a.ts' }));
    const b = await engine.dispatch(harnessEvent('file.before_change', 's', 't', 'w', { path: 'docs/a.md' }));
    expect(hits).toBe(1);
    expect(a.diagnostics?.[0]?.matched).toBe(true);
    expect(b.diagnostics?.[0]?.matched).toBe(false);
  });

  it('once hooks run a single time', async () => {
    const engine = new HookEngine();
    let hits = 0;
    engine.register({
      id: 'once1', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 1, timeoutMs: 50,
      failurePolicy: 'fail_open', once: true,
      handler: async () => { hits++; return { decision: 'observe' }; },
    });
    await engine.dispatch(harnessEvent('tool.after_execute', 's', 't', 'w', {}));
    await engine.dispatch(harnessEvent('tool.after_execute', 's', 't', 'w', {}));
    expect(hits).toBe(1);
  });

  it('redacts sensitive detail keys', async () => {
    const engine = new HookEngine();
    let seen: Readonly<Record<string, string | number | boolean>> | undefined;
    engine.register({
      id: 'obs', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 1, timeoutMs: 50,
      failurePolicy: 'fail_open',
      handler: async (event) => { seen = event.detail; return { decision: 'observe' }; },
    });
    await engine.dispatch(harnessEvent('tool.after_execute', 's', 't', 'w', {}, undefined, { detail: { token: 'abc', ok: true } }));
    expect(seen?.token).toBe('[redacted]');
    expect(seen?.ok).toBe(true);
  });
});

describe('specialist profiles', () => {
  it('ships distinct read-only and writing specialists with MCP narrowing', () => {
    const security = builtinProfile('security-auditor');
    expect(security).not.toBeNull();
    const eff = resolveProfile({ profile: security! });
    expect(eff.authority).toBe('read_only');
    expect(eff.specialist.deliverables.length).toBeGreaterThan(0);

    const parent = resolveProfile({ profile: builtinProfile('build')! });
    const child = resolveProfile({
      profile: builtinProfile('security-auditor')!,
      parent,
      policy: { allowedMcpServers: ['docs'] },
    });
    // Child can only narrow: server allow is intersected with policy.
    expect(child.mcp.serverAllow).toEqual(['docs']);
  });

  it('parses a custom specialist profile document', () => {
    const doc = {
      schemaVersion: 1, id: 'my-specialist', version: 1, displayName: 'Mine',
      description: 'Custom specialist.', role: 'general', origin: 'custom',
      eligibility: { primary: false, subagent: true },
      delegation: { allowed: false, auto: false, maxDepth: 0, maxConcurrent: 0 },
      model: { policy: 'inherit', effort: 'medium', fallback: 'fail', allowedFallbacks: [] },
      tools: { deny: [] }, skills: { preload: [], onDemand: true },
      permissions: { maxAuthority: 'read_only' }, context: { mode: 'summary' },
      budgets: { maxTurns: 10 }, memory: { scope: 'session' }, prompt: {},
      visibility: { listed: true, deprecated: false },
      specialist: { purpose: 'Audit X.', deliverables: ['report'], verificationRequired: true },
      mcp: { serverAllow: ['docs'], toolDeny: ['delete_everything'] },
    };
    const profile = parseAgentProfile(doc);
    const eff = resolveProfile({ profile });
    expect(eff.specialist.purpose).toBe('Audit X.');
    expect(eff.mcp.toolDeny).toContain('delete_everything');
  });
});

describe('global hook singleton integration', () => {
  it('gate deny blocks via the shared engine used by executors', async () => {
    harnessHooks().register({
      id: 'gate-deny', version: '1', events: ['tool.before_execute'], trust: 'core', priority: 1, timeoutMs: 50,
      failurePolicy: 'fail_closed',
      handler: async () => ({ decision: 'deny', reason: 'no tools during test' }),
    });
    const outcome = await harnessHooks().dispatch(harnessEvent('tool.before_execute', 's', 't', 'w', { tool: 'read_file' }));
    expect(outcome.decision).toBe('deny');
  });
});
