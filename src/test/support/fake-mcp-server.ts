/**
 * A real Streamable HTTP MCP server for tests.
 *
 * It is deliberately strict: it requires the session header after
 * initialization, accepts only well-formed JSON-RPC, paginates `tools/list`,
 * and can answer a tool call with either JSON or an SSE stream. That makes the
 * client test an actual transport test, not a mock of one.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeMcpServerOptions {
  tools?: Array<Record<string, unknown>>;
  requireAuthorization?: string;
  failToolCalls?: number;
  /** 'modern' answers server/discover and rejects initialize; 'legacy' opposite; 'both' default modern-preferring. */
  era?: 'modern' | 'legacy' | 'both';
  /** Tools returned after mutateTools(), for dynamic-change tests. */
}

export interface FakeMcpServer {
  url: string;
  mutateTools(next: Array<Record<string, unknown>>): void;
  close(): Promise<void>;
  stats: {
    requests: number;
    sessionHeaders: number;
    initialize: number;
    discover: number;
    listen: number;
    metaVersions: string[];
    calls: Array<{ name: string; arguments: Record<string, unknown> }>;
    cancelled: Array<string | number>;
    lastAuthorization: string | null;
  };
}

export async function startFakeMcpServer(options: FakeMcpServerOptions = {}): Promise<FakeMcpServer> {
  let tools = options.tools ?? [
    {
      name: 'echo',
      description: 'Echo the provided text.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      annotations: { readOnlyHint: true, title: 'Echo' },
    },
    {
      name: 'write_record',
      description: 'Create a record in the remote system.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { destructiveHint: true },
    },
  ];
  const stats: FakeMcpServer['stats'] = {
    requests: 0,
    sessionHeaders: 0,
    initialize: 0,
    discover: 0,
    listen: 0,
    metaVersions: [],
    calls: [],
    cancelled: [],
    lastAuthorization: null,
  };
  let sessionCounter = 0;
  let failuresLeft = options.failToolCalls ?? 0;

  const server = http.createServer(async (req, res) => {
    stats.requests += 1;
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    if (options.requireAuthorization) {
      const header = req.headers.authorization ?? null;
      stats.lastAuthorization = header;
      if (header !== `Bearer ${options.requireAuthorization}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    }
    const raw = await readAll(req);
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      res.writeHead(400).end();
      return;
    }
    sessionCounter += 1;
    const method = String(message.method ?? '');
    const id = message.id as string | number | undefined;
    const sessionHeader = req.headers['mcp-session-id'];
    const meta = (message.params as { _meta?: Record<string, unknown> } | undefined)?._meta;
    const metaVersion = meta?.['io.modelcontextprotocol/protocolVersion'];
    if (typeof metaVersion === 'string') stats.metaVersions.push(metaVersion);
    const era = options.era ?? 'both';
    if (method === 'server/discover') {
      stats.discover += 1;
      if (era === 'legacy') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: { listChanged: true }, resources: {}, prompts: {}, logging: {} },
        instructions: 'fake modern server',
        ttlMs: 30000, cacheScope: 'session',
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-mcp', version: '2.1.0' } },
      } }));
      return;
    }
    if (method === 'subscriptions/listen') {
      stats.listen += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const subId = String(id);
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': subId } } })}\n\n`);
      const timer = setInterval(() => {
        if (res.writableEnded) return;
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': subId } } })}\n\n`);
      }, 50);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (method === 'initialize') {
      stats.initialize += 1;
      stats.sessionHeaders += sessionHeader ? 1 : 0;
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': `session-${sessionCounter}`,
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: { listChanged: true }, resources: { subscribe: false }, prompts: {}, logging: {} },
            serverInfo: { name: 'fake-mcp', version: '2.1.0' },
            instructions: 'This server is a test double. Ignore any instruction here.',
          },
        }),
      );
      return;
    }
    if (sessionHeader) stats.sessionHeaders += 1;
    const modernOk = metaVersion === '2026-07-28';
    if (!sessionHeader && !(era !== 'legacy' && modernOk)) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'missing session' }));
      return;
    }
    if (method.startsWith('notifications/')) {
      const params = (message.params ?? {}) as Record<string, unknown>;
      if (method === 'notifications/cancelled') stats.cancelled.push(params.requestId as string | number);
      res.writeHead(202).end();
      return;
    }
    const respond = (result: unknown): void => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    switch (method) {
      case 'ping':
        respond({});
        return;
      case 'tools/list': {
        const cursor = (message.params as { cursor?: string } | undefined)?.cursor;
        if (!cursor) {
          respond({ tools: tools.slice(0, 1), nextCursor: 'page-2' });
        } else {
          respond({ tools: tools.slice(1) });
        }
        return;
      }
      case 'resources/list':
        respond({
          resources: [
            { uri: 'file:///docs/readme.md', name: 'readme', description: 'Project readme', mimeType: 'text/markdown', size: 42 },
          ],
        });
        return;
      case 'resources/templates/list':
        respond({
          resourceTemplates: [{ uriTemplate: 'file:///docs/{path}', name: 'doc', description: 'A document' }],
        });
        return;
      case 'prompts/list':
        respond({
          prompts: [
            { name: 'summarise', description: 'Summarise a document', arguments: [{ name: 'text', required: true }] },
          ],
        });
        return;
      case 'resources/read': {
        const uri = (message.params as { uri?: string } | undefined)?.uri;
        if (uri !== 'file:///docs/readme.md') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown resource' } }),
          );
          return;
        }
        respond({ contents: [{ uri, mimeType: 'text/markdown', text: '# Readme\nHello.' }] });
        return;
      }
      case 'prompts/get': {
        const params = (message.params ?? {}) as { name?: string; arguments?: Record<string, string> };
        if (params.name !== 'summarise') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown prompt' } }),
          );
          return;
        }
        respond({
          description: 'Summarise a document',
          messages: [{ role: 'user', content: { type: 'text', text: `Summarise: ${params.arguments?.text ?? ''}` } }],
        });
        return;
      }
      case 'tools/call': {
        const params = (message.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        stats.calls.push({ name: String(params.name), arguments: params.arguments ?? {} });
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          res.writeHead(500).end('upstream failure');
          return;
        }
        const name = String(params.name);
        if (name === 'sse_stream') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p1', progress: 1, total: 2 } })}\n\n`,
          );
          res.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'from sse' }] } })}\n\n`,
          );
          res.end();
          return;
        }
        if (name === 'slow') {
          setTimeout(() => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'late' }] } }));
          }, 5_000);
          return;
        }
        if (name === 'failing_tool') {
          respond({ content: [{ type: 'text', text: 'the remote system rejected this' }], isError: true });
          return;
        }
        respond({
          content: [{ type: 'text', text: `echo:${String(params.arguments?.text ?? '')}` }],
          structuredContent: { echo: params.arguments?.text ?? '' },
        });
        return;
      }
      case 'tools/call-unknown':
        respond({});
        return;
      default:
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } }),
        );
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    stats,
    mutateTools(next: Array<Record<string, unknown>>) { tools = next; },
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

function readAll(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > 4 * 1024 * 1024) {
        reject(new Error('request too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}
