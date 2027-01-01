import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LspClient, type ClientHandlers } from './client';
import { buildChildEnv, executableOnPath, resolveExecutable, type LaunchSpec } from './launcher';
import { DocumentStore, contentHash } from './document-store';
import { detectRoot } from './root-detection';
import { matchServersForFile, rankForQuery, type ServerDefinition } from './registry';
import { configFingerprint, type ResolvedLspConfig } from './configuration';
import { fromFileUri, isPathInside, normalizedAbsolute, realpathInside, toFileUri } from './paths';
import { fromServerPosition, toServerPosition } from './positions';
import { normalizeDiagnostic } from './diagnostics-ext';
import { makeCollectionResult, dedupeDiagnostics, sortDiagnostics } from './diagnostics';
import {
  canTransitionLspClient,
  type CallHierarchyItemView,
  type CallHierarchyResult,
  type DiagnosticCollectionResult,
  type DocumentSymbolsResult,
  type HoverResultView,
  type LspClientState,
  type LspLocationResult,
  type LspPosition,
  type LspRange,
  type LspServerStatus,
  type SourcedDiagnostic,
  WorkspaceSymbolsResult,
} from './types';
import { LspError } from './types';

function setEntryState(entry: { state: LspClientState }, next: LspClientState): boolean {
  if (!canTransitionLspClient(entry.state, next)) return false;
  entry.state = next;
  return true;
}
import { SymbolKindValue } from './types';
import { BoundedCache, InFlightCoalescer, type CacheStats } from './cache';
import { validateWorkspaceEdit, validateWorkspaceEditJson, type WorkspaceEditValidation } from './workspace-edit';
import { HoverSchema, MarkupContentSchema, LocationOrLinkSchema, DocumentSymbolWireSchema, SymbolInformationWireSchema, CallHierarchyItemWireSchema, CallHierarchyIncomingWireSchema, CallHierarchyOutgoingWireSchema, DiagnosticReportWireSchema, parseArrayOf, type DocumentSymbolWire, type WireObject, type WireValue } from './wire';

export interface LspManagerOptions {
  config: ResolvedLspConfig;
  definitions: ServerDefinition[];
  onDiagnosticEvent?: (event: { level: 'info' | 'warn' | 'error'; message: string; serverId: string; projectId: string }) => void;
  onServerRequest?: (serverId: string, method: string, detail: string) => void;
  supportedRuntime?: boolean;
  now?: () => number;
}

export interface ProjectContext {
  projectId: string;
  ownerId: string;
  workspaceRoot: string;
  allowedRoots: readonly string[];
  sourceKind: 'server' | 'github' | 'sandbox' | 'memory';
  revision?: string | null;
}

export class ClientEntry {
  client: LspClient | null = null;
  state: LspServerStatus['state'] = 'stopped';
  starting: Promise<ClientEntry> | null = null;
  failures = 0;
  nextRetryAt = 0;
  lastError: string | null = null;
  docs = new DocumentStore(200);
  diagnosticsByUri = new Map<string, { items: SourcedDiagnostic[]; version: number | null; receivedAt: number }>();
  diagnosticWaiters = new Map<string, Array<{ generation: number; resolve: () => void }>>();
  diagnosticGeneration = new Map<string, number>();
  pullResultIds = new Map<string, string>();
  lastActivityAt = Date.now();
  idleTimer: ReturnType<typeof setTimeout> | null = null;
  progress = new Map<string, string>();

  constructor(
    public readonly key: string,
    public readonly projectId: string,
    public readonly ownerId: string,
    public readonly definition: ServerDefinition,
    public readonly root: string,
    public readonly fingerprint: string,
  ) {}

  touchDoc(uri: string): void {
    this.lastActivityAt = Date.now();
    void uri;
  }

  bumpGeneration(uri: string): number {
    const next = (this.diagnosticGeneration.get(uri) ?? 0) + 1;
    this.diagnosticGeneration.set(uri, next);
    return next;
  }

  generation(uri: string): number {
    return this.diagnosticGeneration.get(uri) ?? 0;
  }

  publish(uri: string, items: SourcedDiagnostic[], version: number | null): void {
    const effectiveVersion = version ?? this.docs.get(uri)?.version ?? null;
    this.diagnosticsByUri.set(uri, { items, version: effectiveVersion, receivedAt: Date.now() });
    const waiters = this.diagnosticWaiters.get(uri);
    if (waiters) {
      this.diagnosticWaiters.delete(uri);
      for (const waiter of waiters) waiter.resolve();
    }
  }

  waitForDiagnostics(uri: string, generation: number, timeoutMs: number): Promise<boolean> {
    if (this.generation(uri) > generation) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      const list = this.diagnosticWaiters.get(uri) ?? [];
      list.push({
        generation,
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
      });
      this.diagnosticWaiters.set(uri, list);
    });
  }
}

function stableKey(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex');
}

const symbolKindNames = new Map<number, string>(Object.entries(SymbolKindValue).map(([name, value]) => [value, name]));

export class LspManager {
  private readonly entries = new Map<string, ClientEntry>();
  private readonly cache: BoundedCache<unknown>;
  private readonly coalescer = new InFlightCoalescer();
  private shuttingDown = false;
  private readonly now: () => number;

  constructor(private readonly options: LspManagerOptions) {
    this.cache = new BoundedCache<unknown>(options.config.cacheMaxEntries, options.config.cacheTtlMs);
    this.now = options.now ?? Date.now;
  }

  get supported(): boolean {
    return this.options.supportedRuntime !== false && this.options.config.enabled;
  }

