/**
 * Provider-independent workspace runtime contract.
 *
 * A workspace is a persistent working environment: a confined filesystem,
 * working directory, installed runtimes, terminal and background processes,
 * development tasks, previews and execution history. Identity is independent
 * of conversations, runs and projects; either can attach to a workspace.
 *
 * The contract stays capability-oriented. Implementations decide how each
 * guarantee is met and report the real protection level instead of assuming it.
 */

export type WorkspaceStatus = 'active' | 'suspended';

/** Live workspace lifecycle. `ready` requires runtime validation, not just a record. */
export type WorkspaceLifecycleState =
  | 'absent'
  | 'provisioning'
  | 'initializing'
  | 'validating'
  | 'ready'
  | 'blocked'
  | 'failed'
  | 'recovering'
  | 'suspended';

export interface WorkspaceLifecycleRecord {
  readonly state: WorkspaceLifecycleState;
  readonly reason: string | null;
  readonly checkedAt: number;
  readonly revision?: string | null;
}

export interface WorkspaceReadinessCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface WorkspaceReadiness {
  readonly workspaceId: string;
  readonly state: WorkspaceLifecycleState;
  readonly ready: boolean;
  readonly filesystemReady: boolean;
  readonly executionReady: boolean;
  readonly ptyReady: boolean;
  readonly processManagerReady: boolean;
  readonly checks: readonly WorkspaceReadinessCheck[];
  readonly reason: string | null;
  readonly checkedAt: number;
}

export type WorkspaceCapabilityGroup = 'filesystem' | 'terminal' | 'process' | 'dev' | 'tooling' | 'artifacts';

export interface WorkspaceCapability {
  readonly id: string;
  readonly group: WorkspaceCapabilityGroup;
  readonly title: string;
  readonly available: boolean;
  readonly authorized: boolean;
  readonly healthy: boolean;
  readonly supported: boolean;
  readonly requiresApproval: boolean;
  readonly backend: string;
  readonly reason: string | null;
}

export interface WorkspaceCapabilityManifest {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly generatedAt: number;
  readonly lifecycle: WorkspaceLifecycleState;
  readonly backend: string;
  readonly executionProfile: WorkspaceExecutionProfile;
  readonly networkMode: WorkspaceNetworkMode;
  readonly isolation: {
    readonly enforced: boolean;
    readonly adapter: string;
    readonly canExecute: boolean;
    readonly ptyAvailable: boolean;
  };
  readonly capabilities: readonly WorkspaceCapability[];
  readonly summary: { readonly total: number; readonly available: number; readonly blocked: number };
}

/** A runtime operation may resolve immediately (local) or over a network (remote sandbox). */
export type Awaitable<T> = T | Promise<T>;

/** Whether process execution must be OS-isolated or may use policy-only mode. */
export type WorkspaceExecutionProfile = 'isolated' | 'trusted-local';

export type WorkspaceNetworkMode = 'restricted' | 'open';

export interface WorkspacePolicy {
  /** `isolated` refuses to run processes without an enforced OS sandbox. */
  readonly executionProfile: WorkspaceExecutionProfile;
  /** Network egress for processes. Restricted denies egress; open allows it. */
  readonly networkMode: WorkspaceNetworkMode;
  /**
   * The current Linux backend cannot enforce per-host allowlists inside
   * bubblewrap without a proxy. The list is recorded and reported, never
   * claimed as enforced.
   */
  readonly allowedHosts: readonly string[];
  /** Dependency installation needs explicit workspace authorization. */
  readonly allowDependencyInstall: boolean;
  /** Git commits need explicit workspace authorization. */
  readonly allowGitCommit: boolean;
  /** Preview services stay internal until explicitly exposed. */
  readonly previewExposed: boolean;
  /** Whether an agent may create or change workspace-local script tools. */
  readonly allowScriptTools: boolean;
}

export interface WorkspaceLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxFileBytes: number;
  readonly maxDiskBytes: number;
  readonly maxProcesses: number;
  readonly memoryBytes: number;
  readonly cpuSeconds: number;
}

export const DEFAULT_WORKSPACE_POLICY: WorkspacePolicy = {
  executionProfile: 'isolated',
  networkMode: 'restricted',
  allowedHosts: [],
  allowDependencyInstall: false,
  allowGitCommit: false,
  previewExposed: false,
  allowScriptTools: true,
};

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = {
  timeoutMs: 120_000,
  maxOutputBytes: 2 * 1024 * 1024,
  maxFileBytes: 10 * 1024 * 1024,
  maxDiskBytes: 512 * 1024 * 1024,
  maxProcesses: 24,
  memoryBytes: 2 * 1024 * 1024 * 1024,
  cpuSeconds: 300,
};

