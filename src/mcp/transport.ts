/**
 * MCP transports.
 *
 * Two real transports, one contract:
 *
 *   - Streamable HTTP: a POST carries one JSON-RPC message; the server answers
 *     with JSON or an SSE stream, and may issue a session id at initialize.
 *     Sessions are re-established once on 404/410, which is what the spec
 *     prescribes for an expired session.
 *   - stdio: a host-side child process speaking newline-delimited JSON-RPC.
 *
 * Both enforce a response ceiling, propagate cancellation (protocol
 * `notifications/cancelled` plus an abort of the underlying request/process),
 * and surface transport failures as typed errors so the manager can mark health
 * without parsing error strings.
 */

import {
  McpTransportError,
  SseParser,
  decodeJsonRpc,
  readBodyLimited,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from './jsonrpc';
import { assertSameOriginAfterRedirect, validateEndpointUrl, type UrlPolicy } from './security';

export interface TransportContext {
  /** Bearer token, already resolved by the host. Never logged. */
  credential?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface McpTransport {
  readonly kind: 'streamable-http' | 'stdio';
  readonly sessionId: string | null;
  /** True when cancelling a request means closing its response stream. */
  readonly hasPerRequestStream?: boolean;
  start(): Promise<void>;
  send(message: JsonRpcMessage, options?: { timeoutMs?: number }): Promise<void>;
  /** Send a request and resolve its response, honouring cancellation. */
  request(message: JsonRpcRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<JsonRpcMessage>;
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  close(reason?: string): Promise<void>;
  /** Close and re-open so a caller can force negotiation. */
  reset?(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

abstract class BaseTransport implements McpTransport {
  public abstract readonly kind: 'streamable-http' | 'stdio';
  public readonly hasPerRequestStream?: boolean;
  public sessionId: string | null = null;
  protected readonly handlers = new Set<(message: JsonRpcMessage) => void>();

  public onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.handlers.add(handler);
  }

  protected emit(message: JsonRpcMessage): void {
    for (const handler of this.handlers) {
      try {
        handler(message);
      } catch {
        // A consumer's throw must not tear down the transport.
      }
    }
  }

  abstract start(): Promise<void>;
  abstract send(message: JsonRpcMessage, options?: { timeoutMs?: number }): Promise<void>;
  abstract request(message: JsonRpcRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<JsonRpcMessage>;
  abstract close(reason?: string): Promise<void>;
}

// ─── Streamable HTTP ───────────────────────────────────────────────────

export interface StreamableHttpOptions {
  url: string;
  policy?: UrlPolicy;
  context?: TransportContext;
  /** Test seam. */
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
}

export class StreamableHttpTransport extends BaseTransport {
  public readonly kind = 'streamable-http' as const;
  public override readonly hasPerRequestStream = true;
  private readonly url: URL;
  private protocolVersion: string | null = null;
  private closed = false;
  private readonly pending = new Map<string, (response: JsonRpcMessage) => void>();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: StreamableHttpOptions) {
    super();
    const validated = validateEndpointUrl(options.url, options.policy);
    if (!validated.ok || !validated.url) {
      throw new McpTransportError(validated.reason ?? 'invalid endpoint', 'network');
    }
    this.url = validated.url;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  /** Long-lived subscription stream: emits every message until closed. */
  public async listen(
    message: JsonRpcRequest,
    onMessage: (message: JsonRpcMessage) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(new Error('listen cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await this.fetchOnce(message, controller.signal);
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!contentType.includes('text/event-stream') || !response.body) {
        await readBodyLimited(response, this.maxBytes).catch(() => '');
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser({ maxEventBytes: this.maxBytes });
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > this.maxBytes * 8) throw new McpTransportError('subscription stream exceeded the limit', 'limit');
          for (const event of parser.push(decoder.decode(value, { stream: true }))) {
            if (!event.data.trim()) continue;
            let parsed: JsonRpcMessage;
            try { parsed = decodeJsonRpc(JSON.parse(event.data) as unknown); } catch { continue; }
            onMessage(parsed);
          }
        }
      } finally {
        try { reader.releaseLock(); } catch { /* already released */ }
      }
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  public async start(): Promise<void> {
    this.closed = false;
  }

  public async request(message: JsonRpcRequest, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JsonRpcMessage> {
    const timeoutMs = options.timeoutMs ?? this.options.context?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(new Error('cancelled'));
    this.options.context?.signal?.addEventListener('abort', onAbort, { once: true });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new McpTransportError('request timed out', 'timeout')), timeoutMs);
    try {
      return await this.post(message, controller.signal);
    } finally {
      clearTimeout(timer);
      this.options.context?.signal?.removeEventListener('abort', onAbort);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  public async send(message: JsonRpcMessage, options: { timeoutMs?: number } = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? this.options.context?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new McpTransportError('notification timed out', 'timeout')), timeoutMs);
    try {
      const response = await this.fetchOnce(message, controller.signal);
      // A notification may legitimately answer 202 with no body.
      if (response.body) await readBodyLimited(response, this.maxBytes).catch(() => '');
    } finally {
      clearTimeout(timer);
    }
  }

  private get maxBytes(): number {
    return this.options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  }

  private async post(message: JsonRpcRequest, signal: AbortSignal): Promise<JsonRpcMessage> {
    const response = await this.fetchOnce(message, signal);
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return this.readSseResponse(message.id, response, signal);
    }
    const text = await readBodyLimited(response, this.maxBytes);
    if (!text.trim()) {
      throw new McpTransportError(`empty response for ${message.method}`, 'protocol', response.status);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      throw new McpTransportError(`response for ${message.method} was not JSON`, 'protocol', response.status);
    }
    const parsed = decodeJsonRpc(decoded);
    if (!('id' in parsed) || String(parsed.id) !== String(message.id)) {
      throw new McpTransportError(`response id did not match request ${String(message.id)}`, 'protocol', response.status);
    }
    return parsed;
  }

  private async readSseResponse(id: JsonRpcId, response: Response, signal: AbortSignal): Promise<JsonRpcMessage> {
    if (!response.body) throw new McpTransportError('SSE response had no body', 'protocol', response.status);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser({ maxEventBytes: this.maxBytes });
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.maxBytes) throw new McpTransportError('SSE response exceeded the limit', 'limit');
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          if (!event.data.trim()) continue;
          let decoded: unknown;
          try {
            decoded = JSON.parse(event.data);
          } catch {
            throw new McpTransportError('SSE event data was not JSON', 'protocol');
          }
          const message = decodeJsonRpc(decoded);
          if ('id' in message && String(message.id) === String(id)) {
            await reader.cancel().catch(() => undefined);
            return message;
          }
          this.emit(message);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // already released by cancel
      }
    }
    throw new McpTransportError('SSE stream ended without a response for the request', 'protocol', response.status);
  }

  private async fetchOnce(message: JsonRpcMessage, signal: AbortSignal): Promise<Response> {
    if (this.closed) throw new McpTransportError('transport is closed', 'aborted');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.options.context?.headers ?? {}),
    };
    if (this.options.context?.credential) headers.authorization = `Bearer ${this.options.context.credential}`;
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    const methodName = 'method' in message ? message.method : '';
    if (methodName) {
      headers['mcp-method'] = methodName;
      headers['mcp-name'] = 'ap-chat';
    }
    const params = 'params' in message ? message.params : undefined;
    if (params && typeof params === 'object') {
      for (const key of Object.keys(params)) {
        if (key === 'cursor' || key === 'uri' || key === 'name') {
          const value = (params as Record<string, unknown>)[key];
          if (typeof value === 'string') headers[`mcp-param-${key.toLowerCase()}`] = value.slice(0, 256);
        }
      }
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.url.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal,
        redirect: 'follow',
      });
    } catch (error) {
      if (signal.aborted) {
        const reason = signal.reason;
        if (reason instanceof McpTransportError) throw reason;
        throw new McpTransportError('request was cancelled', 'aborted');
      }
      throw new McpTransportError(
        `network failure calling ${this.url.host}: ${error instanceof Error ? error.message : String(error)}`,
        'network',
      );
    }
    if (response.url && response.url !== this.url.toString()) {
      assertSameOriginAfterRedirect(this.url, response.url, this.options.policy ?? {});
    }
    const issuedSession = response.headers.get('mcp-session-id');
    if (issuedSession) this.sessionId = issuedSession;

    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => undefined);
      throw new McpTransportError(`session expired (${response.status})`, 'http', response.status);
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new McpTransportError(`endpoint rejected the credential (${response.status})`, 'http', response.status);
    }
    if (response.status === 202) {
      return response;
    }
    if (!response.ok) {
      const detail = await readBodyLimited(response, 4_096).catch(() => '');
      throw new McpTransportError(
        `endpoint returned ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`,
        'http',
        response.status,
      );
    }
    return response;
  }

  public async close(): Promise<void> {
    this.closed = true;
    for (const resolve of this.pending.values()) resolve({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'transport closed' } });
    this.pending.clear();
  }
}