  private countsForUser(): number {
    const owners = new Set<string>();
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.client && entry.client.currentState === 'ready') {
        count += 1;
        owners.add(entry.ownerId);
      }
    }
    return count;
  }

  private userCount(ownerId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.ownerId === ownerId && entry.client && entry.client.currentState === 'ready') count += 1;
    }
    return count;
  }

  statusForProject(ctx: ProjectContext): LspServerStatus[] {
    const out: LspServerStatus[] = [];
    for (const entry of this.entries.values()) {
      if (entry.projectId !== ctx.projectId || entry.ownerId !== ctx.ownerId) continue;
      out.push(this.statusOf(entry));
    }
    return out.sort((a, b) => a.serverId.localeCompare(b.serverId));
  }

  availableServers(ctx: ProjectContext, filePath: string): Array<{ definition: ServerDefinition; executable: string | null; enabled: boolean }> {
    return this.options.definitions
      .filter((definition) => this.options.definitions.length >= 0 && matchServersForFile([definition], filePath).length > 0)
      .map((definition) => ({
        definition,
        executable: resolveExecutable(definition, ctx.workspaceRoot),
        enabled: true,
      }));
  }

  private statusOf(entry: ClientEntry): LspServerStatus {
    if (entry.client) {
      const status = entry.client.status(
        entry.definition.id,
        entry.definition.displayName,
        entry.root,
        entry.fingerprint,
        entry.docs.size,
      );
      return { ...status, state: entry.client.currentState === 'ready' ? 'ready' : entry.client.currentState, openDocuments: entry.docs.size };
    }
    return {
      serverId: entry.definition.id,
      displayName: entry.definition.displayName,
      state: entry.state,
      root: entry.root,
      pid: null,
      serverVersion: null,
      startedAt: null,
      lastError: entry.lastError,
      restartCount: entry.failures,
      openDocuments: entry.docs.size,
      configFingerprint: entry.fingerprint,
      capabilities: null,
      stderrTail: [],
      rssBytes: null,
    };
  }

  async ensureClient(ctx: ProjectContext, definition: ServerDefinition, fileAbsolutePath: string): Promise<ClientEntry> {
    if (!this.supported) throw new LspError('language servers are disabled or unsupported in this runtime', 'unavailable');
    if (this.shuttingDown) throw new LspError('language-server runtime is shutting down', 'unavailable');
    const root = detectRoot(definition, fileAbsolutePath, ctx.workspaceRoot).root;
    const fingerprint = configFingerprint(this.options.config, definition);
    const key = stableKey([ctx.ownerId, ctx.projectId, path.resolve(root), definition.id, fingerprint]);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = new ClientEntry(key, ctx.projectId, ctx.ownerId, definition, root, fingerprint);
      entry.docs = new DocumentStore(this.options.config.maxOpenDocuments);
      this.entries.set(key, entry);
    }
    if (entry.starting) return entry.starting;
    if (entry.client && entry.client.currentState === 'ready') return entry;
    if (entry.nextRetryAt > this.now()) {
      throw new LspError(`language server ${definition.id} is backing off until retry is allowed`, 'unavailable');
    }
    if (this.userCount(ctx.ownerId) >= this.options.config.maxProcessesPerUser) {
      throw new LspError('too many active language-server processes for this user', 'unavailable');
    }
    const totalReady = this.countsForUser();
    if (totalReady >= this.options.config.maxProcessesGlobal) {
      throw new LspError('too many active language-server processes on this host', 'unavailable');
    }
    const executable = resolveExecutable(definition, root);
    if (!executable) {
      setEntryState(entry, 'unavailable');
      entry.lastError = `executable not found for ${definition.id}: ${definition.command[0] ?? ''}`;
      throw new LspError(entry.lastError, 'unavailable');
    }
    if (definition.requiresCommand && !executableOnPath(definition.requiresCommand)) {
      setEntryState(entry, 'unavailable');
      entry.lastError = `${definition.id} requires ${definition.requiresCommand} on PATH`;
      throw new LspError(entry.lastError, 'unavailable');
    }
    const rootReal = await realpathInside(root, ctx.workspaceRoot);
    if (!rootReal) throw new LspError('workspace root is outside the authorized root', 'forbidden');
    // entry.root is fixed at construction; rootReal is the canonical form

    const handlers = this.makeHandlers(ctx, entry);
    const spec: LaunchSpec = {
      command: executable,
      args: definition.command.slice(1),
      cwd: rootReal,
      env: buildChildEnv(definition, process.env),
      definitionId: definition.id,
      cwdUri: () => toFileUri(rootReal),
    };
    const client = new LspClient(spec, handlers, {
      maxOutstandingRequests: this.options.config.maxOutstandingRequests,
      gracefulShutdownMs: this.options.config.gracefulShutdownMs,
    });
    entry.client = client;
    setEntryState(entry, 'starting');
    const startup: Promise<ClientEntry> = (async () => {
      try {
        const outcome = await client.start(toFileUri(rootReal), toFileUri(rootReal), definition.initializationOptions ?? null, definition.startupTimeoutMs ?? this.options.config.startupTimeoutMs);
        void outcome;
        setEntryState(entry, 'ready');
        entry.failures = 0;
        entry.nextRetryAt = 0;
        entry.lastError = null;
        this.scheduleIdle(entry);
        return entry;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        entry.lastError = message;
        entry.failures += 1;
        const backoff = Math.min(30_000, 1000 * 2 ** Math.min(entry.failures - 1, 5)) + Math.floor(Math.random() * 500);
        entry.nextRetryAt = this.now() + backoff;
        setEntryState(entry, entry.failures >= 5 ? 'failed' : 'backoff');
        entry.client = null;
        this.options.onDiagnosticEvent?.({ level: 'warn', message: `language server ${definition.id} failed to start: ${message}`, serverId: definition.id, projectId: ctx.projectId });
        throw error;
      } finally {
        entry.starting = null;
      }
    })();
    entry.starting = startup;
    return startup;
  }

  private scheduleIdle(entry: ClientEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      void this.maybeStopIdle(entry);
    }, this.options.config.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private async maybeStopIdle(entry: ClientEntry): Promise<void> {
    if (!entry.client) return;
    if (entry.client.outstandingRequests() > 0) {
      this.scheduleIdle(entry);
      return;
    }
    if (Date.now() - entry.client.lastActivity() < this.options.config.idleTtlMs) {
      this.scheduleIdle(entry);
      return;
    }
    await entry.client.shutdown();
    entry.client = null;
    setEntryState(entry, 'stopped');
    entry.diagnosticsByUri.clear();
  }

  private makeHandlers(ctx: ProjectContext, entry: ClientEntry): ClientHandlers {
    return {
      onPublishDiagnostics: (uri, diagnostics, version) => {
        const absolute = fromFileUri(uri);
        if (!absolute || !isPathInside(absolute, entry.root)) {
          this.options.onServerRequest?.(entry.definition.id, 'textDocument/publishDiagnostics', 'rejected outside-root uri');
          return;
        }
        const text = entry.docs.get(uri)?.text ?? safeReadText(absolute);
        const items: SourcedDiagnostic[] = [];
        for (const raw of diagnostics) {
          const normalized = normalizeDiagnostic(raw, entry.definition.id, null, uri, entry.root, text, entry.client?.currentEncoding ?? 'utf-16', version);
          if (normalized) items.push(normalized);
        }
        entry.publish(uri, items, version);
      },
      onLogMessage: (message, type) => {
        const level = type === 1 ? 'error' : type === 2 ? 'warn' : 'info';
        this.options.onDiagnosticEvent?.({ level, message: message.slice(0, 500), serverId: entry.definition.id, projectId: ctx.projectId });
      },
      onProgress: (token, valueJson) => {
        entry.progress.set(String(token), valueJson);
      },
      onConfiguration: (items) => items.map(() => null),
      onApplyEdit: (edit) => {
        const result = validateWorkspaceEdit(edit, entry.root);
        this.options.onServerRequest?.(entry.definition.id, 'workspace/applyEdit', result.ok ? 'staged' : result.errors.join('; '));
        return { applied: false };
      },
      onExecuteCommand: (command) => {
        this.options.onServerRequest?.(entry.definition.id, 'workspace/executeCommand', `denied ${command.slice(0, 120)}`);
        return { executed: false };
      },
      onCreateFiles: () => undefined,
      onRenameFiles: () => undefined,
      onDeleteFiles: () => undefined,
      onRegisterCapability: () => undefined,
      onUnregisterCapability: () => undefined,
      onRequestFailed: (method, message) => {
        this.options.onDiagnosticEvent?.({ level: 'warn', message: `${method}: ${message.slice(0, 300)}`, serverId: entry.definition.id, projectId: ctx.projectId });
      },
    };
  }

  private async resolveFile(ctx: ProjectContext, relPath: string): Promise<{ absolute: string; real: string; uri: string; text: string }> {
    if (ctx.sourceKind !== 'server') {
      throw new LspError(`language servers need a local workspace (source is ${ctx.sourceKind})`, 'unsupported');
    }
    const normalized = relPath.replace(/\\/g, '/').replace(/^\//, '');
    if (normalized.split('/').includes('..')) throw new LspError('path escapes the workspace', 'forbidden');
    const candidate = path.join(ctx.workspaceRoot, normalized);
    const real = await realpathInside(candidate, ctx.workspaceRoot);
    if (!real) throw new LspError('path escapes the workspace', 'forbidden');
    let text = '';
    try {
      text = fs.readFileSync(real, 'utf8');
    } catch {
      throw new LspError(`file not found: ${normalized}`, 'invalid');
    }
    return { absolute: real, real, uri: toFileUri(real), text };
  }

  private async syncDocument(entry: ClientEntry, ctx: ProjectContext, file: { absolute: string; real: string; uri: string; text: string }): Promise<number> {
    const client = entry.client;
    if (!client) throw new LspError('language server is not ready', 'unavailable');
    const existing = entry.docs.get(file.uri);
    if (!existing) {
      const doc = entry.docs.open(file.uri, file.absolute, file.text);
      await client.notify('textDocument/didOpen', {
        textDocument: { uri: file.uri, languageId: doc.languageId, version: doc.version, text: doc.text },
      });
      client.noteDocumentOpened(file.uri);
      entry.bumpGeneration(file.uri);
      return doc.version;
    }
    if (existing.hash === contentHash(file.text)) return existing.version;
    const previous = existing.text;
    const doc = entry.docs.update(file.uri, file.absolute, file.text);
    const caps = client.currentCapabilities;
    const syncKind = caps?.textDocumentSyncKind ?? 1;
    if (syncKind === 2) {
      const change = entry.docs.incrementalChange(previous, file.text, client.currentEncoding);
      if (change) {
        await client.notify('textDocument/didChange', {
          textDocument: { uri: file.uri, version: doc.version },
          contentChanges: [{ range: change.range, rangeLength: undefined, text: change.text }],
        });
      }
    } else {
      await client.notify('textDocument/didChange', {
        textDocument: { uri: file.uri, version: doc.version },
        contentChanges: [{ text: file.text }],
      });
    }
    entry.bumpGeneration(file.uri);
    void ctx;
    return doc.version;
  }

  async notifyWrite(ctx: ProjectContext, relPath: string): Promise<void> {
    if (!this.supported || ctx.sourceKind !== 'server') return;
    let file: { absolute: string; real: string; uri: string; text: string };
    try {
      file = await this.resolveFile(ctx, relPath);
    } catch {
      for (const entry of this.entries.values()) {
        if (entry.projectId !== ctx.projectId || entry.ownerId !== ctx.ownerId) continue;
        const uri = toFileUri(path.join(ctx.workspaceRoot, relPath));
        if (entry.docs.has(uri)) {
          await entry.client?.notify('textDocument/didClose', { textDocument: { uri } });
          entry.client?.noteDocumentClosed(uri);
          entry.docs.close(uri);
          entry.diagnosticsByUri.delete(uri);
        }
      }
      return;
    }
    for (const entry of this.entries.values()) {
      if (entry.projectId !== ctx.projectId || entry.ownerId !== ctx.ownerId) continue;
      if (!entry.client || entry.client.currentState !== 'ready') continue;
      if (matchServersForFile([entry.definition], file.absolute).length === 0) continue;
      try {
        await this.syncDocument(entry, ctx, file);
        await entry.client.notify('textDocument/didSave', { textDocument: { uri: file.uri } });
      } catch {
        continue;
      }
    }
  }

  async diagnostics(ctx: ProjectContext, relPath: string, options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<DiagnosticCollectionResult> {
    const startedAt = this.now();
    const attempted: string[] = [];
    const responded: string[] = [];
    const timedOut: string[] = [];
    const errors: Array<{ serverId: string; message: string }> = [];
    const collected: SourcedDiagnostic[] = [];
    let documentVersion: number | null = null;

    if (!this.supported) {
      return makeCollectionResult('unavailable', [], attempted, responded, timedOut, documentVersion, startedAt, this.now(), [{ serverId: 'runtime', message: 'language servers are disabled or unsupported in this runtime' }], false, 0);
    }
    if (ctx.sourceKind !== 'server') {
      return makeCollectionResult('unsupported', [], attempted, responded, timedOut, documentVersion, startedAt, this.now(), [{ serverId: 'workspace', message: `language servers need a local workspace (source is ${ctx.sourceKind})` }], false, 0);
    }

    let file: { absolute: string; real: string; uri: string; text: string };
    try {
      file = await this.resolveFile(ctx, relPath);
    } catch (error) {
      return makeCollectionResult('failed', [], attempted, responded, timedOut, documentVersion, startedAt, this.now(), [{ serverId: 'workspace', message: error instanceof Error ? error.message : String(error) }], false, 0);
    }

    const matched = matchServersForFile(this.options.definitions, file.absolute);
    if (matched.length === 0) {
      return makeCollectionResult('unsupported', [], attempted, responded, timedOut, documentVersion, startedAt, this.now(), [], false, 0);
    }

    const waitMs = Math.max(0, Math.min(options.waitMs ?? this.options.config.diagnosticsTimeoutMs, 30_000));
    const targets = matched.slice(0, 3);
    let anyComplete = false;
    let anyPartial = false;

    for (const definition of targets) {
      attempted.push(definition.id);
      let entry: ClientEntry;
      try {
        entry = await this.ensureClient(ctx, definition, file.absolute);
      } catch (error) {
        errors.push({ serverId: definition.id, message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300) });
        continue;
      }
      const client = entry.client;
      if (!client) {
        errors.push({ serverId: definition.id, message: 'language server did not become ready' });
        continue;
      }
      try {
        documentVersion = await this.syncDocument(entry, ctx, file);
        await client.notify('textDocument/didSave', { textDocument: { uri: file.uri } });
      } catch (error) {
        errors.push({ serverId: definition.id, message: `document sync failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}` });
        continue;
      }
      const caps = client.currentCapabilities;
      if (caps?.diagnosticProvider) {
        try {
          const previousId = entry.pullResultIds.get(file.uri);
          const params: WireObject = { textDocument: { uri: file.uri } };
          if (previousId) params.previousResultId = previousId;
          const raw = await client.requestWire('textDocument/diagnostic', params, options.signal);
          const report = DiagnosticReportWireSchema.parse(raw);
          const kind = report.kind;
          if (kind === 'unchanged') {
            const existing = entry.diagnosticsByUri.get(file.uri);
            responded.push(definition.id);
            anyComplete = true;
            if (existing) collected.push(...existing.items);
            continue;
          }
          const itemsRaw = report.items ?? [];
          if (report.resultId !== undefined) entry.pullResultIds.set(file.uri, report.resultId);
          const items: SourcedDiagnostic[] = [];
          for (const rawItem of itemsRaw) {
            const normalized = normalizeDiagnostic(rawItem, definition.id, client.status(definition.id, definition.displayName, entry.root, entry.fingerprint, entry.docs.size).serverVersion, file.uri, entry.root, file.text, client.currentEncoding, documentVersion);
            if (normalized) items.push(normalized);
          }
          entry.publish(file.uri, items, documentVersion);
          collected.push(...items);
          responded.push(definition.id);
          anyComplete = true;
          continue;
        } catch (error) {
          if (options.signal?.aborted) {
            return makeCollectionResult('failed', collected, attempted, responded, timedOut, documentVersion, startedAt, this.now(), errors, false, 0);
          }
          errors.push({ serverId: definition.id, message: `pull diagnostics failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}` });
        }
      }
      const generation = entry.generation(file.uri);
      const existing = entry.diagnosticsByUri.get(file.uri);
      if (existing && existing.version === documentVersion) {
        collected.push(...existing.items);
        responded.push(definition.id);
        anyComplete = true;
        continue;
      }
      if (waitMs === 0) {
        anyPartial = true;
        continue;
      }
      let got = await entry.waitForDiagnostics(file.uri, generation, waitMs);
      if (!got) {
        const late = entry.diagnosticsByUri.get(file.uri);
        if (late && late.version === documentVersion) got = true;
      }
      if (got) {
        const next = entry.diagnosticsByUri.get(file.uri);
        collected.push(...(next?.items ?? []));
        responded.push(definition.id);
        anyComplete = true;
      } else {
        timedOut.push(definition.id);
        anyPartial = true;
      }
    }

    const deduped = sortDiagnostics(dedupeDiagnostics(collected));
    const limit = this.options.config.maxDiagnostics;
    const truncated = deduped.length > limit;
    const items = truncated ? deduped.slice(0, limit) : deduped;
    const omitted = truncated ? deduped.length - limit : 0;

    let state: DiagnosticCollectionResult['state'];
    if (timedOut.length > 0 && responded.length === 0) state = 'timed_out';
    else if (timedOut.length > 0 || errors.length > 0) state = anyComplete ? 'partial' : 'failed';
    else if (anyPartial) state = 'partial';
    else if (anyComplete) state = 'complete';
    else state = 'pending';

    return makeCollectionResult(state, items, attempted, responded, timedOut, documentVersion, startedAt, this.now(), errors, truncated, omitted);
  }

  private async queryLocations(ctx: ProjectContext, relPath: string, position: LspPosition, method: string, capKey: keyof import('./types').ServerCapabilitiesView, options: { signal?: AbortSignal; includeDeclaration?: boolean } = {}): Promise<LspLocationResult> {
    const empty = (state: LspLocationResult['state']): LspLocationResult => ({ serverId: '', serverVersion: null, locations: [], truncated: false, omittedCount: 0, state });
    if (!this.supported) return { ...empty('unavailable'), serverId: 'runtime' };
    if (ctx.sourceKind !== 'server') return { ...empty('unsupported'), serverId: 'workspace' };
    const file = await this.resolveFile(ctx, relPath);
    const definition = rankForQuery(this.options.definitions, file.absolute, method);
    if (!definition) return { ...empty('unsupported'), serverId: 'none' };
    const entry = await this.ensureClient(ctx, definition, file.absolute).catch(() => null);
    if (!entry?.client) return { ...empty('unavailable'), serverId: definition.id };
    const client = entry.client;
    const caps = client.currentCapabilities;
    const supported = caps ? Boolean(caps[capKey]) : false;
    if (!supported) return { ...empty('unsupported'), serverId: definition.id };
    await this.syncDocument(entry, ctx, file);
    const docVersion = entry.docs.get(file.uri)?.version ?? 0;
    const cacheKey = `${entry.key}\u0000${method}\u0000${file.uri}\u0000${docVersion}\u0000${position.line}:${position.character}\u0000${options.includeDeclaration ?? ''}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== null) {
      // SAFETY: entries under this key are stored only by this method
      // below as complete LspLocationResult values.
      return cached as LspLocationResult;
    }
    const serverPos = toServerPosition(file.text, position, client.currentEncoding);
    const params: WireObject = {
      textDocument: { uri: file.uri },
      position: serverPos,
    };
    if (method === 'textDocument/references') params.context = { includeDeclaration: options.includeDeclaration ?? true };
    const raw = await client.requestWire(method, params, options.signal);
    const locations = normalizeLocations(raw, entry.root, client.currentEncoding, file.text);
    const limit = this.options.config.maxResults;
    const truncated = locations.length > limit;
    const limited = truncated ? locations.slice(0, limit) : locations;
    const result: LspLocationResult = {
      serverId: definition.id,
      serverVersion: client.status(definition.id, definition.displayName, entry.root, entry.fingerprint, entry.docs.size).serverVersion,
      locations: limited,
      truncated,
      omittedCount: truncated ? locations.length - limit : 0,
      state: truncated ? 'partial' : 'complete',
    };
    if (result.state === 'complete') this.cache.set(cacheKey, result);
    return result;
  }

  async hover(ctx: ProjectContext, relPath: string, position: LspPosition, signal?: AbortSignal): Promise<HoverResultView | null> {
    if (!this.supported || ctx.sourceKind !== 'server') return null;
    const file = await this.resolveFile(ctx, relPath);
    const definition = rankForQuery(this.options.definitions, file.absolute, 'textDocument/hover');
    if (!definition) return null;
    const entry = await this.ensureClient(ctx, definition, file.absolute).catch(() => null);
    if (!entry?.client) return null;
    const client = entry.client;
    if (!client.currentCapabilities?.hoverProvider) return null;
    await this.syncDocument(entry, ctx, file);
    const docVersion = entry.docs.get(file.uri)?.version ?? 0;
    const cacheKey = `${entry.key}\u0000textDocument/hover\u0000${file.uri}\u0000${docVersion}\u0000${position.line}:${position.character}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== null) {
      // SAFETY: entries under this key are stored only by this method
      // below as HoverResultView values.
      return cached as HoverResultView;
    }
    const raw = await client.requestWire('textDocument/hover', { textDocument: { uri: file.uri }, position: toServerPosition(file.text, position, client.currentEncoding) }, signal);
    const parsedHover = HoverSchema.safeParse(raw);
    if (!parsedHover.success) return null;
    const contents = parsedHover.data.contents;
    let text: string;
    if (Array.isArray(contents)) {
      // SAFETY: HoverSchema proved each item is a string or a markup
      // object; a failed markup parse therefore leaves the string case.
      text = contents.map((item) => (MarkupContentSchema.safeParse(item).success ? MarkupContentSchema.parse(item).value : (item as string))).join('\n');
    } else if (MarkupContentSchema.safeParse(contents).success) {
      text = MarkupContentSchema.parse(contents).value;
    } else {
      // SAFETY: HoverSchema already proved contents is a string, markup
      // object, or array of those; the markup parse above excluded the
      // object case and the array case is handled, leaving the string case.
      text = contents as string;
    }
    const max = 4000;
    const truncated = text.length > max;
    let range: LspRange | null = null;
    if (parsedHover.data.range) {
      range = {
        start: fromServerPosition(file.text, parsedHover.data.range.start, client.currentEncoding),
        end: fromServerPosition(file.text, parsedHover.data.range.end, client.currentEncoding),
      };
    }
    const result: HoverResultView = {
      serverId: definition.id,
      serverVersion: client.status(definition.id, definition.displayName, entry.root, entry.fingerprint, entry.docs.size).serverVersion,
      text: truncated ? text.slice(0, max) : text,
      range,
      truncated,
    };
    if (!truncated) this.cache.set(cacheKey, result);
    return result;
  }

  async definition(ctx: ProjectContext, relPath: string, position: LspPosition, signal?: AbortSignal): Promise<LspLocationResult> {
    return this.queryLocations(ctx, relPath, position, 'textDocument/definition', 'definitionProvider', { signal });
  }

  async references(ctx: ProjectContext, relPath: string, position: LspPosition, includeDeclaration: boolean, signal?: AbortSignal): Promise<LspLocationResult> {
    return this.queryLocations(ctx, relPath, position, 'textDocument/references', 'referencesProvider', { signal, includeDeclaration });
  }

  async implementation(ctx: ProjectContext, relPath: string, position: LspPosition, signal?: AbortSignal): Promise<LspLocationResult> {
    return this.queryLocations(ctx, relPath, position, 'textDocument/implementation', 'implementationProvider', { signal });
  }

  async typeDefinition(ctx: ProjectContext, relPath: string, position: LspPosition, signal?: AbortSignal): Promise<LspLocationResult> {
    return this.queryLocations(ctx, relPath, position, 'textDocument/typeDefinition', 'typeDefinitionProvider', { signal });
  }

  async documentSymbols(ctx: ProjectContext, relPath: string, signal?: AbortSignal): Promise<DocumentSymbolsResult> {
    const base: DocumentSymbolsResult = { serverId: '', serverVersion: null, symbols: [], truncated: false, omittedCount: 0, state: 'unsupported' };
    if (!this.supported) return { ...base, state: 'unavailable', serverId: 'runtime' };
    if (ctx.sourceKind !== 'server') return { ...base, state: 'unsupported', serverId: 'workspace' };
    const file = await this.resolveFile(ctx, relPath);
    const definition = rankForQuery(this.options.definitions, file.absolute, 'textDocument/documentSymbol');
    if (!definition) return { ...base, serverId: 'none' };
    const entry = await this.ensureClient(ctx, definition, file.absolute).catch(() => null);
    if (!entry?.client) return { ...base, state: 'unavailable', serverId: definition.id };
    const client = entry.client;
    if (!client.currentCapabilities?.documentSymbolProvider) return { ...base, serverId: definition.id };
    await this.syncDocument(entry, ctx, file);
    const docVersion = entry.docs.get(file.uri)?.version ?? 0;
    const cacheKey = `${entry.key}\u0000textDocument/documentSymbol\u0000${file.uri}\u0000${docVersion}`;
    const cachedDoc = this.cache.get(cacheKey);
    if (cachedDoc !== null) {
      // SAFETY: entries under this key are stored only by this method
      // below as DocumentSymbolsResult values.
      return cachedDoc as DocumentSymbolsResult;
    }
    const raw = await client.requestWire('textDocument/documentSymbol', { textDocument: { uri: file.uri } }, signal);
    const serverVersion = client.status(definition.id, definition.displayName, entry.root, entry.fingerprint, entry.docs.size).serverVersion;
    const hierarchical = parseArrayOf(DocumentSymbolWireSchema, raw);
    const flat = parseArrayOf(SymbolInformationWireSchema, raw);
    if (hierarchical.length === 0 && flat.length === 0) return { ...base, serverId: definition.id, serverVersion, state: 'complete' };
    const entries: DocumentSymbolsResult['symbols'] = [];
    const omitted = 0;
    for (const item of hierarchical) {
      const converted = convertDocumentSymbol(item, file.text, client.currentEncoding);
      entries.push(converted);
    }
    if (hierarchical.length === 0) {
      for (const item of flat) {
        entries.push(convertSymbolInformation(item, file.text, client.currentEncoding));
      }
    }
    const limit = this.options.config.maxResults;
    const truncated = entries.length > limit;
    const result: DocumentSymbolsResult = {
      serverId: definition.id,
      serverVersion,
      symbols: truncated ? entries.slice(0, limit) : entries,
      truncated,
      omittedCount: truncated ? entries.length - limit + omitted : omitted,
      state: truncated ? 'partial' : 'complete',
    };
    if (result.state === 'complete') this.cache.set(cacheKey, result);
    return result;
  }

  async workspaceSymbols(ctx: ProjectContext, query: string, options: { signal?: AbortSignal; limit?: number } = {}): Promise<WorkspaceSymbolsResult> {
    const base: WorkspaceSymbolsResult = { serverId: '', serverVersion: null, symbols: [], truncated: false, omittedCount: 0, state: 'unsupported' };
    if (!this.supported) return { ...base, state: 'unavailable', serverId: 'runtime' };
    if (ctx.sourceKind !== 'server') return { ...base, state: 'unsupported', serverId: 'workspace' };
    if (!query.trim()) return { ...base, state: 'complete', serverId: 'none' };
    const running = [...this.entries.values()].filter((entry) => entry.projectId === ctx.projectId && entry.ownerId === ctx.ownerId && entry.client?.currentState === 'ready' && entry.client.currentCapabilities?.workspaceSymbolProvider);
    if (running.length === 0) {
      const candidates = this.options.definitions.filter((definition) => definition.id === 'typescript' || definition.id === 'pyright' || definition.id === 'rust' || definition.id === 'gopls');
      for (const definition of candidates.slice(0, 1)) {
        try {
          const sentinel = path.join(ctx.workspaceRoot, 'package.json');
          await this.ensureClient(ctx, definition, sentinel).catch(() => null);
        } catch {
          continue;
        }
        break;
      }
    }
    const ready = [...this.entries.values()].filter((entry) => entry.projectId === ctx.projectId && entry.ownerId === ctx.ownerId && entry.client?.currentState === 'ready' && entry.client.currentCapabilities?.workspaceSymbolProvider);
    if (ready.length === 0) return { ...base, state: 'unavailable', serverId: 'none' };
    const entry = ready[0];
    if (!entry?.client) return { ...base, state: 'unavailable', serverId: 'none' };
    const client = entry.client;
    const raw = await client.requestWire('workspace/symbol', { query: query.slice(0, 200) }, options.signal);
    const limit = Math.min(options.limit ?? this.options.config.maxResults, this.options.config.maxResults);
    const symbols = parseArrayOf(SymbolInformationWireSchema, raw);
    const out: WorkspaceSymbolsResult['symbols'] = [];
    for (const item of symbols) {
      out.push(convertWorkspaceSymbol(item, entry.root));
    }
    out.sort((a, b) => {
      const rank = (name: string) => (name.toLowerCase() === query.toLowerCase() ? 0 : name.toLowerCase().startsWith(query.toLowerCase()) ? 1 : 2);
      return rank(a.name) - rank(b.name) || a.name.localeCompare(b.name);
    });
    const truncated = out.length > limit;
    return {
      serverId: entry.definition.id,
      serverVersion: client.status(entry.definition.id, entry.definition.displayName, entry.root, entry.fingerprint, entry.docs.size).serverVersion,
      symbols: truncated ? out.slice(0, limit) : out,
      truncated,
      omittedCount: truncated ? out.length - limit : 0,
      state: truncated ? 'partial' : 'complete',
    };
  }

  async prepareCallHierarchy(ctx: ProjectContext, relPath: string, position: LspPosition, signal?: AbortSignal): Promise<CallHierarchyResult> {
    const base: CallHierarchyResult = { state: 'unsupported', serverId: null, serverVersion: null, items: [] };
    if (!this.supported) return { ...base, state: 'unavailable' };
    if (ctx.sourceKind !== 'server') return base;
    const file = await this.resolveFile(ctx, relPath);
    const definition = rankForQuery(this.options.definitions, file.absolute, 'textDocument/prepareCallHierarchy');
    if (!definition) return base;
    const entry = await this.ensureClient(ctx, definition, file.absolute).catch(() => null);
    if (!entry?.client) return { ...base, state: 'unavailable', serverId: definition.id };
    const client = entry.client;
    if (!client.currentCapabilities?.callHierarchyProvider) return { ...base, serverId: definition.id };
    await this.syncDocument(entry, ctx, file);
    const raw = await client.requestWire('textDocument/prepareCallHierarchy', { textDocument: { uri: file.uri }, position: toServerPosition(file.text, position, client.currentEncoding) }, signal);
    const single = CallHierarchyItemWireSchema.safeParse(raw);
    const items = single.success ? [single.data] : parseArrayOf(CallHierarchyItemWireSchema, raw);
    const out: CallHierarchyItemView[] = [];
    for (const item of items) {
      out.push(convertCallItem(item, entry.root, file.text, client.currentEncoding));
    }
    return {
      state: 'complete',
      serverId: definition.id,
      serverVersion: client.status(definition.id, definition.displayName, entry.root, entry.fingerprint, entry.docs.size).serverVersion,
      items: out,
    };
  }

  async callHierarchy(ctx: ProjectContext, relPath: string, position: LspPosition, direction: 'incoming' | 'outgoing', signal?: AbortSignal): Promise<CallHierarchyResult> {
    const prepared = await this.prepareCallHierarchy(ctx, relPath, position, signal);
    if (prepared.state !== 'complete' || prepared.items.length === 0 || !prepared.serverId) return prepared;
    const entry = [...this.entries.values()].find((candidate) => candidate.definition.id === prepared.serverId && candidate.projectId === ctx.projectId && candidate.ownerId === ctx.ownerId && candidate.client?.currentState === 'ready');
    if (!entry?.client) return { ...prepared, state: 'unavailable' };
    const client = entry.client;
    const first = prepared.items[0];
    if (!first) return { ...prepared, state: 'unavailable' };
    const method = direction === 'incoming' ? 'callHierarchy/incomingCalls' : 'callHierarchy/outgoingCalls';
    const raw = await client.requestWire(method, { item: first.item }, signal);
    const out: CallHierarchyItemView[] = [];
    if (direction === 'incoming') {
      for (const call of parseArrayOf(CallHierarchyIncomingWireSchema, raw)) {
        const converted = convertCallItem(call.from, entry.root, '', client.currentEncoding);
        const ranges = call.fromRanges.map((r) => convertRange(r, '', client.currentEncoding));
        out.push({ item: converted.item, ranges: ranges.length ? ranges : converted.ranges });
      }
    } else {
      for (const call of parseArrayOf(CallHierarchyOutgoingWireSchema, raw)) {
        const converted = convertCallItem(call.to, entry.root, '', client.currentEncoding);
        const ranges = call.fromRanges.map((r) => convertRange(r, '', client.currentEncoding));
        out.push({ item: converted.item, ranges: ranges.length ? ranges : converted.ranges });
      }
    }
    return { state: 'complete', serverId: prepared.serverId, serverVersion: prepared.serverVersion, items: out };
  }

  async restart(ctx: ProjectContext, serverId: string): Promise<LspServerStatus | null> {
    for (const entry of this.entries.values()) {
      if (entry.projectId !== ctx.projectId || entry.ownerId !== ctx.ownerId || entry.definition.id !== serverId) continue;
      entry.failures = 0;
      entry.nextRetryAt = 0;
      const client = entry.client;
      entry.client = null;
      setEntryState(entry, 'stopped');
      entry.diagnosticsByUri.clear();
      entry.pullResultIds.clear();
      if (client) await client.shutdown();
      this.cache.invalidate(entry.key);
      return this.statusOf(entry);
    }
    return null;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const entries = [...this.entries.values()];
    await Promise.all(entries.map(async (entry) => {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      if (entry.client) {
        try {
          await entry.client.shutdown();
        } catch {
          return;
        }
      }
      entry.client = null;
      setEntryState(entry, 'stopped');
    }));
  }

  cacheStats(): CacheStats {
    return this.cache.stats();
  }

  async stagedWorkspaceEdit(ctx: ProjectContext, rawEdit: WireValue): Promise<WorkspaceEditValidation> {
    if (ctx.sourceKind !== 'server') return { ok: false, operations: [], errors: ['language servers need a local workspace'] };
    return validateWorkspaceEditJson(rawEdit, ctx.workspaceRoot);
  }
}

