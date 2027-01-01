/**
 * JSON-RPC 2.0 framing for MCP.
 *
 * The framing is deliberately small and strict: batch arrays, non-object
 * payloads and responses whose `id` we did not issue are rejected rather than
 * coerced. A transport hands decoded messages in; this module never performs
 * I/O, which is what makes the protocol testable without a network.
 */

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: JsonRpcErrorShape;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** A remote error, preserved with its protocol code. */
export class McpProtocolError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'McpProtocolError';
  }
}

export class McpTransportError extends Error {
  constructor(
    message: string,
    public readonly kind: 'network' | 'http' | 'timeout' | 'aborted' | 'protocol' | 'limit',
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'McpTransportError';
  }
}

export function isResponse(message: JsonRpcMessage): message is JsonRpcResponse {
  return typeof (message as JsonRpcResponse).id !== 'undefined' && !('method' in message);
}

export function isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return 'method' in message && typeof (message as JsonRpcRequest).id !== 'undefined';
}

export function isNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return 'method' in message && typeof (message as JsonRpcRequest).id === 'undefined';
}

/**
 * Validate one decoded JSON-RPC message. Returns the message or throws; a
 * malformed frame is a protocol error, never silently dropped.
 */
export function decodeJsonRpc(value: unknown): JsonRpcMessage {
  if (Array.isArray(value)) {
    throw new McpProtocolError('JSON-RPC batch arrays are not accepted by this client', -32600);
  }
  if (!value || typeof value !== 'object') {
    throw new McpProtocolError('JSON-RPC message is not an object', -32600);
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.jsonrpc !== '2.0') {
    throw new McpProtocolError('JSON-RPC message has no jsonrpc: "2.0"', -32600);
  }
  const hasMethod = typeof candidate.method === 'string';
  const hasId = typeof candidate.id === 'string' || typeof candidate.id === 'number';
  if (hasMethod) {
    if (candidate.params !== undefined && (typeof candidate.params !== 'object' || candidate.params === null || Array.isArray(candidate.params))) {
      throw new McpProtocolError('JSON-RPC params must be an object', -32602);
    }
    return (hasId
      ? { jsonrpc: '2.0', id: candidate.id as JsonRpcId, method: candidate.method as string, params: candidate.params as Record<string, unknown> | undefined }
      : { jsonrpc: '2.0', method: candidate.method as string, params: candidate.params as Record<string, unknown> | undefined });
  }
  if (candidate.result !== undefined && candidate.error !== undefined) {
    throw new McpProtocolError('JSON-RPC response has both result and error', -32600);
  }
  if (candidate.error !== undefined) {
    const error = candidate.error as Record<string, unknown>;
    if (!error || typeof error.code !== 'number' || typeof error.message !== 'string') {
      throw new McpProtocolError('JSON-RPC error object is malformed', -32600);
    }
    return {
      jsonrpc: '2.0',
      id: hasId ? (candidate.id as JsonRpcId) : null,
      error: { code: error.code, message: error.message, data: error.data },
    };
  }
  if (!hasId) throw new McpProtocolError('JSON-RPC response has no id', -32600);
  return { jsonrpc: '2.0', id: candidate.id as JsonRpcId, result: candidate.result ?? null };
}

/**
 * Incremental Server-Sent Events parser.
 *
 * MCP streamable HTTP may answer a POST with an SSE stream; events carry one
 * JSON-RPC payload each. Chunk boundaries are arbitrary, so the parser buffers
 * and only dispatches on a blank line, per the SSE grammar.
 */
export class SseParser {
  private buffer = '';
  private eventData: string[] = [];
  private eventName: string | null = null;
  private readonly maxEventBytes: number;

  constructor(options: { maxEventBytes?: number } = {}) {
    this.maxEventBytes = options.maxEventBytes ?? 2 * 1024 * 1024;
  }

  /** Feed a decoded chunk; returns every complete event it produced. */
  push(chunk: string): Array<{ event: string | null; data: string }> {
    this.buffer += chunk;
    const events: Array<{ event: string | null; data: string }> = [];
    let boundary = this.findBoundary();
    while (boundary) {
      const raw = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary.length);
      const dispatched = this.consumeBlock(raw);
      if (dispatched) events.push(dispatched);
      boundary = this.findBoundary();
    }
    if (this.buffer.length > this.maxEventBytes) {
      throw new McpTransportError('SSE frame exceeded the configured limit', 'limit');
    }
    return events;
  }

  private findBoundary(): { index: number; length: number } | null {
    const lf = this.buffer.indexOf('\n\n');
    const crlf = this.buffer.indexOf('\r\n\r\n');
    if (lf === -1 && crlf === -1) return null;
    if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
    return { index: lf, length: 2 };
  }

  private consumeBlock(raw: string): { event: string | null; data: string } | null {
    this.eventData = [];
    this.eventName = null;
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') this.eventData.push(value);
      else if (field === 'event') this.eventName = value;
    }
    if (this.eventData.length === 0) return null;
    return { event: this.eventName, data: this.eventData.join('\n') };
  }
}

/** Read an async byte stream to text with an enforced ceiling. */
export async function readBodyLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new McpTransportError(`response exceeded ${maxBytes} bytes`, 'limit');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock?.();
  }
  return text + decoder.decode();
}
