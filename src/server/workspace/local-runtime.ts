/**
 * Local workspace runtime.
 *
 * Implements the shared workspace contract on AP-Chat's existing server
 * infrastructure instead of adding a second sandbox: process policy and
 * bubblewrap come from `harness/permissions`, process lifecycle from
 * `harness/process-launcher` and `server/shell/server-shell-tasks`, files from
 * the same path confinement rules as the server sandbox. Process logs persist
 * incrementally under the workspace control directory.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolvePathWithinRoot,
  type SafePathResult,
} from '../../harness/execution-policy';
import {
  prepareSandboxLaunch,
  probeSandbox,
  validateLaunchEnv,
  type PreparedProcessLaunch,
} from '../../harness/permissions';
import {
  ProcessCancelledError,
  ProcessTimeoutError,
  runPreparedProcess,
} from '../../harness/process-launcher';
import { HarnessError } from '../../harness/types';
import { uuidv7 } from '../../lib/uuid';
import { parseShellScript, executeShellStages } from '../../sandbox/shell-command';
import {
  createFileShellTaskPersistence,
  normalizeShellTimeout,
  probePtySupport,
  ServerShellTaskStore,
  type ShellTaskRecord,
} from '../shell/server-shell-tasks';
import { parseShellCommand } from '../sandbox/server-sandbox-manager';
import { getLspManager } from '../lsp/runtime';
import { runGrep } from '../../search/grep';
import { WorkspaceRoot } from '../../search/workspace';
import { resolveDependencyCommand } from './provisioning/dependency-commands';
import {
  clampWorkspaceLimits,
  sanitizeWorkspaceEventData,
  WorkspaceError,
  type WorkspaceCommandRequest,
  type WorkspaceCommandResult,
  type WorkspaceCommandStep,
  type WorkspaceDependencyInstallRequest,
  type WorkspaceDevTaskRequest,
  type WorkspaceExecutionEnvironment,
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
} from '../../workspace/types';

export interface LocalWorkspaceRuntimeOptions {
  readonly workspaceId: string;
  /** Control directory for this workspace (logs, snapshots, processes). */
  readonly workspaceDir: string;
  readonly policy: WorkspacePolicy;
  readonly limits?: WorkspaceLimits;
  readonly cwd?: string;
  readonly eventSink?: WorkspaceEventSink;
}

export function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}

export const SNAPSHOT_EXCLUDES: ReadonlySet<string> = new Set([
  'node_modules', '.cache', '__pycache__', '.venv', 'venv', '.turbo',
]);
export const MAX_LIST_ENTRIES = 5_000;
export const MAX_SEARCH_MATCHES = 500;
export const MAX_SEARCH_FILE_BYTES = 1_500_000;
export const MAX_SEARCH_FILES = 4_000;
export const MAX_WALK_FILES = 50_000;
export const DEFAULT_READ_LINES = 500;
export const MAX_READ_LINES = 2_000;
const DISK_CACHE_TTL_MS = 2_000;

export const RUNTIME_PROBES: readonly { id: string; args: readonly string[] }[] = [
  { id: 'node', args: ['--version'] },
  { id: 'npm', args: ['--version'] },
  { id: 'npx', args: ['--version'] },
  { id: 'pnpm', args: ['--version'] },
  { id: 'yarn', args: ['--version'] },
  { id: 'bun', args: ['--version'] },
  { id: 'python3', args: ['--version'] },
  { id: 'pip3', args: ['--version'] },
  { id: 'pip', args: ['--version'] },
  { id: 'uv', args: ['--version'] },
  { id: 'pytest', args: ['--version'] },
  { id: 'git', args: ['--version'] },
  { id: 'go', args: ['version'] },
  { id: 'cargo', args: ['--version'] },
  { id: 'tsc', args: ['--version'] },
  { id: 'vite', args: ['--version'] },
  { id: 'vitest', args: ['--version'] },
  { id: 'eslint', args: ['--version'] },
  { id: 'prettier', args: ['--version'] },
  { id: 'bwrap', args: ['--version'] },
];

export const FRAMEWORK_BY_PACKAGE: Readonly<Record<string, string>> = {
  react: 'react',
  'react-dom': 'react',
  next: 'next',
  vite: 'vite',
  vue: 'vue',
  svelte: 'svelte',
  '@angular/core': 'angular',
  express: 'express',
  fastify: 'fastify',
  koa: 'koa',
  '@nestjs/core': 'nestjs',
  electron: 'electron',
  tailwindcss: 'tailwindcss',
  typescript: 'typescript',
  vitest: 'vitest',
  jest: 'jest',
  playwright: 'playwright',
  '@playwright/test': 'playwright',
  prisma: 'prisma',
  drizzle: 'drizzle',
  '@supabase/supabase-js': 'supabase',
};

export const PACKAGE_SPEC_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\[[a-z0-9_,.-]+\])?(?:(?:==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+-]+|@[A-Za-z0-9._^~-]+)?$/i;

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.sqlite': 'application/vnd.sqlite3',
};

export function mimeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_MIME[ext] ?? 'application/octet-stream';
}

export function looksBinaryBytes(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8_000));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return true;
  }
  return false;
}

export function revisionOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

export function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

export function detectPortsInText(text: string): number[] {
  const ports = new Set<number>();
  const recent = text.length > 200_000 ? text.slice(-200_000) : text;
  const patterns: RegExp[] = [
    /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})/gi,
    /\b(?:port|listening on|server running at)[^\d]{0,20}(\d{4,5})\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of recent.matchAll(pattern)) {
      const port = Number.parseInt(match[1] ?? '', 10);
      if (Number.isFinite(port) && port >= 1024 && port <= 65535) ports.add(port);
    }
  }
  return [...ports];
}

interface ResolvedPath {
  readonly rel: string;
  readonly full: string;
}

interface StageOutcome {
  readonly status: 'success' | 'error';
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly changedFiles: readonly string[];
  readonly error?: string;
  readonly errorKind?: WorkspaceCommandResult['errorKind'];
  readonly truncated: boolean;
}

interface CommandMeta {
  isolation: 'os' | 'trusted-local' | 'refused';
  sandboxAdapter: string;
  sandboxEnforced: boolean;
  degradedReason: string | null;
}

export class LocalWorkspaceRuntime implements WorkspaceRuntime {
  readonly workspaceId: string;
  readonly rootDir: string;
  private readonly workspaceDir: string;
  private readonly policy: WorkspacePolicy;
  private readonly limits: WorkspaceLimits;
  private readonly eventSink?: WorkspaceEventSink;
  private readonly store: ServerShellTaskStore;
  private readonly snapshotsDir: string;
  private readonly processesDir: string;
  private readonly previewsByPort = new Map<number, WorkspacePreview>();
  private readonly processStatus = new Map<string, string>();
  private diskCache: { bytes: number; files: number; at: number } | null = null;
  private currentCwdRel: string;
  private suspended = false;
  private runtimesCache: { at: number; value: WorkspaceRuntimeInfo[] } | null = null;
  private executionEnvironment: WorkspaceExecutionEnvironment | null = null;

  constructor(options: LocalWorkspaceRuntimeOptions) {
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
    this.processesDir = path.join(this.workspaceDir, 'processes');
    this.snapshotsDir = path.join(this.workspaceDir, 'snapshots');
    const rootCandidate = path.join(this.workspaceDir, 'root');
    fs.mkdirSync(rootCandidate, { recursive: true });
    fs.mkdirSync(this.processesDir, { recursive: true });
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
    this.rootDir = fs.realpathSync(rootCandidate);
    this.currentCwdRel = this.normalizeInitialCwd(options.cwd);
    this.store = new ServerShellTaskStore(
      { getOrCreateSession: () => ({ sandboxDir: this.rootDir }) },
      createFileShellTaskPersistence(this.processesDir, {
        persistOutput: true,
        maxLogBytesPerTask: 512 * 1024,
      }),
    );
  }