function safeReadText(absolute: string): string {
  try {
    return fs.readFileSync(absolute, 'utf8');
  } catch {
    return '';
  }
}

function convertRange(rawRange: { start: { line: number; character: number }; end: { line: number; character: number } }, text: string, encoding: import('./positions').PositionEncoding): LspRange {
  return {
    start: fromServerPosition(text, rawRange.start, encoding),
    end: fromServerPosition(text, rawRange.end, encoding),
  };
}

function normalizeLocations(raw: WireValue, root: string, encoding: import('./positions').PositionEncoding, text: string): LspLocationResult['locations'] {
  const single = LocationOrLinkSchema.safeParse(raw);
  const items = single.success ? [single.data] : parseArrayOf(LocationOrLinkSchema, raw);
  const out: LspLocationResult['locations'] = [];
  for (const item of items) {
    const uri = 'uri' in item ? item.uri : item.targetUri;
    const wireRange = 'range' in item ? item.range : item.targetSelectionRange ?? item.targetRange;
    const absolute = fromFileUri(uri) ?? uri;
    const rel = isPathInside(absolute, root) ? absolute.slice(root.length + 1).split(path.sep).join('/') : absolute;
    out.push({ path: rel, uri, range: convertRange(wireRange, text, encoding) });
  }
  return out;
}

