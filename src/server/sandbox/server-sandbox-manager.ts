import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import type { SandboxExecutionRequest, SandboxExecutionResult } from '../../sandbox/types';
import type { DurableArtifact } from '../types';
import { durableStore } from '../storage/durable-store';
import { resolveSandboxDir } from '../storage/paths';
import { uuidv7 } from '../../lib/uuid';
import { applySurgicalEdit } from '../../sandbox/patch';
import { classifyArtifactFile, isDeliverableFile } from '../../lib/artifact-file';
import { EXECUTABLE_ALLOWLIST, describeCommandRejection, resolvePathWithinRoot } from '../../harness/execution-policy';
import { prepareSandboxLaunch } from '../../harness/permissions';
import { ProcessCancelledError, ProcessTimeoutError, runPreparedProcess } from '../../harness/process-launcher';
import type { ChangeRecorderPort } from '../../execution/workspace-changes';
import type { WorkspaceExecutionEnvironment } from '../../workspace/types';

/** Wall-clock budgets for sandboxed processes (ms). The agent runner's own
 *  per-tool timeout is larger (120s for run_code), so these are the real
 *  limits a model hits; they were previously a flat 10s, which killed most
 *  real data-processing scripts. */
const PYTHON_EXEC_TIMEOUT_MS = 60_000;
const SHELL_EXEC_TIMEOUT_MS = 25_000;
const JS_EXEC_TIMEOUT_MS = 30_000;
const JS_SYNC_TIMEOUT_MS = 10_000;

/** Commands the sandbox shell accepts. Kept in sync with the `run_shell`
 *  description in `tools/registry.ts` and the browser sandbox's `_sh_run`. */
/**
 * Real host escapes. Deliberately narrow: the old check rejected the word
 * "process" anywhere (including comments and unrelated identifiers), which
 * failed ordinary scripts while still being trivially bypassable. This matches
 * only an actual `require(`, `process.exit/env/…`, `child_process`, or `eval(`.
 */
