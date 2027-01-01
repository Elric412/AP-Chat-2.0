import { afterEach, describe, expect, it } from 'vitest';
import { McpClient } from '../mcp/client';
import { McpTransportError } from '../mcp/jsonrpc';
import { StreamableHttpTransport } from '../mcp/transport';
import { startFakeMcpServer, type FakeMcpServer } from './support/fake-mcp-server';

const servers: FakeMcpServer[] = [];

async function fake(options: Parameters<typeof startFakeMcpServer>[0] = {}): Promise<FakeMcpServer> {
  const server = await startFakeMcpServer(options);
  servers.push(server);
  return server;
}

function clientFor(server: FakeMcpServer, credential?: string): McpClient {
  const transport = new StreamableHttpTransport({
    url: server.url,
    policy: { allowPrivateNetwork: true },
    context: { credential },
  });
  return new McpClient({ serverId: 'test', transport, timeoutMs: 5_000 });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('MCP streamable HTTP protocol', () => {
  it('modern: server/discover negotiates 2026-07-28 with per-request metadata and no initialize', async () => {
    const server = await fake({ era: 'modern' });
    const client = clientFor(server);
    const negotiated = await client.connect();
    expect(negotiated.protocolVersion).toBe('2026-07-28');
    expect(negotiated.serverName).toBe('fake-mcp');
    expect(server.stats.discover).toBeGreaterThanOrEqual(1);
    expect(server.stats.initialize).toBe(0);
    await client.discover();
    expect(client.era).toBe('modern');
    expect(server.stats.metaVersions.length).toBeGreaterThan(1);
    expect(server.stats.metaVersions.every((v) => v === '2026-07-28')).toBe(true);
    await client.close();
  });

  it('legacy: falls back to initialize when discover is unsupported, using the peer version', async () => {
    const server = await fake({ era: 'legacy' });
    const client = clientFor(server);
    const negotiated = await client.connect();
    expect(negotiated.protocolVersion).toBe('2025-06-18');
    expect(client.era).toBe('legacy');
    expect(server.stats.initialize).toBe(1);
    await client.discover();
    // legacy flow still uses the issued session header afterwards
    expect(server.stats.sessionHeaders).toBeGreaterThanOrEqual(5);
    await client.close();
  });

  it('modern cancellation closes the stream and does not send notifications/cancelled', async () => {
    const tools = [{ name: 'slow', description: 'Slow.', inputSchema: { type: 'object', properties: {} } }];
    const server = await fake({ tools, era: 'modern' });
    const client = clientFor(server);
    await client.connect();
    const controller = new AbortController();
    const pending = client.callTool('slow', {}, { signal: controller.signal, timeoutMs: 10_000 });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toBeInstanceOf(McpTransportError);
    await new Promise((r) => setTimeout(r, 80));
    expect(server.stats.cancelled).toHaveLength(0);
    await client.close();
  });

  it('subscriptions/listen streams acknowledged changes in the modern era', async () => {
    const server = await fake({ era: 'modern' });
    const client = clientFor(server);
    await client.connect();
    const seen: string[] = [];
    const ac = new AbortController();
    const sub = client.subscribe((kind) => seen.push(kind), ac.signal);
    await new Promise((r) => setTimeout(r, 160));
    ac.abort();
    await sub.catch(() => undefined);
    expect(server.stats.listen).toBeGreaterThanOrEqual(1);
    expect(seen).toContain('tools');
    await client.close();
  });

  it('discovers tools across pages and normalizes names and schemas', async () => {
    const server = await fake();
    const client = clientFor(server);
    await client.connect();
    const snapshot = await client.discover();
    expect(snapshot.tools.map((tool) => tool.remoteName)).toEqual(['echo', 'write_record']);
    expect(snapshot.tools[0].namespacedName).toBe('test__echo');
    expect(snapshot.tools[0].inputSchema.required).toEqual(['text']);
    expect(snapshot.resources).toHaveLength(1);
    expect(snapshot.resourceTemplates).toHaveLength(1);
    expect(snapshot.prompts).toHaveLength(1);
    expect(snapshot.declared.resources).toBe(true);
    await client.close();
  });

  it('returns tool output as untrusted data and surfaces remote errors', async () => {
    const server = await fake();
    const client = clientFor(server);
    await client.connect();
    const ok = await client.callTool('echo', { text: 'hi' });
    expect(ok.untrusted).toBe(true);
    expect(ok.isError).toBe(false);
    expect(ok.content[0].text).toBe('echo:hi');
    expect(ok.structuredContent).toEqual({ echo: 'hi' });

    const failed = await client.callTool('failing_tool', {});
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toContain('rejected');
    await client.close();
  });

  it('handles an SSE response that carries progress before the result', async () => {
    const tools = [
      {
        name: 'sse_stream',
        description: 'Streams progress then a result.',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const server = await fake({ tools });
    const client = clientFor(server);
    await client.connect();
    const result = await client.callTool('sse_stream', {});
    expect(result.content[0].text).toBe('from sse');
    await client.close();
  });

  it('legacy cancellation propagates as a protocol notification', async () => {
    const tools = [{ name: 'slow', description: 'Slow.', inputSchema: { type: 'object', properties: {} } }];
    const server = await fake({ tools, era: 'legacy' });
    const client = clientFor(server);
    await client.connect();
    const controller = new AbortController();
    const pending = client.callTool('slow', {}, { signal: controller.signal, timeoutMs: 10_000 });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toBeInstanceOf(McpTransportError);
    // Give the cancellation notification a turn to reach the server.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.stats.cancelled.length).toBeGreaterThan(0);
    await client.close();
  });

  it('refuses an endpoint that rejects the credential', async () => {
    const server = await fake({ requireAuthorization: 'right-token' });
    const client = clientFor(server, 'wrong-token');
    await expect(client.connect()).rejects.toMatchObject({ kind: 'http', status: 401 });
  });

  it('reads resources and prompts explicitly', async () => {
    const server = await fake();
    const client = clientFor(server);
    await client.connect();
    const resource = await client.readResource('file:///docs/readme.md');
    expect(resource.contents[0].text).toContain('# Readme');
    expect(resource.untrusted).toBe(true);
    const prompt = await client.getPrompt('summarise', { text: 'hello' });
    expect(prompt.messages[0].role).toBe('user');
    await expect(client.getPrompt('missing', {})).rejects.toMatchObject({ code: -32602 });
    await client.close();
  });

  it('reports an unresponsive server as a timeout instead of hanging', async () => {
    const tools = [{ name: 'slow', description: 'Never answers in time.', inputSchema: { type: 'object', properties: {} } }];
    const server = await fake({ tools });
    const client = clientFor(server);
    await client.connect();
    await expect(client.callTool('slow', {}, { timeoutMs: 40 })).rejects.toMatchObject({ kind: 'timeout' });
    await client.close();
  });
});