function convertDocumentSymbol(symbol: DocumentSymbolWire, text: string, encoding: import('./positions').PositionEncoding): DocumentSymbolsResult['symbols'][number] {
  const range = convertRange(symbol.range, text, encoding);
  const selectionRange = convertRange(symbol.selectionRange, text, encoding);
  const children: DocumentSymbolsResult['symbols'] = (symbol.children ?? []).map((child) => convertDocumentSymbol(child, text, encoding));
  return { name: symbol.name, kind: symbol.kind, kindName: symbolKindNames.get(symbol.kind) ?? 'unknown', range, selectionRange, children };
}

function convertSymbolInformation(symbol: z.infer<typeof SymbolInformationWireSchema>, text: string, encoding: import('./positions').PositionEncoding): DocumentSymbolsResult['symbols'][number] {
  const range = convertRange(symbol.location.range, text, encoding);
  return { name: symbol.name, kind: symbol.kind, kindName: symbolKindNames.get(symbol.kind) ?? 'unknown', range, selectionRange: range, children: [] };
}

function convertWorkspaceSymbol(symbol: z.infer<typeof SymbolInformationWireSchema>, root: string): WorkspaceSymbolsResult['symbols'][number] {
  const uri = symbol.location.uri;
  const absolute = fromFileUri(uri) ?? uri;
  const pathValue = isPathInside(absolute, root) ? absolute.slice(root.length + 1).split(path.sep).join('/') : absolute;
  return { name: symbol.name, kind: symbol.kind, kindName: symbolKindNames.get(symbol.kind) ?? 'unknown', path: pathValue, uri, range: convertRange(symbol.location.range, '', 'utf-16') };
}

function convertCallItem(item: z.infer<typeof CallHierarchyItemWireSchema>, root: string, text: string, encoding: import('./positions').PositionEncoding): CallHierarchyItemView {
  const absolute = fromFileUri(item.uri) ?? item.uri;
  const rel = isPathInside(absolute, root) ? absolute.slice(root.length + 1).split(path.sep).join('/') : absolute;
  const range = convertRange(item.range, text, encoding);
  const selectionRange = convertRange(item.selectionRange, text, encoding);
  return {
    item: { name: item.name, kind: item.kind, uri: item.uri, path: rel, range, selectionRange },
    ranges: [selectionRange],
  };
}

export { normalizedAbsolute };