const HOST_ESCAPE_PATTERN =
  /(?:^|[^\w.$])(require\s*\(|child_process|process\s*\.\s*(?:exit|env|binding|dlopen|mainModule|versions)\b|eval\s*\()/m;

const ALLOWED_SHELL_COMMANDS = EXECUTABLE_ALLOWLIST;
const MAX_SYNC_DEPTH = 6;
const MAX_SYNC_FILES = 2_000;
const SKIP_SYNC_DIRS = new Set(['.git', 'node_modules', '__pycache__']);

/**
 * Split a command into argv without a shell, or return null when it contains
 * something that only a shell could interpret.
 *
 * The previous guard blocked `;&|`$><` but not a newline, so `echo hi\nid`
 * passed the allow-list (its first token was `echo`) and then went to `exec`,
 * where the shell happily ran `id` as well. Nothing here is ever handed to a
 * shell: the result is executed with execFile, so quoting is handled once and
 * metacharacters have no meaning.
 */
export function parseShellCommand(command: string): { command: string; args: string[] } | null {
  // Rejecting control characters is the point of this guard, not a mistake.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(command)) return null;
  if (/[;&|`$<>\n\r]/.test(command)) return null;

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (quote) {
      if (char === '\\' && quote === '"' && i + 1 < command.length) {
        const nextChar = command[i + 1]!;
        if (nextChar === '"' || nextChar === '\\') {
          current += nextChar;
          i += 1;
          continue;
        }
      }
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (quote) return null;
  if (started) tokens.push(current);
  if (tokens.length === 0) return null;
  return { command: tokens[0].toLowerCase(), args: tokens.slice(1) };
}

/**
 * Python audit hook prepended to every sandbox script.
 *
 * The Python driver is a host process, so a regex denylist was never a
 * boundary: `open('/proc/self/environ')` needs no import at all. An audit hook
 * cannot be removed once installed, and keeping the blocked sets in a closure
 * means user code cannot reach them to clear them. Reads of the stdlib are
 * still allowed (imports must work); everything else is confined to the
 * sandbox directory, and process/network/ctypes escapes are refused.
 */
/**
 * JavaScript bootstrap, compiled inside the vm context.
 *
 * It parses the seeded file map and defines console + the sandbox fs API using
 * only context intrinsics. `__dump` is the sole way data leaves the context:
 * the host calls it, it returns a JSON string.
 */
const JAVASCRIPT_BOOTSTRAP = String.raw`(function () {
  var files = JSON.parse(globalThis.__seed);
  var changed = [];
  var out = [];
  var err = [];
  function fmt(args) {
    return Array.prototype.map.call(args, function (value) {
      try { return value && typeof value === 'object' ? JSON.stringify(value) : String(value); }
      catch (e) { return String(value); }
    }).join(' ');
  }
  globalThis.__out = out;
  globalThis.__err = err;
  var MAX_LINES = 2000;
  var MAX_CHARS = 2000000;
  var outChars = 0;
  var errChars = 0;
  function record(target, text, isError) {
    if (target.length >= MAX_LINES) return;
    var chars = isError ? errChars : outChars;
    if (chars >= MAX_CHARS) return;
    var bounded = String(text).slice(0, MAX_CHARS - chars);
    target.push(bounded);
    if (isError) errChars += bounded.length; else outChars += bounded.length;
  }
  globalThis.console = {
    log: function () { record(out, fmt(arguments), false); },
    info: function () { record(out, fmt(arguments), false); },
    error: function () { record(err, fmt(arguments), true); },
    warn: function () { record(err, fmt(arguments), true); }
  };
  globalThis.fs = {
    readFileSync: function (path) {
      var key = String(path);
      if (!Object.prototype.hasOwnProperty.call(files, key)) {
        var missing = new Error('ENOENT: no such file in sandbox: ' + key);
        missing.code = 'ENOENT';
        throw missing;
      }
      return files[key];
    },
    writeFileSync: function (path, content) {
      var key = String(path);
      if (!key || key === 'undefined') throw new Error('writeFileSync requires a path');
      files[key] = String(content);
      if (changed.indexOf(key) === -1) changed.push(key);
    },
    readdirSync: function () { return Object.keys(files); }
  };
  var argvRaw = typeof globalThis.__argv === 'string' ? JSON.parse(globalThis.__argv) : [];
  globalThis.process = Object.freeze({ argv: Object.freeze(argvRaw) });
  delete globalThis.__argv;
  globalThis.__dump = function () {
    return JSON.stringify({ files: files, changed: changed });
  };
  delete globalThis.__seed;
})();`;


/** Validate that an ID is safe and does not contain path traversal characters */
export function validateSandboxId(id: unknown): string {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Invalid conversation ID: must be a non-empty string');
  }
  const trimmed = id.trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(trimmed)) {
    throw new Error('Invalid conversation ID: illegal characters or path traversal attempt detected');
  }
  return trimmed;
}

/** Server-side sandbox file record (disk-backed, plain-text contents). */
export interface ServerSandboxFile {
  path: string;
  content: string;
  size: number;
  updatedAt: number;
  artifact?: DurableArtifact;
}

export interface ServerSandboxSession {
  sessionId: string;
  conversationId: string;
  sandboxDir: string;
  files: Map<string, ServerSandboxFile>;
  createdAt: number;
  lastUsedAt: number;
}

export class ServerSandboxManager {
  private baseDir: string;
  private sessions: Map<string, ServerSandboxSession> = new Map();
  /** Conversation -> attached workspace. A bound conversation operates in the workspace root. */
  private workspaceBindings: Map<string, { workspaceId: string; rootDir: string }> = new Map();
  /** Managed environment bound per workspace; applied to legacy sandbox tools too. */
  private executionEnvironments: Map<string, WorkspaceExecutionEnvironment> = new Map();
  private changeRecorder: ChangeRecorderPort | null = null;
  private readonly captureContext = new AsyncLocalStorage<boolean>();

  /** Wire reversible-workspace capture. Nested sandbox calls reuse the outer capture. */
  public setChangeRecorder(recorder: ChangeRecorderPort | null): void {
    this.changeRecorder = recorder;
  }

  /**
   * Attach a conversation to a persistent workspace. From this point the
   * sandbox session for the conversation is the workspace root itself, so
   * agent tools, terminal processes and the workspace UI share one filesystem.
   */
  public bindWorkspace(conversationId: string, rootDir: string, workspaceId: string): string {
    const safeId = validateSandboxId(conversationId);
    const resolved = path.resolve(rootDir);
    if (!fs.existsSync(resolved)) fs.mkdirSync(resolved, { recursive: true });
    const existing = this.workspaceBindings.get(safeId);
    if (existing && existing.rootDir === resolved && existing.workspaceId === workspaceId) return resolved;

    // Preserve files written before the binding: copy them into the workspace
    // without overwriting anything already there. The old directory is kept.
    const previousSession = this.sessions.get(safeId);
    if (previousSession && path.resolve(previousSession.sandboxDir) !== resolved) {
      this.mergeDirectoryWithoutOverwrite(previousSession.sandboxDir, resolved);
      this.sessions.delete(safeId);
    } else if (existing && existing.rootDir !== resolved) {
      this.sessions.delete(safeId);
    }
    this.workspaceBindings.set(safeId, { workspaceId, rootDir: resolved });
    return resolved;
  }

  /** Remove a conversation's workspace binding. The workspace files stay on disk. */
  public unbindWorkspace(conversationId: string): void {
    const safeId = validateSandboxId(conversationId);
    if (!this.workspaceBindings.delete(safeId)) return;
    this.sessions.delete(safeId);
  }

  /** Bind or clear the provisioned environment for all commands in a workspace. */
  public setWorkspaceExecutionEnvironment(workspaceId: string, environment: WorkspaceExecutionEnvironment | null): void {
    if (environment) this.executionEnvironments.set(workspaceId, environment);
    else this.executionEnvironments.delete(workspaceId);
  }

  public executionEnvironmentForWorkspace(workspaceId: string): WorkspaceExecutionEnvironment | null {
    return this.executionEnvironments.get(workspaceId) ?? null;
  }

  public executionEnvironmentForConversation(conversationId: string): WorkspaceExecutionEnvironment | null {
    const binding = this.workspaceBindings.get(conversationId);
    return binding ? this.executionEnvironments.get(binding.workspaceId) ?? null : null;
  }

  private conversationWorkspaceId(conversationId: string): string {
    return this.workspaceBindings.get(conversationId)?.workspaceId ?? `conversation:${conversationId}`;
  }

  public workspaceForConversation(conversationId: string): { workspaceId: string; rootDir: string } | null {
    const safeId = validateSandboxId(conversationId);
    return this.workspaceBindings.get(safeId) ?? null;
  }

  /** Conversation ids currently bound to one workspace (used during rehydration). */
  public boundConversations(workspaceId: string): string[] {
    return [...this.workspaceBindings.entries()]
      .filter(([, binding]) => binding.workspaceId === workspaceId)
      .map(([conversationId]) => conversationId);
  }

  private mergeDirectoryWithoutOverwrite(fromDir: string, toDir: string): void {
    const source = path.resolve(fromDir);
    const target = path.resolve(toDir);
    if (source === target) return;
    const walk = (dir: string, depth: number): void => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const from = path.join(dir, entry.name);
        const rel = path.relative(source, from);
        const to = path.join(target, rel);
        if (entry.isDirectory()) {
          fs.mkdirSync(to, { recursive: true });
          walk(from, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        if (fs.existsSync(to)) continue;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    };
    walk(source, 0);
  }

  private withCapture<T>(
    session: ServerSandboxSession,
    runId: string | undefined,
    tool: string,
    action: () => T,
  ): T {
    if (!this.changeRecorder || this.captureContext.getStore() === true) return action();
    const handle = this.changeRecorder.beginChangeCapture({
      workspaceId: this.conversationWorkspaceId(session.conversationId),
      runId: runId ?? `sandbox:${session.conversationId}`,
      rootDir: session.sandboxDir,
      objective: `Workspace mutation via ${tool} in conversation ${session.conversationId}`,
      conversationId: session.conversationId,
      tool,
      process: 'server-sandbox',
      surface: 'sandbox',
    });
    if (!handle) return action();
    return this.captureContext.run(true, () => {
      try {
        return action();
      } finally {
        this.changeRecorder?.finishChangeCapture(handle, { tool, process: 'server-sandbox' });
      }
    });
  }

  private async withCaptureAsync<T>(
    session: ServerSandboxSession,
    runId: string | undefined,
    tool: string,
    action: () => Promise<T>,
  ): Promise<T> {
    if (!this.changeRecorder || this.captureContext.getStore() === true) return action();
    const handle = this.changeRecorder.beginChangeCapture({
      workspaceId: this.conversationWorkspaceId(session.conversationId),
      runId: runId ?? `sandbox:${session.conversationId}`,
      rootDir: session.sandboxDir,
      objective: `Workspace mutation via ${tool} in conversation ${session.conversationId}`,
      conversationId: session.conversationId,
      tool,
      process: 'server-sandbox',
      surface: 'sandbox',
    });
    if (!handle) return action();
    return this.captureContext.run(true, async () => {
      try {
        return await action();
      } finally {
        this.changeRecorder?.finishChangeCapture(handle, { tool, process: 'server-sandbox' });
      }
    });
  }

  constructor(baseDir = resolveSandboxDir()) {
    this.baseDir = path.resolve(baseDir);
    if (!fs.existsSync(this.baseDir)) {
      try {
        fs.mkdirSync(this.baseDir, { recursive: true });
      } catch (err) {
        console.error('[ServerSandboxManager] Failed to create sandbox root dir:', err);
      }
    }
  }

  public get rootDir(): string {
    return this.baseDir;
  }

  public resolveSafePath(sessionDir: string, relPath: string): string {
    if (typeof relPath !== 'string' || !relPath.trim()) {
      throw new Error('Invalid path: path cannot be empty');
    }
    const resolvedSessionDir = path.resolve(sessionDir);
    // resolvePathWithinRoot walks every component, resolves symlinks (including
    // dangling links) and refuses any target outside the canonical root.
    const check = resolvePathWithinRoot(resolvedSessionDir, path.resolve(resolvedSessionDir, relPath));
    if (!check.ok) {
      throw new Error(`Path traversal detected: "${relPath}" escapes sandbox boundary`);
    }
    return check.path;
  }

  public getOrCreateSession(conversationId: string): ServerSandboxSession {
    const safeId = validateSandboxId(conversationId);
    const binding = this.workspaceBindings.get(safeId);
    const boundDir = binding ? path.resolve(binding.rootDir) : null;
    const existing = this.sessions.get(safeId);
    if (existing && (!boundDir || path.resolve(existing.sandboxDir) === boundDir)) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing) this.sessions.delete(safeId);

    const sessionDir = boundDir ?? path.resolve(this.baseDir, safeId);
    const normalizedBase = path.resolve(this.baseDir);
    if (!boundDir && !sessionDir.startsWith(normalizedBase + path.sep)) {
      throw new Error('Invalid conversation ID: Path traversal attempt detected');
    }

    if (!fs.existsSync(sessionDir)) {
      try {
        fs.mkdirSync(sessionDir, { recursive: true });
      } catch (err) {
        console.error('[ServerSandboxManager] Error creating session dir:', err);
      }
    }

    const files = new Map<string, ServerSandboxFile>();
    // Rehydrate existing files recursively inside the session sandbox.
    try {
      for (const entry of this.walkSessionFiles(sessionDir)) {
        const content = fs.readFileSync(entry.fullPath, 'utf-8');
        files.set(entry.relPath, {
          path: entry.relPath,
          content,
          size: entry.stat.size,
          updatedAt: entry.stat.mtimeMs,
        });
      }
    } catch (err) {
      console.warn('[ServerSandboxManager] Error rehydrating files:', err);
    }

    const session: ServerSandboxSession = {
      sessionId: safeId,
      conversationId: safeId,
      sandboxDir: sessionDir,
      files,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    this.sessions.set(safeId, session);
    return session;
  }

  public listFiles(conversationId: string): ServerSandboxFile[] {
    const session = this.getOrCreateSession(conversationId);
    // Terminal commands and workspace APIs write directly to disk; refresh so
    // the listing never serves a stale snapshot from the in-memory map.
    this.syncSessionFiles(session, new Map());
    return Array.from(session.files.values());
  }

  /** Remove one file from the sandbox. Returns false when it did not exist. */
  public removeFile(conversationId: string, relPath: string, runId?: string): boolean {
    const session = this.getOrCreateSession(conversationId);
    return this.withCapture(session, runId, 'sandbox.remove_file', () => {
      const fullPath = this.resolveSafePath(session.sandboxDir, relPath);
      const safeRel = path.relative(session.sandboxDir, fullPath);
      const existed = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();
      if (existed) fs.unlinkSync(fullPath);
      const tracked = session.files.delete(safeRel);
      return existed || tracked;
    });
  }

  /** Move one file inside the sandbox, creating parent folders as needed. */
  public moveFile(conversationId: string, fromPath: string, toPath: string, runId?: string): boolean {
    const session = this.getOrCreateSession(conversationId);
    return this.withCapture(session, runId, 'sandbox.move_file', () => {
      const fromFull = this.resolveSafePath(session.sandboxDir, fromPath);
      const toFull = this.resolveSafePath(session.sandboxDir, toPath);
      if (!fs.existsSync(fromFull) || !fs.statSync(fromFull).isFile()) return false;
      const dir = path.dirname(toFull);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(fromFull, toFull);
      const fromRel = path.relative(session.sandboxDir, fromFull);
      const toRel = path.relative(session.sandboxDir, toFull);
      const entry = session.files.get(fromRel);
      session.files.delete(fromRel);
      if (entry) session.files.set(toRel, { ...entry, path: toRel, updatedAt: Date.now() });
      return true;
    });
  }

  public readFile(conversationId: string, relPath: string): string | null {
    const session = this.getOrCreateSession(conversationId);
    const fullPath = this.resolveSafePath(session.sandboxDir, relPath);
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return fs.readFileSync(fullPath, 'utf-8');
    }
    return null;
  }

  /** Raw bytes as base64 — an image or PDF cannot survive a UTF-8 read. */
  public readFileBase64(conversationId: string, relPath: string): string | null {
    const session = this.getOrCreateSession(conversationId);
    const fullPath = this.resolveSafePath(session.sandboxDir, relPath);
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return fs.readFileSync(fullPath).toString('base64');
    }
    return null;
  }

  /** Byte size on disk, or null when the file is not there. */
  public fileSize(conversationId: string, relPath: string): number | null {
    const session = this.getOrCreateSession(conversationId);
    const fullPath = this.resolveSafePath(session.sandboxDir, relPath);
    try {
      return fs.statSync(fullPath).size;
    } catch {
      return null;
    }
  }

  public editFile(
    conversationId: string,
    relPath: string,
    targetContent: string,
    replacementContent: string,
    runId?: string,
  ): { ok: boolean; error?: string; file?: ServerSandboxFile } {
    const existing = this.readFile(conversationId, relPath);
    if (existing === null) {
      return { ok: false, error: `File "${relPath}" does not exist in sandbox.` };
    }
    const edited = applySurgicalEdit(existing, targetContent, replacementContent);
    if (!edited.ok) {
      return { ok: false, error: `Cannot edit "${relPath}":\n${edited.error}` };
    }
    const file = this.writeFile(conversationId, relPath, edited.content ?? existing, runId);
    return { ok: true, file };
  }

  public writeFile(
    conversationId: string,
    relPath: string,
    content: string,
    runId?: string,
  ): ServerSandboxFile {
    const session = this.getOrCreateSession(conversationId);
    return this.withCapture(session, runId, 'sandbox.write_file', () =>
      this.writeFileInternal(session, relPath, content, runId),
    );
  }

  private writeFileInternal(
    session: ServerSandboxSession,
    relPath: string,
    content: string,
    runId?: string,
  ): ServerSandboxFile {
    const fullPath = this.resolveSafePath(session.sandboxDir, relPath);
    const safeRel = path.relative(session.sandboxDir, fullPath);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(fullPath, content, 'utf-8');

    const file: ServerSandboxFile = {
      path: safeRel,
      content,
      size: Buffer.byteLength(content, 'utf-8'),
      updatedAt: Date.now(),
    };
    session.files.set(safeRel, file);

    let createdArtifact: DurableArtifact | undefined = undefined;
    // Promote to durable artifact — but only what the user asked for. A log or
    // a lockfile written as a side effect is not a deliverable, and putting it
    // in the conversation buries the ones that are.
    if (runId && isDeliverableFile(safeRel)) {
      const info = classifyArtifactFile(safeRel);
      const previous = durableStore
        .listArtifacts(undefined, session.conversationId)
        .find((artifact) => (artifact.path ?? artifact.title) === safeRel);
      createdArtifact = {
        id: previous?.id ?? uuidv7(),
        runId,
        conversationId: session.conversationId,
        type: info?.type ?? this.detectArtifactType(safeRel),
        title: safeRel,
        path: safeRel,
        content,
        language: info?.language ?? path.extname(safeRel).replace('.', ''),
        mimeType: info?.mimeType,
        size: file.size,
        encoding: 'utf8',
        version: (previous?.version ?? 0) + 1,
        createdAt: Date.now(),
      };
      durableStore.putArtifact(createdArtifact);
    }

    return Object.assign(file, { artifact: createdArtifact });
  }

  private walkSessionFiles(sessionDir: string): Array<{ relPath: string; fullPath: string; stat: fs.Stats }> {
    const out: Array<{ relPath: string; fullPath: string; stat: fs.Stats }> = [];
    if (!fs.existsSync(sessionDir)) return out;
    const visit = (dir: string, depth: number): void => {
      if (depth > MAX_SYNC_DEPTH || out.length >= MAX_SYNC_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (out.length >= MAX_SYNC_FILES) return;
        if (entry.name.startsWith('_run_') || entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_SYNC_DIRS.has(entry.name)) visit(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const safe = resolvePathWithinRoot(sessionDir, fullPath);
        if (!safe.ok) continue;
        try {
          const stat = fs.statSync(safe.path);
          if (!stat.isFile()) continue;
          const relPath = path.relative(sessionDir, safe.path).split(path.sep).join('/');
          out.push({ relPath, fullPath: safe.path, stat });
        } catch {
          // File disappeared mid-scan.
        }
      }
    };
    visit(sessionDir, 0);
    return out;
  }

  /** Record per-file mtimes recursively so a run reports every changed file. */
  private snapshotSessionFiles(session: ServerSandboxSession): Map<string, number> {
    const snapshot = new Map<string, number>();
    for (const entry of this.walkSessionFiles(session.sandboxDir)) {
      snapshot.set(entry.relPath, entry.stat.mtimeMs);
    }
    return snapshot;
  }

  /** Refresh the in-memory map recursively and return paths created/modified since `before`. */
  private syncSessionFiles(session: ServerSandboxSession, before: Map<string, number>): string[] {
    const changed: string[] = [];
    const seen = new Set<string>();
    try {
      for (const entry of this.walkSessionFiles(session.sandboxDir)) {
        seen.add(entry.relPath);
        const content = fs.readFileSync(entry.fullPath, 'utf-8');
        session.files.set(entry.relPath, {
          path: entry.relPath,
          content,
          size: entry.stat.size,
          updatedAt: entry.stat.mtimeMs,
        });
        const previous = before.get(entry.relPath);
        if (previous === undefined || entry.stat.mtimeMs !== previous) {
          changed.push(entry.relPath);
        }
      }
      for (const key of Array.from(session.files.keys())) {
        if (!seen.has(key)) session.files.delete(key);
      }
    } catch {
      // ignore scan errors
    }
    return changed.sort();
  }

  private detectArtifactType(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    if (['.html', '.htm'].includes(ext)) return 'html';
    if (['.svg'].includes(ext)) return 'svg';
    if (['.md', '.markdown'].includes(ext)) return 'markdown';
    if (['.json'].includes(ext)) return 'json';
    if (['.py', '.js', '.ts', '.jsx', '.tsx', '.css'].includes(ext)) return 'code';
    if (['.csv'].includes(ext)) return 'data';
    return 'file';
  }

  public cleanup(conversationId: string): void {
    try {
      const safeId = validateSandboxId(conversationId);
      this.sessions.delete(safeId);
      const sessionDir = path.resolve(this.baseDir, safeId);
      if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  }

  public async execute(
    req: SandboxExecutionRequest & { argv?: string[] },
    runId?: string,
    signal?: AbortSignal,
  ): Promise<SandboxExecutionResult> {
    const session = this.getOrCreateSession(req.sessionId);
    return this.withCaptureAsync(session, runId, `sandbox.execute.${req.language}`, () =>
      this.executeInternal(session, req, runId, signal),
    );
  }

  private async executeInternal(
    session: ServerSandboxSession,
    req: SandboxExecutionRequest & { argv?: string[] },
    runId?: string,
    signal?: AbortSignal,
  ): Promise<SandboxExecutionResult> {
    const start = Date.now();
    const executionId = uuidv7();

    if (req.language === 'javascript' || req.language === 'typescript') {
      return this.executeJavaScript(session, req.code, executionId, start, runId, req.language, signal, req.argv);
    } else if (req.language === 'python') {
      return this.executePython(session, req.code, executionId, start, runId, signal);
    } else {
      return {
        executionId,
        sessionId: req.sessionId,
        language: req.language,
        code: req.code,
        status: 'error',
        stdout: '',
        stderr: `Unsupported language: ${req.language}`,
        outputs: [],
        changedFiles: [],
        startedAt: start,
        endedAt: Date.now(),
        durationMs: Date.now() - start,
        error: `Unsupported language: ${req.language}`,
        errorKind: 'invalid_args',
      };
    }
  }

  private async executeJavaScript(
    session: ServerSandboxSession,
    code: string,
    executionId: string,
    startTime: number,
    runId?: string,
    language: 'javascript' | 'typescript' = 'javascript',
    signal?: AbortSignal,
    argv?: string[],
  ): Promise<SandboxExecutionResult> {
    let stdout = '';
    let stderr = '';
    let executableCode = code;
    const vmMeta = {
      isolation: 'vm-isolated' as const,
      sandboxAdapter: 'node-vm',
      sandboxEnforced: false,
      degradedReason: 'Node VM isolates the JS realm (no host globals, require, eval, or network) but is not an OS sandbox.',
    };
    if (signal?.aborted) {
      return {
        executionId, sessionId: session.sessionId, language, code, status: 'error',
        stdout: '', stderr: 'Execution cancelled.', outputs: [], changedFiles: [],
        startedAt: startTime, endedAt: Date.now(), durationMs: Date.now() - startTime,
        error: 'Execution cancelled.', errorKind: 'cancelled', ...vmMeta,
      };
    }

    if (language === 'typescript') {
      try {
        const mod = await import('node:module');
        const strip = (mod as { stripTypeScriptTypes?: (src: string, opts?: { mode?: 'strip' | 'transform' }) => string }).stripTypeScriptTypes;
        if (typeof strip === 'function') {
          executableCode = strip(code, { mode: 'strip' });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          executionId,
          sessionId: session.sessionId,
          language,
          code,
          status: 'error',
          stdout: '',
          stderr: msg,
          outputs: [],
          changedFiles: [],
          startedAt: startTime,
          endedAt: Date.now(),
          durationMs: Date.now() - startTime,
          error: msg,
        };
      }
    }

    // Isolation comes from what is NOT in the vm context (no `process`, no
    // `require`, no network). Reject the explicit host escapes up front with a
    // clear reason, then let everything else run — the previous blanket word
    // match failed ordinary code for no security benefit.
    if (HOST_ESCAPE_PATTERN.test(executableCode)) {
      return {
        executionId,
        sessionId: session.sessionId,
        language,
        code,
        status: 'error',
        stdout: '',
        stderr: 'Security Error: Execution blocked: prohibited host access (require / process / eval) in the sandbox environment',
        outputs: [],
        changedFiles: [],
        startedAt: startTime,
        endedAt: Date.now(),
        durationMs: Date.now() - startTime,
        error: 'Security Error: Execution blocked: prohibited host access in sandbox environment',
      };
    }

    // Only a JSON *string* crosses into the context. Every previous host
    // value (console closures, Buffer, fs wrappers, even the arrays used to
    // collect output) leaked the host realm: `console.log.constructor` was the
    // host Function constructor, so a call compiled in the host realm ignored
    // codeGeneration. The bootstrap below is compiled inside the context and
    // defines console/fs there from parsed data, so nothing callable is shared.
    const seeded: Record<string, string> = {};
    for (const file of session.files.values()) seeded[file.path] = file.content;
    const sandbox: Record<string, unknown> = {
      __seed: JSON.stringify(seeded),
      __argv: JSON.stringify(argv ?? []),
    };
    const changedFiles: string[] = [];

    const collect = (): void => {
      try {
        const dump = sandbox.__dump;
        if (typeof dump !== 'function') return;
        const raw = (dump as () => string)();
        const parsedDump = JSON.parse(raw) as { files?: Record<string, string>; changed?: string[] };
        for (const name of parsedDump.changed ?? []) {
          const content = parsedDump.files?.[name];
          if (typeof content !== 'string') continue;
          this.writeFile(session.conversationId, name, content, runId);
          if (!changedFiles.includes(name)) changedFiles.push(name);
        }
      } catch {
        // A script that broke the bridge still gets its stdout/stderr back.
      }
      try {
        const out = sandbox.__out;
        if (Array.isArray(out)) stdout += out.map((line) => String(line)).join('\n');
        const errs = sandbox.__err;
        if (Array.isArray(errs)) stderr += errs.map((line) => String(line)).join('\n');
      } catch {
        // ignore unreadable output
      }
    };

    try {
      const context = vm.createContext(sandbox, {
        // No eval and no Function constructor inside the context. With nothing
        // host-callable injected, this also closes the constructor chain.
        codeGeneration: { strings: false, wasm: false },
      });
      new vm.Script(JAVASCRIPT_BOOTSTRAP).runInContext(context, { timeout: JS_SYNC_TIMEOUT_MS });

      // Wrap in an async IIFE so top-level `await` works. `timeout` bounds the
      // synchronous portion; the race bounds total wall clock (there are no
      // timers in the context, so an awaited timer never resolves).
      const script = new vm.Script(`(async () => {\n${executableCode}\n})()`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Execution exceeded ${JS_EXEC_TIMEOUT_MS}ms wall-clock limit`)),
          JS_EXEC_TIMEOUT_MS,
        );
      });
      let onAbort: (() => void) | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('Execution cancelled.'));
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      let result: unknown;
      try {
        result = await Promise.race([
          Promise.resolve(script.runInContext(context, { timeout: JS_SYNC_TIMEOUT_MS })),
          deadline,
          cancelled,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
      collect();
      if (result !== undefined && !stdout.trim()) {
        stdout += typeof result === 'object' ? JSON.stringify(result, null, 2) : String(result);
      }

      return {
        executionId,
        sessionId: session.sessionId,
        language,
        code,
        status: 'success',
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        outputs: stdout ? [{ id: uuidv7(), timestamp: Date.now(), kind: 'stdout', text: stdout }] : [],
        changedFiles,
        startedAt: startTime,
        endedAt: Date.now(),
        durationMs: Date.now() - startTime,
        ...vmMeta,
      };
    } catch (err: unknown) {
      const errName = err instanceof Error && err.name ? err.name : 'Error';
      const rawMsg = err instanceof Error ? err.message : String(err);
      let msg = errName !== 'Error' && !rawMsg.startsWith(errName)
        ? `${errName}: ${rawMsg}`
        : rawMsg;
      if (
        /SyntaxError|Unexpected token|Unexpected identifier/i.test(msg)
        && /(?:<\/parameter\s*>|<\/function\s*>|<\/tool_call\s*>)\s*$/i.test(code)
      ) {
        msg = `${msg} — trailing tool-call closing tags (</parameter>, </function>, </tool_call>) leaked into the code string. Resend only the executable code without those tags.`;
      } else if (language === 'typescript' && /SyntaxError|Unexpected token|Unexpected identifier/i.test(msg)) {
        msg = `${msg} — rerun with plain JavaScript (type annotations removed) if unsupported syntax was used.`;
      }
      const errorKind = /cancelled/i.test(msg)
        ? 'cancelled' as const
        : /wall-clock limit|timed out/i.test(msg)
          ? 'timeout' as const
          : 'non_zero_exit' as const;
      collect();
      return {
        executionId,
        sessionId: session.sessionId,
        language,
        code,
        status: 'error',
        stdout: stdout.trim(),
        stderr: msg,
        outputs: [],
        changedFiles,
        startedAt: startTime,
        endedAt: Date.now(),
        durationMs: Date.now() - startTime,
        error: msg,
        errorKind,
        ...vmMeta,
      };
    }
  }

  private async executePython(
    session: ServerSandboxSession,
    code: string,
    executionId: string,
    startTime: number,
    runId?: string,
    signal?: AbortSignal,
  ): Promise<SandboxExecutionResult> {
    const scriptFile = path.join(session.sandboxDir, `_run_${executionId}.py`);
    const before = this.snapshotSessionFiles(session);
    fs.writeFileSync(scriptFile, code, 'utf-8');

    let launchMeta: {
      isolation: 'os' | 'trusted-local';
      sandboxAdapter: string;
      sandboxEnforced: boolean;
      degradedReason: string | null;
    } | null = null;
    try {
      // guardPythonArgs adds `-I` once and prepends PYTHON_AUDIT_GUARD before user code runs.
      const managed = this.executionEnvironmentForConversation(session.conversationId);
      const launch = prepareSandboxLaunch({
        profile: 'workspace-write',
        command: 'python3',
        args: [scriptFile],
        cwd: session.sandboxDir,
        workspaceRoot: session.sandboxDir,
        networkAllowed: false,
        allowInterpreter: true,
        timeoutMs: PYTHON_EXEC_TIMEOUT_MS,
        ...(managed ? { managedEnv: managed.env, ...(managed.mountPaths ? { managedReadOnlyPaths: managed.mountPaths } : {}) } : {}),
      });
      launchMeta = {
        isolation: launch.isolation,
        sandboxAdapter: launch.sandboxAdapter,
        sandboxEnforced: launch.isolation === 'os',
        degradedReason: launch.degradedReason,
      };
      const result = await runPreparedProcess(launch, {
        signal,
        timeoutMs: PYTHON_EXEC_TIMEOUT_MS,
        maxOutputBytes: 2 * 1024 * 1024,
      });

      try { fs.unlinkSync(scriptFile); } catch { /* noop */ }

      const changed = this.syncSessionFiles(session, before);
      if (result.exitCode !== 0) {
        const message = (result.stderr || `Python exited with code ${result.exitCode ?? 'signal'}`).trim();
        const isSecurityBlock = /PermissionError:\s*sandbox:/i.test(message);
        return {
          executionId,
          sessionId: session.sessionId,
          language: 'python',
          code,
          status: 'error',
          stdout: result.stdout.trim(),
          stderr: message,
          outputs: [],
          changedFiles: changed,
          startedAt: startTime,
          endedAt: Date.now(),
          durationMs: Date.now() - startTime,
          error: message,
          exitCode: result.exitCode,
          errorKind: isSecurityBlock ? 'security_blocked' : 'non_zero_exit',
          ...launchMeta,
        };
      }

      return {
        executionId,
        sessionId: session.sessionId,
        language: 'python',
        code,
        status: 'success',
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        outputs: result.stdout ? [{ id: uuidv7(), timestamp: Date.now(), kind: 'stdout', text: result.stdout }] : [],
        changedFiles: changed,
        startedAt: startTime,
        endedAt: Date.now(),
        durationMs: Date.now() - startTime,
        exitCode: 0,
        ...launchMeta,
      };
    } catch (err: unknown) {
      try { fs.unlinkSync(scriptFile); } catch { /* noop */ }
      const changed = this.syncSessionFiles(session, before);
      const errorObj = err as { stdout?: string; stderr?: string; message?: string; code?: string };
      const missingRuntime = errorObj.code === 'ENOENT';
      const isCancelled = err instanceof ProcessCancelledError;
      const isTimeout = err instanceof ProcessTimeoutError;
      const isSandboxUnavailable = errorObj.code === 'sandbox_unavailable';
      const isPolicyError = errorObj.code === 'process_policy' || errorObj.code === 'path_escape';
      const message = isCancelled
        ? 'Execution cancelled.'
        : isTimeout
          ? err.message
          : missingRuntime
            ? 'Python is not available on this server (python3 was not found on PATH). Use run_code with language "javascript" instead.'
            : (errorObj.stderr || errorObj.message || 'Python execution failed');
      const errorKind = isCancelled
        ? 'cancelled'
        : isTimeout
          ? 'timeout'
          : missingRuntime
            ? 'runtime_missing'
            : isSandboxUnavailable
              ? 'sandbox_unavailable'
              : isPolicyError
                ? 'permission_denied'
                : 'launch_failure';
      return {
        executionId,
        sessionId: session.sessionId,
        language: 'python',
        code,
        status: 'error',
        stdout: (errorObj.stdout || '').trim(),
        stderr: message.trim(),
        outputs: [],
        changedFiles: changed,
        startedAt: startTime,
        endedAt: Date.now(),
        durationMs: Date.now() - startTime,
        error: message.trim(),
        errorKind,
        ...(launchMeta ?? {}),
      };
    }
  }

  public async runShell(
    conversationId: string,
    command: string,
    runId?: string,
    signal?: AbortSignal,
    stdin?: string,
  ): Promise<SandboxExecutionResult> {
    const session = this.getOrCreateSession(conversationId);
    return this.withCaptureAsync(session, runId, 'sandbox.run_shell', () =>
      this.runShellInternal(session, conversationId, command, runId, signal, stdin),
    );
  }

  private async runShellInternal(
    session: ServerSandboxSession,
    conversationId: string,
    command: string,
    runId?: string,
    signal?: AbortSignal,
    stdin?: string,
  ): Promise<SandboxExecutionResult> {
    const start = Date.now();
    const executionId = uuidv7();

    const trimmed = command.trim();
    if (!trimmed) {
      return {
        executionId,
        sessionId: conversationId,
        language: 'shell',
        code: command,
        status: 'error',
        stdout: '',
        stderr: 'Empty command',
        outputs: [],
        changedFiles: [],
        startedAt: start,
        endedAt: Date.now(),
        durationMs: Date.now() - start,
        error: 'Empty command',
      };
    }

    // Parsed without a shell. Newlines, operators and unclosed quotes are all
    // refused here, and the argv below is passed to execFile — no shell is
    // ever involved, so a second command cannot be injected.
    const parsed = parseShellCommand(trimmed);
    if (!parsed) {
      return {
        executionId,
        sessionId: conversationId,
        language: 'shell',
        code: command,
        status: 'error',
        stdout: '',
        stderr: 'Security Error: Command blocked: shell operators, redirects, chaining and newlines are not allowed',
        outputs: [],
        changedFiles: [],
        startedAt: start,
        endedAt: Date.now(),
        durationMs: Date.now() - start,
        error: 'Security Error: Command blocked: shell operators, redirects, chaining and newlines are not allowed',
      };
    }

    const baseCommand = parsed.command;
    if (!ALLOWED_SHELL_COMMANDS.has(baseCommand)) {
      const rejection = describeCommandRejection(baseCommand);
      const message = `Security Error: Command blocked: ${rejection.reason} ${rejection.alternative}`;
      return {
        executionId,
        sessionId: conversationId,
        language: 'shell',
        code: command,
        status: 'error',
        stdout: '',
        stderr: message,
        outputs: [],
        changedFiles: [],
        startedAt: start,
        endedAt: Date.now(),
        durationMs: Date.now() - start,
        error: message,
        errorKind: 'permission_denied',
      };
    }

    let launch;
    try {
      const managed = this.executionEnvironmentForConversation(conversationId);
      launch = prepareSandboxLaunch({
        profile: 'workspace-write',
        command: parsed.command,
        args: parsed.args,
        cwd: session.sandboxDir,
        workspaceRoot: session.sandboxDir,
        networkAllowed: false,
        timeoutMs: SHELL_EXEC_TIMEOUT_MS,
        ...(managed ? { managedEnv: managed.env, ...(managed.mountPaths ? { managedReadOnlyPaths: managed.mountPaths } : {}) } : {}),
      });
    } catch (policyError) {
      const msg = policyError instanceof Error ? policyError.message : String(policyError);
      const isSandboxUnavailable = (policyError as { code?: string })?.code === 'sandbox_unavailable';
      return {
        executionId,
        sessionId: conversationId,
        language: 'shell' as const,
        code: command,
        status: 'error' as const,
        stdout: '',
        stderr: `Security Error: Command blocked: ${msg}`,
        outputs: [],
        changedFiles: [],
        startedAt: start,
        endedAt: Date.now(),
        durationMs: Date.now() - start,
        error: `Security Error: Command blocked: ${msg}`,
        errorKind: isSandboxUnavailable ? 'sandbox_unavailable' : 'permission_denied',
      };
    }

    const launchMeta = {
      isolation: launch.isolation,
      sandboxAdapter: launch.sandboxAdapter,
      sandboxEnforced: launch.isolation === 'os',
      degradedReason: launch.degradedReason,
    };
    const before = this.snapshotSessionFiles(session);

    try {
      const result = await runPreparedProcess(launch, {
        signal,
        stdin,
        timeoutMs: SHELL_EXEC_TIMEOUT_MS,
        maxOutputBytes: 2 * 1024 * 1024,
      });

      const changed = this.syncSessionFiles(session, before);
      if (result.exitCode !== 0) {
        const message = (result.stderr || `Exited with code ${result.exitCode ?? 'signal'}`).trim();
        return {
          executionId,
          sessionId: conversationId,
          language: 'shell',
          code: command,
          status: 'error',
          stdout: result.stdout.trim(),
          stderr: message,
          outputs: [],
          changedFiles: changed,
          startedAt: start,
          endedAt: Date.now(),
          durationMs: Date.now() - start,
          error: message,
          exitCode: result.exitCode,
          errorKind: 'non_zero_exit',
          ...launchMeta,
        };
      }

      return {
        executionId,
        sessionId: conversationId,
        language: 'shell',
        code: command,
        status: 'success',
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        outputs: result.stdout ? [{ id: uuidv7(), timestamp: Date.now(), kind: 'stdout', text: result.stdout }] : [],
        changedFiles: changed,
        startedAt: start,
        endedAt: Date.now(),
        durationMs: Date.now() - start,
        exitCode: 0,
        ...launchMeta,
      };
    } catch (err: unknown) {
      const changed = this.syncSessionFiles(session, before);
      const errorObj = err as { stdout?: string; stderr?: string; message?: string; code?: string };
      const isCancelled = err instanceof ProcessCancelledError;
      const isTimeout = err instanceof ProcessTimeoutError;
      const missingRuntime = errorObj.code === 'ENOENT';
      const message = isCancelled
        ? 'Shell command cancelled.'
        : isTimeout
          ? err.message
          : missingRuntime
            ? `Executable "${parsed.command}" is not available on this host.`
            : (errorObj.stderr || errorObj.message || 'Shell execution failed');
      const errorKind = isCancelled
        ? 'cancelled'
        : isTimeout
          ? 'timeout'
          : missingRuntime
            ? 'runtime_missing'
            : 'launch_failure';
      return {
        executionId,
        sessionId: conversationId,
        language: 'shell',
        code: command,
        status: 'error',
        stdout: (errorObj.stdout || '').trim(),
        stderr: message.trim(),
        outputs: [],
        changedFiles: changed,
        startedAt: start,
        endedAt: Date.now(),
        durationMs: Date.now() - start,
        error: message.trim(),
        errorKind,
        ...launchMeta,
      };
    }
  }
}

export const serverSandbox = new ServerSandboxManager();
