/**
 * Remote isolated workspace runtime backed by Vercel Sandbox.
 *
 * Serverless function hosts cannot provide bubblewrap or Linux namespaces for
 * locally spawned processes. This runtime runs the same workspace contract
 * inside a dedicated Vercel Sandbox Linux microVM: a separate kernel boundary
 * with its own filesystem, PID namespace and network firewall. Every command,
 * PTY-style line terminal, process and file operation goes through the
 * provider API; no host environment variables or host filesystem paths are
 * exposed inside the sandbox.
 *
 * Credentials are verified lazily on first use. Until verification succeeds
 * the runtime fails closed with a `sandbox_unavailable` error and reports the
 * provider's reason, never silently downgrading to unsandboxed execution.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Command, CommandFinished, Sandbox } from '@vercel/sandbox';
import { validateLaunchEnv } from '../../harness/permissions';
import { uuidv7 } from '../../lib/uuid';
import { normalizeShellTimeout, shellOutputWindow } from '../shell/server-shell-tasks';
import {
  DEFAULT_READ_LINES,
  FRAMEWORK_BY_PACKAGE,
  MAX_LIST_ENTRIES,
  MAX_READ_LINES,
  MAX_SEARCH_MATCHES,
  PACKAGE_SPEC_PATTERN,
  RUNTIME_PROBES,
  SNAPSHOT_EXCLUDES,
  detectPortsInText,
  hasControlChars,
  looksBinaryBytes,
  mimeFor,
  revisionOf,
} from './local-runtime';
import {
  probeRemoteSandboxConfig,
  sandboxNameForWorkspace,
  type RemoteSandboxConfig,
  type RemoteSandboxCredentials,
} from './remote-sandbox';
import {
  WorkspaceError,
  type WorkspaceCommandRequest,
  type WorkspaceCommandResult,
  type WorkspaceCommandStep,
  type WorkspaceDependencyInstallRequest,
  type WorkspaceDevTaskRequest,
  type WorkspaceEventInput,
  type WorkspaceEventSink,
  type WorkspaceFileEntry,
  type WorkspaceFileWrite,
  type WorkspaceGitResult,
  type WorkspaceHealth,
  type WorkspaceIsolationReport,
  type WorkspaceLimits,
  type WorkspaceLspRequest,
  type WorkspaceLspResult,
  type WorkspacePackageManager,
  type WorkspacePolicy,
  type WorkspacePreview,
  type WorkspaceProcess,
  type WorkspaceProcessLog,
  type WorkspaceProcessStartRequest,
  type WorkspaceProjectProfile,
  type WorkspaceReadResult,
  type WorkspaceRuntime,
  type WorkspaceRuntimeInfo,
  type WorkspaceScriptCommand,
  type WorkspaceSearchResult,
  type WorkspaceSnapshot,
  type WorkspaceStat,
  type WorkspaceUsage,
  clampWorkspaceLimits,
  sanitizeWorkspaceEventData,
} from '../../workspace/types';

export const REMOTE_WORKSPACE_ROOT = '/vercel/workspace';
const REMOTE_META_ROOT = '/vercel/.apchat';
const REMOTE_SNAPSHOT_DIR = `${REMOTE_META_ROOT}/snapshots`;
const REMOTE_PROVIDER = 'vercel-sandbox';
const REMOTE_SANDBOX_TIMEOUT_MS = 10 * 60_000;
const REMOTE_SANDBOX_EXTEND_MS = 5 * 60_000;
const REMOTE_EXTEND_INTERVAL_MS = 60_000;
const REMOTE_LOG_SNAPSHOT_MS = 600;
const REMOTE_OUTPUT_BUFFER_CHARS = 200_000;
const REMOTE_LOG_READ_LIMIT = 64_000;
const REMOTE_FAILURE_TTL_MS = 60_000;
const REMOTE_DISK_CACHE_TTL_MS = 3_000;
const REMOTE_RUNTIME_CACHE_TTL_MS = 60_000;
const REMOTE_MAX_PORTS = 15;
const REMOTE_TREE_MAX_FILES = 2_000;
const REMOTE_WATCH_INTERVAL_MS = 3_000;
const SNAPSHOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface RemoteSandboxAcquireParams {
  readonly name: string;
  readonly networkPolicy: 'allow-all' | 'deny-all';
  readonly timeout: number;
  readonly persistent: true;
  readonly tags: Record<string, string>;
  readonly credentials?: RemoteSandboxCredentials;
  readonly onCreate: (sandbox: Sandbox) => Promise<void>;
  readonly onResume: (sandbox: Sandbox) => Promise<void>;
}

export interface VercelSandboxRuntimeOptions {
  readonly workspaceId: string;
  /** Control directory for this workspace (used only to migrate pre-existing local files). */
  readonly workspaceDir: string;
  readonly policy: WorkspacePolicy;
  readonly limits?: WorkspaceLimits;
  readonly cwd?: string;
  readonly eventSink?: WorkspaceEventSink;
  /** Test seam: replaces `Sandbox.getOrCreate`. */
  readonly acquireSandbox?: (params: RemoteSandboxAcquireParams) => Promise<Sandbox>;
  readonly config?: RemoteSandboxConfig;
}

interface RemoteProcessRecord {
  taskId: string;
  cmdId: string;
  command: string;
  cwd: string;
  status: WorkspaceProcess['status'];
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | null;
  timeoutMs: number;
  interactive: boolean;
  stdout: string;
  stderr: string;
  combined: string;
  outputSeq: number;
  outputRetained: boolean;
  cancelRequested: boolean;
  timedOut: boolean;
  logFinal: boolean;
  error?: string;
  note?: string;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ResolvedRemotePath {
  readonly rel: string;
  readonly full: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fsErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

function mapFsError(error: unknown, rel: string, action: string): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  const code = fsErrorCode(error);
  if (code === 'ENOENT') return new WorkspaceError('not_found', `"${rel || '.'}" was not found.`);
  if (code === 'EEXIST') return new WorkspaceError('already_exists', `"${rel || '.'}" already exists.`);
  if (code === 'EISDIR' || code === 'ENOTDIR') return new WorkspaceError('invalid_input', `"${rel || '.'}" has the wrong file type for ${action}.`);
  return new WorkspaceError('invalid_input', `Could not ${action} "${rel || '.'}": ${errorMessage(error)}`);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || /aborted|cancelled/i.test(error.message));
}

function describeSandboxError(error: unknown, config: RemoteSandboxConfig): string {
  const code = fsErrorCode(error) ?? fsErrorCode((error as { cause?: unknown } | null)?.cause);
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : NaN;
  const raw = errorMessage(error).replace(/\s+/g, ' ').slice(0, 300);
  if (status === 403 || code === '403' || /not authorized|invalidToken|forbidden/i.test(raw)) {
    return `Vercel Sandbox rejected these credentials (403 Not authorized). ${config.detail}`;
  }
  if (status === 402 || /quota|limit/i.test(raw)) {
    return `Vercel Sandbox quota or concurrency limit reached: ${raw}`;
  }
  return `Vercel Sandbox could not be started: ${raw}`;
}

function appendBounded(current: string, addition: string, maxChars: number): { text: string; truncated: boolean } {
  if (!addition) return { text: current, truncated: false };
  const next = current + addition;
  if (next.length <= maxChars) return { text: next, truncated: false };
  return { text: next.slice(next.length - maxChars), truncated: true };
}

function capText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.byteLength <= maxBytes) return { text, truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

function stripInteractiveShellNoise(text: string): string {
  if (!text.includes('no job control')) return text;
  return text.replace(/^bash: (?:cannot set terminal process group \([^)]*\): Inappropriate ioctl for device|no job control in this shell)\r?\n/gm, '');
}

// eslint-disable-next-line no-control-regex -- parsing the shell's OSC cwd marker requires control bytes.
const INTERACTIVE_CWD_MARKER = /\x1b\]777;cwd;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex -- see above.
const INTERACTIVE_CWD_PARTIAL = /\x1b\]777;cwd;[^\x07\x1b]*$/;

/** Pull the private cwd marker emitted by the line-mode shell out of its output. */
function extractInteractiveCwd(text: string): { text: string; cwd: string | null } {
  let cwd: string | null = null;
  const cleaned = text
    .replace(INTERACTIVE_CWD_MARKER, (_match, value: string) => {
      cwd = value;
      return '';
    })
    .replace(INTERACTIVE_CWD_PARTIAL, '');
  return { text: cleaned, cwd };
}

function isExcludedSnapshotPath(rel: string): boolean {
  return rel.split('/').some((part) => SNAPSHOT_EXCLUDES.has(part));
}

async function defaultAcquireSandbox(params: RemoteSandboxAcquireParams, config: RemoteSandboxConfig): Promise<Sandbox> {
  const { Sandbox: SandboxClass } = await import('@vercel/sandbox');
  const credentials = params.credentials ?? config.credentials;
  return SandboxClass.getOrCreate({
    name: params.name,
    networkPolicy: params.networkPolicy,
    timeout: params.timeout,
    persistent: params.persistent,
    tags: params.tags,
    onCreate: params.onCreate,
    onResume: params.onResume,
    ...(credentials ? { token: credentials.token, teamId: credentials.teamId, projectId: credentials.projectId } : {}),
  });
}

export class VercelSandboxRuntime implements WorkspaceRuntime {
  readonly workspaceId: string;
  get rootDir(): string {
    return REMOTE_WORKSPACE_ROOT;
  }

  private readonly workspaceDir: string;
  private readonly policy: WorkspacePolicy;
  private readonly limits: WorkspaceLimits;
  private readonly eventSink?: WorkspaceEventSink;
  private readonly acquireSandbox?: (params: RemoteSandboxAcquireParams) => Promise<Sandbox>;
  private readonly config: RemoteSandboxConfig;

  private sandbox: Sandbox | null = null;
  private sandboxPromise: Promise<Sandbox> | null = null;
  private failure: { message: string; expiresAt: number } | null = null;
  private policyApplied = false;
  private destroyed = false;
  private suspended = false;
  private currentCwdRel: string;
  private lastExtendAt = 0;

  private readonly records = new Map<string, RemoteProcessRecord>();
  private readonly commands = new Map<string, Command>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly processStatus = new Map<string, string>();
  private readonly previewsByPort = new Map<number, WorkspacePreview>();
  private readonly registeredPorts = new Set<number>();
  private readonly pendingPorts = new Set<number>();
  private readonly watchTimers = new Set<ReturnType<typeof setInterval>>();
  private diskCache: { bytes: number; files: number; at: number } | null = null;
  private runtimesCache: { at: number; value: WorkspaceRuntimeInfo[] } | null = null;

  constructor(options: VercelSandboxRuntimeOptions) {
    this.workspaceId = options.workspaceId;
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.policy = options.policy;
    this.limits = clampWorkspaceLimits(options.limits ?? {
      timeoutMs: 120_000,
      maxOutputBytes: 2 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
      maxDiskBytes: 512 * 1024 * 1024,
      maxProcesses: 24,
      memoryBytes: 2 * 1024 * 1024 * 1024,
      cpuSeconds: 300,
    });
    this.eventSink = options.eventSink;
    this.acquireSandbox = options.acquireSandbox;
    this.config = options.config ?? probeRemoteSandboxConfig();
    this.currentCwdRel = this.normalizeInitialCwd(options.cwd);
  }

  private normalizeInitialCwd(cwd: string | undefined): string {
    if (!cwd || typeof cwd !== 'string') return '';
    try {
      return this.resolveRel(cwd).rel;
    } catch {
      return '';
    }
  }

  private emit(event: Omit<WorkspaceEventInput, 'data'> & { data?: Record<string, unknown> }): void {
    try {
      this.eventSink?.({
        ...event,
        ...(event.data ? { data: sanitizeWorkspaceEventData(event.data) } : {}),
      });
    } catch {
      // Observability must never break the operation it observes.
    }
  }

  currentCwd(): string {
    return this.currentCwdRel;
  }

  // ─── Sandbox lifecycle ───────────────────────────────────────────────

