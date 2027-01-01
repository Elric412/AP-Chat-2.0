/**
 * MCP connection manager.
 *
 * One process-wide manager owns the configured servers, their negotiated
 * clients and their observed capability snapshots. Every mutating operation is
 * idempotent and generation-checked: a client created for configuration
 * version N is discarded when the version moves to N+1, so a stale session can
 * never serve a request under new settings.
 *
 * Security posture:
 *   - URLs are validated before they are stored and again before every connect.
 *   - Credentials are resolved by reference at call time; only the resolved
 *     value reaches a transport, and it never reaches the state file, a log or
 *     an API response.
 *   - Discovery is not trust. A server's tools are stored with fingerprints and
 *     stay *unapproved* until a user approves that exact snapshot, so a changed
 *     description cannot silently inherit an earlier approval.
 *   - Nothing is installed or executed just because it was discovered.
 */

import fs from 'node:fs';
import type { McpClient } from './client';
import { McpClient as Client } from './client';
import { McpProtocolError, McpTransportError } from './jsonrpc';
import { planStdioLaunch, validateEndpointUrl, type StdioPolicy, type UrlPolicy } from './security';
import { FileMcpStore, type McpCredentialStore, type McpHubStore } from './store';
import { StreamableHttpTransport, StdioTransport, type McpTransport } from './transport';
import {
  canTransitionMcpConnection,
  type McpApprovalRecord,
  type McpCapabilitySnapshot,
  type McpCapabilityView,
  type McpConnectionStatus,
  type McpDiagnosticEntry,
  type McpHealthInfo,
  McpPersistedState,
  McpServerConfig,
  McpServerRecord,
  McpServerView,
  McpToolDescriptor,
  McpTransportKind,
} from './types';
import { digestOf } from '../apx/digest';
import { normalizeMcpToolResult } from './result-contract';
import { invalidateCapabilityCatalog } from '../tools/catalog-cache';

export interface McpManagerOptions {
  store: McpHubStore;
  credentials: McpCredentialStore;
  now?: () => number;
  /** Operator network policy applied to every remote endpoint. */
  urlPolicy?: UrlPolicy;
  /** Local process policy for stdio servers (Node host only). */
  stdioPolicy?: StdioPolicy;
  /** Per-request budget. */
  requestTimeoutMs?: number;
  /** Test seam: build a transport for a record. */
  transportFactory?: (input: {
    config: McpServerConfig;
    credential: string | null;
    signal: AbortSignal;
  }) => McpTransport;
  logger?: (entry: McpDiagnosticEntry) => void;
  maxDiagnostics?: number;
  viewer?: { ownerUserId?: string | null; workspaceId?: string | null };
  reconnectMaxAttempts?: number;
  reconnectBaseMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  randomImpl?: () => number;
  /** Lifecycle notification seam. The server runtime binds this to the hook engine. */
  onLifecycle?: (event: { kind: 'before_connect' | 'connected' | 'disconnected' | 'capabilities_changed' | 'auth_changed'; serverId: string; detail?: Record<string, string | number | boolean> }) => void;
}

export interface AddServerInput {
  id?: string;
  name: string;
  description?: string;
  transport: McpTransportKind;
  url?: string;
  headers?: Record<string, string>;
  credentialRef?: string | null;
  allowPrivateNetwork?: boolean;
  command?: string;
  args?: string[];
  cwd?: string | null;
  envAllowlist?: string[];
  env?: Record<string, string>;
  publisher?: string;
  enabled?: boolean;
  scope?: McpServerConfig['scope'];
  ownerUserId?: string | null;
  workspaceId?: string | null;
  trusted?: boolean;
  actor: string;
}

export class McpConfigError extends Error {
  constructor(message: string, public readonly field?: string) {
    super(message);
    this.name = 'McpConfigError';
  }
}

interface LiveConnection {
  client: McpClient;
  configVersion: number;
  controller: AbortController;
  transportKind: McpTransportKind;
}

const MAX_SNAPSHOT_TOOLS = 500;

export class McpConnectionManager {
  private readonly now: () => number;
  private readonly connections = new Map<string, LiveConnection>();
  private readonly diagnostics: McpDiagnosticEntry[] = [];
  private readonly listeners = new Set<(serverId: string) => void>();

  constructor(private readonly options: McpManagerOptions) {
    this.now = options.now ?? Date.now;
    for (const entry of options.store.load().diagnostics) this.diagnostics.push(entry);
  }

  // ─── Inventory ────────────────────────────────────────────────────────