  private normalizeInitialCwd(cwd: string | undefined): string {
    if (!cwd) return '';
    try {
      const resolved = this.resolvePath(cwd);
      const stat = fs.statSync(resolved.full);
      if (stat.isDirectory()) return resolved.rel;
    } catch {
      // A stale persisted cwd falls back to the workspace root.
    }
    return '';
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

  getExecutionEnvironment(): WorkspaceExecutionEnvironment | null {
    return this.executionEnvironment;
  }

  setExecutionEnvironment(environment: WorkspaceExecutionEnvironment | null): void {
    this.executionEnvironment = environment;
    this.runtimesCache = null;
  }

  private effectiveHostPath(): string {
    const base = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    const entries = this.executionEnvironment?.pathEntries ?? [];
    return entries.length > 0 ? `${entries.join(path.delimiter)}${path.delimiter}${base}` : base;
  }

  private baseMeta(): CommandMeta {
    const isolation = this.isolation();
    if (isolation.executionProfile === 'isolated' && isolation.enforced) {
      return { isolation: 'os', sandboxAdapter: isolation.adapter, sandboxEnforced: true, degradedReason: null };
    }
    if (isolation.executionProfile === 'trusted-local') {
      return {
        isolation: 'trusted-local',
        sandboxAdapter: probeSandbox().adapter,
        sandboxEnforced: false,
        degradedReason: 'Trusted-local execution is enabled for this workspace; policy rules apply but OS isolation is not enforced.',
      };
    }
    return { isolation: 'refused', sandboxAdapter: isolation.adapter, sandboxEnforced: false, degradedReason: isolation.refusalReason };
  }

  // ─── Paths and filesystem ────────────────────────────────────────────

  private resolvePath(rel: string): ResolvedPath {
    if (typeof rel !== 'string') throw new WorkspaceError('invalid_path', 'Path must be a string.');
    if (rel.includes('\0')) throw new WorkspaceError('invalid_path', 'Path contains a NUL byte.');
    const raw = rel.trim();
    if (raw === '' || raw === '.' || raw === './') return { rel: '', full: this.rootDir };
    const unified = raw.replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(unified) || unified.startsWith('//')) {
      throw new WorkspaceError('invalid_path', `Path "${rel}" must be relative to the workspace root.`);
    }
    if (unified.startsWith('/')) {
      throw new WorkspaceError('invalid_path', `Path "${rel}" must be relative to the workspace root.`);
    }
    const abs = path.resolve(this.rootDir, unified);
    const check: SafePathResult = resolvePathWithinRoot(this.rootDir, abs);
    if (!check.ok) {
      throw new WorkspaceError('invalid_path', `Path "${rel}" is outside the workspace: ${check.reason}`);
    }
    const outRel = toPosix(path.relative(this.rootDir, check.path));
    return { rel: outRel, full: check.path };
  }

