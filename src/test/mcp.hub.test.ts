import { afterEach, describe, expect, it } from 'vitest';
import { McpConnectionManager } from '../mcp/manager';
import { MemoryMcpStore, type McpCredentialStore } from '../mcp/store';
import { validateEndpointUrl, planStdioLaunch } from '../mcp/security';
import { buildMcpPluginModule, mcpPluginVersion } from '../mcp/apx-bridge';
import { validateManifest } from '../apx/manifest';
import { startFakeMcpServer, type FakeMcpServer } from './support/fake-mcp-server';

const servers: FakeMcpServer[] = [];

class MemoryCredentials implements McpCredentialStore {
  private values = new Map<string, string>();
  get(ref: string): string | null {
    return this.values.get(ref) ?? null;
  }
  set(ref: string, value: string): void {
    this.values.set(ref, value);
  }
  delete(ref: string): void {
    this.values.delete(ref);
  }
  has(ref: string): boolean {
    return this.values.has(ref);
  }
  refs(): string[] {
    return [...this.values.keys()];
  }
}

async function fixture(): Promise<{ server: FakeMcpServer; manager: McpConnectionManager; credentials: MemoryCredentials; store: MemoryMcpStore }> {
  const server = await startFakeMcpServer();
  servers.push(server);
  const store = new MemoryMcpStore();
  const credentials = new MemoryCredentials();
  const manager = new McpConnectionManager({ store, credentials, requestTimeoutMs: 5_000 });
  return { server, manager, credentials, store };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('MCP connection manager', () => {
  it('connects, discovers, and exposes only approved tools', async () => {
    const { server, manager } = await fixture();
    manager.addServer({
      name: 'Remote Tools',
      transport: 'streamable-http',
      url: server.url,
      allowPrivateNetwork: true,
      actor: 'user-1',
    });
    const connected = await manager.connect('remote-tools');
    expect(connected.status).toBe('connected');
    expect(connected.counts.tools).toBe(2);
    expect(connected.protocolVersion).toBe('2026-07-28');
    // Discovery is not trust: nothing is exposed before approval.
    expect(manager.approvedTools('remote-tools')).toEqual([]);

    manager.approve('remote-tools', 'user-1');
    expect(manager.isApproved('remote-tools')).toBe(true);
    expect(manager.approvedTools('remote-tools')).toHaveLength(2);
    await manager.closeAll();
  });

  it('rejects a duplicate server id instead of silently reconnecting it', async () => {
    const { server, manager } = await fixture();
    const input = { name: 'Dup', transport: 'streamable-http' as const, url: server.url, allowPrivateNetwork: true, actor: 'u' };
    manager.addServer(input);
    expect(() => manager.addServer(input)).toThrow(/already exists/);
    expect(manager.listServers()).toHaveLength(1);
  });

  it('treats a changed remote capability as a new, unapproved surface', async () => {
    const { server, manager, store } = await fixture();
    manager.addServer({ name: 'Changing', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'u' });
    await manager.connect('changing');
    manager.approve('changing', 'u');
    expect(manager.isApproved('changing')).toBe(true);

    // Simulate the remote server changing a tool description after approval:
    // both the remembered snapshot and the approved surface describe the old
    // fingerprint, and the next discovery returns the new one.
    const state = store.load();
    state.servers[0].state.snapshot!.tools[0].fingerprint = 'previous-fingerprint';
    for (const approval of state.approvals) approval.capabilities['tool:echo'] = 'previous-fingerprint';
    store.save(state);

    const refreshed = await manager.refreshCapabilities('changing');
    expect(refreshed.changedCapabilities.length).toBeGreaterThan(0);
    expect(refreshed.approved).toBe(false);
    expect(manager.approvedTools('changing')).toEqual([]);
    await manager.closeAll();
  });

  it('records a failed connection without breaking the manager', async () => {
    const { manager } = await fixture();
    manager.addServer({ name: 'Broken', transport: 'streamable-http', url: 'https://127.0.0.1:1/mcp', allowPrivateNetwork: true, actor: 'u' });
    const view = await manager.connect('broken');
    expect(view.status).toBe('failed');
    expect(view.lastError).toBeTruthy();
    expect(manager.listServers()).toHaveLength(1);
  });

  it('keeps credentials out of the persisted state and the API view', async () => {
    const server = await startFakeMcpServer({ requireAuthorization: 'secret-token' });
    servers.push(server);
    const store = new MemoryMcpStore();
    const credentials = new MemoryCredentials();
    credentials.set('MY_TOKEN', 'secret-token');
    const manager = new McpConnectionManager({ store, credentials, requestTimeoutMs: 5_000 });
    manager.addServer({
      name: 'Auth',
      transport: 'streamable-http',
      url: server.url,
      allowPrivateNetwork: true,
      credentialRef: 'MY_TOKEN',
      actor: 'u',
    });
    const view = await manager.connect('auth');
    expect(view.status).toBe('connected');
    expect(view.hasCredential).toBe(true);
    const persisted = JSON.stringify(store.load());
    expect(persisted).not.toContain('secret-token');
    expect(JSON.stringify(view)).not.toContain('secret-token');
    expect(server.stats.lastAuthorization).toBe('Bearer secret-token');
    await manager.closeAll();
  });

  it('refuses to store a credential in a header', async () => {
    const { server, manager } = await fixture();
    expect(() =>
      manager.addServer({
        name: 'Header',
        transport: 'streamable-http',
        url: server.url,
        allowPrivateNetwork: true,
        headers: { Authorization: 'Bearer abc' },
        actor: 'u',
      }),
    ).toThrow(/credential/);
  });

  it('disables a server and drops its exposed tools', async () => {
    const { server, manager } = await fixture();
    manager.addServer({ name: 'Toggle', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'u' });
    await manager.connect('toggle');
    manager.approve('toggle', 'u');
    expect(manager.approvedTools('toggle')).toHaveLength(2);
    await manager.setEnabled('toggle', false);
    expect(manager.approvedTools('toggle')).toEqual([]);
    expect(manager.listServers()[0].status).toBe('disabled');
  });

  it('removes a server and its approval', async () => {
    const { server, manager } = await fixture();
    manager.addServer({ name: 'Gone', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'u' });
    await manager.connect('gone');
    manager.approve('gone', 'u');
    expect(manager.removeServer('gone')).toBe(true);
    expect(manager.listServers()).toEqual([]);
    expect(manager.isApproved('gone')).toBe(false);
  });
});

describe('MCP security policy', () => {
  it('blocks loopback and private endpoints unless explicitly allowed', () => {
    expect(validateEndpointUrl('http://localhost:3000/mcp').ok).toBe(false);
    expect(validateEndpointUrl('http://169.254.169.254/latest/meta-data').ok).toBe(false);
    expect(validateEndpointUrl('http://10.0.0.5/mcp').ok).toBe(false);
    expect(validateEndpointUrl('http://[::1]/mcp').ok).toBe(false);
    expect(validateEndpointUrl('ftp://example.com/mcp').ok).toBe(false);
    expect(validateEndpointUrl('https://user:pass@example.com/mcp').ok).toBe(false);
    expect(validateEndpointUrl('https://example.com/mcp').ok).toBe(true);
    expect(validateEndpointUrl('http://localhost:3000/mcp', { allowPrivateNetwork: true }).ok).toBe(true);
  });

  it('restricts stdio environment inheritance and rejects injection vectors', () => {
    const tools = {
      resolveOnPath: () => '/usr/bin/node',
      resolvePath: (value: string) => value,
      isDirectory: () => true,
      contains: () => true,
    };
    const plan = planStdioLaunch(
      { command: 'node', args: ['server.js'], env: { SAFE: '1' }, envAllowlist: ['PATH', 'LD_PRELOAD', 'NODE_OPTIONS'] },
      { allowedRoots: ['/workspace'] },
      { PATH: '/usr/bin', LD_PRELOAD: '/evil.so', NODE_OPTIONS: '--require /evil.js' },
      tools,
    );
    expect(plan.env.SAFE).toBe('1');
    expect(plan.env.PATH).toBe('/usr/bin');
    expect(plan.env.LD_PRELOAD).toBeUndefined();
    expect(plan.env.NODE_OPTIONS).toBeUndefined();

    expect(() =>
      planStdioLaunch({ command: 'node', args: ['x; rm -rf /'] }, { allowedRoots: ['/w'] }, {}, tools),
    ).toThrow(/shell syntax/);
    expect(() =>
      planStdioLaunch({ command: 'node', args: [], env: { LD_PRELOAD: '/evil.so' } }, { allowedRoots: ['/w'] }, {}, tools),
    ).toThrow(/inject/);
  });
});

describe('MCP to APX bridge', () => {
  it('produces a valid external APX manifest whose capabilities mirror the tools', async () => {
    const { server, manager } = await fixture();
    manager.addServer({ name: 'Bridge', transport: 'streamable-http', url: server.url, allowPrivateNetwork: true, actor: 'u' });
    await manager.connect('bridge');
    const record = manager.record('bridge')!;
    const build = buildMcpPluginModule({
      config: record.config,
      snapshotServerName: record.state.snapshot!.serverName,
      tools: manager.approvedTools('bridge').length ? manager.approvedTools('bridge') : record.state.snapshot!.tools,
      resolveClient: (id) => manager.clientFor(id),
    });
    const validation = validateManifest(build.manifest);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(build.manifest.runtime).toBe('external');
    expect(build.manifest.id).toBe('mcp.bridge');
    expect(build.manifest.provides.capabilities).toHaveLength(2);
    const destructive = build.manifest.provides.capabilities.find((contract) => contract.id.endsWith('write_record'))!;
    expect(destructive.sideEffect).toBe('destructive');
    expect(destructive.requiresApproval).toBe(true);
    const readOnly = build.manifest.provides.capabilities.find((contract) => contract.id.endsWith('echo'))!;
    expect(readOnly.sideEffect).toBe('read_only');
    expect(readOnly.input).toMatchObject({ required: ['text'] });
    await manager.closeAll();
  });

  it('derives a new plugin version when the tool surface changes', () => {
    const base = {
      namespacedName: 's__t',
      remoteName: 't',
      serverId: 's',
      title: 'T',
      description: 'd',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: null,
      annotations: {},
      fingerprint: 'a',
      version: '1.0.0',
    };
    const v1 = mcpPluginVersion([base]);
    const v2 = mcpPluginVersion([{ ...base, fingerprint: 'b' }]);
    expect(v1).toMatch(/^1\.0\.\d+$/);
    expect(v1).not.toBe(v2);
  });
});
