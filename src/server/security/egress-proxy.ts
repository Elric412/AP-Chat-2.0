/**
 * Enforced egress proxy runtime.
 *
 * The proxy is the only network path for a workspace that must obey a
 * destination policy. Every request — plain HTTP forward or HTTPS CONNECT
 * tunnel — is authenticated, checked against the destination policy and the
 * resolved public addresses before a socket is opened. DNS answers are checked
 * as a set so one private answer rejects the whole destination, and the socket
 * connects to the validated address, not a second lookup.
 *
 * Plain HTTP requests support credential placeholder substitution and response
 * redaction. HTTPS tunnels cannot be inspected without terminating TLS, so a
 * tunnel is allowed only for its destination policy; the workspace still holds
 * only placeholders, so a protected service rejects the tunnelled request until
 * a TLS-terminating proxy is deployed.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { CredentialPolicy } from '../../infrastructure/credential-policy';
import {
  evaluateEgressRequest,
  redactSecrets,
  substituteCredentialPlaceholders,
  type EgressNetworkPolicy,
} from '../../infrastructure/egress-policy';

export interface EgressProxyDecision {
  readonly at: number;
  readonly kind: 'http' | 'connect';
  readonly host: string;
  readonly port: number;
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly referencesUsed: readonly string[];
}

export interface EgressProxyOptions {
  readonly tenantId: string;
  readonly agentProfileId?: string;
  readonly policy: EgressNetworkPolicy;
  /** Bearer token the workspace uses to authenticate to the proxy. */
  readonly authToken: string;
  readonly credentialPolicies?: ReadonlyMap<string, CredentialPolicy>;
  readonly resolveSecret?: (reference: string) => string | null;
  /** Resolve a hostname to addresses before policy evaluation. */
  readonly resolveHost?: (host: string) => Promise<readonly string[]>;
  /** Open a TCP connection to a validated address. */
  readonly connect?: (address: string, port: number) => Duplex;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxConcurrent?: number;
  readonly requestTimeoutMs?: number;
  readonly onDecision?: (decision: EgressProxyDecision) => void;
  readonly now?: () => number;
  readonly listenHost?: string;
  readonly listenPort?: number;
}

export interface EgressProxyHandle {
  readonly port: number;
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

export class EgressProxyError extends Error {
  constructor(
    readonly code: 'invalid_options' | 'listen_failed',
    message: string,
  ) {
    super(message);
    this.name = 'EgressProxyError';
  }
}

const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT = 16;
const DEFAULT_TIMEOUT_MS = 30_000;

const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

async function defaultResolveHost(host: string): Promise<readonly string[]> {
  const records = await dns.lookup(host, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

function defaultConnect(address: string, port: number): Duplex {
  return net.connect({ host: address, port });
}

function armTimeout(socket: Duplex, ms: number, onTimeout: () => void): void {
  const timed = socket as Duplex & { setTimeout?: (delay: number, callback: () => void) => unknown };
  timed.setTimeout?.(ms, onTimeout);
}

function tokenDigest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function digestMatches(value: string, expectedDigest: Buffer): boolean {
  const candidate = tokenDigest(value);
  return candidate.length === expectedDigest.length && crypto.timingSafeEqual(candidate, expectedDigest);
}

function authenticated(header: string | undefined, expectedDigest: Buffer): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
  if (bearer) return digestMatches(bearer[1]!, expectedDigest);
  // Standard proxy-aware tools send Basic credentials from the proxy URL.
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(trimmed);
  if (!basic) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
  } catch {
    return false;
  }
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  return username === 'apchat' && digestMatches(password, expectedDigest);
}

/** Environment values that route a workspace through the proxy using placeholders only. */
export function workspaceProxyEnvironment(proxy: Pick<EgressProxyHandle, 'url' | 'token'>): Record<string, string> {
  const authenticatedUrl = proxy.url.replace('://', `://apchat:${encodeURIComponent(proxy.token)}@`);
  return {
    HTTP_PROXY: authenticatedUrl,
    HTTPS_PROXY: authenticatedUrl,
    http_proxy: authenticatedUrl,
    https_proxy: authenticatedUrl,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  };
}

function singleHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.join(', ');
  return value;
}

function cleanHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(headers)) {
    if (raw === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    out[lower] = singleHeaderValue(raw) ?? '';
  }
  return out;
}

function listen(server: http.Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Proxy did not bind a TCP port.'));
        return;
      }
      resolve(address.port);
    });
  });
}