  public listServers(): McpServerView[] {
    const viewer = this.options.viewer;
    return this.state().servers
      .filter((record) => {
        if (!viewer) return true;
        const owner = record.config.ownerUserId ?? null;
        const ws = record.config.workspaceId ?? null;
        if (viewer.ownerUserId != null && owner !== null && owner !== viewer.ownerUserId) return false;
        if (viewer.workspaceId != null && ws !== null && ws !== viewer.workspaceId) return false;
        return true;
      })
      .map((record) => this.view(record))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public getServer(serverId: string): McpServerView | null {
    const record = this.record(serverId);
    return record ? this.view(record) : null;
  }

  public record(serverId: string): McpServerRecord | null {
    return this.state().servers.find((entry) => entry.config.id === serverId) ?? null;
  }

  /** Full capability inventory, flattened and marked with approval state. */
  public listCapabilities(filter: { serverId?: string; kind?: 'tool' | 'resource' | 'prompt' } = {}): McpCapabilityView[] {
    const state = this.state();
    const approved = new Map(state.approvals.map((entry) => [entry.serverId, entry]));
    const views: McpCapabilityView[] = [];
    for (const record of state.servers) {
      if (filter.serverId && record.config.id !== filter.serverId) continue;
      const snapshot = record.state.snapshot;
      if (!snapshot) continue;
      const approval = approved.get(record.config.id);
      const changed = new Set(record.state.changedCapabilities.map((entry) => `${entry.kind}:${entry.name}`));
      if (!filter.kind || filter.kind === 'tool') {
        for (const tool of snapshot.tools) {
          views.push({
            serverId: record.config.id,
            serverName: record.config.name,
            kind: 'tool',
            name: tool.remoteName,
            namespacedName: tool.namespacedName,
            title: tool.title,
            description: tool.description,
            fingerprint: tool.fingerprint,
            changed: changed.has(`tool:${tool.remoteName}`),
            approved: approval?.capabilities[`tool:${tool.remoteName}`] === tool.fingerprint,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            annotations: tool.annotations,
            apxCapabilityId: `mcp.${record.config.id}.${tool.remoteName}`,
          });
        }
      }
      if (!filter.kind || filter.kind === 'resource') {
        for (const resource of snapshot.resources) {
          views.push({
            serverId: record.config.id,
            serverName: record.config.name,
            kind: 'resource',
            name: resource.name,
            namespacedName: null,
            title: resource.title ?? resource.name,
            description: resource.description ?? '',
            fingerprint: resource.fingerprint,
            changed: changed.has(`resource:${resource.name}`),
            approved: approval?.capabilities[`resource:${resource.name}`] === resource.fingerprint,
            mimeType: resource.mimeType ?? null,
            apxCapabilityId: null,
          });
        }
      }
      if (!filter.kind || filter.kind === 'prompt') {
        for (const prompt of snapshot.prompts) {
          views.push({
            serverId: record.config.id,
            serverName: record.config.name,
            kind: 'prompt',
            name: prompt.name,
            namespacedName: null,
            title: prompt.title ?? prompt.name,
            description: prompt.description ?? '',
            fingerprint: prompt.fingerprint,
            changed: changed.has(`prompt:${prompt.name}`),
            approved: approval?.capabilities[`prompt:${prompt.name}`] === prompt.fingerprint,
            arguments: prompt.arguments,
            apxCapabilityId: null,
          });
        }
      }
    }
    return views.sort((a, b) => a.serverName.localeCompare(b.serverName) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  }

  public diagnosticsFor(serverId?: string): McpDiagnosticEntry[] {
    return (serverId ? this.diagnostics.filter((entry) => entry.serverId === serverId) : this.diagnostics).slice(0, 200);
  }

  public onChange(listener: (serverId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ─── Configuration writes ─────────────────────────────────────────────

  public addServer(input: AddServerInput): McpServerView {
    const id = (input.id ?? slugFor(input.name)).trim();
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) {
      throw new McpConfigError('server id must be 2-64 lowercase letters, digits, ".", "_" or "-"', 'id');
    }
    const state = this.state();
    if (state.servers.some((entry) => entry.config.id === id)) {
      throw new McpConfigError(`an MCP server with id ${id} already exists`, 'id');
    }
    const at = this.now();
    const config = this.buildConfig({
      id,
      name: input.name,
      description: input.description ?? '',
      transport: input.transport,
      url: input.url,
      headers: input.headers,
      credentialRef: input.credentialRef,
      allowPrivateNetwork: input.allowPrivateNetwork,
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      envAllowlist: input.envAllowlist,
      env: input.env,
      publisher: input.publisher,
      enabled: input.enabled ?? true,
      scope: input.scope,
      ownerUserId: input.ownerUserId ?? null,
      workspaceId: input.workspaceId ?? null,
      trusted: input.trusted,
      actor: input.actor,
      at,
      configVersion: 1,
    });
    const record: McpServerRecord = {
      config,
      state: emptyServerState(config.enabled ? 'disconnected' : 'disabled'),
    };
    state.servers.push(record);
    this.persist(state);
    this.log('info', id, `MCP server ${config.name} added (${config.transport})`);
    this.emit(id);
    return this.view(record);
  }

  public updateServer(serverId: string, patch: Partial<AddServerInput> & { actor: string }): McpServerView {
    const state = this.state();
    const record = state.servers.find((entry) => entry.config.id === serverId);
    if (!record) throw new McpConfigError(`MCP server ${serverId} was not found`, 'id');
    const previous = record.config;
    const merged = this.buildConfig({
      id: previous.id,
      name: patch.name ?? previous.name,
      description: patch.description ?? previous.description,
      transport: (patch.transport ?? previous.transport) as McpTransportKind,
      url: patch.url ?? previous.http?.url,
      headers: patch.headers ?? previous.http?.headers,
      credentialRef: patch.credentialRef === undefined ? previous.http?.credentialRef : patch.credentialRef,
      allowPrivateNetwork: patch.allowPrivateNetwork ?? previous.http?.allowPrivateNetwork,
      command: patch.command ?? previous.stdio?.command,
      args: patch.args ?? previous.stdio?.args,
      cwd: patch.cwd === undefined ? previous.stdio?.cwd : patch.cwd,
      envAllowlist: patch.envAllowlist ?? previous.stdio?.envAllowlist,
      env: patch.env ?? previous.stdio?.env,
      publisher: patch.publisher ?? previous.publisher,
      enabled: patch.enabled ?? previous.enabled,
      scope: patch.scope ?? previous.scope,
      ownerUserId: patch.ownerUserId !== undefined ? patch.ownerUserId : (previous.ownerUserId ?? null),
      workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : (previous.workspaceId ?? null),
      trusted: patch.trusted,
      actor: patch.actor,
      at: this.now(),
      configVersion: previous.configVersion + 1,
    });
    const endpointChanged =
      merged.transport !== previous.transport ||
      merged.http?.url !== previous.http?.url ||
      merged.stdio?.command !== previous.stdio?.command ||
      JSON.stringify(merged.stdio?.args ?? []) !== JSON.stringify(previous.stdio?.args ?? []);
    record.config = merged;
    if (endpointChanged) {
      // Configuring a different endpoint invalidates the discovered surface.
      record.state = emptyServerState(merged.enabled ? 'disconnected' : 'disabled');
      void this.disconnect(serverId, 'configuration changed');
    }
    this.persist(state);
    this.log('info', serverId, `MCP server configuration updated to v${merged.configVersion}`);
    this.emit(serverId);
    return this.view(record);
  }

  public removeServer(serverId: string): boolean {
    const state = this.state();
    const index = state.servers.findIndex((entry) => entry.config.id === serverId);
    if (index === -1) return false;
    state.servers.splice(index, 1);
    state.approvals = state.approvals.filter((entry) => entry.serverId !== serverId);
    this.persist(state);
    void this.disconnect(serverId, 'server removed');
    this.log('info', serverId, 'MCP server removed');
    this.emit(serverId);
    return true;
  }

  public async setEnabled(serverId: string, enabled: boolean): Promise<McpServerView> {
    const state = this.state();
    const record = state.servers.find((entry) => entry.config.id === serverId);
    if (!record) throw new McpConfigError(`MCP server ${serverId} was not found`, 'id');
    record.config = { ...record.config, enabled, updatedAt: this.now() };
    if (!enabled) {
      if (canTransitionMcpConnection(record.state.status, 'disabled')) record.state.status = 'disabled';
      await this.disconnect(serverId, 'disabled');
    } else if (record.state.status === 'disabled') {
      if (canTransitionMcpConnection(record.state.status, 'disconnected')) record.state.status = 'disconnected';
    }
    this.persist(state);
    this.emit(serverId);
    return this.view(record);
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────

  /**
   * Connect and discover. Idempotent: a live client for the current
   * configuration version is reused unless `force` is set.
   */
  public async connect(serverId: string, options: { force?: boolean } = {}): Promise<McpServerView> {
    const maxAttempts = Math.max(0, this.options.reconnectMaxAttempts ?? 2);
    let last: McpServerView | null = null;
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      last = await this.connectOnce(serverId, options);
      if (last.status === 'connected' || last.status === 'disabled' || last.status === 'failed' && /not trusted|disabled|missing|invalid/i.test(last.lastError ?? '')) return last;
      if (last.status !== 'failed') return last;
      if (attempt >= maxAttempts) return last;
      const base = this.options.reconnectBaseMs ?? 250;
      const rand = (this.options.randomImpl ?? Math.random)();
      const delay = Math.min(10_000, base * 2 ** attempt) + Math.floor(rand * base);
      this.log('warn', serverId, `connect attempt ${attempt + 1} failed; retrying in ${delay}ms: ${last.lastError ?? ''}`);
      this.lifecycle('disconnected', serverId, { serverId, attempt: attempt + 1, retryMs: delay });
      await (this.options.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(delay);
      options = { ...options, force: true };
    }
    return last as McpServerView;
  }

  private async connectOnce(serverId: string, options: { force?: boolean } = {}): Promise<McpServerView> {
    const state = this.state();
    const record = state.servers.find((entry) => entry.config.id === serverId);
    if (!record) throw new McpConfigError(`MCP server ${serverId} was not found`, 'id');
    if (!record.config.enabled) {
      if (canTransitionMcpConnection(record.state.status, 'disabled')) record.state.status = 'disabled';
      this.persist(state);
      return this.view(record);
    }
    if ((record.config.scope === 'project' || record.config.scope === 'local') && record.config.trusted === false) {
      if (canTransitionMcpConnection(record.state.status, 'failed')) record.state.status = 'failed';
      record.state.lastError = 'workspace is not trusted; approve this server explicitly before connecting';
      this.persist(state);
      this.log('warn', serverId, 'connect blocked: workspace not trusted');
      return this.view(record);
    }
    const existing = this.connections.get(serverId);
    if (existing && !options.force && existing.configVersion === record.config.configVersion) {
      return this.view(record);
    }
    if (existing) await this.disconnect(serverId, 'reconnecting');


    this.lifecycle('before_connect', serverId, { serverId });
    if (canTransitionMcpConnection(record.state.status, 'connecting')) record.state.status = 'connecting';
    record.state.lastAttemptAt = this.now();
    this.persist(state);

    const controller = new AbortController();
    let transport: McpTransport | null = null;
    try {
      const credential = this.credentialFor(record.config);
      transport = this.createTransport(record.config, credential, controller.signal);
      const client = new Client({
        serverId,
        transport,
        ...(() => { const probe = this.probeTransportFor(record.config); return probe ? { probeTransport: probe } : {}; })(),
        timeoutMs: this.options.requestTimeoutMs,
        onListChanged: (kind) => {
          if (kind === 'tools') invalidateCapabilityCatalog({ kind: 'mcp-list-changed', serverId });
          this.log('info', serverId, `server reported a ${kind} list change; refreshing capabilities`);
          const live = this.record(serverId);
          if (live) {
            if (canTransitionMcpConnection(live.state.status, 'degraded')) live.state.status = 'degraded';
            live.state.lastError = `${kind} changed remotely; re-discovering`;
            this.emit(serverId);
          }
          this.lifecycle('capabilities_changed', serverId, { serverId, kind });
          void this.refreshFromLive(serverId);
        },
        onLog: (level, message) => this.log(level === 'warn' ? 'warn' : 'info', serverId, `server log: ${message}`),
      });
      const negotiated = await client.connect();
      const snapshot = await client.discover();
      const at = this.now();
      this.applySnapshot(record, snapshot, at);
      if (canTransitionMcpConnection(record.state.status, 'connected')) record.state.status = 'connected';
      record.state.lastConnectedAt = at;
      record.state.lastError = null;
      record.state.health = {
        status: 'healthy',
        checkedAt: at,
        latencyMs: 0,
        consecutiveFailures: 0,
        lastError: null,
      };
      record.config.serverName = negotiated.serverName;
      record.state.protocolEra = client.era;
      this.lifecycle('connected', serverId, { serverId, protocolVersion: negotiated.protocolVersion, era: client.era ?? 'legacy', tools: snapshot.tools.length });
      this.connections.set(serverId, {
        client,
        configVersion: record.config.configVersion,
        controller,
        transportKind: record.config.transport,
      });
      this.persist(state);
      this.log(
        'info',
        serverId,
        `connected with ${negotiated.protocolVersion}; ${snapshot.tools.length} tool(s), ${snapshot.resources.length} resource(s), ${snapshot.prompts.length} prompt(s)`,
      );
      this.emit(serverId);
      return this.view(record);
    } catch (error) {
      const message = describeError(error);
      if (canTransitionMcpConnection(record.state.status, 'failed')) record.state.status = 'failed';
      record.state.lastError = message;
      record.state.health = {
        status: 'unavailable',
        checkedAt: this.now(),
        latencyMs: 0,
        consecutiveFailures: record.state.health.consecutiveFailures + 1,
        lastError: message,
      };
      if (transport) await transport.close(message).catch(() => undefined);
      this.persist(state);
      this.log('error', serverId, `connection failed: ${message}`);
      this.emit(serverId);
      return this.view(record);
    }
  }

  public async disconnect(serverId: string, reason = 'disconnected'): Promise<void> {
    const live = this.connections.get(serverId);
    if (!live) return;
    this.connections.delete(serverId);
    live.controller.abort(new Error(reason));
    await live.client.close(reason).catch(() => undefined);
    const record = this.record(serverId);
    if (record && record.state.status !== 'disabled') {
      if (canTransitionMcpConnection(record.state.status, 'disconnected')) record.state.status = 'disconnected';
      this.persist(this.state());
      this.emit(serverId);
    }
  }

  public async testConnection(serverId: string): Promise<{ ok: boolean; latencyMs: number | null; error: string | null; protocolVersion: string | null }> {
    const record = this.record(serverId);
    if (!record) throw new McpConfigError(`MCP server ${serverId} was not found`, 'id');
    const live = this.connections.get(serverId);
    if (live) {
      try {
        const latency = await live.client.ping();
        record.state.health = { status: 'healthy', checkedAt: this.now(), latencyMs: latency, consecutiveFailures: 0, lastError: null };
        this.persist(this.state());
        return { ok: true, latencyMs: latency, error: null, protocolVersion: live.client.negotiatedVersion };
      } catch (error) {
        const message = describeError(error);
        record.state.health = {
          status: 'degraded',
          checkedAt: this.now(),
          latencyMs: 0,
          consecutiveFailures: record.state.health.consecutiveFailures + 1,
          lastError: message,
        };
        this.persist(this.state());
        return { ok: false, latencyMs: null, error: message, protocolVersion: live.client.negotiatedVersion };
      }
    }
    const connected = await this.connect(serverId, { force: true });
    return {
      ok: connected.status === 'connected',
      latencyMs: connected.health.latencyMs || null,
      error: connected.lastError,
      protocolVersion: connected.protocolVersion,
    };
  }

  public async refreshCapabilities(serverId: string): Promise<McpServerView> {
    await this.connect(serverId, { force: true });
    return this.getServer(serverId)!;
  }

  private refreshing = new Set<string>();
  private lifecycle(kind: 'before_connect' | 'connected' | 'disconnected' | 'capabilities_changed' | 'auth_changed', serverId: string, detail?: Record<string, string | number | boolean>): void {
    try { this.options.onLifecycle?.({ kind, serverId, detail }); } catch { /* observers never break lifecycle */ }
  }
  private async refreshFromLive(serverId: string): Promise<void> {
    if (this.refreshing.has(serverId)) return;
    this.refreshing.add(serverId);
    try {
      const live = this.connections.get(serverId);
      const record = this.record(serverId);
      if (!live || !record) return;
      const snapshot = await live.client.discover();
      const state = this.state();
      const rec = state.servers.find((e) => e.config.id === serverId);
      if (!rec) return;
      this.applySnapshot(rec, snapshot, this.now());
      if (canTransitionMcpConnection(rec.state.status, 'connected')) rec.state.status = 'connected';
      rec.state.lastError = null;
      this.persist(state);
      this.emit(serverId);
    } catch (e) {
      this.log('warn', serverId, `capability refresh failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally { this.refreshing.delete(serverId); }
  }

  public clientFor(serverId: string): McpClient | null {
    return this.connections.get(serverId)?.client ?? null;
  }

  public requireClient(serverId: string): McpClient {
    const client = this.clientFor(serverId);
    if (!client) throw new McpConfigError(`MCP server ${serverId} is not connected`, 'serverId');
    return client;
  }

  // ─── Approval ─────────────────────────────────────────────────────────

  /**
   * Approve the exact capability snapshot the user was shown. Anything that
   * changes afterwards is immediately `changed` and unapproved again.
   */
  public approve(serverId: string, actor: string): McpApprovalRecord {
    const state = this.state();
    const record = state.servers.find((entry) => entry.config.id === serverId);
    if (!record) throw new McpConfigError(`MCP server ${serverId} was not found`, 'id');
    const snapshot = record.state.snapshot;
    if (!snapshot) throw new McpConfigError('connect the server before approving its capabilities', 'snapshot');
    const capabilities: Record<string, string> = {};
    for (const tool of snapshot.tools) capabilities[`tool:${tool.remoteName}`] = tool.fingerprint;
    for (const resource of snapshot.resources) capabilities[`resource:${resource.name}`] = resource.fingerprint;
    for (const prompt of snapshot.prompts) capabilities[`prompt:${prompt.name}`] = prompt.fingerprint;
    const approval: McpApprovalRecord = {
      serverId,
      snapshotFingerprint: digestOf(capabilities),
      approvedBy: actor,
      approvedAt: this.now(),
      capabilities,
    };
    state.approvals = [...state.approvals.filter((entry) => entry.serverId !== serverId), approval];
    record.state.changedCapabilities = [];
    this.persist(state);
    this.log('info', serverId, `capabilities approved by ${actor}`);
    this.emit(serverId);
    return approval;
  }

  public revokeApproval(serverId: string): void {
    const state = this.state();
    state.approvals = state.approvals.filter((entry) => entry.serverId !== serverId);
    this.persist(state);
    this.log('info', serverId, 'capability approval revoked');
    this.emit(serverId);
  }

  /** True when every exposed tool of a server is covered by the approval. */
  public isApproved(serverId: string): boolean {
    const state = this.state();
    const record = state.servers.find((entry) => entry.config.id === serverId);
    const approval = state.approvals.find((entry) => entry.serverId === serverId);
    if (!record?.state.snapshot || !approval) return false;
    return this.listCapabilities({ serverId }).every((capability) => capability.approved);
  }

  public async closeAll(): Promise<void> {
    for (const serverId of [...this.connections.keys()]) await this.disconnect(serverId, 'manager shutting down');
  }

  // ─── Internals ────────────────────────────────────────────────────────

  private state(): McpPersistedState {
    return this.options.store.load();
  }

  private persist(state: McpPersistedState): void {
    state.diagnostics = this.diagnostics.slice(-500);
    this.options.store.save(state);
  }

  private emit(serverId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(serverId);
      } catch {
        // A UI listener must not break lifecycle work.
      }
    }
  }

  private log(level: McpDiagnosticEntry['level'], serverId: string, message: string, detail?: Record<string, unknown>): void {
    const entry: McpDiagnosticEntry = { at: this.now(), level, serverId, message, detail };
    this.diagnostics.push(entry);
    const cap = this.options.maxDiagnostics ?? 500;
    if (this.diagnostics.length > cap) this.diagnostics.splice(0, this.diagnostics.length - cap);
    this.options.logger?.(entry);
    if (level === 'error') console.warn(`[MCP] ${serverId}: ${message}`);
  }

  /**
   * Compare a freshly discovered snapshot with the stored one and record
   * meaningful changes. A change is meaningful when a tool's name,
   * description, input/output schema or security hints move.
   */
  private applySnapshot(record: McpServerRecord, snapshot: McpCapabilitySnapshot, at: number): void {
    const previous = record.state.snapshot;
    const changes: McpServerRecord['state']['changedCapabilities'] = [];
    if (previous) {
      const before = new Map<string, string>();
      for (const tool of previous.tools) before.set(`tool:${tool.remoteName}`, tool.fingerprint);
      for (const resource of previous.resources) before.set(`resource:${resource.name}`, resource.fingerprint);
      for (const prompt of previous.prompts) before.set(`prompt:${prompt.name}`, prompt.fingerprint);
      const consider = (kind: 'tool' | 'resource' | 'prompt', name: string, fingerprint: string): void => {
        const key = `${kind}:${name}`;
        const prior = before.get(key);
        if (prior !== undefined && prior !== fingerprint) {
          changes.push({ kind, name, at, previous: prior, current: fingerprint });
        }
      };
      for (const tool of snapshot.tools) consider('tool', tool.remoteName, tool.fingerprint);
      for (const resource of snapshot.resources) consider('resource', resource.name, resource.fingerprint);
      for (const prompt of snapshot.prompts) consider('prompt', prompt.name, prompt.fingerprint);
      const previousTools = new Set(previous.tools.map((tool) => tool.remoteName));
      const nextTools = new Set(snapshot.tools.map((tool) => tool.remoteName));
      for (const removed of previousTools) {
        if (!nextTools.has(removed)) {
          changes.push({ kind: 'tool', name: removed, at, previous: 'present', current: 'removed' });
        }
      }
    }
    if (snapshot.tools.length > MAX_SNAPSHOT_TOOLS) {
      snapshot = { ...snapshot, tools: snapshot.tools.slice(0, MAX_SNAPSHOT_TOOLS) };
    }
    record.state.snapshot = snapshot;
    record.state.changedCapabilities = changes;
    // Discovery replaces the catalog surface: drop cached schemas for it.
    invalidateCapabilityCatalog({ kind: 'mcp-list-changed', serverId: record.config.id });
    // Any change invalidates the approval: the user approved the old surface.
    if (changes.length > 0) this.log('warn', record.config.id, `${changes.length} capability change(s) detected and left unapproved`);
  }

  private credentialFor(config: McpServerConfig): string | null {
    const ref = config.http?.credentialRef ?? null;
    if (!ref) return null;
    const value = this.options.credentials.get(ref);
    if (!value) throw new McpConfigError(`credential ${ref} is not available on this host`, 'credentialRef');
    return value;
  }

  private probeTransportFor(config: McpServerConfig): (() => McpTransport) | null {
    if (this.options.transportFactory || config.transport !== 'stdio' || !config.stdio) return null;
    if (typeof process === 'undefined' || !process.versions?.node) return null;
    const policy = this.options.stdioPolicy ?? { allowedRoots: [process.cwd()] };
    const plan = planStdioLaunch(config.stdio, policy, process.env, {
      resolveOnPath: (command) => resolveOnPath(command),
      resolvePath: (value) => value,
      isDirectory: (value) => isDirectory(value),
      contains: (root, child) => child === root || child.startsWith(root.endsWith('/') ? root : `${root}/`),
    });
    return () => new StdioTransport({ command: plan.command, args: plan.args, cwd: plan.cwd, env: plan.env, maxLifetimeMs: 15_000 });
  }

  private createTransport(config: McpServerConfig, credential: string | null, signal: AbortSignal): McpTransport {
    if (this.options.transportFactory) return this.options.transportFactory({ config, credential, signal });
    if (config.transport === 'stdio') {
      if (!config.stdio) throw new McpConfigError('stdio configuration is missing', 'stdio');
      if (typeof process === 'undefined' || !process.versions?.node) {
        throw new McpConfigError('stdio servers require the Node execution host', 'transport');
      }
      const policy = this.options.stdioPolicy ?? { allowedRoots: [process.cwd()] };
      const plan = planStdioLaunch(config.stdio, policy, process.env, {
        resolveOnPath: (command) => resolveOnPath(command),
        resolvePath: (value) => value,
        isDirectory: (value) => isDirectory(value),
        contains: (root, child) => child === root || child.startsWith(root.endsWith('/') ? root : `${root}/`),
      });
      return new StdioTransport({
        command: plan.command,
        args: plan.args,
        cwd: plan.cwd,
        env: plan.env,
        maxLifetimeMs: config.stdio.timeoutMs ? Math.max(config.stdio.timeoutMs * 4, 60_000) : 30 * 60_000,
      });
    }
    if (config.transport === 'http-sse-legacy') {
      throw new McpConfigError(
        'the legacy HTTP+SSE transport is not enabled on this host; use streamable-http',
        'transport',
      );
    }
    if (!config.http) throw new McpConfigError('HTTP configuration is missing', 'http');
    const policy: UrlPolicy = {
      allowPrivateNetwork: config.http.allowPrivateNetwork === true,
      allowedHosts: this.options.urlPolicy?.allowedHosts,
    };
    return new StreamableHttpTransport({
      url: config.http.url,
      policy,
      context: { credential, headers: config.http.headers, signal, timeoutMs: this.options.requestTimeoutMs },
    });
  }

  private buildConfig(input: {
    id: string;
    name: string;
    description: string;
    transport: McpTransportKind;
    url?: string;
    headers?: Record<string, string>;
    credentialRef?: string | null;
    allowPrivateNetwork?: boolean;
    command?: string;
    args?: string[];
    cwd?: string | null;
    envAllowlist?: string[];
    env?: Record<string, string>;
    publisher?: string;
    enabled: boolean;
    scope?: McpServerConfig["scope"];
    ownerUserId?: string | null;
    workspaceId?: string | null;
    trusted?: boolean;
    actor: string;
    at: number;
    configVersion: number;
  }): McpServerConfig {
    if (!input.name.trim()) throw new McpConfigError('server name is required', 'name');
    if (input.name.length > 120) throw new McpConfigError('server name is too long', 'name');
    const base: McpServerConfig = {
      id: input.id,
      name: input.name.trim(),
      description: input.description.trim().slice(0, 2_000),
      transport: input.transport,
      publisher: input.publisher ?? 'unknown',
      enabled: input.enabled,
      scope: input.scope ?? 'user',
      ownerUserId: input.ownerUserId ?? null,
      workspaceId: input.workspaceId ?? null,
      trusted: input.trusted ?? true,
      configVersion: input.configVersion,
      createdAt: input.at,
      updatedAt: input.at,
      createdBy: input.actor,
    };
    if (input.transport === 'stdio') {
      const command = (input.command ?? '').trim();
      if (!command) throw new McpConfigError('stdio servers require a command', 'command');
      const args = (input.args ?? []).map(String);
      if (args.length > 64) throw new McpConfigError('too many arguments', 'args');
      base.stdio = {
        command,
        args,
        cwd: input.cwd ?? null,
        envAllowlist: input.envAllowlist ?? undefined,
        env: input.env ?? undefined,
        timeoutMs: this.options.requestTimeoutMs ?? 30_000,
      };
      base.http = undefined;
      return base;
    }
    const rawUrl = (input.url ?? '').trim();
    if (!rawUrl) throw new McpConfigError('remote servers require an endpoint URL', 'url');
    const policy: UrlPolicy = {
      allowPrivateNetwork: input.allowPrivateNetwork === true,
      allowedHosts: this.options.urlPolicy?.allowedHosts,
    };
    const validated = validateEndpointUrl(rawUrl, policy);
    if (!validated.ok) throw new McpConfigError(validated.reason ?? 'invalid endpoint', 'url');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) throw new McpConfigError(`header name ${name} is invalid`, 'headers');
      if (/authorization|api[-_]?key|token|secret|cookie/i.test(name)) {
        throw new McpConfigError(
          `header ${name} looks like a credential; use a credential reference instead`,
          'headers',
        );
      }
      if (typeof value !== 'string' || value.length > 2_048) throw new McpConfigError(`header ${name} value is invalid`, 'headers');
      headers[name] = value;
    }
    base.http = {
      url: validated.url!.toString(),
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      credentialRef: input.credentialRef?.trim() || null,
      allowPrivateNetwork: input.allowPrivateNetwork === true,
    };
    base.stdio = undefined;
    return base;
  }

  private view(record: McpServerRecord): McpServerView {
    const snapshot = record.state.snapshot;
    return {
      id: record.config.id,
      name: record.config.name,
      description: record.config.description,
      transport: record.config.transport,
      endpoint:
        record.config.transport === 'stdio'
          ? `${record.config.stdio?.command ?? ''} ${(record.config.stdio?.args ?? []).join(' ')}`.trim()
          : record.config.http?.url ?? '',
      publisher: record.config.publisher ?? null,
      enabled: record.config.enabled,
      scope: record.config.scope ?? 'user',
      ownerUserId: record.config.ownerUserId ?? null,
      workspaceId: record.config.workspaceId ?? null,
      trusted: record.config.trusted ?? true,
      protocolEra: record.state.protocolEra ?? record.state.snapshot?.era ?? null,
      configVersion: record.config.configVersion,
      hasCredential: Boolean(
        record.config.http?.credentialRef && this.options.credentials.has(record.config.http.credentialRef),
      ),
      status: record.state.status,
      health: record.state.health,
      lastConnectedAt: record.state.lastConnectedAt,
      lastError: record.state.lastError,
      protocolVersion: snapshot?.protocolVersion ?? null,
      serverName: snapshot?.serverName ?? record.config.serverName ?? null,
      counts: {
        tools: snapshot?.tools.length ?? 0,
        resources: snapshot?.resources.length ?? 0,
        resourceTemplates: snapshot?.resourceTemplates.length ?? 0,
        prompts: snapshot?.prompts.length ?? 0,
      },
      changedCapabilities: record.state.changedCapabilities,
      approved: this.isApproved(record.config.id),
      createdAt: record.config.createdAt,
      updatedAt: record.config.updatedAt,
    };
  }

  /**
   * Call one approved tool for a sub-agent. Only the approved snapshot may be
   * called: a tool that appeared or changed after approval is refused here,
   * before the live client is touched. Credentials never leave the manager.
   */
  public async callApprovedTool(serverId: string, remoteToolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; summary: string; data?: unknown }> {
    const approved = this.approvedTools(serverId);
    const descriptor = approved.find((tool) => tool.remoteName === remoteToolName);
    if (!descriptor) return { ok: false, summary: `MCP tool "${remoteToolName}" on server "${serverId}" is not in the approved snapshot.` };
    const client = this.clientFor(serverId);
    if (!client) return { ok: false, summary: `MCP server "${serverId}" is not connected.` };
    const result = await client.callTool(remoteToolName, args, { signal });
    const outcome = normalizeMcpToolResult(result, { idempotent: descriptor.annotations.idempotentHint === true });
    return { ok: !outcome.isError, summary: outcome.text, data: { serverId, toolName: remoteToolName, untrusted: true } };
  }

  /** The tool set APX may expose: connected, enabled, approved and unchanged. */
  public approvedTools(serverId: string): McpToolDescriptor[] {
    const record = this.record(serverId);
    if (!record || record.state.status !== 'connected' || !record.config.enabled) return [];
    if (!this.isApproved(serverId)) return [];
    return record.state.snapshot?.tools ?? [];
  }
}

function emptyServerState(status: McpConnectionStatus): McpServerRecord['state'] {
  return {
    status,
    lastConnectedAt: null,
    lastAttemptAt: null,
    lastError: null,
    health: { status: 'unavailable', checkedAt: 0, latencyMs: 0, consecutiveFailures: 0, lastError: null },
    snapshot: null,
    changedCapabilities: [],
  };
}

function slugFor(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || `server-${Date.now().toString(36)}`;
}

export function describeError(error: unknown): string {
  if (error instanceof McpConfigError) return error.message;
  if (error instanceof McpProtocolError) return `protocol error ${error.code}: ${error.message}`;
  if (error instanceof McpTransportError) return `${error.kind} error${error.status ? ` (${error.status})` : ''}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}

function resolveOnPath(command: string): string | null {
  // Resolved again by spawn; this only proves the name exists so the operator
  // gets a configuration error instead of a dead child process.
  const pathValue = process.env.PATH ?? '';
  const separator = process.platform === 'win32' ? ';' : ':';
  const extensions = process.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : [''];
  for (const directory of pathValue.split(separator).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = `${directory}/${command}${extension}`;
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isDirectory(value: string): boolean {
  try {
    return fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
}

export type { McpHubStore, FileMcpStore };
