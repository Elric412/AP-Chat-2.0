import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EgressProxyError,
  startEgressProxy,
  type EgressProxyDecision,
  type EgressProxyHandle,
  workspaceProxyEnvironment,
} from '../server/security/egress-proxy';
import { credentialPlaceholder, credentialPolicySchema } from '../infrastructure/credential-policy';

const TOKEN = 'workspace-proxy-token-0123456789';
const SECRET = 'ghp_proxy_secret_value_123';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function listenHttp(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function listenTcp(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

async function startUpstream(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  const port = await listenHttp(server);
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return port;
}

interface ProxyRequestOptions {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

function proxyRequest(options: ProxyRequestOptions): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: { host: 'api.example.com', ...(options.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function connectTunnel(port: number, authority: string, token = TOKEN): Promise<{ statusLine: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Bearer ${token}\r\n\r\n`);
    });
    let buffer = '';
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      const boundary = buffer.indexOf('\r\n\r\n');
      if (boundary === -1) return;
      socket.off('data', onData);
      const statusLine = buffer.slice(0, buffer.indexOf('\r\n'));
      const rest = buffer.slice(boundary + 4);
      const pending = socket.read();
      void pending;
      if (rest.length > 0) socket.unshift(Buffer.from(rest, 'latin1'));
      resolve({ statusLine, socket });
    };
    socket.on('data', onData);
    socket.on('error', reject);
    socket.setTimeout(5_000, () => reject(new Error('tunnel timeout')));
  });
}

function proxyPolicy() {
  const credentialPolicy = credentialPolicySchema.parse({
    reference: 'github-token',
    scope: 'agent',
    ownerTenantId: 'tenant-a',
    subjectId: 'agent-1',
    allowedOrigins: [{ scheme: 'https', host: 'api.example.com', port: 443 }],
  });
  return {
    placeholder: credentialPlaceholder('github-token'),
    credentialPolicy,
    policy: {
      mode: 'destination-restricted' as const,
      allowedHosts: ['api.example.com', 'internal.example.com', 'down.example.com'],
    },
  };
}

describe('egress proxy runtime', () => {
  it('requires authentication, enforces the allowlist and blocks private resolved addresses', async () => {
    const upstreamPort = await startUpstream((_req, res) => res.end('ok'));
    const decisions: EgressProxyDecision[] = [];
    const proxy = await startEgressProxy({
      tenantId: 'tenant-a',
      policy: proxyPolicy().policy,
      authToken: TOKEN,
      resolveHost: async (host) => {
        if (host === 'api.example.com') return ['93.184.216.34'];
        if (host === 'internal.example.com') return ['10.0.0.7'];
        if (host === 'down.example.com') throw new Error('NXDOMAIN');
        return ['93.184.216.34'];
      },
      connect: () => net.connect(upstreamPort, '127.0.0.1'),
      onDecision: (decision) => decisions.push(decision),
    });
    cleanups.push(() => proxy.close());

    const noAuth = await proxyRequest({ port: proxy.port, path: 'http://api.example.com/data' });
    expect(noAuth.status).toBe(407);

    const wrongAuth = await proxyRequest({
      port: proxy.port,
      path: 'http://api.example.com/data',
      headers: { 'proxy-authorization': 'Bearer wrong-token-0123456789' },
    });
    expect(wrongAuth.status).toBe(407);

    const allowed = await proxyRequest({
      port: proxy.port,
      path: 'http://api.example.com/data',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body).toBe('ok');

    const hostDenied = await proxyRequest({
      port: proxy.port,
      path: 'http://evil.test/data',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
    });
    expect(hostDenied.status).toBe(403);
    expect(hostDenied.body).toContain('allowlist');

    const privateDenied = await proxyRequest({
      port: proxy.port,
      path: 'http://internal.example.com/data',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
    });
    expect(privateDenied.status).toBe(403);
    expect(privateDenied.body).toContain('non-public');

    const dnsFailed = await proxyRequest({
      port: proxy.port,
      path: 'http://down.example.com/data',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
    });
    expect(dnsFailed.status).toBe(502);

    const relative = await proxyRequest({
      port: proxy.port,
      path: '/data',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
    });
    expect(relative.status).toBe(400);

    expect(decisions.some((decision) => decision.allowed && decision.host === 'api.example.com')).toBe(true);
    expect(decisions.some((decision) => !decision.allowed && decision.host === 'internal.example.com')).toBe(true);
    expect(JSON.stringify(decisions)).not.toContain(TOKEN);
    expect(JSON.stringify(decisions)).not.toContain(SECRET);
  });

  it('refuses credential placeholders over plain HTTP so secrets never travel unencrypted', async () => {
    let upstreamHits = 0;
    const upstreamPort = await startUpstream((req, res) => {
      upstreamHits += 1;
      res.end(`received ${String(req.headers.authorization ?? '')}`);
    });
    const { policy, placeholder, credentialPolicy } = proxyPolicy();
    const proxy = await startEgressProxy({
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      policy,
      authToken: TOKEN,
      credentialPolicies: new Map([['github-token', credentialPolicy]]),
      resolveSecret: () => SECRET,
      resolveHost: async () => ['93.184.216.34'],
      connect: () => net.connect(upstreamPort, '127.0.0.1'),
    });
    cleanups.push(() => proxy.close());

    const result = await proxyRequest({
      port: proxy.port,
      path: 'http://api.example.com/user',
      headers: {
        'proxy-authorization': `Bearer ${TOKEN}`,
        authorization: `Bearer ${placeholder}`,
      },
    });
    expect(result.status).toBe(403);
    expect(result.body).not.toContain(SECRET);
    expect(upstreamHits).toBe(0);

    // Standard tools authenticate with Basic credentials from the proxy URL.
    const basic = Buffer.from(`apchat:${TOKEN}`, 'utf8').toString('base64');
    const allowed = await proxyRequest({
      port: proxy.port,
      path: 'http://api.example.com/data',
      headers: { 'proxy-authorization': `Basic ${basic}` },
    });
    expect(allowed.status).toBe(200);
    expect(upstreamHits).toBe(1);
  });

  it('provides placeholder-only proxy environment values for a workspace', async () => {
    const proxy = await startEgressProxy({
      tenantId: 'tenant-a',
      policy: proxyPolicy().policy,
      authToken: TOKEN,
    });
    cleanups.push(() => proxy.close());
    const env = workspaceProxyEnvironment(proxy);
    expect(env.HTTP_PROXY).toBe(`http://apchat:${TOKEN}@127.0.0.1:${proxy.port}`);
    expect(env.HTTPS_PROXY).toBe(env.HTTP_PROXY);
    expect(env.NO_PROXY).toContain('127.0.0.1');
  });

  it('enforces request/response size limits and concurrent request limits', async () => {
    const upstreamPort = await startUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (req.url === '/delay') {
          setTimeout(() => res.end('late'), 150);
          return;
        }
        if (req.url === '/big') {
          res.end('x'.repeat(1_000));
          return;
        }
        res.end(String(Buffer.concat(chunks).length));
      });
    });
    const proxy = await startEgressProxy({
      tenantId: 'tenant-a',
      policy: proxyPolicy().policy,
      authToken: TOKEN,
      resolveHost: async () => ['93.184.216.34'],
      connect: () => net.connect(upstreamPort, '127.0.0.1'),
      maxRequestBytes: 32,
      maxResponseBytes: 128,
      maxConcurrent: 1,
    });
    cleanups.push(() => proxy.close());

    const tooBig = await proxyRequest({
      port: proxy.port,
      path: 'http://api.example.com/echo',
      method: 'POST',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
      body: 'y'.repeat(64),
    });
    expect(tooBig.status).toBe(413);

    const small = await proxyRequest({
      port: proxy.port,
      path: 'http://api.example.com/echo',
      method: 'POST',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
      body: 'hello',
    });
    expect(small.status).toBe(200);
    expect(small.body).toBe('5');

    const bigResponse = await proxyRequest({
      port: proxy.port,
      path: 'http://api.example.com/big',
      headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
    });
    expect(bigResponse.status).toBe(502);
    expect(bigResponse.body).toContain('limit');

    const [first, second] = await Promise.all([
      proxyRequest({
        port: proxy.port,
        path: 'http://api.example.com/delay',
        headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
      }),
      new Promise<{ status: number }>((resolve) => setTimeout(() => {
        void proxyRequest({
          port: proxy.port,
          path: 'http://api.example.com/delay',
          headers: { 'proxy-authorization': `Bearer ${TOKEN}` },
        }).then(resolve);
      }, 30)),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
  });

  it('validates and tunnels CONNECT requests only to public allowed destinations', async () => {
    const echoServer = net.createServer((socket) => {
      socket.on('data', (chunk) => socket.write(chunk));
    });
    const echoPort = await listenTcp(echoServer);
    cleanups.push(() => new Promise<void>((resolve) => echoServer.close(() => resolve())));

    const proxy = await startEgressProxy({
      tenantId: 'tenant-a',
      policy: proxyPolicy().policy,
      authToken: TOKEN,
      resolveHost: async (host) => (host === 'internal.example.com' ? ['169.254.169.254'] : ['93.184.216.34']),
      connect: () => net.connect(echoPort, '127.0.0.1'),
    });
    cleanups.push(() => proxy.close());

    const allowed = await connectTunnel(proxy.port, 'api.example.com:443');
    expect(allowed.statusLine).toContain('200');
    const echoed = await new Promise<string>((resolve) => {
      allowed.socket.once('data', (chunk) => resolve(chunk.toString('utf8')));
      allowed.socket.write('ping');
    });
    expect(echoed).toBe('ping');
    allowed.socket.destroy();

    const deniedHost = await connectTunnel(proxy.port, 'evil.test:443');
    expect(deniedHost.statusLine).toContain('403');
    deniedHost.socket.destroy();

    const metadata = await connectTunnel(proxy.port, 'internal.example.com:443');
    expect(metadata.statusLine).toContain('403');
    metadata.socket.destroy();

    const badPort = await connectTunnel(proxy.port, 'api.example.com:8443');
    expect(badPort.statusLine).toContain('403');
    badPort.socket.destroy();

    const noAuth = await connectTunnel(proxy.port, 'api.example.com:443', 'wrong-token-0123456789');
    expect(noAuth.statusLine).toContain('407');
    noAuth.socket.destroy();
  });

  it('refuses weak tokens', async () => {
    const handle: Promise<EgressProxyHandle> = startEgressProxy({
      tenantId: 'tenant-a',
      policy: { mode: 'none' },
      authToken: 'short',
    });
    await expect(handle).rejects.toThrow(EgressProxyError);
  });
});