function writeJsonError(res: http.ServerResponse, status: number, code: string, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify({ error: { code, message } });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

class BodyLimitError extends Error {
  constructor() {
    super('Body over limit.');
    this.name = 'BodyLimitError';
  }
}

function collectBody(stream: NodeJS.ReadableStream, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const fail = (error: Error): void => {
      if (done) return;
      done = true;
      reject(error);
    };
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit) {
        fail(new BodyLimitError());
        return;
      }
      chunks.push(buffer);
    });
    stream.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', fail);
    stream.on('aborted', () => fail(new Error('Request aborted.')));
  });
}

function parseTarget(url: string): { host: string; port: number } | null {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return null;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : NaN;
    if (!Number.isInteger(port)) return null;
    return { host: parsed.hostname.toLowerCase(), port };
  } catch {
    return null;
  }
}

/**
 * Start an authenticated proxy bound to loopback by default. The returned handle
 * is the only place the bearer token and the listening port are exposed; callers
 * pass them to the workspace as proxy environment values.
 */
export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxyHandle> {
  if (!options.authToken || options.authToken.length < 16) {
    throw new EgressProxyError('invalid_options', 'Proxy authToken must be at least 16 characters.');
  }
  const expectedDigest = tokenDigest(options.authToken);
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const connect = options.connect ?? defaultConnect;
  const now = options.now ?? (() => Date.now());
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxConcurrent = Math.max(1, Math.trunc(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
  const timeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  const credentialPolicies = options.credentialPolicies ?? new Map<string, CredentialPolicy>();
  const resolveSecret = options.resolveSecret ?? (() => null);
  let active = 0;
  const openSockets = new Set<Duplex>();

  const record = (decision: EgressProxyDecision): void => {
    try {
      options.onDecision?.(decision);
    } catch {
      // Observability must never break the proxy.
    }
  };

  const track = (socket: Duplex): Duplex => {
    openSockets.add(socket);
    const remove = (): void => {
      openSockets.delete(socket);
    };
    socket.once('close', remove);
    socket.once('error', remove);
    return socket;
  };

  async function resolveDestination(
    host: string,
    port: number,
    kind: 'http' | 'connect',
  ): Promise<{ allowed: false; status: number; code: string; message: string } | { allowed: true; address: string }> {
    let addresses: readonly string[];
    try {
      addresses = net.isIP(host) ? [host] : await resolveHost(host);
    } catch {
      if (kind === 'http') record({ at: now(), kind, host, port, allowed: false, reason: 'dns_resolution_failed', referencesUsed: [] });
      return { allowed: false, status: 502, code: 'dns_failed', message: `Could not resolve destination "${host}".` };
    }
    if (addresses.length === 0) {
      if (kind === 'http') record({ at: now(), kind, host, port, allowed: false, reason: 'dns_resolution_failed', referencesUsed: [] });
      return { allowed: false, status: 502, code: 'dns_failed', message: `Destination "${host}" has no addresses.` };
    }
    const url = `${kind === 'connect' ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}/`;
    const decision = evaluateEgressRequest(options.policy, { url, resolvedAddresses: addresses });
    if (!decision.allowed) {
      record({ at: now(), kind, host, port, allowed: false, reason: decision.reason, referencesUsed: [] });
      return { allowed: false, status: 403, code: 'egress_denied', message: decision.detail };
    }
    return { allowed: true, address: addresses[0]! };
  }

  function connectWithTimeout(address: string, port: number): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket: Duplex;
      try {
        socket = connect(address, port);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Connection failed.'));
        return;
      }
      track(socket);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error('Connection timed out.'));
      }, timeoutMs);
      timer.unref?.();
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const startedAt = now();
      void startedAt;
      if (!authenticated(singleHeaderValue(req.headers['proxy-authorization']), expectedDigest)) {
        writeJsonError(res, 407, 'proxy_auth_required', 'Proxy authentication is required.');
        return;
      }
      if (active >= maxConcurrent) {
        writeJsonError(res, 429, 'proxy_busy', 'Too many concurrent proxy requests.');
        return;
      }
      let target: { host: string; port: number } | null = null;
      let referencesUsed: readonly string[] = [];
      let counted = false;
      try {
        if (typeof req.url !== 'string' || !/^https?:\/\//i.test(req.url)) {
          writeJsonError(res, 400, 'absolute_url_required', 'Proxy requests must use an absolute http(s) URL.');
          return;
        }
        target = parseTarget(req.url);
        if (!target) {
          writeJsonError(res, 400, 'invalid_url', 'Request URL cannot be routed.');
          return;
        }
        const parsedUrl = new URL(req.url);
        if (parsedUrl.protocol !== 'http:') {
          writeJsonError(res, 400, 'unsupported_scheme', 'Forward requests must use http; use CONNECT for TLS tunnels.');
          return;
        }
        const resolvedTarget = target;
        active += 1;
        counted = true;
        const destination = await resolveDestination(resolvedTarget.host, resolvedTarget.port, 'http');
        if (!destination.allowed) {
          record({ at: now(), kind: 'http', host: resolvedTarget.host, port: resolvedTarget.port, allowed: false, reason: destination.code, referencesUsed: [] });
          writeJsonError(res, destination.status, destination.code, destination.message);
          return;
        }
        const rawHeaders = cleanHeaders(req.headers);
        const substitution = substituteCredentialPlaceholders({
          url: parsedUrl.toString(),
          method: req.method ?? 'GET',
          headers: rawHeaders,
          policy: options.policy,
          tenantId: options.tenantId,
          ...(options.agentProfileId ? { agentProfileId: options.agentProfileId } : {}),
          credentialPolicies,
          resolveSecret,
          now: now(),
        });
        if (!substitution.ok) {
          record({ at: now(), kind: 'http', host: resolvedTarget.host, port: resolvedTarget.port, allowed: false, reason: 'credential_refused', referencesUsed: [] });
          writeJsonError(res, 403, 'credential_refused', substitution.reason);
          return;
        }
        referencesUsed = substitution.referencesUsed;
        const outHeaders: Record<string, string> = { ...substitution.headers };
        outHeaders.host = resolvedTarget.port === 80 ? resolvedTarget.host : `${resolvedTarget.host}:${resolvedTarget.port}`;
        outHeaders.connection = 'close';

        let body: Buffer;
        try {
          body = await collectBody(req, maxRequestBytes);
        } catch (error) {
          if (error instanceof BodyLimitError) {
            writeJsonError(res, 413, 'request_too_large', 'Request body exceeds the proxy limit.');
            return;
          }
          writeJsonError(res, 400, 'request_failed', 'Could not read the request body.');
          return;
        }
        if (body.length > 0) outHeaders['content-length'] = String(body.length);
        for (const header of Object.keys(outHeaders)) if (HOP_BY_HOP.has(header)) delete outHeaders[header];
        outHeaders.host = resolvedTarget.port === 80 ? resolvedTarget.host : `${resolvedTarget.host}:${resolvedTarget.port}`;
        outHeaders.connection = 'close';

        const socket = await connectWithTimeout(destination.address, resolvedTarget.port);
        armTimeout(socket, timeoutMs, () => socket.destroy(new Error('Upstream timed out.')));

        await new Promise<void>((resolveExchange) => {
          const requestAgent = new http.Agent({ keepAlive: false });
          requestAgent.createConnection = (_agentOptions, callback) => {
            if (callback) callback(null, socket);
            return socket;
          };
          const upstream = http.request({
            host: resolvedTarget.host,
            port: resolvedTarget.port,
            method: req.method,
            path: `${parsedUrl.pathname}${parsedUrl.search}`,
            headers: outHeaders,
            agent: requestAgent,
          });
          requestAgent.once('free', () => requestAgent.destroy());
          const upReqTimer = setTimeout(() => upstream.destroy(new Error('Upstream request timed out.')), timeoutMs);
          upReqTimer.unref?.();
          let finished = false;
          const finish = (): void => {
            if (finished) return;
            finished = true;
            clearTimeout(upReqTimer);
            resolveExchange();
          };
          upstream.on('error', () => {
            if (!res.headersSent) writeJsonError(res, 502, 'upstream_failed', 'The upstream request failed.');
            else res.end();
            finish();
          });
          upstream.on('response', (upstreamRes) => {
            void (async () => {
              try {
                let responseBody: Buffer;
                try {
                  responseBody = await collectBody(upstreamRes, maxResponseBytes);
                } catch (error) {
                  if (error instanceof BodyLimitError) {
                    writeJsonError(res, 502, 'response_too_large', 'The upstream response exceeds the proxy limit.');
                  } else {
                    writeJsonError(res, 502, 'upstream_failed', 'The upstream response was interrupted.');
                  }
                  upstream.destroy();
                  return;
                }
                const secrets = referencesUsed.map((reference) => resolveSecret(reference)).filter((value): value is string => Boolean(value));
                const headers = cleanHeaders(upstreamRes.headers);
                let finalBody = responseBody;
                if (secrets.length > 0) {
                  const text = responseBody.toString('utf8');
                  const redacted = redactSecrets(text, secrets);
                  if (redacted !== text) {
                    finalBody = Buffer.from(redacted, 'utf8');
                    delete headers['content-length'];
                    delete headers['content-encoding'];
                    delete headers['etag'];
                  }
                  for (const [name, value] of Object.entries(headers)) {
                    headers[name] = redactSecrets(value, secrets);
                  }
                }
                headers['content-length'] = String(finalBody.length);
                res.writeHead(upstreamRes.statusCode ?? 502, headers);
                res.end(finalBody);
                record({ at: now(), kind: 'http', host: resolvedTarget.host, port: resolvedTarget.port, allowed: true, reason: null, referencesUsed });
              } catch {
                if (!res.headersSent) writeJsonError(res, 502, 'upstream_failed', 'The upstream response failed.');
                else res.end();
              } finally {
                finish();
              }
            })();
          });
          if (body.length > 0) upstream.write(body);
          upstream.end();
        });
      } catch {
        if (!res.headersSent) writeJsonError(res, 502, 'proxy_error', 'The proxy could not complete the request.');
        else res.end();
      } finally {
        if (counted && active > 0) active -= 1;
      }
    })();
  });

  server.on('connect', (req: http.IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    const deny = (status: number, code: string, message: string): void => {
      try {
        clientSocket.end(`HTTP/1.1 ${status} ${code}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\n\r\n${message}`);
      } catch {
        clientSocket.destroy();
      }
    };
    void (async () => {
      if (!authenticated(singleHeaderValue(req.headers['proxy-authorization']), expectedDigest)) {
        deny(407, 'Proxy Authentication Required', 'Proxy authentication is required.');
        return;
      }
      if (active >= maxConcurrent) {
        deny(429, 'Too Many Requests', 'Too many concurrent proxy requests.');
        return;
      }
      let host = '';
      let port = 0;
      try {
        if (typeof req.url !== 'string') {
          deny(400, 'Bad Request', 'CONNECT requires host:port.');
          return;
        }
        const parsed = new URL(`https://${req.url}`);
        if (parsed.username || parsed.password || !parsed.hostname) {
          deny(400, 'Bad Request', 'CONNECT authority is invalid.');
          return;
        }
        host = parsed.hostname.toLowerCase();
        port = parsed.port ? Number(parsed.port) : 443;
        if (![80, 443].includes(port)) {
          record({ at: now(), kind: 'connect', host, port, allowed: false, reason: 'unsupported_port', referencesUsed: [] });
          deny(403, 'Forbidden', 'Only ports 80 and 443 may be tunnelled.');
          return;
        }
      } catch {
        deny(400, 'Bad Request', 'CONNECT authority cannot be parsed.');
        return;
      }
      active += 1;
      try {
        const destination = await resolveDestination(host, port, 'connect');
        if (!destination.allowed) {
          record({ at: now(), kind: 'connect', host, port, allowed: false, reason: destination.code, referencesUsed: [] });
          deny(destination.status, 'Forbidden', destination.message);
          return;
        }
        const upstreamSocket = await connectWithTimeout(destination.address, port);
        track(clientSocket);
        armTimeout(upstreamSocket, timeoutMs, () => upstreamSocket.destroy(new Error('Tunnel timed out.')));
        armTimeout(clientSocket, timeoutMs, () => clientSocket.destroy(new Error('Tunnel timed out.')));
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstreamSocket.destroy());
        record({ at: now(), kind: 'connect', host, port, allowed: true, reason: null, referencesUsed: [] });
      } catch {
        record({ at: now(), kind: 'connect', host, port, allowed: false, reason: 'connect_failed', referencesUsed: [] });
        deny(502, 'Bad Gateway', 'Could not open the tunnel.');
      } finally {
        if (active > 0) active -= 1;
      }
    })();
  });

  server.on('connection', (socket) => {
    track(socket);
  });

  try {
    const port = await listen(server, options.listenHost ?? '127.0.0.1', options.listenPort ?? 0);
    return {
      port,
      url: `http://127.0.0.1:${port}`,
      token: options.authToken,
      close: () =>
        new Promise<void>((resolve) => {
          for (const socket of openSockets) {
            try {
              socket.destroy();
            } catch {
              // already gone
            }
          }
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    };
  } catch (error) {
    throw new EgressProxyError('listen_failed', error instanceof Error ? error.message : 'Proxy could not listen.');
  }
}