export interface WorkspaceIsolationReport {
  readonly workspaceId: string;
  readonly platform: string;
  readonly adapter: string;
  readonly enforced: boolean;
  readonly filesystemIsolation: boolean;
  readonly networkIsolation: boolean;
  readonly processContainment: boolean;
  readonly executionProfile: WorkspaceExecutionProfile;
  readonly networkMode: WorkspaceNetworkMode;
  readonly networkAllowlistEnforced: boolean;
  readonly detail: string;
  readonly ptyAvailable: boolean;
  readonly ptyDetail: string;
  /** True only when the policy can execute processes on this host right now. */
  readonly canExecute: boolean;
  readonly refusalReason: string | null;
}

export interface WorkspaceHealth {
  readonly workspaceId: string;
  readonly status: WorkspaceStatus;
  readonly rootExists: boolean;
  readonly processCount: number;
  readonly runningProcesses: number;
  readonly isolation: WorkspaceIsolationReport;
  readonly checkedAt: number;
}

export type WorkspaceFileKind = 'file' | 'directory' | 'symlink' | 'other';

export interface WorkspaceFileEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: WorkspaceFileKind;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface WorkspaceStat {
  readonly path: string;
  readonly kind: WorkspaceFileKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly binary: boolean;
}

export interface WorkspaceTextRead {
  readonly path: string;
  readonly content: string;
  readonly bytes: number;
  readonly totalLines: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
  readonly nextOffset: number | null;
  readonly binary: false;
  readonly revision: string;
  readonly mtimeMs: number;
}

export type WorkspaceReadResult =
  | WorkspaceTextRead
  | {
      readonly path: string;
      readonly binary: true;
      readonly bytes: number;
      readonly mimeType: string;
      readonly mtimeMs: number;
    };

export interface WorkspaceFileWrite {
  readonly path: string;
  readonly bytes: number;
  readonly created: boolean;
  readonly mtimeMs: number;
  readonly revision: string;
}

export interface WorkspaceSearchMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export interface WorkspaceSearchResult {
  readonly query: string;
  readonly matches: WorkspaceSearchMatch[];
  readonly truncated: boolean;
  readonly filesScanned: number;
}

export type WorkspaceEventType =
  | 'workspace.requested'
  | 'workspace.created'
  | 'workspace.opened'
  | 'workspace.reused'
  | 'workspace.initializing'
  | 'workspace.validating'
  | 'workspace.ready'
  | 'workspace.blocked'
  | 'workspace.failed'
  | 'workspace.recovering'
  | 'workspace.suspended'
  | 'workspace.resumed'
  | 'workspace.cleaned'
  | 'workspace.forked'
  | 'workspace.merged'
  | 'workspace.conflict'
  | 'workspace.pruned'
  | 'command.started'
  | 'command.completed'
  | 'process.spawned'
  | 'process.exited'
  | 'terminal.started'
  | 'terminal.input'
  | 'terminal.resized'
  | 'file.read'
  | 'file.written'
  | 'file.removed'
  | 'file.renamed'
  | 'dependency.install_started'
  | 'dependency.install_completed'
  | 'build.started'
  | 'build.completed'
  | 'test.started'
  | 'test.completed'
  | 'preview.detected'
  | 'preview.exposed'
  | 'tool.created'
  | 'tool.tested'
  | 'tool.invoked'
  | 'tool.disabled'
  | 'artifact.generated'
  | 'snapshot.created'
  | 'snapshot.restored'
  | 'execution.cancelled'
  | 'permission.denied';

export interface WorkspaceEvent {
  readonly id: string;
  readonly workspaceId: string;
  readonly type: WorkspaceEventType;
  readonly at: number;
  readonly conversationId?: string;
  readonly executionId?: string;
  readonly agentId?: string;
  readonly toolCallId?: string;
  readonly data?: Record<string, unknown>;
}

export type WorkspaceEventInput = Omit<WorkspaceEvent, 'id' | 'at' | 'workspaceId'> & {
  readonly data?: Record<string, unknown>;
};

export type WorkspaceEventSink = (event: WorkspaceEventInput) => void;

export type WorkspaceErrorKind =
  | 'invalid_path'
  | 'not_found'
  | 'already_exists'
  | 'quota_exceeded'
  | 'invalid_input'
  | 'permission_denied'
  | 'policy_blocked'
  | 'sandbox_unavailable'
  | 'timeout'
  | 'cancelled'
  | 'non_zero_exit'
  | 'launch_failure'
  | 'unsupported';

