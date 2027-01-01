/**
 * The MCP client.
 *
 * One client owns one transport and one negotiated session. It is responsible
 * for the protocol handshake, pagination, progress/cancellation plumbing and
 * converting remote metadata into normalized descriptors. It holds no policy:
 * the connection manager decides *whether* a server may be used and APX decides
 * whether a capability may run.
 *
 * Remote payloads are untrusted. Tool results are returned as data with a
 * provenance marker; they never become instructions.
 */

import {
  McpProtocolError,
  McpTransportError,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from './jsonrpc';
import {
  MCP_ELICITATION_CAPABILITY,
  McpElicitationRequiredError,
  parseInputRequests,
  parseElicitationRequest,
  toElicitationAnswer,
  type McpElicitationHandler,
} from './elicitation';
import {
  McpMetadataError,
  normalizePrompt,
  normalizeResource,
  normalizeResourceTemplate,
  normalizeTool,
} from './normalize';
import type {
  McpCapabilitySnapshot,
  McpPromptDescriptor,
  McpProtocolEra,
  McpProtocolVersion,
  McpResourceDescriptor,
  McpResourceTemplateDescriptor,
  McpToolDescriptor,
} from './types';
import { MCP_MODERN_PROTOCOL_VERSION, MCP_PROTOCOL_VERSIONS } from './types';
import type { McpTransport } from './transport';

export function middle(code: unknown): number { return typeof code === 'number' ? code : -1; }

const MCP_CLIENT_INFO = { name: 'ap-chat', version: '1.0.0' } as const;
const MAX_ELICITATION_ROUNDS = 3;

export interface McpClientOptions {
  serverId: string;
  transport: McpTransport;
  /** Separate transport used only for server/discover probing. */
  probeTransport?: McpTransport | (() => McpTransport);
  /** 'auto' probes modern discovery first. 'legacy' skips discovery. */
  negotiation?: 'auto' | 'legacy' | 'modern';
  probeTimeoutMs?: number;
  /** Wall-clock budget for a single request. */
  timeoutMs?: number;
  /** Called when the server reports a capability list change. */
  onListChanged?: (kind: 'tools' | 'resources' | 'prompts') => void;
  onLog?: (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: unknown) => void;
  /** Default handler for user-input requests raised by a tool call. */
  onElicitation?: McpElicitationHandler;
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string; [key: string]: unknown }>;
  structuredContent: Record<string, unknown> | null;
  isError: boolean;
  /** Remote content is untrusted and must be treated as data downstream. */
  untrusted: true;
  serverId: string;
  toolName: string;
}

export interface McpResourceReadResult {
  contents: Array<{ uri: string; mimeType?: string | null; text?: string; blob?: string }>;
  untrusted: true;
  serverId: string;
}

export interface McpPromptResult {
  description: string | null;
  messages: Array<{ role: string; content: unknown }>;
  untrusted: true;
  serverId: string;
}

export class McpClient {
  private nextId = 1;
  private protocolVersion: McpProtocolVersion | null = null;
  private protocolEra: McpProtocolEra | null = null;
  private supportedVersions: string[] = [];
  private serverInfo: { name: string | null; version: string | null } = { name: null, version: null };
  private instructions: string | null = null;
  private declared = { tools: false, resources: false, prompts: false, logging: false };
  private lifecycle: 'uninitialized' | 'initialized' | 'closed' = 'uninitialized';
  private readonly pending = new Map<string, AbortController>();
  private readonly answering = new Set<string>();

  constructor(private readonly options: McpClientOptions) {}

  public get serverId(): string {
    return this.options.serverId;
  }

  public get negotiatedVersion(): McpProtocolVersion | null {
    return this.protocolVersion;
  }

  public get era(): McpProtocolEra | null {
    return this.protocolEra;
  }

  public get discoveredVersions(): readonly string[] {
    return this.supportedVersions;
  }