// ─── stdio (Node host only) ────────────────────────────────────────────

export interface StdioOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Hard ceiling for the child's lifetime. */
  maxLifetimeMs?: number;
  maxMessageBytes?: number;
  /** Test seam. */
  spawnImpl?: typeof import('node:child_process').spawn;
}

/**
 * Newline-delimited JSON-RPC over a child process's stdio.
 *
 * stderr is drained and retained as bounded diagnostics: a server that logs is
 * normal, a server that logs a secret is the operator's problem to fix, so the
 * text is never copied into model context automatically.
 */
export class StdioTransport extends BaseTransport {
  public readonly kind = 'stdio' as const;
  private child: import('node:child_process').ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private closed = false;
  private readonly pending = new Map<string, { resolve: (value: JsonRpcMessage) => void; reject: (error: Error) => void }>();
  private readonly stderrLines: string[] = [];
  private readonly maxMessageBytes: number;
  private lifetimeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: StdioOptions) {
    super();
    this.maxMessageBytes = options.maxMessageBytes ?? 4 * 1024 * 1024;
  }

  public stderrTail(limit = 40): string[] {
    return this.stderrLines.slice(-limit);
  }

  public async start(): Promise<void> {
    if (this.child) return;
    const spawn = this.options.spawnImpl ?? (await import('node:child_process')).spawn;
    await new Promise<void>((resolve, reject) => {
      try {
        this.child = spawn(this.options.command, this.options.args, {
          cwd: this.options.cwd,
          env: this.options.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        }) as import('node:child_process').ChildProcessWithoutNullStreams;
      } catch (error) {
        reject(new McpTransportError(`could not start ${this.options.command}: ${error instanceof Error ? error.message : String(error)}`, 'protocol'));
        return;
      }
      const child = this.child!;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => this.consume(chunk));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (!line.trim()) continue;
          this.stderrLines.push(line.slice(0, 2_000));
          if (this.stderrLines.length > 200) this.stderrLines.splice(0, this.stderrLines.length - 200);
        }
      });
      child.on('error', (error) => {
        this.failAll(new McpTransportError(`stdio process failed: ${error.message}`, 'protocol'));
        reject(new McpTransportError(`stdio process failed: ${error.message}`, 'protocol'));
      });
      child.on('exit', (code, signal) => {
        const detail = `stdio server exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`;
        this.closed = true;
        this.failAll(new McpTransportError(detail, 'protocol'));
      });
      // Give the process one turn to fail fast on ENOENT.
      setTimeout(resolve, 25);
      const lifetime = this.options.maxLifetimeMs ?? 30 * 60_000;
      this.lifetimeTimer = setTimeout(() => {
        void this.close('max lifetime exceeded');
      }, lifetime);
      this.lifetimeTimer.unref?.();
    });
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > this.maxMessageBytes) {
      this.failAll(new McpTransportError('stdio message exceeded the limit', 'limit'));
      void this.close('message limit');
      return;
    }
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) {
        let decoded: unknown;
        try {
          decoded = JSON.parse(line);
        } catch {
          // A server that writes non-JSON to stdout is broken; surface it once.
          this.failAll(new McpTransportError('stdio server wrote a non-JSON line', 'protocol'));
          void this.close('protocol violation');
          return;
        }
        let message: JsonRpcMessage;
        try {
          message = decodeJsonRpc(decoded);
        } catch {
          continue;
        }
        if ('id' in message && message.id !== null && !('method' in message)) {
          const waiter = this.pending.get(String(message.id));
          if (waiter) {
            this.pending.delete(String(message.id));
            waiter.resolve(message);
          }
          this.emit(message);
          continue;
        }
        this.emit(message);
      }
      index = this.buffer.indexOf('\n');
    }
  }

  public async send(message: JsonRpcMessage): Promise<void> {
    if (!this.child || this.closed) throw new McpTransportError('stdio transport is not running', 'aborted');
    const line = `${JSON.stringify(message)}\n`;
    if (line.length > this.maxMessageBytes) throw new McpTransportError('outgoing stdio message exceeded the limit', 'limit');
    await new Promise<void>((resolve, reject) => {
      this.child!.stdin.write(line, 'utf8', (error) => (error ? reject(new McpTransportError(error.message, 'network')) : resolve()));
    });
  }

  public async request(message: JsonRpcRequest, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JsonRpcMessage> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const key = String(message.id);
    const onAbort = (): void => {
      const waiter = this.pending.get(key);
      if (!waiter) return;
      this.pending.delete(key);
      void this.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: message.id } }).catch(() => undefined);
      waiter.reject(new McpTransportError('request was cancelled', 'aborted'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const promise = new Promise<JsonRpcMessage>((resolve, reject) => {
      this.pending.set(key, { resolve, reject });
    });
    const timer = setTimeout(() => {
      const waiter = this.pending.get(key);
      if (!waiter) return;
      this.pending.delete(key);
      void this.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: message.id, reason: 'timeout' } }).catch(() => undefined);
      waiter.reject(new McpTransportError('request timed out', 'timeout'));
    }, timeoutMs);
    try {
      await this.send(message);
      return await promise;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  public async close(reason = 'closed'): Promise<void> {
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer);
    this.lifetimeTimer = null;
    const child = this.child;
    this.closed = true;
    this.failAll(new McpTransportError(`stdio transport closed: ${reason}`, 'aborted'));
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // gone
        }
        resolve();
      }, 2_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
    this.child = null;
  }
}