  private refusalMessage(): string {
    if (this.failure && this.failure.expiresAt > Date.now()) {
      return `Isolated execution needs an enforced OS sandbox. This host has no local OS sandbox and the remote Vercel Sandbox backend failed: ${this.failure.message}`;
    }
    if (!this.config.available) {
      return `Isolated execution needs an enforced OS sandbox. This host has no local OS sandbox and no remote sandbox is configured: ${this.config.detail}`;
    }
    return 'The remote Vercel Sandbox backend is not available.';
  }

  private async ensureSandbox(): Promise<Sandbox> {
    if (this.destroyed) throw new WorkspaceError('sandbox_unavailable', 'This workspace runtime was destroyed.');
    if (this.sandbox) return this.sandbox;
    if (this.sandboxPromise) return this.sandboxPromise;
    if (this.failure && this.failure.expiresAt > Date.now()) {
      throw new WorkspaceError('sandbox_unavailable', this.failure.message);
    }
    if (!this.config.available) {
      throw new WorkspaceError('sandbox_unavailable', this.config.detail);
    }
    const networkPolicy: 'allow-all' | 'deny-all' = this.policy.networkMode === 'open' ? 'allow-all' : 'deny-all';
    const acquire = this.acquireSandbox ?? ((params: RemoteSandboxAcquireParams) => defaultAcquireSandbox(params, this.config));
    const promise = (async (): Promise<Sandbox> => {
      let sandbox: Sandbox;
      try {
        sandbox = await acquire({
          name: sandboxNameForWorkspace(this.workspaceId),
          networkPolicy,
          timeout: REMOTE_SANDBOX_TIMEOUT_MS,
          persistent: true,
          tags: { app: 'ap-chat', workspace: this.workspaceId.slice(0, 32) },
          ...(this.config.credentials ? { credentials: this.config.credentials } : {}),
          onCreate: async (created) => {
            await this.bootstrapSandbox(created, true);
          },
          onResume: async () => {
            // Commands from a previous session do not survive a stop/resume.
            this.markSessionLost();
          },
        });
        await this.bootstrapSandbox(sandbox, false);
        await this.applySandboxPolicy(sandbox);
      } catch (error) {
        const message = describeSandboxError(error, this.config);
        this.failure = { message, expiresAt: Date.now() + REMOTE_FAILURE_TTL_MS };
        throw new WorkspaceError('sandbox_unavailable', message);
      }
      this.sandbox = sandbox;
      this.failure = null;
      return sandbox;
    })();
    this.sandboxPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.sandboxPromise === promise) this.sandboxPromise = null;
    }
  }

  private async bootstrapSandbox(sandbox: Sandbox, isNew: boolean): Promise<void> {
    await sandbox.fs.mkdir(REMOTE_WORKSPACE_ROOT, { recursive: true });
    await sandbox.fs.mkdir(REMOTE_SNAPSHOT_DIR, { recursive: true }).catch(() => undefined);
    if (isNew) await this.migrateLocalWorkspace(sandbox);
  }

  private async applySandboxPolicy(sandbox: Sandbox): Promise<void> {
    if (this.policyApplied) return;
    const desired: 'allow-all' | 'deny-all' = this.policy.networkMode === 'open' ? 'allow-all' : 'deny-all';
    if (sandbox.networkPolicy !== desired) {
      await sandbox.update({ networkPolicy: desired });
    }
    this.policyApplied = true;
    try {
      await sandbox.extendTimeout(REMOTE_SANDBOX_EXTEND_MS);
    } catch {
      // Session extension is best-effort; the provider's timeout still applies.
    }
  }

  private extendSandboxSession(): void {
    if (this.suspended || !this.sandbox) return;
    const now = Date.now();
    if (now - this.lastExtendAt < REMOTE_EXTEND_INTERVAL_MS) return;
    this.lastExtendAt = now;
    void this.sandbox.extendTimeout(REMOTE_SANDBOX_EXTEND_MS).catch(() => undefined);
  }

  /** Copy files from a pre-existing local workspace root into a fresh sandbox. */
  private async migrateLocalWorkspace(sandbox: Sandbox): Promise<void> {
    const localRoot = path.join(this.workspaceDir, 'root');
    let rootExists = false;
    try {
      rootExists = fs.statSync(localRoot).isDirectory();
    } catch {
      rootExists = false;
    }
    if (!rootExists) return;
    const existing = await sandbox.fs.readdir(REMOTE_WORKSPACE_ROOT).catch(() => [] as string[]);
    if (existing.length > 0) return;
    const files: { path: string; content: Uint8Array }[] = [];
    let totalBytes = 0;
    const walk = (dir: string, depth: number): void => {
      if (depth > 12 || files.length >= 500 || totalBytes >= 20 * 1024 * 1024) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (SNAPSHOT_EXCLUDES.has(entry.name) || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const data = fs.readFileSync(full);
          if (totalBytes + data.byteLength > 20 * 1024 * 1024) return;
          totalBytes += data.byteLength;
          files.push({ path: path.posix.join(REMOTE_WORKSPACE_ROOT, path.relative(localRoot, full).split(path.sep).join('/')), content: data });
        } catch {
          // Skip unreadable source files.
        }
      }
    };
    walk(localRoot, 0);
    if (files.length === 0) return;
    for (let i = 0; i < files.length; i += 40) {
      await sandbox.writeFiles(files.slice(i, i + 40));
    }
  }

  private markSessionLost(): void {
    for (const record of this.records.values()) {
      if (record.status !== 'running') continue;
      record.status = 'interrupted';
      record.endedAt = Date.now();
      record.note = 'The sandbox session stopped; the process is no longer running.';
      if (record.timer) { clearTimeout(record.timer); record.timer = null; }
      this.emit({ type: 'process.exited', data: { processId: record.taskId, status: record.status } });
    }
    this.commands.clear();
    this.registeredPorts.clear();
  }

  // ─── Paths and fs helpers ────────────────────────────────────────────

  private resolveRel(relPath: string, options: { allowRoot?: boolean } = {}): ResolvedRemotePath {
    if (typeof relPath !== 'string') throw new WorkspaceError('invalid_path', 'Path must be a string.');
    if (relPath.includes('\0')) throw new WorkspaceError('invalid_path', 'Path contains a NUL byte.');
    const raw = relPath.trim().replace(/\\/g, '/');
    if (raw === '' || raw === '.' || raw === './') {
      if (options.allowRoot === false) throw new WorkspaceError('invalid_input', 'A file path is required.');
      return { rel: '', full: REMOTE_WORKSPACE_ROOT };
    }
    if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw) || raw.startsWith('//')) {
      throw new WorkspaceError('invalid_path', `Path "${relPath}" must be relative to the workspace root.`);
    }
    const normalized = path.posix.normalize(raw);
    if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
      throw new WorkspaceError('invalid_path', 'Path traversal is refused.');
    }
    const rel = normalized.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!rel || rel === '.') return { rel: '', full: REMOTE_WORKSPACE_ROOT };
    return { rel, full: `${REMOTE_WORKSPACE_ROOT}/${rel}` };
  }

  private async assertContained(sandbox: Sandbox, full: string, rel: string): Promise<void> {
    let probe = full;
    for (let depth = 0; depth < 4; depth += 1) {
      try {
        const real = await sandbox.fs.realpath(probe);
        if (real !== REMOTE_WORKSPACE_ROOT && !real.startsWith(`${REMOTE_WORKSPACE_ROOT}/`)) {
          throw new WorkspaceError('invalid_path', `"${rel || '.'}" resolves outside the workspace root.`);
        }
        return;
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
        const parent = path.posix.dirname(probe);
        if (parent === probe || parent === '/' || parent === '.') return;
        probe = parent;
      }
    }
  }

  private async resolveRemoteDirectory(sandbox: Sandbox, relPath: string): Promise<ResolvedRemotePath> {
    const target = this.resolveRel(relPath);
    await this.assertContained(sandbox, target.full, target.rel);
    let info: { isDirectory(): boolean };
    try {
      info = await sandbox.fs.stat(target.full);
    } catch (error) {
      if (fsErrorCode(error) === 'ENOENT') throw new WorkspaceError('not_found', `Directory "${relPath || '.'}" was not found.`);
      throw mapFsError(error, target.rel, 'open');
    }
    if (!info.isDirectory()) throw new WorkspaceError('invalid_input', `"${relPath || '.'}" is not a directory.`);
    return target;
  }

  private async readPrefixBytes(sandbox: Sandbox, full: string, maxBytes: number): Promise<Buffer> {
    const stream = await sandbox.readFile({ path: full });
    if (!stream) throw new WorkspaceError('not_found', `File "${path.posix.relative(REMOTE_WORKSPACE_ROOT, full)}" was not found.`);
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of stream as AsyncIterable<Buffer | string>) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxBytes - total;
        if (remaining <= 0) break;
        chunks.push(buffer.length > remaining ? buffer.subarray(0, remaining) : buffer);
        total += Math.min(buffer.length, remaining);
        if (total >= maxBytes) break;
      }
    } finally {
      const destroyable = stream as unknown as { destroy?: () => void };
      try { destroyable.destroy?.(); } catch { /* stream already closed */ }
    }
    return Buffer.concat(chunks);
  }

  private async runFind(sandbox: Sandbox, args: readonly string[], cwd: string = REMOTE_WORKSPACE_ROOT): Promise<string> {
    const finished = await sandbox.runCommand({ cmd: 'find', args: [...args], cwd, timeoutMs: 20_000 });
    const stdout = await finished.stdout();
    if (finished.exitCode !== 0 && !stdout) {
      const stderr = await finished.stderr();
      throw new WorkspaceError('invalid_input', `Remote find failed: ${stderr.slice(0, 200) || `exit ${finished.exitCode}`}`);
    }
    return stdout;
  }

  private async remoteTree(sandbox: Sandbox): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    const pruneArgs: string[] = [];
    for (const name of ['node_modules', '.git', '.cache', '__pycache__', '.venv', 'venv']) {
      if (pruneArgs.length > 0) pruneArgs.push('-o');
      pruneArgs.push('-name', name);
    }
    try {
      const output = await this.runFind(sandbox, [
        '.', '(', ...pruneArgs, ')', '-prune', '-o', '-type', 'f', '-printf', '%P\t%s\t%T@\n',
      ]);
      for (const line of output.split('\n')) {
        if (!line) continue;
        const tab = line.lastIndexOf('\t');
        const tab2 = tab > 0 ? line.lastIndexOf('\t', tab - 1) : -1;
        if (tab2 <= 0) continue;
        const rel = line.slice(0, tab2);
        const size = Number.parseInt(line.slice(tab2 + 1, tab), 10);
        const mtime = Number.parseFloat(line.slice(tab + 1));
        if (!rel || !Number.isFinite(size) || !Number.isFinite(mtime)) continue;
        const mtimeMs = mtime * 1000;
        map.set(`${rel}:${size}:${Math.floor(mtimeMs)}`, mtimeMs);
        if (map.size >= REMOTE_TREE_MAX_FILES) break;
      }
    } catch {
      // A tree snapshot is advisory; callers treat an empty tree as "no diff observed".
    }
    return map;
  }

  private diffTree(before: Map<string, number>, after: Map<string, number>): string[] {
    const changed: string[] = [];
    for (const key of after.keys()) {
      if (!before.has(key)) changed.push(key.split(':')[0]!);
      if (changed.length >= 500) break;
    }
    const afterPaths = new Set([...after.keys()].map((key) => key.split(':')[0]!));
    for (const key of before.keys()) {
      const rel = key.split(':')[0]!;
      if (!afterPaths.has(rel)) { changed.push(rel); if (changed.length >= 500) break; }
    }
    return [...new Set(changed)].sort();
  }

  private async remoteDiskUsage(sandbox: Sandbox, force = false): Promise<{ bytes: number; files: number }> {
    if (!force && this.diskCache && Date.now() - this.diskCache.at < REMOTE_DISK_CACHE_TTL_MS) {
      return { bytes: this.diskCache.bytes, files: this.diskCache.files };
    }
    let bytes = 0;
    let files = 0;
    try {
      const output = await this.runFind(sandbox, ['.', '-type', 'f', '-printf', '%s\n']);
      for (const line of output.split('\n')) {
        if (!line) continue;
        const size = Number.parseInt(line, 10);
        if (!Number.isFinite(size)) continue;
        bytes += size;
        files += 1;
        if (files >= 50_000) break;
      }
    } catch {
      return this.diskCache ? { bytes: this.diskCache.bytes, files: this.diskCache.files } : { bytes: 0, files: 0 };
    }
    this.diskCache = { bytes, files, at: Date.now() };
    return { bytes, files };
  }

  private invalidateRemoteDisk(): void {
    this.diskCache = null;
  }

  private async ensureRemoteDiskBudget(sandbox: Sandbox, additionalBytes: number): Promise<void> {
    if (additionalBytes <= 0) return;
    const usage = await this.remoteDiskUsage(sandbox);
    if (usage.bytes + additionalBytes > this.limits.maxDiskBytes) {
      throw new WorkspaceError(
        'quota_exceeded',
        `Workspace disk quota exceeded (${usage.bytes + additionalBytes} > ${this.limits.maxDiskBytes} bytes).`,
      );
    }
  }

  // ─── Filesystem ──────────────────────────────────────────────────────

  async list(relPath = ''): Promise<WorkspaceFileEntry[]> {
    const sandbox = await this.ensureSandbox();
    const dir = await this.resolveRemoteDirectory(sandbox, relPath);
    let output: string;
    try {
      output = await this.runFind(sandbox, ['.', '-maxdepth', '1', '-mindepth', '1', '-printf', '%f\t%y\t%s\t%T@\n'], dir.full);
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      return this.listFallback(sandbox, dir);
    }
    const out: WorkspaceFileEntry[] = [];
    for (const line of output.split('\n')) {
      if (!line || out.length >= MAX_LIST_ENTRIES) continue;
      const [name, type, sizeRaw, mtimeRaw] = line.split('\t');
      if (!name) continue;
      const size = Number.parseInt(sizeRaw ?? '0', 10);
      const mtime = Number.parseFloat(mtimeRaw ?? '0');
      const kind: WorkspaceFileEntry['kind'] = type === 'd' ? 'directory' : type === 'f' ? 'file' : type === 'l' ? 'symlink' : 'other';
      out.push({
        path: dir.rel ? `${dir.rel}/${name}` : name,
        name,
        kind,
        size: kind === 'file' && Number.isFinite(size) ? size : 0,
        mtimeMs: Number.isFinite(mtime) ? mtime * 1000 : 0,
      });
    }
    out.sort((a, b) => {
      if (a.kind === 'directory' && b.kind !== 'directory') return -1;
      if (a.kind !== 'directory' && b.kind === 'directory') return 1;
      return a.name.localeCompare(b.name);
    });
    return out;
  }

  private async listFallback(sandbox: Sandbox, dir: ResolvedRemotePath): Promise<WorkspaceFileEntry[]> {
    try {
      const entries = await sandbox.fs.readdir(dir.full, { withFileTypes: true });
      return entries.slice(0, MAX_LIST_ENTRIES).map((entry): WorkspaceFileEntry => ({
        path: dir.rel ? `${dir.rel}/${entry.name}` : entry.name,
        name: entry.name,
        kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other',
        size: 0,
        mtimeMs: 0,
      })).sort((a, b) => {
        if (a.kind === 'directory' && b.kind !== 'directory') return -1;
        if (a.kind !== 'directory' && b.kind === 'directory') return 1;
        return a.name.localeCompare(b.name);
      });
    } catch (error) {
      throw mapFsError(error, dir.rel, 'list');
    }
  }

  private async fileLooksBinaryRemote(sandbox: Sandbox, full: string): Promise<boolean> {
    try {
      const finished = await sandbox.runCommand({ cmd: 'head', args: ['-c', '8000', '--', full], timeoutMs: 10_000 });
      const text = await finished.stdout();
      return text.includes('\u0000');
    } catch {
      return false;
    }
  }

  async stat(relPath: string): Promise<WorkspaceStat | null> {
    const sandbox = await this.ensureSandbox();
    const target = this.resolveRel(relPath);
    if (!target.rel) return { path: '', kind: 'directory', size: 0, mtimeMs: Date.now(), binary: false };
    await this.assertContained(sandbox, target.full, target.rel);
    let info: { isDirectory(): boolean; isFile(): boolean; size: number; mtimeMs: number };
    try {
      info = await sandbox.fs.stat(target.full);
    } catch {
      return null;
    }
    if (info.isDirectory()) return { path: target.rel, kind: 'directory', size: 0, mtimeMs: info.mtimeMs, binary: false };
    if (!info.isFile()) return { path: target.rel, kind: 'other', size: info.size, mtimeMs: info.mtimeMs, binary: false };
    return {
      path: target.rel,
      kind: 'file',
      size: info.size,
      mtimeMs: info.mtimeMs,
      binary: await this.fileLooksBinaryRemote(sandbox, target.full),
    };
  }

  async readText(relPath: string, options: { offset?: number; limit?: number } = {}): Promise<WorkspaceReadResult> {
    const sandbox = await this.ensureSandbox();
    const target = this.resolveRel(relPath, { allowRoot: false });
    await this.assertContained(sandbox, target.full, target.rel);
    let info: { isFile(): boolean; size: number; mtimeMs: number };
    try {
      info = await sandbox.fs.stat(target.full);
    } catch (error) {
      throw mapFsError(error, target.rel, 'read');
    }
    if (!info.isFile()) throw new WorkspaceError('invalid_input', `"${target.rel}" is not a file.`);
    const readLimit = Math.min(info.size, this.limits.maxFileBytes);
    let bytes: Buffer;
    try {
      bytes = readLimit > 0 ? await this.readPrefixBytes(sandbox, target.full, readLimit) : Buffer.alloc(0);
    } catch (error) {
      throw mapFsError(error, target.rel, 'read');
    }
    this.emit({ type: 'file.read', data: { path: target.rel, bytes: bytes.byteLength } });
    if (looksBinaryBytes(bytes)) {
      return { path: target.rel, binary: true, bytes: info.size, mimeType: mimeFor(target.rel), mtimeMs: info.mtimeMs };
    }
    let content = bytes.toString('utf8');
    const overLimit = info.size > this.limits.maxFileBytes;
    if (overLimit) {
      const lastNewline = content.lastIndexOf('\n');
      if (lastNewline > 0) content = content.slice(0, lastNewline);
    }
    const totalLines = content.length === 0 ? 0 : content.split('\n').length;
    const requestedOffset = Number.isFinite(options.offset) ? Math.max(1, Math.trunc(options.offset!)) : 1;
    const requestedLimit = Number.isFinite(options.limit)
      ? Math.max(1, Math.min(MAX_READ_LINES, Math.trunc(options.limit!)))
      : DEFAULT_READ_LINES;
    const startLine = totalLines === 0 ? 0 : Math.min(requestedOffset, totalLines);
    const endLine = totalLines === 0 ? 0 : Math.min(totalLines, startLine + requestedLimit - 1);
    const lines = content.split('\n');
    const selected = lines.slice(Math.max(0, startLine - 1), endLine).join('\n');
    const truncated = overLimit || endLine < totalLines || requestedOffset > 1;
    const nextOffset = overLimit ? totalLines + 1 : endLine < totalLines ? endLine + 1 : null;
    return {
      path: target.rel,
      content: selected,
      bytes: info.size,
      totalLines,
      startLine,
      endLine,
      truncated,
      nextOffset,
      binary: false,
      revision: revisionOf(bytes),
      mtimeMs: info.mtimeMs,
    };
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const sandbox = await this.ensureSandbox();
    const target = this.resolveRel(relPath, { allowRoot: false });
    await this.assertContained(sandbox, target.full, target.rel);
    let info: { isFile(): boolean; size: number };
    try {
      info = await sandbox.fs.stat(target.full);
    } catch (error) {
      throw mapFsError(error, target.rel, 'read');
    }
    if (!info.isFile()) throw new WorkspaceError('invalid_input', `"${target.rel}" is not a file.`);
    if (info.size > this.limits.maxFileBytes) {
      throw new WorkspaceError('quota_exceeded', `File "${target.rel}" exceeds the workspace read limit of ${this.limits.maxFileBytes} bytes.`);
    }
    const buffer = await sandbox.readFileToBuffer({ path: target.full });
    if (!buffer) throw new WorkspaceError('not_found', `File "${target.rel}" was not found.`);
    return new Uint8Array(buffer);
  }

  private async writeBytes(relPath: string, bytes: Uint8Array, expectedRevision?: string): Promise<WorkspaceFileWrite> {
    if (bytes.byteLength > this.limits.maxFileBytes) {
      throw new WorkspaceError('quota_exceeded', `File exceeds the workspace file limit of ${this.limits.maxFileBytes} bytes.`);
    }
    const sandbox = await this.ensureSandbox();
    const target = this.resolveRel(relPath, { allowRoot: false });
    await this.assertContained(sandbox, target.full, target.rel);
    let existed = false;
    let oldSize = 0;
    const existing = await sandbox.fs.stat(target.full).catch(() => null);
    if (existing) {
      if (existing.isDirectory()) throw new WorkspaceError('invalid_input', `"${target.rel}" is a directory.`);
      existed = true;
      oldSize = existing.size;
      if (expectedRevision !== undefined) {
        const currentBytes = await this.readPrefixBytes(sandbox, target.full, Math.min(existing.size, this.limits.maxFileBytes));
        if (revisionOf(currentBytes) !== expectedRevision) {
          throw new WorkspaceError('invalid_input', `Revision mismatch for "${target.rel}": the file changed since it was read. Re-read it before writing.`);
        }
      }
    } else if (expectedRevision !== undefined) {
      throw new WorkspaceError('invalid_input', `Revision check failed for "${target.rel}": the file does not exist.`);
    }
    await this.ensureRemoteDiskBudget(sandbox, bytes.byteLength - oldSize);
    try {
      await sandbox.fs.mkdir(path.posix.dirname(target.full), { recursive: true });
      await sandbox.fs.writeFile(target.full, bytes);
    } catch (error) {
      throw mapFsError(error, target.rel, 'write');
    }
    this.invalidateRemoteDisk();
    const after = await sandbox.fs.stat(target.full).catch(() => null);
    this.emit({ type: 'file.written', data: { path: target.rel, bytes: bytes.byteLength, created: !existed } });
    return {
      path: target.rel,
      bytes: bytes.byteLength,
      created: !existed,
      mtimeMs: after?.mtimeMs ?? Date.now(),
      revision: revisionOf(bytes),
    };
  }

  async writeText(relPath: string, content: string, options: { expectedRevision?: string } = {}): Promise<WorkspaceFileWrite> {
    return this.writeBytes(relPath, new TextEncoder().encode(content), options.expectedRevision);
  }

  async writeBinary(relPath: string, bytes: Uint8Array): Promise<WorkspaceFileWrite> {
    return this.writeBytes(relPath, bytes);
  }

  async mkdir(relPath: string, options: { recursive?: boolean } = {}): Promise<void> {
    const sandbox = await this.ensureSandbox();
    const target = this.resolveRel(relPath, { allowRoot: false });
    await this.assertContained(sandbox, target.full, target.rel);
    const existing = await sandbox.fs.lstat(target.full).catch(() => null);
    if (existing) {
      if (existing.isDirectory()) return;
      throw new WorkspaceError('already_exists', `"${target.rel}" already exists as a file.`);
    }
    if (options.recursive !== true) {
      const parent = await sandbox.fs.stat(path.posix.dirname(target.full)).catch(() => null);
      if (!parent || !parent.isDirectory()) {
        throw new WorkspaceError('not_found', `Parent directory for "${target.rel}" does not exist.`);
      }
    }
    try {
      await sandbox.fs.mkdir(target.full, { recursive: options.recursive === true });
    } catch (error) {
      throw mapFsError(error, target.rel, 'create');
    }
  }

  async remove(relPath: string, options: { recursive?: boolean } = {}): Promise<void> {
    const sandbox = await this.ensureSandbox();
    const target = this.resolveRel(relPath);
    if (!target.rel) throw new WorkspaceError('invalid_input', 'Refusing to remove the workspace root.');
    await this.assertContained(sandbox, target.full, target.rel);
    let stat: { isDirectory(): boolean };
    try {
      stat = await sandbox.fs.lstat(target.full);
    } catch (error) {
      throw mapFsError(error, target.rel, 'remove');
    }
    try {
      if (stat.isDirectory()) {
        if (options.recursive !== true) {
          const children = await sandbox.fs.readdir(target.full);
          if (children.length > 0) {
            throw new WorkspaceError('invalid_input', `"${target.rel}" is a non-empty directory; set recursive to remove it.`);
          }
        }
        await sandbox.fs.rm(target.full, { recursive: options.recursive === true, force: false });
      } else {
        await sandbox.fs.unlink(target.full);
      }
    } catch (error) {
      throw mapFsError(error, target.rel, 'remove');
    }
    this.invalidateRemoteDisk();
    this.emit({ type: 'file.removed', data: { path: target.rel, recursive: options.recursive === true } });
  }

  async rename(fromPath: string, toPath: string): Promise<void> {
    const sandbox = await this.ensureSandbox();
    const from = this.resolveRel(fromPath);
    const to = this.resolveRel(toPath);
    if (!from.rel || !to.rel) throw new WorkspaceError('invalid_input', 'Rename needs file paths, not the workspace root.');
    if (from.full === to.full) return;
    await this.assertContained(sandbox, from.full, from.rel);
    await this.assertContained(sandbox, to.full, to.rel);
    const source = await sandbox.fs.lstat(from.full).catch(() => null);
    if (!source) throw new WorkspaceError('not_found', `"${from.rel}" was not found.`);
    const destination = await sandbox.fs.lstat(to.full).catch(() => null);
    if (destination) throw new WorkspaceError('already_exists', `"${to.rel}" already exists; rename will not overwrite it.`);
    try {
      await sandbox.fs.mkdir(path.posix.dirname(to.full), { recursive: true });
      await sandbox.fs.rename(from.full, to.full);
    } catch (error) {
      throw mapFsError(error, to.rel, 'rename');
    }
    this.invalidateRemoteDisk();
    this.emit({ type: 'file.renamed', data: { from: from.rel, to: to.rel } });
  }

  async search(
    query: string,
    options: { maxMatches?: number; caseSensitive?: boolean; path?: string } = {},
  ): Promise<WorkspaceSearchResult> {
    const needle = query.trim();
    if (!needle) throw new WorkspaceError('invalid_input', 'Search query cannot be empty.');
    const maxMatches = Math.max(1, Math.min(MAX_SEARCH_MATCHES, options.maxMatches ?? 100));
    const sandbox = await this.ensureSandbox();
    const scoped = options.path ? await this.resolveRemoteDirectory(sandbox, options.path) : null;
    const args = ['-rInI'];
    if (options.caseSensitive !== true) args.push('-i');
    for (const excluded of ['.git', 'node_modules', '.cache', '__pycache__', '.venv', 'venv']) {
      args.push(`--exclude-dir=${excluded}`);
    }
    args.push('--', needle, scoped?.rel || '.');
    let finished: CommandFinished;
    try {
      finished = await sandbox.runCommand({ cmd: 'grep', args, cwd: REMOTE_WORKSPACE_ROOT, timeoutMs: 30_000 });
    } catch (error) {
      throw new WorkspaceError('invalid_input', `Remote search failed: ${errorMessage(error).slice(0, 200)}`);
    }
    const stdout = await finished.stdout();
    if (finished.exitCode !== 0 && finished.exitCode !== 1 && !stdout) {
      const stderr = await finished.stderr();
      throw new WorkspaceError('invalid_input', `Remote search failed: ${stderr.slice(0, 200)}`);
    }
    const matches: WorkspaceSearchResult['matches'] = [];
    let truncated = false;
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const match = /^(.*?):(\d+):(.*)$/.exec(line);
      if (!match) continue;
      const rel = match[1] ?? '';
      const lineNumber = Number.parseInt(match[2] ?? '0', 10);
      const text = (match[3] ?? '').trim().slice(0, 300);
      if (!rel) continue;
      matches.push({ path: rel.replace(/^\.\//, ''), line: Number.isFinite(lineNumber) ? lineNumber : 1, text });
      if (matches.length >= maxMatches) { truncated = true; break; }
    }
    const usage = await this.remoteDiskUsage(sandbox);
    return { query: needle, matches, truncated, filesScanned: usage.files };
  }

  watch(listener: (event: { type: 'change' | 'rename'; path: string }) => void): () => void {
    let closed = false;
    let polling = false;
    let previous: Map<string, string> | null = null;
    const poll = async (): Promise<void> => {
      if (closed || polling) return;
      polling = true;
      try {
        const sandbox = await this.ensureSandbox();
        const tree = await this.remoteTree(sandbox);
        const next = new Map<string, string>();
        for (const key of tree.keys()) {
          const first = key.indexOf(':');
          if (first <= 0) continue;
          next.set(key.slice(0, first), key);
        }
        if (previous) {
          let emitted = 0;
          for (const [rel, key] of next) {
            if (emitted >= 50) break;
            const before = previous.get(rel);
            if (before === undefined) { listener({ type: 'rename', path: rel }); emitted += 1; }
            else if (before !== key) { listener({ type: 'change', path: rel }); emitted += 1; }
          }
          for (const rel of previous.keys()) {
            if (emitted >= 50) break;
            if (!next.has(rel)) { listener({ type: 'rename', path: rel }); emitted += 1; }
          }
        }
        previous = next;
      } catch {
        // Watchers poll best-effort; a stopped sandbox must not break the stream.
      } finally {
        polling = false;
      }
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, REMOTE_WATCH_INTERVAL_MS);
    timer.unref?.();
    this.watchTimers.add(timer);
    return () => {
      closed = true;
      clearInterval(timer);
      this.watchTimers.delete(timer);
    };
  }

  // ─── Execution ───────────────────────────────────────────────────────

  private osMeta(): Pick<WorkspaceCommandResult, 'isolation' | 'sandboxAdapter' | 'sandboxEnforced' | 'degradedReason'> {
    return { isolation: 'os', sandboxAdapter: REMOTE_PROVIDER, sandboxEnforced: true, degradedReason: null };
  }

  private refusedMeta(): Pick<WorkspaceCommandResult, 'isolation' | 'sandboxAdapter' | 'sandboxEnforced' | 'degradedReason'> {
    return { isolation: 'refused', sandboxAdapter: 'none', sandboxEnforced: false, degradedReason: this.refusalMessage() };
  }

  private failureResult(
    executionId: string,
    startedAt: number,
    cwdRel: string,
    errorKind: WorkspaceCommandResult['errorKind'],
    message: string,
    meta: Pick<WorkspaceCommandResult, 'isolation' | 'sandboxAdapter' | 'sandboxEnforced' | 'degradedReason'>,
  ): WorkspaceCommandResult {
    this.emit({
      type: 'command.completed',
      executionId,
      data: { status: errorKind === 'timeout' ? 'timeout' : errorKind === 'cancelled' ? 'cancelled' : 'error', errorKind, durationMs: Date.now() - startedAt, sandboxEnforced: meta.sandboxEnforced },
    });
    return {
      executionId,
      status: errorKind === 'timeout' ? 'timeout' : errorKind === 'cancelled' ? 'cancelled' : 'error',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: message,
      truncated: false,
      durationMs: Date.now() - startedAt,
      cwd: cwdRel,
      changedFiles: [],
      steps: [],
      ...meta,
      error: message,
      errorKind,
    };
  }

  async execute(request: WorkspaceCommandRequest): Promise<WorkspaceCommandResult> {
    const startedAt = Date.now();
    const executionId = request.executionId ?? uuidv7();
    const timeout = normalizeShellTimeout(request.timeoutMs, this.limits.timeoutMs);
    const timeoutMs = timeout.ok ? timeout.ms : this.limits.timeoutMs;
    const baseCwdRel = request.cwd !== undefined ? this.resolveRel(request.cwd).rel : this.currentCwdRel;

    if (this.suspended) {
      return this.failureResult(executionId, startedAt, baseCwdRel, 'policy_blocked', 'This workspace is suspended. Resume it before running work.', this.refusedMeta());
    }
    let sandbox: Sandbox;
    try {
      sandbox = await this.ensureSandbox();
    } catch (error) {
      const message = errorMessage(error);
      return this.failureResult(executionId, startedAt, baseCwdRel, 'sandbox_unavailable', message, this.refusedMeta());
    }

    let stageCwdRel: string;
    try {
      stageCwdRel = request.cwd !== undefined ? (await this.resolveRemoteDirectory(sandbox, request.cwd)).rel : this.currentCwdRel;
    } catch (error) {
      const message = errorMessage(error);
      return this.failureResult(executionId, startedAt, baseCwdRel, 'invalid_path', message, this.osMeta());
    }
    const absCwd = stageCwdRel ? `${REMOTE_WORKSPACE_ROOT}/${stageCwdRel}` : REMOTE_WORKSPACE_ROOT;

    let launchEnv: Record<string, string>;
    try {
      launchEnv = { ...validateLaunchEnv(request.env, REMOTE_WORKSPACE_ROOT), HOME: absCwd, LANG: 'C.UTF-8' };
    } catch (error) {
      return this.failureResult(executionId, startedAt, stageCwdRel, 'invalid_input', errorMessage(error), this.osMeta());
    }

    const commandLine = request.executable
      ? [request.executable, ...(request.args ?? [])].map((value) => shellQuote(String(value))).join(' ')
      : (request.command ?? '');
    const displayCommand = request.executable
      ? `${request.executable} ${(request.args ?? []).join(' ')}`.trim()
      : commandLine.trim();
    if (!commandLine.trim()) {
      return this.failureResult(executionId, startedAt, stageCwdRel, 'invalid_input', 'Empty command.', this.osMeta());
    }
    if (commandLine.includes('\0')) {
      return this.failureResult(executionId, startedAt, stageCwdRel, 'invalid_input', 'Command must not contain NUL bytes.', this.osMeta());
    }

    this.emit({ type: 'command.started', executionId, toolCallId: request.toolCallId, data: { command: displayCommand } });

    const beforeTree = await this.remoteTree(sandbox);
    const runStartedAt = Date.now();
    try {
      const stdin = request.stdin !== undefined ? Readable.from([request.stdin]) : undefined;
      const finished = await sandbox.runCommand({
        cmd: 'bash',
        args: ['-lc', commandLine],
        cwd: absCwd,
        env: launchEnv,
        timeoutMs,
        ...(stdin ? { stdin } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      });
      const [stdoutRaw, stderrRaw] = await Promise.all([finished.stdout(), finished.stderr()]);
      const cappedStdout = capText(stdoutRaw, this.limits.maxOutputBytes);
      const cappedStderr = capText(stderrRaw, this.limits.maxOutputBytes);
      const afterTree = await this.remoteTree(sandbox);
      const changedFiles = this.diffTree(beforeTree, afterTree);
      const exitCode = finished.exitCode;
      const elapsed = Date.now() - runStartedAt;
      const timedOut = exitCode !== 0 && elapsed >= timeoutMs - 250;
      const cancelled = request.signal?.aborted === true;
      const ok = exitCode === 0 && !cancelled;
      const status: WorkspaceCommandResult['status'] = cancelled ? 'cancelled' : timedOut ? 'timeout' : ok ? 'success' : 'error';
      const meta = this.osMeta();
      const errorKind: WorkspaceCommandResult['errorKind'] | undefined = cancelled
        ? 'cancelled'
        : timedOut
          ? 'timeout'
          : ok
            ? undefined
            : 'non_zero_exit';
      const message = ok
        ? undefined
        : cancelled
          ? 'Command cancelled.'
          : timedOut
            ? `Command timed out after ${timeoutMs}ms.`
            : (cappedStderr.text.trim() || `Exited with code ${exitCode}`);
      const steps: WorkspaceCommandStep[] = [{
        command: displayCommand,
        status: ok ? 'success' : 'error',
        stdout: cappedStdout.text,
        stderr: cappedStderr.text,
      }];
      const durationMs = Date.now() - startedAt;
      this.emit({
        type: 'command.completed',
        executionId,
        toolCallId: request.toolCallId,
        data: { status, exitCode, durationMs, errorKind, sandboxEnforced: true, isolation: 'os' },
      });
      if (status === 'cancelled') this.emit({ type: 'execution.cancelled', executionId, data: { reason: 'cancelled' } });
      return {
        executionId,
        status,
        exitCode,
        signal: cancelled || timedOut ? 'SIGTERM' : null,
        stdout: cappedStdout.text,
        stderr: cappedStderr.text,
        truncated: cappedStdout.truncated || cappedStderr.truncated,
        durationMs,
        cwd: stageCwdRel,
        changedFiles,
        steps,
        ...meta,
        ...(message ? { error: message } : {}),
        ...(errorKind ? { errorKind } : {}),
      };
    } catch (error) {
      const afterTree = await this.remoteTree(sandbox);
      const changedFiles = this.diffTree(beforeTree, afterTree);
      const elapsed = Date.now() - runStartedAt;
      const cancelled = request.signal?.aborted === true || isAbortError(error);
      const timedOut = !cancelled && (elapsed >= timeoutMs - 250 || /timeout|timed out/i.test(errorMessage(error)));
      const message = cancelled ? 'Command cancelled.' : timedOut ? `Command timed out after ${timeoutMs}ms.` : errorMessage(error);
      const errorKind: WorkspaceCommandResult['errorKind'] = cancelled ? 'cancelled' : timedOut ? 'timeout' : 'launch_failure';
      const status: WorkspaceCommandResult['status'] = cancelled ? 'cancelled' : timedOut ? 'timeout' : 'error';
      const durationMs = Date.now() - startedAt;
      this.emit({
        type: 'command.completed',
        executionId,
        toolCallId: request.toolCallId,
        data: { status, exitCode: null, durationMs, errorKind, sandboxEnforced: true, isolation: 'os' },
      });
      return {
        executionId,
        status,
        exitCode: null,
        signal: cancelled || timedOut ? 'SIGTERM' : null,
        stdout: '',
        stderr: message,
        truncated: false,
        durationMs,
        cwd: stageCwdRel,
        changedFiles,
        steps: [{ command: displayCommand, status: 'error', stdout: '', stderr: message }],
        ...this.osMeta(),
        error: message,
        errorKind,
      };
    }
  }

  // ─── Processes and terminals ─────────────────────────────────────────

  private toProcess(record: RemoteProcessRecord): WorkspaceProcess {
    const previous = this.processStatus.get(record.taskId);
    this.processStatus.set(record.taskId, record.status);
    if (previous === 'running' && record.status !== 'running') {
      this.emit({
        type: 'process.exited',
        data: { processId: record.taskId, status: record.status, exitCode: record.exitCode, signal: record.signal },
      });
    }
    const detectedPorts = record.status === 'running' || record.status === 'exited'
      ? this.scanPreviews(record)
      : detectPortsInText(`${record.stdout}\n${record.stderr}`);
    return {
      processId: record.taskId,
      command: record.command,
      cwd: record.cwd,
      status: record.status,
      pid: null,
      exitCode: record.exitCode,
      signal: record.signal,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      timeoutMs: record.timeoutMs,
      interactive: record.interactive,
      outputSeq: record.outputSeq,
      outputRetained: record.outputRetained,
      attached: record.status === 'running' && this.commands.has(record.taskId),
      ...(record.note ? { note: record.note } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(detectedPorts.length > 0 ? { detectedPorts } : {}),
    };
  }

  private emitExit(record: RemoteProcessRecord): void {
    this.emit({
      type: 'process.exited',
      data: { processId: record.taskId, status: record.status, exitCode: record.exitCode, signal: record.signal },
    });
  }

  private trackCommand(record: RemoteProcessRecord, command: Command): void {
    const done = (async () => {
      try {
        const finished = await command.wait();
        record.exitCode = finished.exitCode;
        if (record.status === 'running') {
          record.status = record.cancelRequested ? 'cancelled' : record.timedOut ? 'timed_out' : 'exited';
          record.signal = record.cancelRequested || record.timedOut ? 'SIGTERM' : null;
        }
      } catch (error) {
        if (record.status === 'running') {
          record.status = record.cancelRequested ? 'cancelled' : 'interrupted';
          record.signal = record.cancelRequested ? 'SIGTERM' : null;
          record.error = record.error ?? errorMessage(error).slice(0, 300);
          record.note = record.note ?? 'The sandbox session ended before the process exited normally.';
        }
      } finally {
        if (record.timer) { clearTimeout(record.timer); record.timer = null; }
        record.endedAt = record.endedAt ?? Date.now();
        this.pending.delete(record.taskId);
      }
    })();
    this.pending.set(record.taskId, done);
  }

  private async collectLogs(record: RemoteProcessRecord, command: Command, budgetMs: number): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    timer.unref?.();
    let stdout = '';
    let stderr = '';
    let combined = '';
    let truncated = false;
    try {
      for await (const log of command.logs({ signal: controller.signal })) {
        if (log.stream === 'stderr') {
          const nextStderr = appendBounded(stderr, log.data, REMOTE_OUTPUT_BUFFER_CHARS);
          // An interactive shell writes its prompt and echoed command to stderr;
          // keep the merged stream readable instead of prefixing every chunk.
          const combinedChunk = record.interactive ? log.data : `[stderr] ${log.data}`;
          const nextCombined = appendBounded(combined, combinedChunk, REMOTE_OUTPUT_BUFFER_CHARS);
          stderr = nextStderr.text;
          combined = nextCombined.text;
          truncated = truncated || nextStderr.truncated || nextCombined.truncated;
        } else {
          const nextStdout = appendBounded(stdout, log.data, REMOTE_OUTPUT_BUFFER_CHARS);
          const nextCombined = appendBounded(combined, log.data, REMOTE_OUTPUT_BUFFER_CHARS);
          stdout = nextStdout.text;
          combined = nextCombined.text;
          truncated = truncated || nextStdout.truncated || nextCombined.truncated;
        }
        if (combined.length >= REMOTE_OUTPUT_BUFFER_CHARS) break;
      }
    } catch (error) {
      if (!controller.signal.aborted && !isAbortError(error)) {
        record.note = record.note ?? `Log stream interrupted: ${errorMessage(error).slice(0, 200)}`;
      }
    } finally {
      clearTimeout(timer);
    }
    if (record.interactive) {
      // Bash prints two job-control notices when an interactive shell has a pipe
      // instead of a TTY; they are transport noise, not command output.
      stderr = stripInteractiveShellNoise(stderr);
      combined = stripInteractiveShellNoise(combined);
      const stdoutInfo = extractInteractiveCwd(stdout);
      const stderrInfo = extractInteractiveCwd(stderr);
      const combinedInfo = extractInteractiveCwd(combined);
      stdout = stdoutInfo.text;
      stderr = stderrInfo.text;
      combined = combinedInfo.text;
      const reported = combinedInfo.cwd ?? stdoutInfo.cwd ?? stderrInfo.cwd;
      if (reported !== null) {
        // The shell reports a workspace-relative path while inside the root
        // and an absolute path after `cd`ing elsewhere (which is not tracked).
        let rel: string | null = null;
        if (reported === '') rel = '';
        else if (!reported.startsWith('/')) rel = reported;
        else if (reported === REMOTE_WORKSPACE_ROOT) rel = '';
        else if (reported.startsWith(`${REMOTE_WORKSPACE_ROOT}/`)) rel = reported.slice(REMOTE_WORKSPACE_ROOT.length + 1);
        if (rel !== null) record.cwd = rel;
      }
    }
    if (stdout.length >= record.stdout.length) record.stdout = stdout;
    if (stderr.length >= record.stderr.length) record.stderr = stderr;
    if (combined.length >= record.combined.length) record.combined = combined;
    record.outputSeq = record.combined.length;
    record.outputRetained = !truncated;
  }

  async startProcess(request: WorkspaceProcessStartRequest): Promise<WorkspaceProcess> {
    if (this.suspended) throw new WorkspaceError('policy_blocked', 'This workspace is suspended. Resume it before starting processes.');
    const iso = this.isolation();
    if (!iso.canExecute) {
      throw new WorkspaceError('sandbox_unavailable', iso.refusalReason ?? 'Process execution is unavailable on this host.');
    }
    let sandbox: Sandbox;
    try {
      sandbox = await this.ensureSandbox();
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError('sandbox_unavailable', errorMessage(error));
    }
    const running = [...this.records.values()].filter((record) => record.status === 'running');
    if (running.length >= this.limits.maxProcesses) {
      throw new WorkspaceError('quota_exceeded', `Workspace process limit reached (${this.limits.maxProcesses}). Stop a process before starting another.`);
    }
    const timeout = normalizeShellTimeout(request.timeoutMs, this.limits.timeoutMs);
    const timeoutMs = timeout.ok ? timeout.ms : this.limits.timeoutMs;
    const interactive = request.interactive === true;
    let cwdRel: string;
    try {
      cwdRel = request.cwd !== undefined ? (await this.resolveRemoteDirectory(sandbox, request.cwd)).rel : this.currentCwdRel;
    } catch (error) {
      throw error instanceof WorkspaceError ? error : new WorkspaceError('invalid_path', errorMessage(error));
    }
    const absCwd = cwdRel ? `${REMOTE_WORKSPACE_ROOT}/${cwdRel}` : REMOTE_WORKSPACE_ROOT;
    let env: Record<string, string>;
    try {
      env = { ...validateLaunchEnv(request.env, REMOTE_WORKSPACE_ROOT), HOME: absCwd, LANG: 'C.UTF-8' };
    } catch (error) {
      throw new WorkspaceError('policy_blocked', errorMessage(error));
    }
    const hasCommand = typeof request.command === 'string' && request.command.trim().length > 0;
    let args: string[];
    let displayCommand: string;
    if (interactive) {
      if (hasCommand) {
        args = ['-lc', request.command!.trim()];
        displayCommand = request.command!.trim();
      } else {
        // Skip rc files: they replace PS1/PROMPT_COMMAND and print a noisy
        // `user@host` prompt in a terminal that already has its own chrome.
        args = ['--noprofile', '--norc', '-i'];
        displayCommand = 'bash';
        env.PS1 = '$ ';
        // There is no TTY to measure: without a wide COLUMNS readline
        // horizontally scrolls the echoed command and emits garbled `\r<…`
        // fragments. Let the browser wrap output instead.
        env.TERM = 'xterm-256color';
        env.COLUMNS = '1000';
        env.LINES = '50';
        // A pipe-backed shell has no TTY, so it cannot report its directory with
        // OSC 7. Emit a private marker before each prompt instead — relative to
        // the launch directory so it stays correct inside remapped sandboxes
        // and never leaks the host path. collectLogs strips it and keeps
        // record.cwd in sync for the terminal header.
        env.APCHAT_WORKSPACE_ROOT = absCwd;
        env.PROMPT_COMMAND = 'case "$PWD" in "$APCHAT_WORKSPACE_ROOT") printf "\\033]777;cwd;\\007" ;; "$APCHAT_WORKSPACE_ROOT"/*) printf "\\033]777;cwd;%s\\007" "${PWD#"$APCHAT_WORKSPACE_ROOT"/}" ;; *) printf "\\033]777;cwd;%s\\007" "$PWD" ;; esac';
      }
    } else if (request.executable) {
      args = ['-lc', [request.executable, ...(request.args ?? [])].map((value) => shellQuote(String(value))).join(' ')];
      displayCommand = `${request.executable} ${(request.args ?? []).join(' ')}`.trim();
    } else if (hasCommand) {
      args = ['-lc', request.command!];
      displayCommand = request.command!.trim();
    } else {
      throw new WorkspaceError('invalid_input', 'Background processes need a command.');
    }
    if (displayCommand.includes('\0')) throw new WorkspaceError('invalid_input', 'Command must not contain NUL bytes.');

    let command: Command;
    try {
      command = await sandbox.runCommand({
        cmd: 'bash',
        args,
        cwd: absCwd,
        env,
        detached: true,
        timeoutMs,
        ...(interactive ? { stdin: true as const } : {}),
      });
    } catch (error) {
      throw new WorkspaceError('launch_failure', errorMessage(error).slice(0, 400));
    }
    const record: RemoteProcessRecord = {
      taskId: uuidv7(),
      cmdId: command.cmdId,
      command: displayCommand,
      cwd: cwdRel,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      endedAt: null,
      timeoutMs,
      interactive,
      stdout: '',
      stderr: '',
      combined: '',
      outputSeq: 0,
      outputRetained: true,
      cancelRequested: false,
      timedOut: false,
      logFinal: false,
      timer: null,
    };
    const guard = setTimeout(() => {
      if (record.status !== 'running') return;
      record.timedOut = true;
      void command.kill('SIGKILL').catch(() => undefined);
    }, timeoutMs);
    guard.unref?.();
    record.timer = guard;
    this.records.set(record.taskId, record);
    this.commands.set(record.taskId, command);
    this.processStatus.set(record.taskId, 'running');
    this.trackCommand(record, command);
    this.extendSandboxSession();
    this.emit({
      type: interactive ? 'terminal.started' : 'process.spawned',
      executionId: request.executionId,
      toolCallId: request.toolCallId,
      data: { processId: record.taskId, command: displayCommand, interactive, remote: true },
    });
    return this.toProcess(record);
  }

  listProcesses(): readonly WorkspaceProcess[] {
    return [...this.records.values()].map((record) => this.toProcess(record));
  }

  getProcess(processId: string): WorkspaceProcess | null {
    const record = this.records.get(processId);
    return record ? this.toProcess(record) : null;
  }

  async readProcessLog(
    processId: string,
    options: { offset?: number; limit?: number; stream?: 'stdout' | 'stderr' | 'combined' } = {},
  ): Promise<WorkspaceProcessLog> {
    const record = this.records.get(processId);
    if (!record) throw new WorkspaceError('not_found', 'Process not found.');
    const command = this.commands.get(processId);
    if (command && !record.logFinal && this.sandbox) {
      await this.collectLogs(record, command, record.status === 'running' ? REMOTE_LOG_SNAPSHOT_MS : 5_000);
      if (record.status !== 'running') record.logFinal = true;
    }
    this.scanPreviews(record);
    const stream = options.stream ?? 'combined';
    const offset = Number.isFinite(options.offset) ? Math.max(0, Math.trunc(options.offset!)) : 0;
    const limit = Number.isFinite(options.limit)
      ? Math.max(1, Math.min(REMOTE_LOG_READ_LIMIT, Math.trunc(options.limit!)))
      : 8_000;
    const text = stream === 'stdout' ? record.stdout : stream === 'stderr' ? record.stderr : record.combined;
    const window = shellOutputWindow(text, offset, limit);
    const latest = this.toProcessStatus(record);
    return {
      processId,
      stream,
      text: window.text,
      nextOffset: window.nextOffset,
      omittedTailChars: window.omittedTailChars,
      status: latest,
      outputSeq: record.outputSeq,
      outputRetained: record.outputRetained,
    };
  }

  private toProcessStatus(record: RemoteProcessRecord): WorkspaceProcess['status'] {
    return record.status;
  }

  async writeProcessInput(processId: string, data: string): Promise<WorkspaceProcess> {
    if (typeof data !== 'string' || data.length > 32_768) {
      throw new WorkspaceError('invalid_input', 'Terminal input must be a string under 32 KiB.');
    }
    const record = this.records.get(processId);
    if (!record) throw new WorkspaceError('not_found', 'Process not found.');
    if (record.status !== 'running') throw new WorkspaceError('invalid_input', 'Process is not running.');
    const command = this.commands.get(processId);
    if (!command) throw new WorkspaceError('invalid_input', 'Terminal session is not attached to this process.');
    try {
      await command.writeStdin(data);
    } catch (error) {
      record.error = errorMessage(error).slice(0, 300);
      throw new WorkspaceError('invalid_input', `Terminal input failed: ${record.error}`);
    }
    this.extendSandboxSession();
    this.emit({ type: 'terminal.input', data: { processId, bytes: data.length } });
    return this.toProcess(record);
  }

  async resizeProcess(processId: string, cols: number, rows: number): Promise<WorkspaceProcess> {
    const record = this.records.get(processId);
    if (!record) throw new WorkspaceError('not_found', 'Process not found.');
    const safeCols = Math.max(20, Math.min(500, Math.trunc(cols) || 120));
    const safeRows = Math.max(5, Math.min(200, Math.trunc(rows) || 32));
    // A pipe-backed shell has no TTY geometry; resizing is acknowledged, not applied.
    this.emit({ type: 'terminal.resized', data: { processId, cols: safeCols, rows: safeRows } });
    return this.toProcess(record);
  }

  async stopProcess(processId: string): Promise<WorkspaceProcess> {
    const record = this.records.get(processId);
    if (!record) throw new WorkspaceError('not_found', 'Process not found.');
    record.cancelRequested = true;
    const command = this.commands.get(processId);
    if (record.status === 'running' && command) {
      try {
        await command.kill('SIGTERM');
      } catch (error) {
        record.error = errorMessage(error).slice(0, 300);
      }
      if (record.status === 'running') {
        record.status = 'cancelled';
        record.signal = 'SIGTERM';
        record.endedAt = Date.now();
      }
    }
    if (record.timer) { clearTimeout(record.timer); record.timer = null; }
    this.emit({ type: 'execution.cancelled', data: { processId, status: record.status } });
    return this.toProcess(record);
  }

  async waitForProcessExit(processId: string, timeoutMs: number): Promise<WorkspaceProcess> {
    const record = this.records.get(processId);
    if (!record) throw new WorkspaceError('not_found', 'Process not found.');
    const done = this.pending.get(processId);
    if (done) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const budget = Math.max(1, Math.min(60_000, timeoutMs));
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budget);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    return this.toProcess(record);
  }

  // ─── Previews ────────────────────────────────────────────────────────

  private internalPreviewUrl(port: number): string {
    return `/api/workspaces/${this.workspaceId}/previews/${port}/`;
  }

  private previewUrl(port: number): string {
    // Previews always resolve through the authenticated workspace proxy so the
    // iframe stays same-origin; the proxy forwards to the sandbox domain.
    return this.internalPreviewUrl(port);
  }

  private scanPreviews(record: RemoteProcessRecord): number[] {
    const ports = detectPortsInText(`${record.stdout}\n${record.stderr}`);
    for (const port of ports) {
      let preview = this.previewsByPort.get(port);
      if (!preview) {
        const exposed = this.policy.previewExposed;
        preview = {
          port,
          url: this.internalPreviewUrl(port),
          processId: record.taskId,
          detectedAt: Date.now(),
          exposed,
        };
        this.previewsByPort.set(port, preview);
        this.emit({ type: 'preview.detected', data: { port, processId: record.taskId, exposed } });
      }
      if (preview.exposed && !this.registeredPorts.has(port) && !this.pendingPorts.has(port)) {
        this.pendingPorts.add(port);
        void this.registerPreviewPort(port).catch(() => undefined).finally(() => this.pendingPorts.delete(port));
      }
    }
    return ports;
  }

  private async registerPreviewPort(port: number): Promise<void> {
    const sandbox = await this.ensureSandbox();
    await this.registerPorts(sandbox, [port]);
  }

  private async registerPorts(sandbox: Sandbox, ports: readonly number[]): Promise<void> {
    const next = new Set(this.registeredPorts);
    for (const port of ports) {
      if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
      next.add(port);
    }
    const list = [...next].slice(0, REMOTE_MAX_PORTS);
    try {
      await sandbox.update({ ports: list });
    } catch (error) {
      throw new WorkspaceError('invalid_input', `Could not expose preview port: ${errorMessage(error).slice(0, 200)}`);
    }
    this.registeredPorts.clear();
    for (const port of list) this.registeredPorts.add(port);
  }

  previews(): readonly WorkspacePreview[] {
    for (const record of this.records.values()) {
      if (record.status === 'running' || record.status === 'exited') this.scanPreviews(record);
    }
    return [...this.previewsByPort.values()];
  }

  async exposePreview(port: number, exposed: boolean): Promise<WorkspacePreview> {
    const existing = this.previewsByPort.get(port);
    if (!existing) throw new WorkspaceError('not_found', `No preview was detected on port ${port}. Start the application first.`);
    const sandbox = await this.ensureSandbox();
    if (exposed) {
      await this.registerPorts(sandbox, [port]);
    } else {
      this.registeredPorts.delete(port);
      const remaining = [...this.registeredPorts].slice(0, REMOTE_MAX_PORTS);
      await sandbox.update({ ports: remaining }).catch(() => undefined);
    }
    const next: WorkspacePreview = {
      ...existing,
      exposed,
      url: this.previewUrl(port),
    };
    this.previewsByPort.set(port, next);
    this.emit({ type: 'preview.exposed', data: { port, exposed } });
    return next;
  }

  async previewTarget(port: number): Promise<string | null> {
    const sandbox = this.sandbox;
    if (!sandbox || !this.registeredPorts.has(port)) return null;
    try {
      return sandbox.domain(port);
    } catch {
      return null;
    }
  }

  // ─── Isolation and lifecycle ─────────────────────────────────────────

  isolation(): WorkspaceIsolationReport {
    const config = this.config;
    const base = {
      workspaceId: this.workspaceId,
      platform: 'linux',
      executionProfile: this.policy.executionProfile,
      networkMode: this.policy.networkMode,
      networkAllowlistEnforced: false,
    } as const;
    if (this.destroyed) {
      return {
        ...base,
        adapter: 'none',
        enforced: false,
        filesystemIsolation: false,
        networkIsolation: false,
        processContainment: false,
        detail: 'This workspace runtime was destroyed.',
        ptyAvailable: false,
        ptyDetail: 'Interactive terminals are unavailable after workspace deletion.',
        canExecute: false,
        refusalReason: 'This workspace runtime was destroyed.',
      };
    }
    if (!config.available) {
      const detail = `No local OS sandbox is available on this host, and remote Vercel Sandbox is unavailable: ${config.detail}`;
      return {
        ...base,
        adapter: 'none',
        enforced: false,
        filesystemIsolation: false,
        networkIsolation: false,
        processContainment: false,
        detail,
        ptyAvailable: false,
        ptyDetail: 'Interactive terminals need an enforced sandbox backend.',
        canExecute: false,
        refusalReason: `Isolated execution needs an enforced OS sandbox. This host reports: ${detail}`,
      };
    }
    if (this.failure && this.failure.expiresAt > Date.now()) {
      const detail = `Remote Vercel Sandbox is not available yet: ${this.failure.message}`;
      return {
        ...base,
        adapter: 'none',
        enforced: false,
        filesystemIsolation: false,
        networkIsolation: false,
        processContainment: false,
        detail,
        ptyAvailable: false,
        ptyDetail: 'Interactive terminals need a running Vercel Sandbox session.',
        canExecute: false,
        refusalReason: `Isolated execution needs an enforced OS sandbox. This host reports: ${detail}`,
      };
    }
    const restricted = this.policy.networkMode === 'restricted';
    return {
      ...base,
      adapter: REMOTE_PROVIDER,
      enforced: true,
      filesystemIsolation: true,
      networkIsolation: restricted,
      processContainment: true,
      detail: `Processes run inside a Vercel Sandbox Linux microVM with a separate kernel boundary, private filesystem and ${restricted ? 'deny-all network firewall' : 'open network egress'}. Authentication: ${config.auth === 'access-token' ? 'Vercel access token' : 'Vercel OIDC'}.`,
      ptyAvailable: true,
      ptyDetail: 'Interactive terminals run a line-mode shell inside the Vercel Sandbox microVM over stdin/stdout (no host TTY).',
      canExecute: true,
      refusalReason: null,
    };
  }

  health(): WorkspaceHealth {
    const processes = [...this.records.values()];
    let rootExists = false;
    if (!this.destroyed) {
      try {
        rootExists = this.sandbox !== null || this.config.available;
      } catch {
        rootExists = false;
      }
    }
    return {
      workspaceId: this.workspaceId,
      status: this.suspended ? 'suspended' : 'active',
      rootExists,
      processCount: processes.length,
      runningProcesses: processes.filter((record) => record.status === 'running').length,
      isolation: this.isolation(),
      checkedAt: Date.now(),
    };
  }

  suspend(): void {
    this.suspended = true;
    for (const record of this.records.values()) {
      if (record.status !== 'running') continue;
      record.cancelRequested = true;
      const command = this.commands.get(record.taskId);
      if (command) void command.kill('SIGTERM').catch(() => undefined);
    }
    this.emit({ type: 'workspace.suspended' });
  }

  resume(): void {
    this.suspended = false;
    this.emit({ type: 'workspace.resumed' });
  }

  async snapshot(label?: string): Promise<WorkspaceSnapshot> {
    const sandbox = await this.ensureSandbox();
    const snapshotId = `snap-${Date.now()}-${uuidv7().slice(-8)}`;
    const tree = await this.remoteTree(sandbox);
    const tarPath = `${REMOTE_SNAPSHOT_DIR}/${snapshotId}.tar.gz`;
    try {
      await sandbox.fs.mkdir(REMOTE_SNAPSHOT_DIR, { recursive: true });
    } catch {
      // Directory creation may fail if the session already exists with the directory present.
    }
    const excludeArgs = [...SNAPSHOT_EXCLUDES].flatMap((name) => [`--exclude=${name}`]);
    const tar = await sandbox.runCommand({
      cmd: 'tar',
      args: ['-czf', tarPath, ...excludeArgs, '-C', REMOTE_WORKSPACE_ROOT, '.'],
      cwd: '/',
      timeoutMs: 120_000,
    });
    if (tar.exitCode !== 0) {
      const stderr = await tar.stderr();
      throw new WorkspaceError('invalid_input', `Snapshot failed: ${stderr.slice(0, 300) || `exit ${tar.exitCode}`}`);
    }
    let files = 0;
    let bytes = 0;
    for (const key of tree.keys()) {
      const mtimeSep = key.lastIndexOf(':');
      const sizeSep = mtimeSep > 0 ? key.lastIndexOf(':', mtimeSep - 1) : -1;
      if (sizeSep <= 0) continue;
      const rel = key.slice(0, sizeSep);
      if (!rel || isExcludedSnapshotPath(rel)) continue;
      const size = Number.parseInt(key.slice(sizeSep + 1, mtimeSep), 10);
      files += 1;
      if (Number.isFinite(size)) bytes += size;
    }
    const snapshot: WorkspaceSnapshot = {
      snapshotId,
      label: label?.trim().slice(0, 200) || null,
      createdAt: Date.now(),
      files,
      bytes,
      excluded: [...SNAPSHOT_EXCLUDES].sort(),
    };
    await sandbox.fs.writeFile(`${REMOTE_SNAPSHOT_DIR}/${snapshotId}.json`, JSON.stringify(snapshot, null, 2));
    this.emit({ type: 'snapshot.created', data: { snapshotId, files, bytes } });
    return snapshot;
  }

  async listSnapshots(): Promise<readonly WorkspaceSnapshot[]> {
    let sandbox: Sandbox;
    try {
      sandbox = await this.ensureSandbox();
    } catch {
      return [];
    }
    let names: string[] = [];
    try {
      names = await sandbox.fs.readdir(REMOTE_SNAPSHOT_DIR);
    } catch {
      return [];
    }
    const out: WorkspaceSnapshot[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = await sandbox.fs.readFile(`${REMOTE_SNAPSHOT_DIR}/${name}`, 'utf8');
        const parsed = JSON.parse(raw) as WorkspaceSnapshot;
        if (parsed && typeof parsed.snapshotId === 'string') out.push(parsed);
      } catch {
        // Incomplete snapshot metadata is ignored, never guessed.
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  async restore(snapshotId: string): Promise<void> {
    if (!SNAPSHOT_ID_PATTERN.test(snapshotId)) throw new WorkspaceError('invalid_input', 'Invalid snapshot id.');
    const sandbox = await this.ensureSandbox();
    const tarPath = `${REMOTE_SNAPSHOT_DIR}/${snapshotId}.tar.gz`;
    const exists = await sandbox.fs.exists(tarPath).catch(() => false);
    if (!exists) throw new WorkspaceError('not_found', `Snapshot "${snapshotId}" was not found.`);
    const entries = await sandbox.fs.readdir(REMOTE_WORKSPACE_ROOT).catch(() => [] as string[]);
    for (const entry of entries) {
      try {
        await sandbox.fs.rm(`${REMOTE_WORKSPACE_ROOT}/${entry}`, { recursive: true, force: true });
      } catch {
        // Continue clearing as much of the root as possible before extracting.
      }
    }
    const tar = await sandbox.runCommand({
      cmd: 'tar',
      args: ['-xzf', tarPath, '-C', REMOTE_WORKSPACE_ROOT],
      cwd: '/',
      timeoutMs: 120_000,
    });
    if (tar.exitCode !== 0) {
      const stderr = await tar.stderr();
      throw new WorkspaceError('invalid_input', `Restore failed: ${stderr.slice(0, 300) || `exit ${tar.exitCode}`}`);
    }
    this.invalidateRemoteDisk();
    this.emit({ type: 'snapshot.restored', data: { snapshotId } });
  }

  async fork(newWorkspaceId: string, newWorkspaceDir: string): Promise<WorkspaceRuntime> {
    const source = await this.ensureSandbox();
    const child = new VercelSandboxRuntime({
      workspaceId: newWorkspaceId,
      workspaceDir: newWorkspaceDir,
      policy: this.policy,
      limits: this.limits,
      cwd: this.currentCwdRel,
      ...(this.eventSink ? { eventSink: this.eventSink } : {}),
      ...(this.acquireSandbox ? { acquireSandbox: this.acquireSandbox } : {}),
      config: this.config,
    });
    const target = await child.ensureSandbox();
    if (source.name === target.name) return child;
    const archivePath = `${REMOTE_META_ROOT}/fork-${uuidv7().replace(/-/g, '')}.tar.gz`;
    const excludeArgs = [...SNAPSHOT_EXCLUDES].flatMap((name) => [`--exclude=${name}`]);
    const pack = await source.runCommand({
      cmd: 'tar',
      args: ['-czf', archivePath, ...excludeArgs, '-C', REMOTE_WORKSPACE_ROOT, '.'],
      cwd: '/',
      timeoutMs: 120_000,
    });
    if (pack.exitCode !== 0) {
      const stderr = await pack.stderr();
      throw new WorkspaceError('invalid_input', `Fork failed: ${stderr.slice(0, 300) || `exit ${pack.exitCode}`}`);
    }
    try {
      const buffer = await source.readFileToBuffer({ path: archivePath });
      if (!buffer) throw new WorkspaceError('invalid_input', 'Fork archive could not be read.');
      const targetArchive = `${REMOTE_META_ROOT}/fork-in.tar.gz`;
      await target.fs.writeFile(targetArchive, buffer);
      const unpack = await target.runCommand({
        cmd: 'tar',
        args: ['-xzf', targetArchive, '-C', REMOTE_WORKSPACE_ROOT],
        cwd: '/',
        timeoutMs: 120_000,
      });
      if (unpack.exitCode !== 0) {
        const stderr = await unpack.stderr();
        throw new WorkspaceError('invalid_input', `Fork restore failed: ${stderr.slice(0, 300) || `exit ${unpack.exitCode}`}`);
      }
      await target.fs.rm(targetArchive, { force: true }).catch(() => undefined);
    } finally {
      await source.fs.rm(archivePath, { force: true }).catch(() => undefined);
    }
    return child;
  }

  cleanup(): void {
    for (const timer of this.watchTimers) clearInterval(timer);
    this.watchTimers.clear();
    for (const record of this.records.values()) {
      if (record.status !== 'running') continue;
      record.cancelRequested = true;
      if (record.timer) { clearTimeout(record.timer); record.timer = null; }
      const command = this.commands.get(record.taskId);
      if (command) void command.kill('SIGTERM').catch(() => undefined);
      record.status = 'cancelled';
      record.endedAt = Date.now();
    }
    this.commands.clear();
    this.pending.clear();
  }

  destroy(): void {
    this.cleanup();
    this.destroyed = true;
    const sandbox = this.sandbox;
    this.sandbox = null;
    if (sandbox) {
      void sandbox.delete({ deleteOrphanSnapshots: true }).catch(() => undefined);
      return;
    }
    const name = sandboxNameForWorkspace(this.workspaceId);
    const config = this.config;
    if (!config.available) return;
    void (async () => {
      try {
        const { Sandbox: SandboxClass } = await import('@vercel/sandbox');
        const credentials = config.credentials;
        const handle = await SandboxClass.get({
          name,
          ...(credentials ? { token: credentials.token, teamId: credentials.teamId, projectId: credentials.projectId } : {}),
        });
        await handle.delete({ deleteOrphanSnapshots: true });
      } catch {
        // Nothing to delete or deletion is already complete.
      }
    })();
  }

  // ─── Development capabilities ────────────────────────────────────────

  private async remoteRootEntries(sandbox: Sandbox): Promise<Set<string>> {
    try {
      const output = await this.runFind(sandbox, ['.', '-maxdepth', '1', '-mindepth', '1', '-printf', '%f\n']);
      return new Set(output.split('\n').filter(Boolean));
    } catch {
      return new Set();
    }
  }

  private async probeRemoteRuntimes(sandbox: Sandbox): Promise<WorkspaceRuntimeInfo[]> {
    const now = Date.now();
    if (this.runtimesCache && now - this.runtimesCache.at < REMOTE_RUNTIME_CACHE_TTL_MS) return this.runtimesCache.value;
    const ids = new Set<string>([...RUNTIME_PROBES.map((probe) => probe.id), 'tsc', 'vite', 'vitest', 'eslint', 'prettier', 'bun']);
    const list = [...ids];
    const script = [
      'for id in "$@"; do',
      '  p=$(command -v "$id" 2>/dev/null || true)',
      '  if [ -n "$p" ]; then',
      '    v=$("$id" --version 2>&1 | head -n 1 | tr -d "\\r")',
      '    printf "%s\\t%s\\t%s\\n" "$id" "$p" "$v"',
      '  else',
      '    printf "%s\\t\\t\\n" "$id"',
      '  fi',
      'done',
    ].join('\n');
    const found = new Map<string, { path: string | null; version: string | null }>();
    try {
      const finished = await sandbox.runCommand({
        cmd: 'bash',
        args: ['-lc', script, 'apchat-probe', ...list],
        cwd: REMOTE_WORKSPACE_ROOT,
        timeoutMs: 30_000,
      });
      const output = await finished.stdout();
      for (const line of output.split('\n')) {
        const [id, binPath, version] = line.split('\t');
        if (!id) continue;
        found.set(id, { path: binPath?.trim() || null, version: version?.trim().slice(0, 60) || null });
      }
    } catch {
      // Report every runtime as unavailable when the probe command cannot run.
    }
    const value: WorkspaceRuntimeInfo[] = RUNTIME_PROBES.map((probe) => {
      const hit = found.get(probe.id);
      const available = Boolean(hit?.path);
      return { id: probe.id, available, version: available ? hit?.version ?? null : null, path: available ? hit?.path ?? null : null };
    });
    this.runtimesCache = { at: now, value };
    return value;
  }

  private async runtimeAvailable(sandbox: Sandbox, id: string): Promise<boolean> {
    const runtimes = await this.probeRemoteRuntimes(sandbox);
    return runtimes.some((item) => item.id === id && item.available);
  }

  async detectProject(): Promise<WorkspaceProjectProfile> {
    const sandbox = await this.ensureSandbox();
    const entries = await this.remoteRootEntries(sandbox);
    const has = (name: string): boolean => entries.has(name);
    const manifests: string[] = [];
    const ecosystems = new Set<string>();
    const lockfiles: string[] = [];
    const packageManagers: WorkspacePackageManager[] = [];
    const frameworks = new Set<string>();
    const scripts: WorkspaceScriptCommand[] = [];
    let pkg: Record<string, unknown> | null = null;
    let runner: WorkspacePackageManager = 'npm';

    if (has('pnpm-lock.yaml')) { lockfiles.push('pnpm-lock.yaml'); runner = 'pnpm'; }
    else if (has('yarn.lock')) { lockfiles.push('yarn.lock'); runner = 'yarn'; }
    else if (has('bun.lockb') || has('bun.lock')) { lockfiles.push(has('bun.lockb') ? 'bun.lockb' : 'bun.lock'); runner = 'bun'; }
    else if (has('package-lock.json')) { lockfiles.push('package-lock.json'); runner = 'npm'; }

    if (has('package.json')) {
      manifests.push('package.json');
      ecosystems.add('node');
      packageManagers.push(runner);
      try {
        const raw = await sandbox.fs.readFile(`${REMOTE_WORKSPACE_ROOT}/package.json`, 'utf8');
        if (raw.length <= 1_000_000) {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pkg = parsed as Record<string, unknown>;
        }
      } catch {
        // A malformed manifest is reported by the build/test command itself.
      }
      if (pkg && typeof pkg.scripts === 'object' && pkg.scripts !== null && !Array.isArray(pkg.scripts)) {
        for (const [name, value] of Object.entries(pkg.scripts as Record<string, unknown>)) {
          if (typeof value !== 'string') continue;
          const command = name === 'test' && runner !== 'bun'
            ? `${runner} test`
            : name === 'start' && runner !== 'bun'
              ? `${runner} start`
              : `${runner} run ${name}`;
          scripts.push({ name, command });
        }
      }
      const depSets = [pkg?.dependencies, pkg?.devDependencies, pkg?.peerDependencies];
      for (const deps of depSets) {
        if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
        for (const name of Object.keys(deps as Record<string, unknown>)) {
          const framework = FRAMEWORK_BY_PACKAGE[name];
          if (framework) frameworks.add(framework);
        }
      }
    }
    if (!packageManagers.includes('npm') && has('package.json')) packageManagers.push('npm');
    for (const manifest of ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile', 'pytest.ini']) {
      if (!has(manifest)) continue;
      if (!manifests.includes(manifest)) manifests.push(manifest);
      ecosystems.add('python');
    }
    if (ecosystems.has('python')) {
      if (await this.runtimeAvailable(sandbox, 'uv')) packageManagers.push('uv');
      if (await this.runtimeAvailable(sandbox, 'pip3') || await this.runtimeAvailable(sandbox, 'pip')) packageManagers.push('pip');
    }
    for (const [manifest, ecosystem] of [
      ['go.mod', 'go'], ['Cargo.toml', 'rust'], ['pom.xml', 'java'], ['Gemfile', 'ruby'], ['composer.json', 'php'], ['index.html', 'web'],
    ] as const) {
      if (!has(manifest)) continue;
      manifests.push(manifest);
      if (ecosystem !== 'web') ecosystems.add(ecosystem);
    }

    const scriptCommand = (name: string): string | null => scripts.find((script) => script.name === name)?.command ?? null;
    const nodeInstall = scripts.length > 0 || has('package.json') ? `${runner} install` : null;
    const pythonInstall = ecosystems.has('python')
      ? (await this.runtimeAvailable(sandbox, 'uv'))
        ? 'uv pip install --target .python-packages -r requirements.txt'
        : 'pip3 install --target .python-packages -r requirements.txt'
      : null;
    const build = scriptCommand('build')
      ?? (ecosystems.has('node') && (await this.runtimeAvailable(sandbox, 'vite')) && has('vite.config.ts') ? `${runner} exec vite build` : null);
    const test = scriptCommand('test')
      ?? (ecosystems.has('python') && (await this.runtimeAvailable(sandbox, 'pytest')) ? 'pytest -q' : null);
    return {
      workspaceId: this.workspaceId,
      detectedAt: Date.now(),
      manifests,
      ecosystems: [...ecosystems].sort(),
      frameworks: [...frameworks].sort(),
      packageManagers: [...new Set(packageManagers)],
      lockfiles,
      scripts,
      suggested: {
        install: nodeInstall ?? pythonInstall,
        build,
        test,
        lint: scriptCommand('lint'),
        format: scriptCommand('format'),
        dev: scriptCommand('dev') ?? scriptCommand('start') ?? scriptCommand('serve'),
      },
      runtimes: await this.probeRemoteRuntimes(sandbox),
      languageServers: [],
    };
  }

  private validatePackageSpecs(packages: readonly string[] | undefined): string[] {
    if (!packages) return [];
    const out: string[] = [];
    for (const raw of packages) {
      const spec = String(raw).trim();
      if (!spec || spec.startsWith('-') || !PACKAGE_SPEC_PATTERN.test(spec)) {
        throw new WorkspaceError('invalid_input', `Package specifier "${raw}" is not valid.`);
      }
      out.push(spec);
    }
    return out;
  }

  async installDependencies(request: WorkspaceDependencyInstallRequest = {}): Promise<WorkspaceCommandResult> {
    if (!this.policy.allowDependencyInstall) {
      this.emit({ type: 'permission.denied', data: { action: 'dependency.install', reason: 'policy' } });
      throw new WorkspaceError(
        'permission_denied',
        'Dependency installation is disabled for this workspace. Ask the user to enable "Allow dependency installs" in workspace settings.',
      );
    }
    if (this.suspended) throw new WorkspaceError('policy_blocked', 'This workspace is suspended. Resume it before installing dependencies.');
    const sandbox = await this.ensureSandbox();
    const profile = await this.detectProject();
    const requested = request.manager ?? profile.packageManagers[0];
    if (!requested) {
      throw new WorkspaceError('unsupported', 'No supported package manager was detected in this workspace. Add a package manifest or lockfile first.');
    }
    const packages = this.validatePackageSpecs(request.packages);
    const cacheRoot = `${REMOTE_WORKSPACE_ROOT}/.cache`;
    const env: Record<string, string> = {
      XDG_CACHE_HOME: cacheRoot,
      npm_config_cache: `${cacheRoot}/npm`,
      PIP_CACHE_DIR: `${cacheRoot}/pip`,
      PIP_DISABLE_PIP_VERSION_CHECK: '1',
    };
    let executable: string;
    let args: string[];
    switch (requested) {
      case 'npm': executable = 'npm'; args = packages.length > 0 ? ['install', ...packages] : ['install']; break;
      case 'pnpm': executable = 'pnpm'; args = packages.length > 0 ? ['add', ...packages] : ['install']; break;
      case 'yarn': executable = 'yarn'; args = packages.length > 0 ? ['add', ...packages] : ['install']; break;
      case 'bun': executable = 'bun'; args = packages.length > 0 ? ['add', ...packages] : ['install']; break;
      case 'pip':
        executable = (await this.runtimeAvailable(sandbox, 'pip3')) ? 'pip3' : 'pip';
        args = packages.length > 0
          ? ['install', '--target', '.python-packages', ...packages]
          : ['install', '--target', '.python-packages', '-r', 'requirements.txt'];
        break;
      case 'uv':
        executable = 'uv';
        args = packages.length > 0
          ? ['pip', 'install', '--target', '.python-packages', ...packages]
          : ['pip', 'install', '--target', '.python-packages', '-r', 'requirements.txt'];
        break;
      default:
        throw new WorkspaceError('unsupported', `Package manager "${String(requested)}" is not supported.`);
    }
    if (!(await this.runtimeAvailable(sandbox, executable))) {
      throw new WorkspaceError('unsupported', `Package manager "${executable}" is not installed in the sandbox image.`);
    }
    this.emit({ type: 'dependency.install_started', executionId: request.executionId, toolCallId: request.toolCallId, data: { manager: requested, packages, networkMode: this.policy.networkMode, remote: true } });
    const result = await this.execute({
      executable,
      args,
      env,
      timeoutMs: Math.min(request.timeoutMs ?? 300_000, 10 * 60_000),
      executionId: request.executionId,
      toolCallId: request.toolCallId,
    });
    const verified = result.status === 'success' && (
      await sandbox.fs.exists(`${REMOTE_WORKSPACE_ROOT}/node_modules`).catch(() => false)
      || await sandbox.fs.exists(`${REMOTE_WORKSPACE_ROOT}/.python-packages`).catch(() => false)
      || packages.length === 0
    );
    this.emit({
      type: 'dependency.install_completed',
      executionId: result.executionId,
      toolCallId: request.toolCallId,
      data: { manager: requested, status: result.status, exitCode: result.exitCode, verified, networkMode: this.policy.networkMode, remote: true },
    });
    return result;
  }

  async runTask(request: WorkspaceDevTaskRequest): Promise<WorkspaceCommandResult> {
    if (request.task === 'install') return this.installDependencies({ timeoutMs: request.timeoutMs, executionId: request.executionId, toolCallId: request.toolCallId });
    if (request.task === 'dev') {
      throw new WorkspaceError('invalid_input', 'A development server is long-running. Read the suggested dev command from workspace_project and start it with startProcess.');
    }
    const profile = await this.detectProject();
    const command = profile.suggested[request.task];
    if (!command) {
      throw new WorkspaceError('unsupported', `No ${request.task} command was detected for this project. Run workspace_project to inspect the manifests and scripts.`);
    }
    if (request.task === 'build' || request.task === 'test') {
      this.emit({ type: `${request.task}.started`, executionId: request.executionId, toolCallId: request.toolCallId, data: { command, remote: true } });
    }
    const result = await this.execute({
      command,
      timeoutMs: request.timeoutMs,
      executionId: request.executionId,
      toolCallId: request.toolCallId,
    });
    if (request.task === 'build' || request.task === 'test') {
      this.emit({
        type: `${request.task}.completed`,
        executionId: result.executionId,
        toolCallId: request.toolCallId,
        data: { command, status: result.status, exitCode: result.exitCode, durationMs: result.durationMs, remote: true },
      });
    }
    return result;
  }

  async lsp(request: WorkspaceLspRequest): Promise<WorkspaceLspResult> {
    void request;
    return {
      available: false,
      state: 'unavailable',
      reason: 'Language-server diagnostics run on the host filesystem and are not available for remote sandbox workspaces yet.',
    };
  }

  async git(
    action: 'status' | 'diff' | 'branch' | 'log' | 'commit',
    options: { path?: string; commitMessage?: string } = {},
  ): Promise<WorkspaceGitResult> {
    const runGit = async (args: readonly string[], env?: Readonly<Record<string, string>>): Promise<WorkspaceGitResult> => {
      const result = await this.execute({ executable: 'git', args, env, timeoutMs: 30_000 });
      return {
        ok: result.status === 'success',
        command: `git ${args.join(' ')}`,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        ...(result.errorKind ? { errorKind: result.errorKind } : {}),
      };
    };
    if (action === 'status') return runGit(['status', '--porcelain=v1', '-b']);
    if (action === 'branch') return runGit(['branch', '--show-current']);
    if (action === 'log') return runGit(['log', '--oneline', '-n', '20']);
    if (action === 'diff') {
      const args = ['diff'];
      if (options.path) {
        const rel = this.resolveRel(options.path).rel;
        if (!rel) throw new WorkspaceError('invalid_input', 'git diff needs a file path, not the workspace root.');
        args.push('--', rel);
      }
      return runGit(args);
    }
    if (action === 'commit') {
      if (!this.policy.allowGitCommit) {
        this.emit({ type: 'permission.denied', data: { action: 'git.commit' } });
        throw new WorkspaceError('permission_denied', 'Git commits are disabled for this workspace. Ask the user to enable "Allow git commits" in workspace settings.');
      }
      const message = (options.commitMessage ?? '').trim();
      if (!message) throw new WorkspaceError('invalid_input', 'A commit message is required.');
      if (message.length > 4_000 || hasControlChars(message)) {
        throw new WorkspaceError('invalid_input', 'Commit message must be plain text up to 4000 characters.');
      }
      const env = {
        GIT_AUTHOR_NAME: 'AP-Chat Agent',
        GIT_AUTHOR_EMAIL: 'agent@ap-chat.local',
        GIT_COMMITTER_NAME: 'AP-Chat Agent',
        GIT_COMMITTER_EMAIL: 'agent@ap-chat.local',
      };
      const staged = await runGit(['add', '-A'], env);
      if (!staged.ok) return staged;
      return runGit(['commit', '-m', message], env);
    }
    throw new WorkspaceError('invalid_input', `Unknown git action "${String(action)}".`);
  }

  async usage(): Promise<WorkspaceUsage> {
    const sandbox = await this.ensureSandbox();
    const disk = await this.remoteDiskUsage(sandbox);
    const processes = [...this.records.values()];
    const running = processes.filter((record) => record.status === 'running');
    return {
      diskBytes: disk.bytes,
      fileCount: disk.files,
      processCount: processes.length,
      runningProcesses: running.length,
      cpuSeconds: null,
      memoryBytes: null,
      limits: this.limits,
      sampledAt: Date.now(),
    };
  }
}
