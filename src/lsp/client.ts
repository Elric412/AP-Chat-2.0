import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { CancellationTokenSource, createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { spawnServer, terminateProcessTree, type LaunchSpec } from './launcher';
import { canTransitionLspClient, type LspClientState, type ServerCapabilitiesView, type LspServerStatus, type DocumentSyncKind } from './types';
import { negotiateEncoding, type PositionEncoding } from './positions';
import { PublishDiagnosticsWireSchema, LogMessageWireSchema, ProgressWireSchema, ConfigurationRequestWireSchema, ApplyEditRequestWireSchema, ExecuteCommandRequestWireSchema, FileOperationWireSchema, InitializeResultWireSchema, RegistrationWireSchema, UnregistrationWireSchema, WireValueSchema, type DiagnosticWire, type FileOperationWire, type WireObject, type WireValue } from './wire';
import { z } from 'zod';

export interface ConfigurationItemRequest {
  scopeUri?: string;
  section?: string;
}

export interface RegistrationRequest {
  registrations: Array<{ id: string; method: string; registerOptions?: Record<string, WireValue> }>;
}

export interface UnregistrationRequest {
  unregisterations: Array<{ id: string; method: string }>;
}

export interface ClientHandlers {
  onPublishDiagnostics(uri: string, diagnostics: readonly DiagnosticWire[], version: number | null): void;
  onLogMessage(message: string, type: number): void;
  onProgress(token: string | number, valueJson: string): void;
  onConfiguration(items: readonly ConfigurationItemRequest[]): WireValue[];
  onApplyEdit(edit: WireValue): { applied: boolean };
  onExecuteCommand(command: string, args: readonly WireValue[]): { executed: boolean };
  onCreateFiles(files: FileOperationWire['files']): void;
  onRenameFiles(files: FileOperationWire['files']): void;
  onDeleteFiles(files: FileOperationWire['files']): void;
  onRegisterCapability(params: RegistrationRequest): void;
  onUnregisterCapability(params: UnregistrationRequest): void;
  onRequestFailed(method: string, message: string): void;
}

export interface InitializeOutcome {
  capabilities: ServerCapabilitiesView;
  encoding: PositionEncoding;
  serverName: string | null;
  serverVersion: string | null;
}

type WireObjectCapRecord = Record<string, WireValue>;

function boolCap(caps: WireObjectCapRecord, key: string): boolean {
  const value = caps[key];
  if (value === true) return true;
  const parsed = z.record(z.string(), WireValueSchema).safeParse(value);
  return parsed.success;
}

const CapabilitiesRecordSchema = z.record(z.string(), WireValueSchema);

export interface ParsedCapabilities {
  view: ServerCapabilitiesView;
  encoding: PositionEncoding;
}

export function parseCapabilities(raw: z.infer<typeof InitializeResultWireSchema>, offeredEncodings: readonly string[]): ParsedCapabilities {
  const caps = raw.capabilities;
  const syncValue = caps.textDocumentSync;
  let syncKind: DocumentSyncKind = 0;
  const syncNumber = z.union([z.literal(0), z.literal(1), z.literal(2)]).safeParse(syncValue);
  if (syncNumber.success) syncKind = syncNumber.data;
  const syncObject = z.object({ change: z.union([z.literal(1), z.literal(2)]) }).safeParse(syncValue);
  if (syncObject.success) syncKind = syncObject.data.change;
  const encodingsRaw = caps.positionEncoding;
  const encodingsParsed = z.array(z.string()).safeParse(encodingsRaw);
  const serverEncodings = encodingsParsed.success ? encodingsParsed.data : undefined;
  const diag = CapabilitiesRecordSchema.safeParse(caps.diagnostic);
  const encoding = negotiateEncoding(offeredEncodings, serverEncodings);
  const view: ServerCapabilitiesView = {
    hoverProvider: boolCap(caps, 'hoverProvider'),
    definitionProvider: boolCap(caps, 'definitionProvider'),
    declarationProvider: boolCap(caps, 'declarationProvider'),
    referencesProvider: boolCap(caps, 'referencesProvider'),
    implementationProvider: boolCap(caps, 'implementationProvider'),
    typeDefinitionProvider: boolCap(caps, 'typeDefinitionProvider'),
    documentSymbolProvider: boolCap(caps, 'documentSymbolProvider'),
    workspaceSymbolProvider: boolCap(caps, 'workspaceSymbolProvider'),
    callHierarchyProvider: boolCap(caps, 'callHierarchyProvider'),
    typeHierarchyProvider: boolCap(caps, 'typeHierarchyProvider'),
    diagnosticProvider: diag.success,
    textDocumentSyncKind: syncKind,
    positionEncodings: serverEncodings ?? [],
    renameProvider: boolCap(caps, 'renameProvider'),
    codeActionProvider: boolCap(caps, 'codeActionProvider'),
    formattingProvider: boolCap(caps, 'documentFormattingProvider'),
    semanticTokensProvider: boolCap(caps, 'semanticTokensProvider'),
    inlayHintProvider: boolCap(caps, 'inlayHintProvider'),
    signatureHelpProvider: boolCap(caps, 'signatureHelpProvider'),
    foldingRangeProvider: boolCap(caps, 'foldingRangeProvider'),
    selectionRangeProvider: boolCap(caps, 'selectionRangeProvider'),
  };
  return { view, encoding };
}

export class LspClient {
  private child: ChildProcess | null = null;
  private connection: MessageConnection | null = null;
  private disposables: Array<{ dispose(): void }> = [];
  private state: LspClientState = 'stopped';
  private capabilities: ServerCapabilitiesView | null = null;
  private encoding: PositionEncoding = 'utf-16';
  private serverName: string | null = null;
  private serverVersion: string | null = null;
  private startedAt: number | null = null;
  private lastError: string | null = null;
  private restartCount = 0;
  private readonly stderrLines: string[] = [];
  private outstanding = 0;
  private readonly openDocumentsSet = new Set<string>();
  private activityAt = Date.now();
  private exitResolve: (() => void) | null = null;
  private exited = false;

  constructor(
    private readonly spec: LaunchSpec,
    private readonly handlers: ClientHandlers,
    private readonly options: { maxOutstandingRequests: number; gracefulShutdownMs: number },
  ) {}

  get currentState(): LspClientState {
    return this.state;
  }

  get currentEncoding(): PositionEncoding {
    return this.encoding;
  }

  get currentCapabilities(): ServerCapabilitiesView | null {
    return this.capabilities;
  }

  get openDocumentCount(): number {
    return this.openDocumentsSet.size;
  }

  noteDocumentOpened(uri: string): void {
    this.openDocumentsSet.add(uri);
  }

  noteDocumentClosed(uri: string): void {
    this.openDocumentsSet.delete(uri);
  }

  touch(): void {
    this.activityAt = Date.now();
  }

  lastActivity(): number {
    return this.activityAt;
  }

  outstandingRequests(): number {
    return this.outstanding;
  }

  stderrTail(): string[] {
    return [...this.stderrLines];
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  rssBytes(): number | null {
    const pid = this.child?.pid;
    if (pid === undefined) return null;
    try {
      const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8');
      const pages = Number(statm.trim().split(/\s+/)[1] ?? NaN);
      if (Number.isFinite(pages)) return pages * 4096;
    } catch {
      return null;
    }
    return null;
  }

  status(serverId: string, displayName: string, root: string, configFingerprint: string, openDocuments: number): LspServerStatus {
    return {
      serverId,
      displayName,
      state: this.state,
      root,
      pid: this.pid(),
      serverVersion: this.serverVersion,
      startedAt: this.startedAt,
      lastError: this.lastError,
      restartCount: this.restartCount,
      openDocuments,
      configFingerprint,
      capabilities: this.capabilities,
      stderrTail: [...this.stderrLines].slice(-20),
      rssBytes: this.rssBytes(),
    };
  }

  async start(workspaceUri: string, rootUri: string, initializationOptions: WireObject | WireValue[] | null, timeoutMs: number): Promise<InitializeOutcome> {
    this.setState('starting');
    this.exited = false;
    const child = spawnServer(this.spec);
    this.child = child;
    this.startedAt = Date.now();
    const exitPromise = new Promise<void>((resolve) => {
      this.exitResolve = resolve;
    });
    child.on('exit', (code, signal) => {
      this.exited = true;
      this.lastError = `process exited code=${code ?? 'null'} signal=${signal ?? 'null'}`;
      if (this.state !== 'stopped' && this.state !== 'stopping') this.setState('crashed');
      this.exitResolve?.();
    });
    child.on('error', (error) => {
      this.lastError = error.message;
      if (this.state !== 'stopped' && this.state !== 'stopping') this.setState('crashed');
    });
    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
                  for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) {
            this.stderrLines.push(trimmed.slice(0, 500));
            while (this.stderrLines.length > 50) this.stderrLines.shift();
          }
        }
      });
    }
    // SAFETY: spawnServer guarantees piped stdio streams on the child.
    const reader = new StreamMessageReader(child.stdout as NodeJS.ReadableStream);
    // SAFETY: spawnServer guarantees piped stdio streams on the child.
    const writer = new StreamMessageWriter(child.stdin as NodeJS.WritableStream);
    const logger = {
      error: (message: string) => {
        this.lastError = message.slice(0, 500);
        this.handlers.onRequestFailed('transport', message.slice(0, 500));
      },
      warn: (message: string) => {
        this.handlers.onLogMessage(message.slice(0, 500), 2);
      },
      info: (message: string) => {
        this.handlers.onLogMessage(message.slice(0, 500), 3);
      },
      log: (message: string) => {
        this.handlers.onLogMessage(message.slice(0, 500), 4);
      },
    };
    const connection = createMessageConnection(reader, writer, logger);
    this.connection = connection;
    this.wireHandlers(connection);
    connection.listen();
    this.setState('initializing');
    const initParams = {
      processId: child.pid ?? null,
      rootUri,
      rootPath: rootUri.replace(/^file:\/\//, ''),
      workspaceFolders: [{ uri: workspaceUri, name: 'workspace' }],
      capabilities: {
        workspace: {
          applyEdit: true,
          workspaceEdit: { documentChanges: true, resourceOperations: ['create', 'rename', 'delete'], failureHandling: 'abort' },
          configuration: true,
          workspaceFolders: true,
          didChangeConfiguration: { dynamicRegistration: true },
          didChangeWatchedFiles: { dynamicRegistration: true },
          fileOperations: { dynamicRegistration: true, didCreate: true, didRename: true, didDelete: true },
          diagnostics: { refreshSupport: true },
          codeLens: { refreshSupport: false },
          inlayHint: { refreshSupport: false },
          inlineValue: { refreshSupport: false },
        },
        textDocument: {
          publishDiagnostics: { relatedInformation: true, versionSupport: true, tagSupport: { valueSet: [1, 2] } },
          synchronization: { willSave: false, willSaveWaitUntil: false, didSave: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: true },
          declaration: { linkSupport: true },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          formatting: true,
          rangeFormatting: true,
          semanticTokens: { dynamicRegistration: true, requests: { range: true, full: true, delta: true }, tokenTypes: [], tokenModifiers: [], formats: ['relative'] },
          inlayHint: {},
          signatureHelp: { signatureInformation: { activeParameterSupport: true, documentationFormat: ['markdown', 'plaintext'] } },
          codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix', 'source.organizeImports'] } } },
          foldingRange: {},
          selectionRange: true,
          rename: { prepareSupport: true },
          callHierarchy: {},
          typeHierarchy: {},
          diagnostic: { relatedInformation: true, tagSupport: { valueSet: [1, 2] }, versionSupport: true },
          inlineCompletion: {},
        },
        window: { workDoneProgress: true, message: true },
        general: { positionEncodings: ['utf-8', 'utf-16', 'utf-32'] },
      },
      initializationOptions: initializationOptions ?? null,
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const raw = await Promise.race([
        this.requestWire('initialize', initParams, undefined),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`initialize timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
        exitPromise.then(() => {
          throw new Error(`language server exited during initialize: ${this.lastError ?? 'unknown'}`);
        }),
      ]);
      if (timer) clearTimeout(timer);
      this.openDocumentsSet.clear();
      const initResult = InitializeResultWireSchema.parse(raw);
      const parsed = parseCapabilities(initResult, ['utf-8', 'utf-16', 'utf-32']);
      this.capabilities = parsed.view;
      this.encoding = parsed.encoding;
      this.serverName = initResult.serverInfo?.name ?? null;
      this.serverVersion = initResult.serverInfo?.version ?? null;
      await this.notify('initialized', {});
      this.setState('ready');
      this.touch();
      return { capabilities: parsed.view, encoding: parsed.encoding, serverName: this.serverName, serverVersion: this.serverVersion };
    } catch (error) {
      if (timer) clearTimeout(timer);
      this.lastError = error instanceof Error ? error.message : String(error);
      this.setState('failed');
      await this.killNow();
      throw error;
    }
  }

  private wireHandlers(connection: MessageConnection): void {
    const push = (d: { dispose(): void }) => this.disposables.push(d);
    push(
      connection.onNotification('textDocument/publishDiagnostics', (params: WireValue) => {
        const parsed = PublishDiagnosticsWireSchema.safeParse(params);
        if (!parsed.success) {
          return;
        }
        this.handlers.onPublishDiagnostics(parsed.data.uri, parsed.data.diagnostics, parsed.data.version ?? null);
      }),
    );
    push(
      connection.onNotification('window/logMessage', (params: WireValue) => {
        const parsed = LogMessageWireSchema.safeParse(params);
        if (!parsed.success) return;
        this.handlers.onLogMessage(parsed.data.message.slice(0, 1000), parsed.data.type);
      }),
    );
    push(connection.onNotification('$/progress', (params: WireValue) => {
      const parsed = ProgressWireSchema.safeParse(params);
      if (!parsed.success) return;
      this.handlers.onProgress(parsed.data.token, JSON.stringify(parsed.data.value ?? {}).slice(0, 2000));
    }));
    push(
      connection.onRequest('workspace/configuration', (params: WireValue) => {
        const parsed = ConfigurationRequestWireSchema.safeParse(params);
        return this.handlers.onConfiguration(parsed.success ? parsed.data.items : []);
      }),
    );
    push(
      connection.onRequest('workspace/workspaceFolders', () => {
        return [{ uri: this.spec.cwdUri(), name: 'workspace' }];
      }),
    );
    push(
      connection.onRequest('workspace/applyEdit', (params: WireValue) => {
        const parsed = ApplyEditRequestWireSchema.safeParse(params);
        return this.handlers.onApplyEdit(parsed.success ? parsed.data.edit : null);
      }),
    );
    push(
      connection.onRequest('workspace/executeCommand', (params: WireValue) => {
        const parsed = ExecuteCommandRequestWireSchema.safeParse(params);
        if (!parsed.success) return this.handlers.onExecuteCommand('', []);
        return this.handlers.onExecuteCommand(parsed.data.command, parsed.data.arguments ?? []);
      }),
    );
    push(
      connection.onNotification('workspace/fileOperations/didCreate', (params: WireValue) => {
        const parsed = FileOperationWireSchema.safeParse(params);
        this.handlers.onCreateFiles(parsed.success ? parsed.data.files : []);
      }),
    );
    push(
      connection.onNotification('workspace/fileOperations/didRename', (params: WireValue) => {
        const parsed = FileOperationWireSchema.safeParse(params);
        this.handlers.onRenameFiles(parsed.success ? parsed.data.files : []);
      }),
    );
    push(
      connection.onNotification('workspace/fileOperations/didDelete', (params: WireValue) => {
        const parsed = FileOperationWireSchema.safeParse(params);
        this.handlers.onDeleteFiles(parsed.success ? parsed.data.files : []);
      }),
    );
    push(
      connection.onRequest('client/registerCapability', (params: WireValue) => {
        const parsed = RegistrationWireSchema.safeParse(params);
        this.handlers.onRegisterCapability({ registrations: parsed.success ? parsed.data.registrations ?? [] : [] });
        return null;
      }),
    );
    push(
      connection.onRequest('client/unregisterCapability', (params: WireValue) => {
        const parsed = UnregistrationWireSchema.safeParse(params);
        this.handlers.onUnregisterCapability({ unregisterations: parsed.success ? parsed.data.unregisterations ?? [] : [] });
        return null;
      }),
    );
    push(
      connection.onRequest('workspace/diagnostic/refresh', () => null),
    );
    push(
      connection.onRequest('window/workDoneProgress/create', () => null),
    );
    push(
      connection.onRequest('window/showMessageRequest', () => null),
    );
    push(connection.onClose(() => {
      if (this.state === 'ready' || this.state === 'initializing') {
        this.setState(this.exited ? 'crashed' : 'failed');
      }
    }));
    push(
      connection.onError((error) => {
        this.lastError = error[0].message.slice(0, 500);
        this.handlers.onRequestFailed('transport', this.lastError);
      }),
    );
  }

  async requestWire(method: string, params: WireValue, signal: AbortSignal | undefined): Promise<WireValue> {
    if (!this.connection) throw new Error('language server is not connected');
    if (this.outstanding >= this.options.maxOutstandingRequests) {
      throw new Error(`too many outstanding language-server requests (limit ${this.options.maxOutstandingRequests})`);
    }
    this.outstanding += 1;
    this.touch();
    const source = new CancellationTokenSource();
    const onAbort = () => source.cancel();
    if (signal) {
      if (signal.aborted) source.cancel();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      // SAFETY: vscode-jsonrpc resolves the peer's JSON payload verbatim; the
      // value is then validated through WireValueSchema before any use, so
      // the erased generic can only carry parsed wire data.
      const result = await this.connection.sendRequest<WireValue>(method, params, source.token);
      return WireValueSchema.parse(result);
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      source.dispose();
      this.outstanding -= 1;
      this.touch();
    }
  }

  async notify(method: string, params: WireValue): Promise<void> {
    if (!this.connection) return;
    try {
      await this.connection.sendNotification(method, params);
    } catch {
      return;
    }
    this.touch();
  }

  async shutdown(): Promise<void> {
    if (!this.child) {
      this.setState('stopped');
      return;
    }
    this.setState('stopping');
    const child = this.child;
    try {
      if (this.connection && !this.exited) {
        await Promise.race([
          this.connection.sendRequest('shutdown', null),
          new Promise<void>((resolve) => setTimeout(resolve, this.options.gracefulShutdownMs)),
        ]);
        try {
          await this.connection.sendNotification('exit', undefined);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => child.once('exit', () => resolve(true))),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), this.options.gracefulShutdownMs)),
    ]);
    if (!exited) terminateProcessTree(child);
    try {
      this.connection?.dispose();
    } catch {
      // ignore
    }
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        continue;
      }
    }
    this.connection = null;
    this.child = null;
    this.setState('stopped');
    this.capabilities = null;
    this.openDocumentsSet.clear();
  }

  async killNow(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      this.connection?.dispose();
    } catch {
      // ignore
    }
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        continue;
      }
    }
    this.connection = null;
    terminateProcessTree(child);
    this.child = null;
    this.openDocumentsSet.clear();
    if (this.state !== 'stopped') this.setState('failed');
  }

  private setState(next: LspClientState): boolean {
    if (!canTransitionLspClient(this.state, next)) return false;
    this.state = next;
    return true;
  }

  markFailed(message: string): void {
    this.lastError = message.slice(0, 500);
    this.setState('failed');
  }

  markCrashed(message: string): void {
    this.lastError = message.slice(0, 500);
    this.setState('crashed');
    this.restartCount += 1;
  }

  setBackoff(): void {
    this.setState('backoff');
  }

  noteRestart(): void {
    this.restartCount += 1;
  }

  isAlive(): boolean {
    return this.child !== null && !this.exited && this.state === 'ready';
  }
}