  private resolveDirectory(rel: string): ResolvedPath {
    const resolved = this.resolvePath(rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.full);
    } catch {
      throw new WorkspaceError('not_found', `Directory "${rel || '.'}" was not found.`);
    }
    if (!stat.isDirectory()) {
      throw new WorkspaceError('invalid_input', `"${rel}" is not a directory.`);
    }
    return resolved;
  }

  private async ensureActive(): Promise<void> {
    if (this.suspended) {
      throw new WorkspaceError('policy_blocked', 'This workspace is suspended. Resume it before running work.');
    }
  }

  private async walkFiles(
    dir: string,
    visit: (fullPath: string, relPath: string, stat: fs.Stats) => boolean | void,
    options: { skipDirs?: ReadonlySet<string>; maxFiles?: number } = {},
  ): Promise<{ files: number; stopped: boolean }> {
    const maxFiles = options.maxFiles ?? MAX_WALK_FILES;
    let files = 0;
    let stopped = false;
    const walk = (current: string, depth: number): void => {
      if (stopped || depth > 24) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (stopped) return;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (options.skipDirs?.has(entry.name)) continue;
          walk(full, depth + 1);
          continue;
        }
        if (entry.isSymbolicLink()) continue;
        if (!entry.isFile()) continue;
        files += 1;
        if (files > maxFiles) {
          stopped = true;
          return;
        }
        try {
          const stat = fs.statSync(full);
          const result = visit(full, toPosix(path.relative(this.rootDir, full)), stat);
          if (result === false) stopped = true;
        } catch {
          // The file disappeared mid-walk.
        }
      }
    };
    walk(dir, 0);
    return { files, stopped };
  }

  private async diskUsage(force = false): Promise<{ bytes: number; files: number }> {
    if (!force && this.diskCache && Date.now() - this.diskCache.at < DISK_CACHE_TTL_MS) {
      return { bytes: this.diskCache.bytes, files: this.diskCache.files };
    }
    let bytes = 0;
    const { files } = await this.walkFiles(this.rootDir, (_full, _rel, stat) => {
      bytes += stat.size;
    });
    this.diskCache = { bytes, files, at: Date.now() };
    return { bytes, files };
  }

  private invalidateDisk(): void {
    this.diskCache = null;
  }

  private async ensureDiskBudget(additionalBytes: number): Promise<void> {
    if (additionalBytes <= 0) return;
    const usage = await this.diskUsage();
    if (usage.bytes + additionalBytes > this.limits.maxDiskBytes) {
      throw new WorkspaceError(
        'quota_exceeded',
        `Workspace disk quota exceeded (${usage.bytes + additionalBytes} > ${this.limits.maxDiskBytes} bytes).`,
      );
    }
  }

  async list(relPath = ''): Promise<WorkspaceFileEntry[]> {
    const resolved = this.resolveDirectory(relPath);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolved.full, { withFileTypes: true });
    } catch {
      throw new WorkspaceError('not_found', `Directory "${relPath || '.'}" cannot be read.`);
    }
    const out: WorkspaceFileEntry[] = [];
    for (const entry of entries.slice(0, MAX_LIST_ENTRIES)) {
      const full = path.join(resolved.full, entry.name);
      const rel = toPosix(path.relative(this.rootDir, full));
      let kind: WorkspaceFileEntry['kind'] = 'other';
      let size = 0;
      let mtimeMs = 0;
      try {
        const stat = fs.lstatSync(full);
        mtimeMs = stat.mtimeMs;
        if (stat.isSymbolicLink()) kind = 'symlink';
        else if (stat.isDirectory()) kind = 'directory';
        else if (stat.isFile()) {
          kind = 'file';
          size = stat.size;
        }
      } catch {
        kind = 'other';
      }
      out.push({ path: rel, name: entry.name, kind, size, mtimeMs });
    }
    out.sort((a, b) => {
      if (a.kind === 'directory' && b.kind !== 'directory') return -1;
      if (a.kind !== 'directory' && b.kind === 'directory') return 1;
      return a.name.localeCompare(b.name);
    });
    return out;
  }

  async stat(relPath: string): Promise<WorkspaceStat | null> {
    const resolved = this.resolvePath(relPath);
    if (!resolved.rel) return { path: '', kind: 'directory', size: 0, mtimeMs: fs.statSync(this.rootDir).mtimeMs, binary: false };
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.full);
    } catch {
      return null;
    }
    if (stat.isDirectory()) return { path: resolved.rel, kind: 'directory', size: 0, mtimeMs: stat.mtimeMs, binary: false };
    if (!stat.isFile()) return { path: resolved.rel, kind: 'other', size: stat.size, mtimeMs: stat.mtimeMs, binary: false };
    const binary = this.fileLooksBinary(resolved.full);
    return { path: resolved.rel, kind: 'file', size: stat.size, mtimeMs: stat.mtimeMs, binary };
  }

  private fileLooksBinary(fullPath: string): boolean {
    let fd: number | null = null;
    try {
      fd = fs.openSync(fullPath, 'r');
      const buffer = Buffer.alloc(8_000);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return looksBinaryBytes(buffer.subarray(0, read));
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* already closed */ }
      }
    }
  }

  async readText(relPath: string, options: { offset?: number; limit?: number } = {}): Promise<WorkspaceReadResult> {
    const resolved = this.resolvePath(relPath);
    if (!resolved.rel) throw new WorkspaceError('invalid_input', 'Cannot read the workspace root as a file.');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.full);
    } catch {
      throw new WorkspaceError('not_found', `File "${resolved.rel}" was not found.`);
    }
    if (!stat.isFile()) throw new WorkspaceError('invalid_input', `"${resolved.rel}" is not a file.`);
    const readLimit = Math.min(stat.size, this.limits.maxFileBytes);
    const buffer = Buffer.alloc(readLimit);
    let bytesRead = 0;
    const fd = fs.openSync(resolved.full, 'r');
    try {
      bytesRead = readLimit > 0 ? fs.readSync(fd, buffer, 0, readLimit, 0) : 0;
    } finally {
      fs.closeSync(fd);
    }
    const bytes = buffer.subarray(0, bytesRead);
    this.emit({ type: 'file.read', data: { path: resolved.rel, bytes: bytesRead } });
    if (looksBinaryBytes(bytes)) {
      return { path: resolved.rel, binary: true, bytes: stat.size, mimeType: mimeFor(resolved.full), mtimeMs: stat.mtimeMs };
    }
    let content = bytes.toString('utf8');
    const overLimit = stat.size > this.limits.maxFileBytes;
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
      path: resolved.rel,
      content: selected,
      bytes: stat.size,
      totalLines,
      startLine,
      endLine,
      truncated,
      nextOffset,
      binary: false,
      revision: overLimit ? revisionOf(bytes) : revisionOf(bytes),
      mtimeMs: stat.mtimeMs,
    };
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const resolved = this.resolvePath(relPath);
    if (!resolved.rel) throw new WorkspaceError('invalid_input', 'Cannot read the workspace root as a file.');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.full);
    } catch {
      throw new WorkspaceError('not_found', `File "${resolved.rel}" was not found.`);
    }
    if (!stat.isFile()) throw new WorkspaceError('invalid_input', `"${resolved.rel}" is not a file.`);
    if (stat.size > this.limits.maxFileBytes) {
      throw new WorkspaceError('quota_exceeded', `File "${resolved.rel}" exceeds the workspace read limit of ${this.limits.maxFileBytes} bytes.`);
    }
    return new Uint8Array(fs.readFileSync(resolved.full));
  }

  private async writeBytes(relPath: string, bytes: Uint8Array, expectedRevision?: string): Promise<WorkspaceFileWrite> {
    if (bytes.byteLength > this.limits.maxFileBytes) {
      throw new WorkspaceError('quota_exceeded', `File exceeds the workspace file limit of ${this.limits.maxFileBytes} bytes.`);
    }
    const resolved = this.resolvePath(relPath);
    if (!resolved.rel) throw new WorkspaceError('invalid_input', 'Cannot write the workspace root as a file.');
    let existed = false;
    let oldSize = 0;
    try {
      const stat = fs.statSync(resolved.full);
      if (stat.isDirectory()) throw new WorkspaceError('invalid_input', `"${resolved.rel}" is a directory.`);
      existed = true;
      oldSize = stat.size;
      if (expectedRevision !== undefined) {
        const current = revisionOf(new Uint8Array(fs.readFileSync(resolved.full)));
        if (current !== expectedRevision) {
          throw new WorkspaceError('invalid_input', `Revision mismatch for "${resolved.rel}": the file changed since it was read. Re-read it before writing.`);
        }
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if (expectedRevision !== undefined) {
        throw new WorkspaceError('invalid_input', `Revision check failed for "${resolved.rel}": the file does not exist.`);
      }
    }
    await this.ensureDiskBudget(bytes.byteLength - oldSize);
    const dir = path.dirname(resolved.full);
    fs.mkdirSync(dir, { recursive: true });
    const temp = path.join(dir, `.apchat-tmp-${process.pid}-${uuidv7()}`);
    try {
      fs.writeFileSync(temp, bytes);
      fs.renameSync(temp, resolved.full);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* already gone */ }
      throw new WorkspaceError('invalid_input', `Could not write "${resolved.rel}": ${error instanceof Error ? error.message : String(error)}`);
    }
    this.invalidateDisk();
    const stat = fs.statSync(resolved.full);
    this.emit({ type: 'file.written', data: { path: resolved.rel, bytes: bytes.byteLength, created: !existed } });
    return { path: resolved.rel, bytes: bytes.byteLength, created: !existed, mtimeMs: stat.mtimeMs, revision: revisionOf(bytes) };
  }

  async writeText(relPath: string, content: string, options: { expectedRevision?: string } = {}): Promise<WorkspaceFileWrite> {
    return this.writeBytes(relPath, new TextEncoder().encode(content), options.expectedRevision);
  }

  async writeBinary(relPath: string, bytes: Uint8Array): Promise<WorkspaceFileWrite> {
    return this.writeBytes(relPath, bytes);
  }

  async mkdir(relPath: string, options: { recursive?: boolean } = {}): Promise<void> {
    const resolved = this.resolvePath(relPath);
    if (!resolved.rel) return;
    if (fs.existsSync(resolved.full)) {
      if (fs.statSync(resolved.full).isDirectory()) return;
      throw new WorkspaceError('already_exists', `"${resolved.rel}" already exists as a file.`);
    }
    if (options.recursive !== true && !fs.existsSync(path.dirname(resolved.full))) {
      throw new WorkspaceError('not_found', `Parent directory for "${resolved.rel}" does not exist.`);
    }
    fs.mkdirSync(resolved.full, { recursive: options.recursive === true });
  }

  async remove(relPath: string, options: { recursive?: boolean } = {}): Promise<void> {
    const resolved = this.resolvePath(relPath);
    if (!resolved.rel) throw new WorkspaceError('invalid_input', 'Refusing to remove the workspace root.');
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved.full);
    } catch {
      throw new WorkspaceError('not_found', `"${resolved.rel}" was not found.`);
    }
    if (stat.isDirectory()) {
      if (options.recursive !== true) {
        const children = fs.readdirSync(resolved.full);
        if (children.length > 0) {
          throw new WorkspaceError('invalid_input', `"${resolved.rel}" is a non-empty directory; set recursive to remove it.`);
        }
      }
      fs.rmSync(resolved.full, { recursive: options.recursive === true, force: false });
    } else {
      fs.unlinkSync(resolved.full);
    }
    this.invalidateDisk();
    this.emit({ type: 'file.removed', data: { path: resolved.rel, recursive: options.recursive === true } });
  }

  async rename(fromPath: string, toPath: string): Promise<void> {
    const from = this.resolvePath(fromPath);
    const to = this.resolvePath(toPath);
    if (!from.rel || !to.rel) throw new WorkspaceError('invalid_input', 'Rename needs file paths, not the workspace root.');
    if (from.full === to.full) return;
    if (!fs.existsSync(from.full)) throw new WorkspaceError('not_found', `"${from.rel}" was not found.`);
    if (fs.existsSync(to.full)) throw new WorkspaceError('already_exists', `"${to.rel}" already exists; rename will not overwrite it.`);
    fs.mkdirSync(path.dirname(to.full), { recursive: true });
    fs.renameSync(from.full, to.full);
    this.invalidateDisk();
    this.emit({ type: 'file.renamed', data: { from: from.rel, to: to.rel } });
  }

  async search(
    query: string,
    options: { maxMatches?: number; caseSensitive?: boolean; path?: string } = {},
  ): Promise<WorkspaceSearchResult> {
    const needle = query.trim();
    if (!needle) throw new WorkspaceError('invalid_input', 'Search query cannot be empty.');
    const maxMatches = Math.max(1, Math.min(MAX_SEARCH_MATCHES, options.maxMatches ?? 100));
    let scope: string | undefined;
    if (options.path) {
      const resolved = this.resolveDirectory(options.path);
      const relative = path.relative(this.rootDir, resolved.full).split(path.sep).join('/');
      if (relative) scope = relative;
    }
    const root = new WorkspaceRoot(this.rootDir, { allowedRoots: [this.rootDir] });
    const report = await runGrep(root, {
      patterns: [needle],
      mode: 'literal',
      caseSensitive: options.caseSensitive === true,
      ...(scope ? { path: scope } : {}),
      includeHidden: false,
      useGitignore: true,
      followSymlinks: false,
      limits: {
        maxMatches,
        maxFileBytes: MAX_SEARCH_FILE_BYTES,
        maxFiles: MAX_SEARCH_FILES,
      },
    });
    const matches: WorkspaceSearchResult['matches'] = report.matches.map((match) => ({
      path: match.path,
      line: match.lineStart,
      text: (match.excerpt.split(/\r?\n/)[0] ?? '').trim().slice(0, 300),
    }));
    return {
      query: needle,
      matches,
      truncated: report.truncated || report.cancelled || report.timedOut || !report.complete,
      filesScanned: report.filesVisited,
    };
  }

  watch(listener: (event: { type: 'change' | 'rename'; path: string }) => void): () => void {
    let watcher: fs.FSWatcher | null = null;
    try {
      watcher = fs.watch(this.rootDir, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        listener({ type: eventType === 'rename' ? 'rename' : 'change', path: String(filename).replace(/\\/g, '/') });
      });
      watcher.on('error', () => { /* watcher errors are non-fatal */ });
    } catch {
      try {
        watcher = fs.watch(this.rootDir, (eventType, filename) => {
          if (!filename) return;
          listener({ type: eventType === 'rename' ? 'rename' : 'change', path: String(filename).replace(/\\/g, '/') });
        });
      } catch {
        watcher = null;
      }
    }
    return () => { try { watcher?.close(); } catch { /* already closed */ } };
  }

  // ─── Isolation and lifecycle ─────────────────────────────────────────

  isolation(): WorkspaceIsolationReport {
    const capability = probeSandbox();
    const pty = probePtySupport();
    const profile = this.policy.executionProfile;
    const usingOs = profile === 'isolated' && capability.enforced;
    const refusalReason = profile === 'isolated' && !capability.enforced
      ? `Isolated execution needs an enforced OS sandbox. This host reports: ${capability.detail}`
      : null;
    return {
      workspaceId: this.workspaceId,
      platform: capability.platform,
      adapter: usingOs ? capability.adapter : 'none',
      enforced: usingOs,
      filesystemIsolation: usingOs && capability.filesystemIsolation,
      networkIsolation: usingOs && this.policy.networkMode === 'restricted' && capability.networkIsolation,
      processContainment: usingOs && capability.processContainment,
      executionProfile: profile,
      networkMode: this.policy.networkMode,
      // bubblewrap cannot enforce a per-host allowlist without an egress proxy.
      networkAllowlistEnforced: false,
      detail: usingOs
        ? capability.detail
        : profile === 'trusted-local'
          ? 'Trusted-local execution is explicitly enabled: process policy and path guards apply, but filesystem, network and process isolation are not enforced.'
          : capability.detail,
      ptyAvailable: pty.available,
      ptyDetail: pty.detail,
      canExecute: profile === 'trusted-local' || capability.enforced,
      refusalReason,
    };
  }

  health(): WorkspaceHealth {
    let rootExists = false;
    try { rootExists = fs.statSync(this.rootDir).isDirectory(); } catch { rootExists = false; }
    const processes = this.store.list(this.workspaceId);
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
    for (const record of this.store.list(this.workspaceId)) {
      if (record.status !== 'running') continue;
      try { this.store.cancel(record.taskId, this.workspaceId); } catch { /* process gone */ }
    }
    this.emit({ type: 'workspace.suspended' });
  }

  resume(): void {
    this.suspended = false;
    this.emit({ type: 'workspace.resumed' });
  }

  async snapshot(label?: string): Promise<WorkspaceSnapshot> {
    const snapshotId = `snap-${Date.now()}-${uuidv7().slice(-8)}`;
    const snapDir = path.join(this.snapshotsDir, snapshotId);
    const destRoot = path.join(snapDir, 'root');
    fs.mkdirSync(snapDir, { recursive: true });
    const excluded = new Set<string>();
    const skippedLinks: string[] = [];
    const filter = (src: string): boolean => {
      const rel = toPosix(path.relative(this.rootDir, src));
      if (!rel || rel === '.') return true;
      const parts = rel.split('/');
      if (parts.some((part) => SNAPSHOT_EXCLUDES.has(part))) {
        for (const part of parts) if (SNAPSHOT_EXCLUDES.has(part)) excluded.add(part);
        return false;
      }
      try {
        const stat = fs.lstatSync(src);
        if (stat.isSymbolicLink()) {
          const inside = resolvePathWithinRoot(this.rootDir, path.resolve(src)).ok;
          if (!inside) { skippedLinks.push(rel); return false; }
        }
      } catch {
        return false;
      }
      return true;
    };
    fs.cpSync(this.rootDir, destRoot, { recursive: true, dereference: false, filter });
    let files = 0;
    let bytes = 0;
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          files += 1;
          try { bytes += fs.statSync(full).size; } catch { /* vanished */ }
        }
      }
    };
    walk(destRoot);
    const snapshot: WorkspaceSnapshot = {
      snapshotId,
      label: label?.trim().slice(0, 200) || null,
      createdAt: Date.now(),
      files,
      bytes,
      excluded: [...excluded, ...skippedLinks.map((link) => `symlink:${link}`)].sort(),
    };
    fs.writeFileSync(path.join(snapDir, 'snapshot.json'), JSON.stringify(snapshot, null, 2));
    this.emit({ type: 'snapshot.created', data: { snapshotId, files, bytes } });
    return snapshot;
  }

  listSnapshots(): readonly WorkspaceSnapshot[] {
    let names: string[] = [];
    try { names = fs.readdirSync(this.snapshotsDir); } catch { return []; }
    const out: WorkspaceSnapshot[] = [];
    for (const name of names) {
      try {
        const raw = fs.readFileSync(path.join(this.snapshotsDir, name, 'snapshot.json'), 'utf-8');
        const parsed = JSON.parse(raw) as WorkspaceSnapshot;
        if (parsed && typeof parsed.snapshotId === 'string') out.push(parsed);
      } catch {
        // Incomplete snapshot directories are ignored, never guessed.
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  async restore(snapshotId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(snapshotId)) {
      throw new WorkspaceError('invalid_input', 'Invalid snapshot id.');
    }
    const snapRoot = path.join(this.snapshotsDir, snapshotId, 'root');
    if (!fs.existsSync(snapRoot)) throw new WorkspaceError('not_found', `Snapshot "${snapshotId}" was not found.`);
    const tmpRoot = path.join(this.workspaceDir, `root.restore-${Date.now()}`);
    const backup = path.join(this.workspaceDir, `root.before-restore-${Date.now()}`);
    fs.cpSync(snapRoot, tmpRoot, { recursive: true, dereference: false });
    fs.renameSync(this.rootDir, backup);
    try {
      fs.renameSync(tmpRoot, this.rootDir);
    } catch (error) {
      fs.renameSync(backup, this.rootDir);
      throw new WorkspaceError('invalid_input', `Restore failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    fs.rmSync(backup, { recursive: true, force: true });
    this.invalidateDisk();
    this.emit({ type: 'snapshot.restored', data: { snapshotId } });
  }

  async fork(newWorkspaceId: string, newWorkspaceDir: string): Promise<WorkspaceRuntime> {
    const child = new LocalWorkspaceRuntime({
      workspaceId: newWorkspaceId,
      workspaceDir: newWorkspaceDir,
      policy: this.policy,
      limits: this.limits,
      eventSink: this.eventSink,
    });
    const filter = (src: string): boolean => {
      try {
        const stat = fs.lstatSync(src);
        if (!stat.isSymbolicLink()) return true;
        const parent = path.dirname(src);
        const target = fs.readlinkSync(src);
        const resolved = path.resolve(parent, target);
        return resolvePathWithinRoot(this.rootDir, resolved).ok;
      } catch {
        return false;
      }
    };
    fs.cpSync(this.rootDir, child.rootDir, { recursive: true, dereference: false, filter });
    return child;
  }

  cleanup(): void {
    for (const record of this.store.list(this.workspaceId)) {
      if (record.status !== 'running') continue;
      try { this.store.cancel(record.taskId, this.workspaceId); } catch { /* already gone */ }
    }
    this.store.dispose();
  }

  // ─── Execution ───────────────────────────────────────────────────────

  private async snapshotTree(): Promise<Map<string, number>> {
    const snapshot = new Map<string, number>();
    await this.walkFiles(
      this.rootDir,
      (_full, rel, stat) => {
        snapshot.set(`${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}`, stat.mtimeMs);
      },
      { skipDirs: new Set(['node_modules', '.git', '.cache', '__pycache__', '.venv', 'venv']), maxFiles: 2_000 },
    );
    return snapshot;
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
    return changed.sort();
  }

  private prepareLaunch(input: {
    executable: string;
    args: readonly string[];
    cwd: string;
    timeoutMs: number;
    env?: Readonly<Record<string, string>>;
    networkAllowed?: boolean;
    isolatedShellCommand?: string;
  }): PreparedProcessLaunch {
    const isolated = this.policy.executionProfile === 'isolated';
    const networkAllowed = input.networkAllowed === true || this.policy.networkMode === 'open';
    return prepareSandboxLaunch({
      profile: isolated ? 'workspace-write' : 'trusted-local',
      command: input.executable,
      args: [...input.args],
      cwd: input.cwd,
      workspaceRoot: this.rootDir,
      networkAllowed,
      timeoutMs: input.timeoutMs,
      requireOsIsolation: isolated,
      env: input.env,
      ...(this.executionEnvironment?.env ? { managedEnv: this.executionEnvironment.env } : {}),
      ...(this.executionEnvironment?.mountPaths ? { managedReadOnlyPaths: this.executionEnvironment.mountPaths } : {}),
      ...(input.isolatedShellCommand !== undefined ? { isolatedShellCommand: input.isolatedShellCommand } : {}),
    });
  }

  private isolatedOsActive(): boolean {
    const report = this.isolation();
    return report.executionProfile === 'isolated' && report.enforced;
  }

  private metaForLaunch(launch: PreparedProcessLaunch): CommandMeta {
    const trusted = launch.isolation !== 'os';
    return {
      isolation: launch.isolation === 'os' ? 'os' : 'trusted-local',
      sandboxAdapter: launch.sandboxAdapter,
      sandboxEnforced: launch.isolation === 'os',
      degradedReason: trusted
        ? (launch.degradedReason ?? this.baseMeta().degradedReason ?? 'Trusted-local execution is enabled for this workspace; OS isolation is not enforced.')
        : null,
    };
  }

  private async runStage(
    command: string,
    stdin: string | undefined,
    cwdRel: string,
    env: Readonly<Record<string, string>>,
    options: { timeoutMs: number; signal?: AbortSignal; networkAllowed?: boolean },
  ): Promise<StageOutcome & { meta: CommandMeta }> {
    const baseMeta = this.baseMeta();
    const realShell = this.isolatedOsActive();
    const parsed = realShell ? null : parseShellCommand(command.trim());
    if (!realShell && !parsed) {
      return {
        status: 'error',
        stdout: '',
        stderr: 'Security Error: Command blocked: shell operators, redirects, chaining and newlines are not allowed in one stage.',
        exitCode: null,
        signal: null,
        changedFiles: [],
        error: 'Shell operators are not valid in a single command stage.',
        errorKind: 'policy_blocked',
        truncated: false,
        meta: baseMeta,
      };
    }
    let cwdFull: string;
    try {
      cwdFull = this.resolveDirectory(cwdRel).full;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: 'error', stdout: '', stderr: message, exitCode: null, signal: null, changedFiles: [], error: message, errorKind: 'invalid_path', truncated: false, meta: baseMeta };
    }
    if (this.policy.executionProfile === 'isolated' && !probeSandbox().enforced) {
      const message = this.isolation().refusalReason ?? 'Isolated execution is unavailable on this host.';
      return { status: 'error', stdout: '', stderr: message, exitCode: null, signal: null, changedFiles: [], error: message, errorKind: 'sandbox_unavailable', truncated: false, meta: baseMeta };
    }
    let launch: PreparedProcessLaunch;
    try {
      launch = realShell
        ? this.prepareLaunch({
            executable: 'bash',
            args: [],
            cwd: cwdFull,
            timeoutMs: options.timeoutMs,
            env,
            networkAllowed: options.networkAllowed,
            isolatedShellCommand: command,
          })
        : this.prepareLaunch({
            executable: parsed!.command,
            args: parsed!.args,
            cwd: cwdFull,
            timeoutMs: options.timeoutMs,
            env,
            networkAllowed: options.networkAllowed,
          });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof HarnessError ? error.code : undefined;
      const errorKind: StageOutcome['errorKind'] = code === 'sandbox_unavailable'
        ? 'sandbox_unavailable'
        : code === 'path_escape'
          ? 'invalid_path'
          : 'permission_denied';
      return { status: 'error', stdout: '', stderr: message, exitCode: null, signal: null, changedFiles: [], error: message, errorKind, truncated: false, meta: baseMeta };
    }
    const meta = this.metaForLaunch(launch);
    const before = await this.snapshotTree();
    try {
      const result = await runPreparedProcess(launch, {
        signal: options.signal,
        stdin,
        timeoutMs: options.timeoutMs,
        maxOutputBytes: this.limits.maxOutputBytes,
        // RLIMIT_NPROC counts every thread of the host user, not the process
        // tree. A low value breaks multi-threaded runtimes such as Node and
        // npm, so managed-process concurrency is enforced in the runtime.
        limits: {
          memoryBytes: this.limits.memoryBytes,
          cpuSeconds: this.limits.cpuSeconds,
        },
      });
      const changed = this.diffTree(before, await this.snapshotTree());
      const ok = result.exitCode === 0;
      const message = ok ? undefined : (result.stderr.trim() || `Exited with code ${result.exitCode ?? 'signal'}`);
      return {
        status: ok ? 'success' : 'error',
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        signal: result.signal,
        changedFiles: changed,
        ...(message ? { error: message } : {}),
        ...(ok ? {} : { errorKind: 'non_zero_exit' as const }),
        truncated: result.truncated,
        meta,
      };
    } catch (error) {
      const changed = this.diffTree(before, await this.snapshotTree());
      if (error instanceof ProcessTimeoutError) {
        return {
          status: 'error',
          stdout: error.stdout,
          stderr: error.stderr,
          exitCode: null,
          signal: 'SIGTERM',
          changedFiles: changed,
          error: error.message,
          errorKind: 'timeout',
          truncated: false,
          meta,
        };
      }
      if (error instanceof ProcessCancelledError) {
        return {
          status: 'error',
          stdout: error.stdout,
          stderr: error.stderr,
          exitCode: null,
          signal: 'SIGTERM',
          changedFiles: changed,
          error: 'Command cancelled.',
          errorKind: 'cancelled',
          truncated: false,
          meta,
        };
      }
      const code = (error as NodeJS.ErrnoException)?.code;
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'error',
        stdout: '',
        stderr: message,
        exitCode: null,
        signal: null,
        changedFiles: changed,
        error: code === 'ENOENT' ? `Executable "${parsed?.command ?? command.trim().split(/\s+/)[0] ?? 'command'}" is not available in this workspace runtime.` : message,
        errorKind: code === 'ENOENT' ? 'launch_failure' : 'launch_failure',
        truncated: false,
        meta,
      };
    }
  }

  async execute(request: WorkspaceCommandRequest): Promise<WorkspaceCommandResult> {
    const startedAt = Date.now();
    const executionId = request.executionId ?? uuidv7();
    const timeout = normalizeShellTimeout(request.timeoutMs, this.limits.timeoutMs);
    const timeoutMs = timeout.ok ? timeout.ms : this.limits.timeoutMs;
    const baseCwdRel = request.cwd !== undefined ? this.resolveDirectory(request.cwd).rel : this.currentCwdRel;
    let stageCwdRel = baseCwdRel;
    let stageEnv: Record<string, string>;
    try {
      stageEnv = validateLaunchEnv(request.env, this.rootDir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.failureResult(executionId, startedAt, baseCwdRel, 'invalid_input', message, this.baseMeta());
    }
    if (this.suspended) {
      return this.failureResult(executionId, startedAt, baseCwdRel, 'policy_blocked', 'This workspace is suspended. Resume it before running work.', this.baseMeta());
    }
    this.emit({ type: 'command.started', executionId, toolCallId: request.toolCallId, data: { command: request.command ?? `${request.executable ?? ''} ${(request.args ?? []).join(' ')}`.trim() } });

    const finalize = (
      result: Omit<WorkspaceCommandResult, 'executionId' | 'durationMs' | 'cwd'>,
      errorKind?: WorkspaceCommandResult['errorKind'],
    ): WorkspaceCommandResult => {
      const durationMs = Date.now() - startedAt;
      this.emit({
        type: 'command.completed',
        executionId,
        toolCallId: request.toolCallId,
        data: { status: result.status, exitCode: result.exitCode, durationMs, errorKind, sandboxEnforced: result.sandboxEnforced, isolation: result.isolation },
      });
      if (result.status === 'cancelled') this.emit({ type: 'execution.cancelled', executionId, data: { reason: errorKind ?? 'cancelled' } });
      return { ...result, executionId, durationMs, cwd: stageCwdRel, ...(errorKind ? { errorKind } : {}) };
    };

    if (request.executable) {
      const quoted = [request.executable, ...(request.args ?? [])]
        .map((value) => `'${value.replace(/'/g, `'\\''`)}'`)
        .join(' ');
      const outcome = await this.runStage(quoted, request.stdin, baseCwdRel, stageEnv, {
        timeoutMs,
        signal: request.signal,
        networkAllowed: request.networkAllowed,
      });
      return finalize({
        status: outcome.errorKind === 'timeout' ? 'timeout' : outcome.errorKind === 'cancelled' ? 'cancelled' : outcome.status,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        truncated: outcome.truncated,
        changedFiles: outcome.changedFiles,
        steps: [{ command: `${request.executable} ${(request.args ?? []).join(' ')}`.trim(), status: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr }],
        isolation: outcome.meta.isolation,
        sandboxAdapter: outcome.meta.sandboxAdapter,
        sandboxEnforced: outcome.meta.sandboxEnforced,
        degradedReason: outcome.meta.degradedReason,
        ...(outcome.error ? { error: outcome.error } : {}),
      }, outcome.errorKind);
    }

    const command = request.command ?? '';
    if (!command.trim()) {
      return finalize(this.emptyResult('Empty command.', 'invalid_input'), 'invalid_input');
    }
    if (this.isolatedOsActive()) {
      const outcome = await this.runStage(command, request.stdin, baseCwdRel, stageEnv, {
        timeoutMs,
        signal: request.signal,
        networkAllowed: request.networkAllowed,
      });
      return finalize({
        status: outcome.errorKind === 'timeout' ? 'timeout' : outcome.errorKind === 'cancelled' ? 'cancelled' : outcome.status,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        truncated: outcome.truncated,
        changedFiles: outcome.changedFiles,
        steps: [{ command, status: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr }],
        isolation: outcome.meta.isolation,
        sandboxAdapter: outcome.meta.sandboxAdapter,
        sandboxEnforced: outcome.meta.sandboxEnforced,
        degradedReason: outcome.meta.degradedReason,
        ...(outcome.error ? { error: outcome.error } : {}),
      }, outcome.errorKind);
    }
    const plan = parseShellScript(command, { allowPipes: true });
    if (!plan.ok) {
      return finalize(this.emptyResult(plan.error, 'invalid_input'), 'invalid_input');
    }
    let lastMeta: CommandMeta = this.baseMeta();
    let lastExitCode: number | null = null;
    let lastSignal: string | null = null;
    let anyTruncated = false;
    let firstErrorKind: WorkspaceCommandResult['errorKind'] | undefined;
    let firstErrorMessage: string | undefined;
    const beforeTree = await this.snapshotTree();

    const sequence = await executeShellStages(plan.stages, {
      run: async (stageCommand, stageStdin, stageEnvOverrides) => {
        if (request.signal?.aborted) {
          firstErrorKind = firstErrorKind ?? 'cancelled';
          firstErrorMessage = firstErrorMessage ?? 'Command cancelled.';
          return { status: 'error', stdout: '', stderr: 'Command cancelled.', changedFiles: [], error: 'Command cancelled.', exitCode: null, signal: null };
        }
        let effectiveStageEnv = stageEnv;
        if (stageEnvOverrides && Object.keys(stageEnvOverrides).length > 0) {
          try {
            effectiveStageEnv = { ...stageEnv, ...validateLaunchEnv(stageEnvOverrides, this.rootDir) };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            firstErrorKind = firstErrorKind ?? 'policy_blocked';
            firstErrorMessage = firstErrorMessage ?? message;
            return { status: 'error', stdout: '', stderr: message, error: message, exitCode: 1, signal: null };
          }
        }
        const parsed = parseShellCommand(stageCommand.trim());
        if (parsed && parsed.command === 'cd') {
          const target = parsed.args[0] ?? '';
          if (target === '' || target === '~' || target === '-') {
            stageCwdRel = '';
            return { status: 'success', stdout: '', stderr: '', exitCode: 0, signal: null };
          }
          try {
            const resolved = this.resolveDirectory(path.join(stageCwdRel, target));
            stageCwdRel = resolved.rel;
            this.currentCwdRel = stageCwdRel;
            return { status: 'success', stdout: '', stderr: '', exitCode: 0, signal: null };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            firstErrorKind = firstErrorKind ?? 'invalid_path';
            firstErrorMessage = firstErrorMessage ?? message;
            return { status: 'error', stdout: '', stderr: message, error: message, exitCode: 1, signal: null };
          }
        }
        if (parsed && parsed.command === 'export') {
          const additions: Record<string, string> = {};
          for (const arg of parsed.args) {
            const eq = arg.indexOf('=');
            if (eq <= 0) continue;
            additions[arg.slice(0, eq)] = arg.slice(eq + 1);
          }
          if (Object.keys(additions).length === 0) {
            const lines = Object.entries(stageEnv).map(([key, value]) => `${key}=${value}`);
            return { status: 'success', stdout: lines.join('\n'), stderr: '', exitCode: 0, signal: null };
          }
          try {
            stageEnv = { ...stageEnv, ...validateLaunchEnv(additions, this.rootDir) };
            return { status: 'success', stdout: '', stderr: '', exitCode: 0, signal: null };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            firstErrorKind = firstErrorKind ?? 'policy_blocked';
            firstErrorMessage = firstErrorMessage ?? message;
            return { status: 'error', stdout: '', stderr: message, error: message, exitCode: 1, signal: null };
          }
        }
        const stageStart = Date.now();
        const outcome = await this.runStage(stageCommand, stageStdin, stageCwdRel, effectiveStageEnv, {
          timeoutMs,
          signal: request.signal,
          networkAllowed: request.networkAllowed,
        });
        const stageDurationMs = Date.now() - stageStart;
        lastMeta = outcome.meta;
        lastExitCode = outcome.exitCode;
        lastSignal = outcome.signal;
        anyTruncated = anyTruncated || outcome.truncated;
        if (outcome.errorKind && firstErrorKind === undefined) firstErrorKind = outcome.errorKind;
        if (outcome.error && firstErrorMessage === undefined) firstErrorMessage = outcome.error;
        return {
          status: outcome.status,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          changedFiles: [...outcome.changedFiles],
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          durationMs: stageDurationMs,
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      },
      read: (filePath) => {
        try {
          const resolved = this.resolvePath(path.join(stageCwdRel, filePath));
          return fs.existsSync(resolved.full) && fs.statSync(resolved.full).isFile()
            ? fs.readFileSync(resolved.full, 'utf-8')
            : null;
        } catch {
          return null;
        }
      },
      write: (filePath, content) => {
        const resolved = this.resolvePath(path.join(stageCwdRel, filePath));
        if (!resolved.rel) throw new Error('Redirect target cannot be the workspace root.');
        fs.mkdirSync(path.dirname(resolved.full), { recursive: true });
        fs.writeFileSync(resolved.full, content, 'utf-8');
        this.invalidateDisk();
      },
    });
    const treeChanged = this.diffTree(beforeTree, await this.snapshotTree());
    const changedFiles = [...new Set([...sequence.changedFiles, ...treeChanged])].sort();
    const status = firstErrorKind === 'timeout'
      ? 'timeout'
      : firstErrorKind === 'cancelled'
        ? 'cancelled'
        : sequence.status === 'success'
          ? 'success'
          : 'error';
    const steps: WorkspaceCommandStep[] = sequence.steps.map((step) => ({
      command: step.command,
      status: step.status,
      stdout: step.stdout,
      stderr: step.stderr,
    }));
    const result: Omit<WorkspaceCommandResult, 'executionId' | 'durationMs' | 'cwd'> = {
      status,
      exitCode: lastExitCode,
      signal: lastSignal,
      stdout: sequence.stdout,
      stderr: sequence.stderr,
      truncated: anyTruncated,
      changedFiles,
      steps,
      isolation: lastMeta.isolation,
      sandboxAdapter: lastMeta.sandboxAdapter,
      sandboxEnforced: lastMeta.sandboxEnforced,
      degradedReason: lastMeta.degradedReason,
      ...(firstErrorMessage || sequence.error ? { error: firstErrorMessage ?? sequence.error } : {}),
    };
    return finalize(result, sequence.status === 'success' ? undefined : firstErrorKind ?? 'non_zero_exit');
  }

  private emptyResult(message: string, errorKind: WorkspaceCommandResult['errorKind']): Omit<WorkspaceCommandResult, 'executionId' | 'durationMs' | 'cwd'> {
    const meta = this.baseMeta();
    return {
      status: 'error',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: message,
      truncated: false,
      changedFiles: [],
      steps: [],
      isolation: meta.isolation,
      sandboxAdapter: meta.sandboxAdapter,
      sandboxEnforced: meta.sandboxEnforced,
      degradedReason: meta.degradedReason,
      error: message,
      errorKind,
    };
  }

  private failureResult(
    executionId: string,
    startedAt: number,
    cwdRel: string,
    errorKind: WorkspaceCommandResult['errorKind'],
    message: string,
    meta: CommandMeta,
  ): WorkspaceCommandResult {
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
      isolation: meta.isolation,
      sandboxAdapter: meta.sandboxAdapter,
      sandboxEnforced: meta.sandboxEnforced,
      degradedReason: meta.degradedReason,
      error: message,
      errorKind,
    };
  }

  // ─── Processes and terminals ─────────────────────────────────────────

  private detectPortsInText(text: string): number[] {
    return detectPortsInText(text);
  }

  private scanPreviews(record: ShellTaskRecord): number[] {
    const ports = this.detectPortsInText(`${record.stdout}\n${record.stderr}`);
    for (const port of ports) {
      if (this.previewsByPort.has(port)) continue;
      const preview: WorkspacePreview = {
        port,
        url: `/api/workspaces/${this.workspaceId}/previews/${port}/`,
        processId: record.taskId,
        detectedAt: Date.now(),
        exposed: this.policy.previewExposed,
      };
      this.previewsByPort.set(port, preview);
      this.emit({ type: 'preview.detected', data: { port, processId: record.taskId, exposed: preview.exposed } });
    }
    return ports;
  }

  private noteStatus(record: ShellTaskRecord): void {
    const previous = this.processStatus.get(record.taskId);
    this.processStatus.set(record.taskId, record.status);
    if (previous === 'running' && record.status !== 'running') {
      this.emit({
        type: 'process.exited',
        data: { processId: record.taskId, status: record.status, exitCode: record.exitCode, signal: record.signal },
      });
    }
  }

  private toProcess(record: ShellTaskRecord): WorkspaceProcess {
    this.noteStatus(record);
    const detectedPorts = record.status === 'running' || record.status === 'exited'
      ? this.scanPreviews(record)
      : this.detectPortsInText(`${record.stdout}\n${record.stderr}`);
    return {
      processId: record.taskId,
      command: record.command,
      cwd: record.cwd,
      status: record.status,
      pid: record.pid,
      exitCode: record.exitCode,
      signal: record.signal,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      timeoutMs: record.timeoutMs,
      interactive: record.interactive === true,
      outputSeq: record.outputSeq,
      outputRetained: record.outputRetained,
      attached: record.status === 'running',
      ...(record.note ? { note: record.note } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(detectedPorts.length > 0 ? { detectedPorts } : {}),
    };
  }

  async startProcess(request: WorkspaceProcessStartRequest): Promise<WorkspaceProcess> {
    if (this.suspended) throw new WorkspaceError('policy_blocked', 'This workspace is suspended. Resume it before starting processes.');
    const iso = this.isolation();
    if (!iso.canExecute) {
      throw new WorkspaceError('sandbox_unavailable', iso.refusalReason ?? 'Process execution is unavailable on this host.');
    }
    const realShell = this.isolatedOsActive();
    const parsed = request.executable
      ? { command: request.executable, args: [...(request.args ?? [])] }
      : realShell
        ? null
        : parseShellCommand((request.command ?? '').trim());
    if (!request.executable && !realShell && !parsed) {
      throw new WorkspaceError('invalid_input', 'Background processes accept one simple command (no pipes, redirects or chaining) in trusted-local mode. Use execute for pipelines.');
    }
    const running = this.store.list(this.workspaceId).filter((record) => record.status === 'running');
    if (running.length >= this.limits.maxProcesses) {
      throw new WorkspaceError('quota_exceeded', `Workspace process limit reached (${this.limits.maxProcesses}). Stop a process before starting another.`);
    }
    const timeout = normalizeShellTimeout(request.timeoutMs, this.limits.timeoutMs);
    const timeoutMs = timeout.ok ? timeout.ms : this.limits.timeoutMs;
    const cwdRel = request.cwd !== undefined ? this.resolveDirectory(request.cwd).rel : this.currentCwdRel;
    const cwdFull = this.resolveDirectory(cwdRel).full;
    const env = validateLaunchEnv(request.env, this.rootDir);
    const interactive = request.interactive === true;
    if (interactive && !iso.ptyAvailable) {
      throw new WorkspaceError('unsupported', iso.ptyDetail);
    }
    const displayCommand = request.command?.trim() || (parsed ? [parsed.command, ...parsed.args].join(' ') : '');
    const shellLine = realShell
      ? interactive
        ? (request.command?.trim() || 'exec bash -l')
        : displayCommand
      : undefined;
    let launch: PreparedProcessLaunch;
    try {
      launch = realShell
        ? this.prepareLaunch({
            executable: 'bash',
            args: [],
            cwd: cwdFull,
            timeoutMs,
            env,
            networkAllowed: request.networkAllowed,
            isolatedShellCommand: shellLine ?? '',
          })
        : this.prepareLaunch({
            executable: request.executable ? request.executable : parsed!.command,
            args: request.executable ? [...(request.args ?? [])] : parsed!.args,
            cwd: cwdFull,
            timeoutMs,
            env,
            networkAllowed: request.networkAllowed,
          });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const kind = error instanceof HarnessError && error.code === 'sandbox_unavailable' ? 'sandbox_unavailable' : 'policy_blocked';
      throw new WorkspaceError(kind, message);
    }
    let record: ShellTaskRecord;
    try {
      record = interactive
        ? this.store.startPtyPrepared(this.workspaceId, launch, timeoutMs, {
          cols: request.cols,
          rows: request.rows,
          displayCommand,
        })
        : this.store.startPrepared(this.workspaceId, launch, timeoutMs, { cwd: cwdFull, displayCommand });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new WorkspaceError('launch_failure', message);
    }
    this.processStatus.set(record.taskId, record.status);
    this.emit({
      type: interactive ? 'terminal.started' : 'process.spawned',
      executionId: request.executionId,
      toolCallId: request.toolCallId,
      data: { processId: record.taskId, command: displayCommand, pid: record.pid, interactive },
    });
    return this.toProcess(record);
  }

  /**
   * The single process registry for this workspace. Legacy background shell and
   * PTY tools run tasks against this store and `scopeId`, so their processes
   * are visible to listProcesses(), readProcessLog() and subscribeProcess().
   */
  shellBackend(): { store: ServerShellTaskStore; scopeId: string; rootDir: string; maxProcesses: number } {
    return { store: this.store, scopeId: this.workspaceId, rootDir: this.rootDir, maxProcesses: this.limits.maxProcesses };
  }

  listProcesses(): readonly WorkspaceProcess[] {
    return this.store.list(this.workspaceId).map((record) => this.toProcess(record));
  }

  getProcess(processId: string): WorkspaceProcess | null {
    if (!processId) return null;
    try {
      return this.toProcess(this.store.get(processId, this.workspaceId));
    } catch {
      return null;
    }
  }

  readProcessLog(processId: string, options: { offset?: number; limit?: number; stream?: 'stdout' | 'stderr' | 'combined' } = {}): WorkspaceProcessLog {
    const stream = options.stream ?? 'combined';
    const offset = Number.isFinite(options.offset) ? Math.max(0, Math.trunc(options.offset!)) : 0;
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(64_000, Math.trunc(options.limit!))) : 8_000;
    try {
      const record = this.store.get(processId, this.workspaceId);
      this.noteStatus(record);
      if (record.status === 'running') this.scanPreviews(record);
      const win = this.store.readOutput(processId, this.workspaceId, offset, limit, stream);
      return {
        processId,
        stream,
        text: win.text,
        nextOffset: win.nextOffset,
        omittedTailChars: win.omittedTailChars,
        status: win.status,
        outputSeq: win.outputSeq,
        outputRetained: win.outputRetained,
      };
    } catch (error) {
      throw new WorkspaceError('not_found', error instanceof Error ? error.message : 'Process not found.');
    }
  }

  subscribeProcess(processId: string, listener: (notice: { outputSeq: number; status: WorkspaceProcess['status'] }) => void): () => void {
    try {
      return this.store.subscribeOutput(processId, this.workspaceId, listener);
    } catch (error) {
      throw new WorkspaceError('not_found', error instanceof Error ? error.message : 'Process not found.');
    }
  }

  writeProcessInput(processId: string, data: string): WorkspaceProcess {
    if (typeof data !== 'string' || data.length > 32_768) {
      throw new WorkspaceError('invalid_input', 'Terminal input must be a string under 32 KiB.');
    }
    try {
      this.store.writeInput(processId, this.workspaceId, data);
      this.emit({ type: 'terminal.input', data: { processId, bytes: data.length } });
      return this.toProcess(this.store.get(processId, this.workspaceId));
    } catch (error) {
      throw new WorkspaceError('invalid_input', error instanceof Error ? error.message : 'Terminal input failed.');
    }
  }

  resizeProcess(processId: string, cols: number, rows: number): WorkspaceProcess {
    try {
      const record = this.store.resize(processId, this.workspaceId, cols, rows);
      this.emit({ type: 'terminal.resized', data: { processId, cols, rows } });
      return this.toProcess(record);
    } catch (error) {
      throw new WorkspaceError('invalid_input', error instanceof Error ? error.message : 'Terminal resize failed.');
    }
  }

  stopProcess(processId: string): WorkspaceProcess {
    try {
      const record = this.store.cancel(processId, this.workspaceId);
      this.emit({ type: 'execution.cancelled', data: { processId, status: record.status } });
      return this.toProcess(record);
    } catch (error) {
      throw new WorkspaceError('not_found', error instanceof Error ? error.message : 'Process not found.');
    }
  }

  async waitForProcessExit(processId: string, timeoutMs: number): Promise<WorkspaceProcess> {
    try {
      const record = await this.store.waitForExit(processId, this.workspaceId, timeoutMs);
      return this.toProcess(record);
    } catch (error) {
      throw new WorkspaceError('not_found', error instanceof Error ? error.message : 'Process not found.');
    }
  }

  previews(): readonly WorkspacePreview[] {
    // Detected ports are refreshed by scanning running process logs; make a
    // direct previews() poll see the same state as the processes list.
    this.listProcesses();
    return [...this.previewsByPort.values()].sort((a, b) => a.port - b.port);
  }

  exposePreview(port: number, exposed: boolean): WorkspacePreview {
    const existing = this.previewsByPort.get(port);
    if (!existing) throw new WorkspaceError('not_found', `No preview was detected on port ${port}. Start the application first.`);
    const next: WorkspacePreview = { ...existing, exposed };
    this.previewsByPort.set(port, next);
    this.emit({ type: 'preview.exposed', data: { port, exposed } });
    return next;
  }

  // ─── Development capabilities ────────────────────────────────────────

  private findExecutable(name: string): string | null {
    const pathEnv = this.effectiveHostPath();
    for (const dir of pathEnv.split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, name);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // keep searching
      }
    }
    return null;
  }

  private probeRuntimes(): WorkspaceRuntimeInfo[] {
    const now = Date.now();
    if (this.runtimesCache && now - this.runtimesCache.at < 60_000) return this.runtimesCache.value;
    const list: WorkspaceRuntimeInfo[] = [];
    for (const probe of RUNTIME_PROBES) {
      const found = this.findExecutable(probe.id);
      if (!found) {
        list.push({ id: probe.id, available: false, version: null, path: null });
        continue;
      }
      let version: string | null = null;
      try {
        const result = spawnSync(found, [...probe.args], { encoding: 'utf8', timeout: 1_500, stdio: ['ignore', 'pipe', 'pipe'] });
        const text = `${result.stdout ?? ''} ${result.stderr ?? ''}`.trim();
        const match = /\d+\.\d+(?:\.\d+)?/.exec(text);
        version = match ? match[0] : text.split('\n')[0]?.slice(0, 60) || null;
      } catch {
        version = null;
      }
      list.push({ id: probe.id, available: true, version, path: found });
    }
    this.runtimesCache = { at: now, value: list };
    return list;
  }

  private runtimeAvailable(id: string): boolean {
    return this.probeRuntimes().some((item) => item.id === id && item.available);
  }

  async detectProject(): Promise<WorkspaceProjectProfile> {
    const manifests: string[] = [];
    const ecosystems = new Set<string>();
    const lockfiles: string[] = [];
    const packageManagers: WorkspacePackageManager[] = [];
    const frameworks = new Set<string>();
    const scripts: WorkspaceScriptCommand[] = [];
    const has = (name: string): boolean => fs.existsSync(path.join(this.rootDir, name));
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
        const raw = fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf-8');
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
    if (!packageManagers.includes('npm') && (has('package.json') || this.runtimeAvailable('npm'))) {
      if (has('package.json')) packageManagers.push('npm');
    }
    for (const manifest of ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile', 'pytest.ini']) {
      if (!has(manifest)) continue;
      if (!manifests.includes(manifest)) manifests.push(manifest);
      ecosystems.add('python');
    }
    if (ecosystems.has('python')) {
      if (this.runtimeAvailable('uv')) packageManagers.push('uv');
      if (this.runtimeAvailable('pip3') || this.runtimeAvailable('pip')) packageManagers.push('pip');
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
      ? this.runtimeAvailable('uv')
        ? 'uv pip install --target .python-packages -r requirements.txt'
        : 'pip3 install --target .python-packages -r requirements.txt'
      : null;
    const build = scriptCommand('build')
      ?? (ecosystems.has('node') && this.runtimeAvailable('vite') && has('vite.config.ts') ? `${runner} exec vite build` : null);
    const test = scriptCommand('test')
      ?? (ecosystems.has('python') && this.runtimeAvailable('pytest') ? 'pytest -q' : null);
    const lint = scriptCommand('lint');
    const format = scriptCommand('format');
    const dev = scriptCommand('dev') ?? scriptCommand('start') ?? scriptCommand('serve');
    const languageServers: string[] = [];
    if (getLspManager().supported) {
      if (has('tsconfig.json') || frameworks.has('typescript')) languageServers.push('typescript');
      if (ecosystems.has('python')) languageServers.push('python');
    }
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
        lint,
        format,
        dev,
      },
      runtimes: this.probeRuntimes(),
      languageServers,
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
    const profile = await this.detectProject();
    const requested = request.manager ?? profile.packageManagers[0];
    if (!requested) {
      throw new WorkspaceError('unsupported', 'No supported package manager was detected in this workspace. Add a package manifest or lockfile first.');
    }
    const packages = this.validatePackageSpecs(request.packages);
    const cacheRoot = path.resolve(this.workspaceDir, '..', '_environments', 'cache');
    fs.mkdirSync(cacheRoot, { recursive: true });
    const env: Record<string, string> = {
      XDG_CACHE_HOME: cacheRoot,
      npm_config_cache: path.join(cacheRoot, 'npm'),
      npm_config_store_dir: path.join(cacheRoot, 'pnpm-store'),
      YARN_CACHE_FOLDER: path.join(cacheRoot, 'yarn'),
      BUN_INSTALL_CACHE_DIR: path.join(cacheRoot, 'bun'),
      PIP_CACHE_DIR: path.join(cacheRoot, 'pip'),
      UV_CACHE_DIR: path.join(cacheRoot, 'uv'),
      PIP_DISABLE_PIP_VERSION_CHECK: '1',
    };
    const pkg = (() => {
      try {
        const raw: unknown = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf-8'));
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
      } catch { return null; }
    })();
    const pmField = typeof pkg?.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@(\S+)/.exec(pkg.packageManager) : null;
    const declaredVersion = pmField && pmField[1] === requested ? pmField[2]!.replace(/\+.*$/, '') : null;
    const yarnLock = (() => {
      try { return fs.readFileSync(path.join(this.rootDir, 'yarn.lock'), 'utf-8').slice(0, 4096); } catch { return ''; }
    })();
    const yarnGeneration = requested === 'yarn'
      ? (declaredVersion ? (Number.parseInt(declaredVersion, 10) >= 2 ? 'modern' : 'classic') : fs.existsSync(path.join(this.rootDir, '.yarnrc.yml')) || yarnLock.includes('__metadata:') ? 'modern' : 'classic')
      : undefined;
    const lockfile = profile.lockfiles.find((name) =>
      requested === 'npm' ? name === 'package-lock.json' || name === 'npm-shrinkwrap.json'
        : requested === 'pnpm' ? name === 'pnpm-lock.yaml'
          : requested === 'yarn' ? name === 'yarn.lock'
            : requested === 'bun' ? name === 'bun.lock' || name === 'bun.lockb'
              : false,
    ) ?? null;
    const command = resolveDependencyCommand({
      manager: requested,
      packages,
      lockfile,
      ...(yarnGeneration ? { yarnGeneration } : {}),
      pythonLockfile: fs.existsSync(path.join(this.rootDir, 'uv.lock')) ? 'uv.lock' : fs.existsSync(path.join(this.rootDir, 'requirements.txt')) ? 'requirements.txt' : null,
      pythonVenv: fs.existsSync(path.join(this.rootDir, '.venv')) ? '.venv' : null,
    });
    const executable = command.executable === 'pip' && this.runtimeAvailable('pip3') ? 'pip3' : command.executable;
    const args = [...command.args];
    if (!this.runtimeAvailable(executable)) {
      throw new WorkspaceError('unsupported', `Package manager "${executable}" is not installed in this workspace environment.`);
    }
    this.emit({ type: 'dependency.install_started', executionId: request.executionId, toolCallId: request.toolCallId, data: { manager: requested, packages, networkMode: this.policy.networkMode } });
    const result = await this.execute({
      executable,
      args,
      env,
      timeoutMs: Math.min(request.timeoutMs ?? 300_000, 10 * 60_000),
      executionId: request.executionId,
      toolCallId: request.toolCallId,
    });
    const verified = result.status === 'success' && (
      fs.existsSync(path.join(this.rootDir, 'node_modules'))
      || fs.existsSync(path.join(this.rootDir, '.venv'))
      || fs.existsSync(path.join(this.rootDir, '.python-packages'))
      || packages.length === 0
    );
    this.emit({
      type: 'dependency.install_completed',
      executionId: result.executionId,
      toolCallId: request.toolCallId,
      data: { manager: requested, status: result.status, exitCode: result.exitCode, verified, networkMode: this.policy.networkMode },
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
      this.emit({ type: `${request.task}.started`, executionId: request.executionId, toolCallId: request.toolCallId, data: { command } });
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
        data: { command, status: result.status, exitCode: result.exitCode, durationMs: result.durationMs },
      });
    }
    return result;
  }

  async lsp(request: WorkspaceLspRequest): Promise<WorkspaceLspResult> {
    const manager = getLspManager();
    if (!manager.supported) {
      return { available: false, state: 'unavailable', reason: 'Language-server runtime is disabled or unsupported in this environment.' };
    }
    const ctx = {
      projectId: `workspace:${this.workspaceId}`,
      ownerId: 'workspace',
      workspaceRoot: this.rootDir,
      allowedRoots: [this.rootDir] as const,
      sourceKind: 'server' as const,
    };
    try {
      switch (request.method) {
        case 'status':
          return { available: true, state: 'ok', reason: null, result: manager.statusForProject(ctx) };
        case 'diagnostics': {
          if (!request.path) throw new WorkspaceError('invalid_input', 'LSP diagnostics need a path.');
          const rel = this.resolvePath(request.path).rel;
          return { available: true, state: 'ok', reason: null, result: await manager.diagnostics(ctx, rel, { waitMs: 3_000 }) };
        }
        case 'definition': {
          if (!request.path) throw new WorkspaceError('invalid_input', 'LSP definition needs a path.');
          const rel = this.resolvePath(request.path).rel;
          return {
            available: true, state: 'ok', reason: null,
            result: await manager.definition(ctx, rel, { line: request.line ?? 0, character: request.character ?? 0 }),
          };
        }
        case 'references': {
          if (!request.path) throw new WorkspaceError('invalid_input', 'LSP references need a path.');
          const rel = this.resolvePath(request.path).rel;
          return {
            available: true, state: 'ok', reason: null,
            result: await manager.references(ctx, rel, { line: request.line ?? 0, character: request.character ?? 0 }, true),
          };
        }
        case 'hover': {
          if (!request.path) throw new WorkspaceError('invalid_input', 'LSP hover needs a path.');
          const rel = this.resolvePath(request.path).rel;
          return {
            available: true, state: 'ok', reason: null,
            result: await manager.hover(ctx, rel, { line: request.line ?? 0, character: request.character ?? 0 }),
          };
        }
        case 'document_symbols': {
          if (!request.path) throw new WorkspaceError('invalid_input', 'LSP document symbols need a path.');
          const rel = this.resolvePath(request.path).rel;
          return { available: true, state: 'ok', reason: null, result: await manager.documentSymbols(ctx, rel) };
        }
        case 'workspace_symbols': {
          if (!request.query) throw new WorkspaceError('invalid_input', 'LSP workspace symbols need a query.');
          return { available: true, state: 'ok', reason: null, result: await manager.workspaceSymbols(ctx, request.query, { limit: 50 }) };
        }
        default:
          return { available: true, state: 'unsupported', reason: `LSP method "${String((request as { method?: unknown }).method)}" is not supported.` };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof WorkspaceError) {
        return { available: true, state: 'unsupported', reason: message };
      }
      return { available: false, state: 'unavailable', reason: message };
    }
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
        const rel = this.resolvePath(options.path).rel;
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
    const disk = await this.diskUsage();
    const processes = this.store.list(this.workspaceId);
    const running = processes.filter((record) => record.status === 'running');
    let memoryBytes: number | null = null;
    let cpuSeconds: number | null = null;
    if (process.platform === 'linux') {
      let memoryTotal = 0;
      let memoryReadable = false;
      let ticksTotal = 0;
      let cpuReadable = false;
      const pageSize = 4096;
      const ticksPerSecond = 100;
      for (const record of running) {
        if (!record.pid) continue;
        try {
          const statm = fs.readFileSync(`/proc/${record.pid}/statm`, 'utf-8').trim().split(/\s+/);
          const resident = Number(statm[1]);
          if (Number.isFinite(resident)) { memoryTotal += resident * pageSize; memoryReadable = true; }
        } catch { /* process exited or /proc is hidden */ }
        try {
          const stat = fs.readFileSync(`/proc/${record.pid}/stat`, 'utf-8');
          const closeParen = stat.lastIndexOf(')');
          if (closeParen > 0) {
            const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
            const utime = Number(fields[11]);
            const stime = Number(fields[12]);
            if (Number.isFinite(utime) && Number.isFinite(stime)) {
              ticksTotal += utime + stime;
              cpuReadable = true;
            }
          }
        } catch { /* process exited or /proc is hidden */ }
      }
      memoryBytes = memoryReadable ? memoryTotal : null;
      cpuSeconds = cpuReadable ? Math.round((ticksTotal / ticksPerSecond) * 100) / 100 : null;
    }
    return {
      diskBytes: disk.bytes,
      fileCount: disk.files,
      processCount: processes.length,
      runningProcesses: running.length,
      cpuSeconds,
      memoryBytes,
      limits: this.limits,
      sampledAt: Date.now(),
    };
  }
}

export function workspaceRootFor(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), 'root');
}