  private modernMeta(): Record<string, unknown> {
    return {
      'io.modelcontextprotocol/protocolVersion': MCP_MODERN_PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientCapabilities': {
        logging: {},
        subscriptions: { toolsListChanged: true },
        elicitation: { ...MCP_ELICITATION_CAPABILITY },
      },
      'io.modelcontextprotocol/clientInfo': { ...MCP_CLIENT_INFO },
    };
  }

  private async probeModern(): Promise<{ supported: string[]; capabilities: Record<string, unknown>; info: { name: string | null; version: string | null }; instructions: string | null } | null> {
    const factory = this.options.probeTransport;
    const transport: McpTransport = typeof factory === 'function' ? factory() : (factory ?? this.options.transport);
    const usingProbe = transport !== this.options.transport;
    const timeoutMs = this.options.probeTimeoutMs ?? 5_000;
    try {
      if (usingProbe) await transport.start();
      const id = this.nextId++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('probe timeout')), timeoutMs);
      try {
        const message: JsonRpcRequest = {
          jsonrpc: '2.0', id, method: 'server/discover',
          params: { _meta: this.modernMeta() },
        };
        const response = await transport.request(message, { timeoutMs, signal: controller.signal });
        if ('error' in response && response.error) {
          if (middle(response.error.code) === -32601) return null;
          throw new McpProtocolError(`server/discover failed: ${response.error.message}`, response.error.code ?? -32603);
        }
        const payload = asRecord((response as { result?: unknown }).result ?? null, 'server/discover result');
        const supported = Array.isArray(payload.supportedVersions)
          ? payload.supportedVersions.filter((v): v is string => typeof v === 'string')
          : [];
        const meta = payload._meta && typeof payload._meta === 'object' ? payload._meta as Record<string, unknown> : {};
        const info = meta['io.modelcontextprotocol/serverInfo'] && typeof meta['io.modelcontextprotocol/serverInfo'] === 'object'
          ? meta['io.modelcontextprotocol/serverInfo'] as Record<string, unknown> : {};
        return {
          supported,
          capabilities: asRecord(payload.capabilities ?? {}, 'discover capabilities'),
          info: {
            name: typeof info.name === 'string' ? info.name : null,
            version: typeof info.version === 'string' ? info.version : null,
          },
          instructions: typeof payload.instructions === 'string' ? payload.instructions : null,
        };
      } finally { clearTimeout(timer); }
    } catch (error) {
      const kind = (error as { kind?: string })?.kind;
      const status = (error as { status?: number })?.status;
      if (kind === 'http' || status === 401 || status === 403 || error instanceof McpProtocolError) throw error;
      return null;
    } finally {
      if (usingProbe) await transport.close('probe done').catch(() => undefined);
    }
  }

  public async connect(): Promise<{ protocolVersion: McpProtocolVersion; serverName: string | null; serverVersion: string | null }> {
    if (this.lifecycle === 'closed') throw new Error('MCP client is closed');
    if (this.lifecycle === 'initialized') throw new Error('client is already initialized');
    await this.options.transport.start();
    this.options.transport.onMessage((message) => this.handleIncoming(message));
    const mode = this.options.negotiation ?? 'auto';
    if (mode !== 'legacy') {
      const probed = await this.probeModern();
      if (probed && probed.supported.includes(MCP_MODERN_PROTOCOL_VERSION)) {
        this.protocolVersion = MCP_MODERN_PROTOCOL_VERSION;
        this.protocolEra = 'modern';
        this.supportedVersions = probed.supported;
        this.declared = {
          tools: Boolean(probed.capabilities.tools),
          resources: Boolean(probed.capabilities.resources),
          prompts: Boolean(probed.capabilities.prompts),
          logging: Boolean(probed.capabilities.logging),
        };
        this.serverInfo = probed.info;
        this.instructions = probed.instructions;
        const http = this.options.transport as { setProtocolVersion?: (v: string) => void };
        http.setProtocolVersion?.(MCP_MODERN_PROTOCOL_VERSION);
        if (this.isClosed()) throw new Error('MCP client is closed');
        this.lifecycle = 'initialized';
        return { protocolVersion: this.protocolVersion, serverName: this.serverInfo.name, serverVersion: this.serverInfo.version };
      }
      if (mode === 'modern') {
        throw new McpProtocolError('server does not support the modern 2026-07-28 protocol', -32602);
      }
    }
    this.protocolEra = 'legacy';
    const result = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSIONS[1],
      capabilities: { elicitation: { ...MCP_ELICITATION_CAPABILITY } },
      clientInfo: MCP_CLIENT_INFO,
    });
    const payload = asRecord(result, 'initialize result');
    const negotiated = payload.protocolVersion;
    if (typeof negotiated !== 'string' || !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(negotiated)) {
      throw new McpProtocolError(
        `server negotiated unsupported protocol version ${String(negotiated)}; supported: ${MCP_PROTOCOL_VERSIONS.join(', ')}`,
        -32602,
      );
    }
    this.protocolVersion = negotiated as McpProtocolVersion;
    const capabilities = asRecord(payload.capabilities ?? {}, 'initialize capabilities');
    this.declared = {
      tools: Boolean(capabilities.tools),
      resources: Boolean(capabilities.resources),
      prompts: Boolean(capabilities.prompts),
      logging: Boolean(capabilities.logging),
    };
    const info = payload.serverInfo === undefined ? null : asRecord(payload.serverInfo, 'serverInfo');
    this.serverInfo = {
      name: info && typeof info.name === 'string' ? info.name : null,
      version: info && typeof info.version === 'string' ? info.version : null,
    };
    const http = this.options.transport as { setProtocolVersion?: (v: string) => void };
    http.setProtocolVersion?.(this.protocolVersion);
    this.instructions = typeof payload.instructions === 'string' ? payload.instructions : null;
    await this.options.transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (this.isClosed()) throw new Error('MCP client is closed');
    this.lifecycle = 'initialized';
    return {
      protocolVersion: this.protocolVersion,
      serverName: this.serverInfo.name,
      serverVersion: this.serverInfo.version,
    };
  }

  /** Discover every advertised capability, with pagination. */
  public async discover(): Promise<McpCapabilitySnapshot> {
    this.assertInitialized();
    const tools = this.declared.tools ? await this.paginate<McpToolDescriptor>('tools/list', (raw) => normalizeTool(this.options.serverId, raw, this.serverInfo.version ?? '0.0.0')) : [];
    const resources = this.declared.resources
      ? await this.paginate<McpResourceDescriptor>('resources/list', (raw) => normalizeResource(raw), 'resources')
      : [];
    const resourceTemplates = this.declared.resources
      ? await this.paginate<McpResourceTemplateDescriptor>('resources/templates/list', (raw) => normalizeResourceTemplate(raw), 'resourceTemplates')
      : [];
    const prompts = this.declared.prompts
      ? await this.paginate<McpPromptDescriptor>('prompts/list', (raw) => normalizePrompt(raw), 'prompts')
      : [];
    return {
      protocolVersion: this.protocolVersion!,
      era: this.protocolEra ?? 'legacy',
      supportedVersions: this.supportedVersions.length ? this.supportedVersions : [this.protocolVersion!],
      serverName: this.serverInfo.name,
      serverVersion: this.serverInfo.version,
      instructions: this.instructions,
      tools: dedupe(tools, (tool) => tool.remoteName),
      resources: dedupe(resources, (resource) => resource.uri),
      resourceTemplates: dedupe(resourceTemplates, (template) => template.uriTemplate),
      prompts: dedupe(prompts, (prompt) => prompt.name),
      declared: { ...this.declared },
      fetchedAt: Date.now(),
    };
  }

  private async paginate<T>(
    method: string,
    normalize: (raw: unknown) => T,
    listKey = 'tools' as 'tools' | 'resources' | 'prompts' | 'resourceTemplates',
  ): Promise<T[]> {
    const items: T[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 200; page += 1) {
      const result = await this.request(method, cursor === undefined ? {} : { cursor });
      const payload = asRecord(result, `${method} result`);
      const list = payload[listKey];
      const entries = Array.isArray(list) ? list : [];
      for (const entry of entries) {
        try {
          items.push(normalize(entry));
        } catch (error) {
          if (error instanceof McpMetadataError) {
            this.options.onLog?.('warn', `skipped a malformed ${listKey} entry: ${error.message}`);
            continue;
          }
          throw error;
        }
      }
      const next = payload.nextCursor;
      if (typeof next !== 'string' || !next) return items;
      if (seenCursors.has(next)) throw new McpProtocolError(`${method} repeated cursor ${next}`, -32600);
      seenCursors.add(next);
      cursor = next;
    }
    throw new McpProtocolError(`${method} exceeded the pagination limit`, -32600);
  }

  public async callTool(
    remoteName: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number; onElicitation?: McpElicitationHandler } = {},
  ): Promise<McpToolCallResult> {
    this.assertInitialized();
    const progressToken = `p${this.nextId}`;
    let inputResponses: Record<string, unknown> | null = null;
    let requestState: unknown;
    for (let round = 0; round <= MAX_ELICITATION_ROUNDS; round += 1) {
      const params: Record<string, unknown> = { name: remoteName, arguments: args };
      if (this.protocolEra === 'modern') params._meta = this.modernMeta();
      else params._meta = { progressToken };
      if (inputResponses) {
        params.inputResponses = inputResponses;
        if (requestState !== undefined) params.requestState = requestState;
      }
      const result = await this.request('tools/call', params, options);
      const payload = asRecord(result, 'tools/call result');
      if (payload.resultType !== 'input_required' && payload.status !== 'input_required') {
        return this.toolCallResult(remoteName, payload);
      }
      if (round === MAX_ELICITATION_ROUNDS) {
        throw new McpProtocolError(`the server kept asking for user input after ${MAX_ELICITATION_ROUNDS} rounds`, -32603);
      }
      const requests = parseInputRequests(payload.inputRequests);
      if (requests.length === 0) {
        throw new McpProtocolError('the server requires user input but sent no readable request', -32603, payload);
      }
      const handler = options.onElicitation ?? this.options.onElicitation;
      if (!handler) {
        throw new McpElicitationRequiredError(
          'the server requires a user decision before it can answer; no handler is registered for it',
          requests,
          payload.requestState,
          remoteName,
        );
      }
      inputResponses = {};
      requestState = payload.requestState;
      for (const request of requests) {
        const answer = await handler(request, { serverId: this.options.serverId, signal: options.signal });
        inputResponses[request.id] = toElicitationAnswer(request, answer);
      }
    }
    throw new McpProtocolError('the server did not answer the tool call', -32603);
  }

  private toolCallResult(remoteName: string, payload: Record<string, unknown>): McpToolCallResult {
    const content = Array.isArray(payload.content)
      ? payload.content.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
      : [];
    return {
      content: content.map((entry) => ({
        ...entry,
        type: typeof entry.type === 'string' ? entry.type : 'unknown',
      })) as McpToolCallResult['content'],
      structuredContent: payload.structuredContent && typeof payload.structuredContent === 'object'
        ? (payload.structuredContent as Record<string, unknown>)
        : null,
      isError: payload.isError === true,
      untrusted: true,
      serverId: this.options.serverId,
      toolName: remoteName,
    };
  }

  public async readResource(uri: string, options: { signal?: AbortSignal } = {}): Promise<McpResourceReadResult> {
    this.assertInitialized();
    const result = await this.request('resources/read', { uri }, options);
    const payload = asRecord(result, 'resources/read result');
    const contents = Array.isArray(payload.contents) ? payload.contents : [];
    return {
      contents: contents
        .map((entry) => asRecord(entry, 'resource content'))
        .map((entry) => ({
          uri: typeof entry.uri === 'string' ? entry.uri : uri,
          mimeType: typeof entry.mimeType === 'string' ? entry.mimeType : null,
          text: typeof entry.text === 'string' ? entry.text : undefined,
          blob: typeof entry.blob === 'string' ? entry.blob : undefined,
        })),
      untrusted: true,
      serverId: this.options.serverId,
    };
  }

  public async getPrompt(
    name: string,
    args: Record<string, string>,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpPromptResult> {
    this.assertInitialized();
    const result = await this.request('prompts/get', { name, arguments: args }, options);
    const payload = asRecord(result, 'prompts/get result');
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    return {
      description: typeof payload.description === 'string' ? payload.description : null,
      messages: messages.map((entry) => {
        const message = asRecord(entry, 'prompt message');
        return { role: typeof message.role === 'string' ? message.role : 'user', content: message.content };
      }),
      untrusted: true,
      serverId: this.options.serverId,
    };
  }

  public async ping(): Promise<number> {
    const started = Date.now();
    await this.request('ping', {});
    return Date.now() - started;
  }

  public async close(reason = 'client closed'): Promise<void> {
    if (this.lifecycle === 'closed') return;
    this.lifecycle = 'closed';
    for (const controller of this.pending.values()) controller.abort(new Error(reason));
    this.pending.clear();
    await this.options.transport.close(reason);
  }

  private isClosed(): boolean {
    return this.lifecycle === 'closed';
  }

  private assertInitialized(): void {
    if (this.lifecycle === 'closed') throw new Error('MCP client is closed');
    if (this.lifecycle !== 'initialized') throw new Error('MCP client is not initialized');
  }

  private async request(method: string, params: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    const id = this.nextId++;
    const controller = new AbortController();
    const externalAbort = (): void => {
      controller.abort(new Error('cancelled'));
      if (this.lifecycle !== 'initialized') return;
      if (this.protocolEra === 'modern' && this.options.transport.hasPerRequestStream) return;
      void this.options.transport
        .send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'client cancelled' } })
        .catch(() => undefined);
    };
    options.signal?.addEventListener('abort', externalAbort, { once: true });
    this.pending.set(String(id), controller);
    const message: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
    const wireMessage: JsonRpcRequest = this.protocolEra === 'modern' && method !== 'server/discover'
      ? { ...message, params: { ...params, _meta: { ...(params._meta as Record<string, unknown> | undefined), ...this.modernMeta() } } }
      : message;
    try {
      const response = await this.options.transport.request(wireMessage, {
        timeoutMs: options.timeoutMs ?? this.options.timeoutMs,
        signal: controller.signal,
      });
      if ('error' in response && response.error) {
        throw new McpProtocolError(
          `${method} failed: ${response.error.message}`,
          response.error.code,
          response.error.data,
        );
      }
      return (response as { result?: unknown }).result ?? null;
    } catch (error) {
      if (error instanceof McpTransportError && error.kind === 'aborted') throw error;
      throw error;
    } finally {
      this.pending.delete(String(id));
      options.signal?.removeEventListener('abort', externalAbort);
    }
  }

  public async subscribe(listener: (kind: 'tools' | 'resources' | 'prompts') => void, signal?: AbortSignal): Promise<void> {
    this.assertInitialized();
    const id = this.nextId++;
    const onChange = (kind: 'tools' | 'resources' | 'prompts'): void => listener(kind);
    const handler = (message: JsonRpcMessage): void => {
      if (!('method' in message)) return;
      if (message.method === 'notifications/tools/list_changed') onChange('tools');
      else if (message.method === 'notifications/resources/list_changed') onChange('resources');
      else if (message.method === 'notifications/prompts/list_changed') onChange('prompts');
    };
    this.options.transport.onMessage(handler);
    if (this.protocolEra === 'modern') {
      const http = this.options.transport as { listen?: (m: JsonRpcRequest, h: (x: JsonRpcMessage) => void, s?: AbortSignal) => Promise<void> };
      if (typeof http.listen === 'function') {
        await http.listen({ jsonrpc: '2.0', id, method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true }, _meta: this.modernMeta() } }, (message) => {
          handler(message);
          if (!('method' in message) && 'result' in message) {
            const ack = (message as { result?: unknown }).result;
            void ack;
          }
        }, signal);
      }
    }
    await new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', () => resolve(), { once: true });
      if (this.protocolEra !== 'modern') return new Promise<void>(() => undefined).then(resolve);
    });
  }

  /** Answer a server-initiated user-input request over the same transport. */
  private async answerElicitation(message: JsonRpcRequest): Promise<void> {
    const key = String(message.id);
    if (this.answering.has(key)) return;
    this.answering.add(key);
    const reply = (result: Record<string, unknown>): Promise<void> =>
      this.options.transport.send({ jsonrpc: '2.0', id: message.id, result }).catch(() => undefined);
    try {
      const request = parseElicitationRequest(key, message.params ?? {});
      const handler = this.options.onElicitation;
      if (!handler) {
        await this.options.transport
          .send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no user-input handler is registered' } })
          .catch(() => undefined);
        return;
      }
      const answer = await handler(request, { serverId: this.options.serverId });
      await reply(toElicitationAnswer(request, answer));
    } catch (error) {
      await this.options.transport
        .send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32602, message: (error instanceof Error ? error.message : String(error)).slice(0, 500) },
        })
        .catch(() => undefined);
    } finally {
      this.answering.delete(key);
    }
  }

  private handleIncoming(message: JsonRpcMessage): void {
    if (!('method' in message)) return;
    if (message.method === 'elicitation/create' && 'id' in message && message.id !== undefined) {
      void this.answerElicitation(message as JsonRpcRequest);
      return;
    }
    if (message.method === 'notifications/tools/list_changed') this.options.onListChanged?.('tools');
    else if (message.method === 'notifications/resources/list_changed') this.options.onListChanged?.('resources');
    else if (message.method === 'notifications/prompts/list_changed') this.options.onListChanged?.('prompts');
    else if (message.method === 'notifications/message') {
      const params = (message as { params?: Record<string, unknown> }).params ?? {};
      const level = typeof params.level === 'string' ? params.level : 'info';
      this.options.onLog?.(
        level === 'error' || level === 'warning' ? 'warn' : 'debug',
        typeof params.data === 'string' ? params.data : JSON.stringify(params.data ?? null).slice(0, 500),
      );
    }
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new McpProtocolError(`${label} is not an object`, -32603);
  }
  return value as Record<string, unknown>;
}

function dedupe<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(item);
  }
  return result;
}

export type { JsonRpcId };