export class WorkspaceError extends Error {
  constructor(
    readonly kind: WorkspaceErrorKind,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

export interface WorkspaceExecutionEnvironment {
  /** Deterministic fingerprint of the provisioned runtime and dependency inputs. */
  readonly fingerprint: string;
  /** Absolute directories prepended to PATH for every workspace process. */
  readonly pathEntries: readonly string[];
  /** Validated environment overrides (PATH plus safe runtime variables). */
  readonly env: Readonly<Record<string, string>>;
  /** Absolute read-only runtime roots that must be visible inside an OS sandbox. */
  readonly mountPaths?: readonly string[];
}

export interface WorkspaceCommandRequest {
  /** A shell-style line executed through staged, policy-checked commands. */
  readonly command?: string;
  /** Direct executable + args form, still checked by the process policy. */
  readonly executable?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly networkAllowed?: boolean;
  readonly signal?: AbortSignal;
  readonly executionId?: string;
  readonly toolCallId?: string;
}

export interface WorkspaceCommandStep {
  readonly command: string;
  readonly status: 'success' | 'error' | 'skipped';
  readonly stdout: string;
  readonly stderr: string;
}

export interface WorkspaceCommandResult {
  readonly executionId: string;
  readonly status: 'success' | 'error' | 'timeout' | 'cancelled';
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly cwd: string;
  readonly changedFiles: readonly string[];
  readonly steps: readonly WorkspaceCommandStep[];
  readonly isolation: 'os' | 'trusted-local' | 'refused';
  readonly sandboxAdapter: string;
  readonly sandboxEnforced: boolean;
  readonly degradedReason: string | null;
  readonly error?: string;
  readonly errorKind?: WorkspaceErrorKind;
}

export type WorkspaceProcessStatus =
  | 'running'
  | 'exited'
  | 'signaled'
  | 'timed_out'
  | 'cancelled'
  | 'failed_to_start'
  | 'interrupted';

export interface WorkspaceProcess {
  readonly processId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: WorkspaceProcessStatus;
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly timeoutMs: number;
  readonly interactive: boolean;
  readonly outputSeq: number;
  readonly outputRetained: boolean;
  /** True when the process is owned by this server process. */
  readonly attached: boolean;
  readonly note?: string;
  readonly error?: string;
  /** Ports observed in this process's output. */
  readonly detectedPorts?: readonly number[];
}

export interface WorkspaceProcessLog {
  readonly processId: string;
  readonly stream: 'stdout' | 'stderr' | 'combined';
  readonly text: string;
  readonly nextOffset: number;
  readonly omittedTailChars: number;
  readonly status: WorkspaceProcessStatus;
  readonly outputSeq: number;
  readonly outputRetained: boolean;
}

export interface WorkspaceProcessStartRequest {
  readonly command?: string;
  readonly executable?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly networkAllowed?: boolean;
  readonly interactive?: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly executionId?: string;
  readonly toolCallId?: string;
}

export type WorkspaceRuntimeId =
  | 'node'
  | 'npm'
  | 'npx'
  | 'pnpm'
  | 'yarn'
  | 'bun'
  | 'typescript'
  | 'vite'
  | 'vitest'
  | 'eslint'
  | 'prettier'
  | 'python3'
  | 'pip'
  | 'pip3'
  | 'uv'
  | 'pytest'
  | 'git'
  | 'go'
  | 'cargo'
  | 'rustc'
  | 'bwrap'
  | 'prlimit';

export interface WorkspaceRuntimeInfo {
  readonly id: WorkspaceRuntimeId | string;
  readonly available: boolean;
  readonly version: string | null;
  readonly path: string | null;
}

export type WorkspacePackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'uv';

export interface WorkspaceScriptCommand {
  readonly name: string;
  readonly command: string;
}

export interface WorkspaceProjectProfile {
  readonly workspaceId: string;
  readonly detectedAt: number;
  readonly manifests: readonly string[];
  readonly ecosystems: readonly string[];
  readonly frameworks: readonly string[];
  readonly packageManagers: readonly WorkspacePackageManager[];
  readonly lockfiles: readonly string[];
  readonly scripts: readonly WorkspaceScriptCommand[];
  readonly suggested: {
    readonly install: string | null;
    readonly build: string | null;
    readonly test: string | null;
    readonly lint: string | null;
    readonly format: string | null;
    readonly dev: string | null;
  };
  readonly runtimes: readonly WorkspaceRuntimeInfo[];
  readonly languageServers: readonly string[];
}

export interface WorkspaceDependencyInstallRequest {
  readonly manager?: WorkspacePackageManager;
  /** Empty installs the manifest's declared dependencies. */
  readonly packages?: readonly string[];
  readonly timeoutMs?: number;
  readonly executionId?: string;
  readonly toolCallId?: string;
}

export type WorkspaceDevTask = 'install' | 'build' | 'test' | 'lint' | 'format' | 'dev';
export interface WorkspaceDevTaskRequest {
  readonly task: WorkspaceDevTask;
  readonly timeoutMs?: number;
  readonly executionId?: string;
  readonly toolCallId?: string;
}

export interface WorkspaceLspRequest {
  readonly method:
    | 'status'
    | 'diagnostics'
    | 'definition'
    | 'references'
    | 'hover'
    | 'document_symbols'
    | 'workspace_symbols';
  readonly path?: string;
  readonly line?: number;
  readonly character?: number;
  readonly query?: string;
}

export interface WorkspaceLspResult {
  readonly available: boolean;
  readonly state: 'ok' | 'unavailable' | 'unsupported';
  readonly reason: string | null;
  readonly result?: unknown;
}

export interface WorkspaceGitResult {
  readonly ok: boolean;
  readonly command: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly errorKind?: WorkspaceErrorKind;
}

export interface WorkspaceUsage {
  readonly diskBytes: number;
  readonly fileCount: number;
  readonly processCount: number;
  readonly runningProcesses: number;
  readonly cpuSeconds: number | null;
  readonly memoryBytes: number | null;
  readonly limits: WorkspaceLimits;
  readonly sampledAt: number;
}

export interface WorkspacePreview {
  readonly port: number;
  readonly url: string;
  readonly processId: string | null;
  readonly detectedAt: number;
  readonly exposed: boolean;
}

export interface WorkspaceSnapshot {
  readonly snapshotId: string;
  readonly label: string | null;
  readonly createdAt: number;
  readonly files: number;
  readonly bytes: number;
  readonly excluded: readonly string[];
}

export interface WorkspaceRuntime {
  readonly workspaceId: string;
  readonly rootDir: string;

  /** Managed environment bound at the execution boundary; optional for remote runtimes. */
  getExecutionEnvironment?(): WorkspaceExecutionEnvironment | null;
  setExecutionEnvironment?(environment: WorkspaceExecutionEnvironment | null): void;

  health(): WorkspaceHealth;
  suspend(): void;
  resume(): void;
  snapshot(label?: string): Promise<WorkspaceSnapshot>;
  restore(snapshotId: string): Promise<void>;
  listSnapshots(): Awaitable<readonly WorkspaceSnapshot[]>;
  fork(newWorkspaceId: string, workspaceDir: string): Promise<WorkspaceRuntime>;
  cleanup(): void;
  /** Permanently delete backing resources when the workspace itself is deleted. */
  destroy?(): Awaitable<void>;

  list(path?: string): Promise<WorkspaceFileEntry[]>;
  stat(path: string): Promise<WorkspaceStat | null>;
  readText(path: string, options?: { offset?: number; limit?: number }): Promise<WorkspaceReadResult>;
  readBinary(path: string): Promise<Uint8Array>;
  writeText(path: string, content: string, options?: { expectedRevision?: string }): Promise<WorkspaceFileWrite>;
  writeBinary(path: string, bytes: Uint8Array): Promise<WorkspaceFileWrite>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  search(query: string, options?: { maxMatches?: number; caseSensitive?: boolean; path?: string }): Promise<WorkspaceSearchResult>;
  watch(listener: (event: { type: 'change' | 'rename'; path: string }) => void): () => void;

  execute(request: WorkspaceCommandRequest): Promise<WorkspaceCommandResult>;
  startProcess(request: WorkspaceProcessStartRequest): Promise<WorkspaceProcess>;
  listProcesses(): readonly WorkspaceProcess[];
  getProcess(processId: string): WorkspaceProcess | null;
  readProcessLog(processId: string, options?: { offset?: number; limit?: number; stream?: 'stdout' | 'stderr' | 'combined' }): Awaitable<WorkspaceProcessLog>;
  /**
   * Push notification when a process writes output or changes status. Optional:
   * a runtime without push (a remote sandbox polled over HTTP) omits it and the
   * caller falls back to paced reads. Returns an unsubscribe function.
   */
  subscribeProcess?(processId: string, listener: (notice: { outputSeq: number; status: WorkspaceProcessStatus }) => void): () => void;
  writeProcessInput(processId: string, data: string): Awaitable<WorkspaceProcess>;
  resizeProcess(processId: string, cols: number, rows: number): Awaitable<WorkspaceProcess>;
  stopProcess(processId: string): Awaitable<WorkspaceProcess>;
  waitForProcessExit(processId: string, timeoutMs: number): Promise<WorkspaceProcess>;

  detectProject(): Promise<WorkspaceProjectProfile>;
  installDependencies(request?: WorkspaceDependencyInstallRequest): Promise<WorkspaceCommandResult>;
  runTask(request: WorkspaceDevTaskRequest): Promise<WorkspaceCommandResult>;
  lsp(request: WorkspaceLspRequest): Promise<WorkspaceLspResult>;
  git(action: 'status' | 'diff' | 'branch' | 'log' | 'commit', options?: { path?: string; commitMessage?: string }): Promise<WorkspaceGitResult>;

  usage(): Promise<WorkspaceUsage>;
  isolation(): WorkspaceIsolationReport;
  previews(): Awaitable<readonly WorkspacePreview[]>;
  exposePreview(port: number, exposed: boolean): Awaitable<WorkspacePreview>;
  /** Upstream HTTP origin for an exposed preview when it runs outside server loopback. */
  previewTarget?(port: number): Promise<string | null>;
}

export type WorkspaceKind = 'persistent' | 'fork';

export interface WorkspaceMergeChange {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted';
}

export interface WorkspaceMergeConflict {
  readonly path: string;
  readonly reason: string;
}

export interface WorkspaceMergeResult {
  readonly workspaceId: string;
  readonly parentWorkspaceId: string;
  readonly applied: readonly WorkspaceMergeChange[];
  readonly conflicts: readonly WorkspaceMergeConflict[];
  readonly discarded: boolean;
  readonly forkDeleted: boolean;
}

export interface WorkspacePruneResult {
  readonly pruned: readonly string[];
  readonly skipped: readonly { workspaceId: string; reason: string }[];
  readonly dryRun: boolean;
}

export interface WorkspaceRecord {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly status: WorkspaceStatus;
  readonly conversationIds: readonly string[];
  readonly projectId: string | null;
  readonly repoPath: string | null;
  readonly policy: WorkspacePolicy;
  readonly limits: WorkspaceLimits;
  readonly cwd: string;
  readonly lastIsolation: WorkspaceIsolationReport | null;
  readonly lifecycle?: WorkspaceLifecycleRecord;
  /** `fork` workspaces are temporary copies of a parent workspace. */
  readonly kind?: WorkspaceKind;
  readonly parentWorkspaceId?: string | null;
  readonly temporary?: boolean;
  readonly forkRunId?: string | null;
  readonly forkAgentId?: string | null;
  readonly lastUsedAt?: number;
}

export function clampWorkspaceLimits(limits: WorkspaceLimits): WorkspaceLimits {
  const int = (value: number, min: number, max: number, fallback: number): number =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
  return {
    timeoutMs: int(limits.timeoutMs, 1_000, 15 * 60_000, DEFAULT_WORKSPACE_LIMITS.timeoutMs),
    maxOutputBytes: int(limits.maxOutputBytes, 4_096, 16 * 1024 * 1024, DEFAULT_WORKSPACE_LIMITS.maxOutputBytes),
    maxFileBytes: int(limits.maxFileBytes, 1_024, 50 * 1024 * 1024, DEFAULT_WORKSPACE_LIMITS.maxFileBytes),
    maxDiskBytes: int(limits.maxDiskBytes, 1_024 * 1_024, 8 * 1024 * 1024 * 1024, DEFAULT_WORKSPACE_LIMITS.maxDiskBytes),
    maxProcesses: int(limits.maxProcesses, 1, 128, DEFAULT_WORKSPACE_LIMITS.maxProcesses),
    memoryBytes: int(limits.memoryBytes, 64 * 1024 * 1024, 16 * 1024 * 1024 * 1024, DEFAULT_WORKSPACE_LIMITS.memoryBytes),
    cpuSeconds: int(limits.cpuSeconds, 10, 3_600, DEFAULT_WORKSPACE_LIMITS.cpuSeconds),
  };
}

const SIGNAL_OR_SECRET_KEY = /(secret|token|password|passwd|credential|authorization|api[-_]?key)/i;

/** Bound and redact structured event data before it reaches storage. */
export function sanitizeWorkspaceEventData(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (SIGNAL_OR_SECRET_KEY.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    if (typeof value === 'string') {
      out[key] = value.length > 400 ? `${value.slice(0, 400)}…` : value;
      continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      out[key] = value;
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = value.slice(0, 20).map((item) =>
        typeof item === 'string' ? item.slice(0, 200) : typeof item === 'number' || typeof item === 'boolean' ? item : '[object]',
      );
      continue;
    }
    if (typeof value === 'object') {
      out[key] = '[object]';
    }
  }
  return out;
}
