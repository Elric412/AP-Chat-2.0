/**
 * Sandbox Manager
 *
 * Owns per-conversation sandbox sessions. Each session keeps an
 * isolated virtual filesystem and a pinned Python worker (Pyodide
 * boot is expensive — ~3s — so we keep it warm). JavaScript executions
 * use a fresh worker per call to guarantee isolation.
 *
 * Resource enforcement:
 *   - timeout: terminate worker, emit timeout result
 *   - output cap: enforced inside worker, truncates further pushes
 *   - disk cap: enforced when copying VFS back into the session
 *   - network: workers strip fetch/XHR/WS unless explicitly allowed
 */

import { uuidv7 } from '../lib/uuid';
import { DEFAULT_SANDBOX_LIMITS, mergeLimits } from './limits';
import { PYTHON_WORKER_SOURCE } from './python-worker-source';
import { JS_WORKER_SOURCE } from './js-worker-source';
import { runLocalShell, splitCommandArgs, type LocalShellVfs } from './local-shell';
import {
  beginBrowserCapture,
  clearBrowserChanges,
  finishBrowserCapture,
  inspectBrowserChangeSet,
  listBrowserChangeSets,
  listBrowserRevisions,
  rollbackBrowserChangeSet,
  type BrowserRollbackResult,
  type BrowserVfsAccess,
} from './browser-changes';
import type {
  SandboxExecutionRequest,
  SandboxExecutionResult,
  SandboxFile,
  SandboxLimits,
  SandboxOutputChunk,
  SandboxSession,
} from './types';

export type PyRuntimeState = 'uninitialized' | 'booting' | 'ready' | 'error';

export const VALID_PY_RUNTIME_TRANSITIONS: Record<
  PyRuntimeState,
  readonly PyRuntimeState[]
> = {
  uninitialized: ['booting', 'error'],
  booting: ['ready', 'error', 'uninitialized'],
  ready: ['uninitialized', 'error'],
  error: ['booting', 'uninitialized'],
};

export function canTransitionPyRuntime(
  from: PyRuntimeState,
  to: PyRuntimeState,
): boolean {
  if (from === to) return true;
  return VALID_PY_RUNTIME_TRANSITIONS[from]?.includes(to) ?? false;
}

interface InternalSession {
  meta: SandboxSession;
  files: Map<string, SandboxFile>;
  dirs: Set<string>;
  cwd: string;
  pyWorker: Worker | null;
  pyWorkerUrl: string | null;
  pyState: PyRuntimeState;
  pyBootPromise: Promise<PendingResult> | null;
  captureDepth: number;
}

/** Pyodide is a ~10 MB CDN download on first use; give it its own budget. */
const PYODIDE_BOOT_TIMEOUT_MS = 180_000;

/**
 * Warm sessions kept alive at once. Every warm session pins a Pyodide worker
 * (~10 MB plus its heap), so an unbounded map grew for the life of the tab.
 * Least-recently-used idle sessions are evicted when this is reached.
 */
const MAX_WARM_SESSIONS = 8;

const sessions = new Map<string, InternalSession>();
const listeners = new Set<(sessionId: string) => void>();

function blobUrl(source: string): string {
  const blob = new Blob([source], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}

function notify(sessionId: string): void {
  for (const l of listeners) l(sessionId);
}

/** A session with an in-flight execution is never evicted. */
function isBusy(session: InternalSession): boolean {
  return pendingBySession.has(session.meta.sessionId);
}

/** Evict least-recently-used idle sessions so warm workers cannot accumulate. */
function pruneSessions(keepId: string): void {
  if (sessions.size < MAX_WARM_SESSIONS) return;
  const victims = Array.from(sessions.values())
    .filter((s) => s.meta.sessionId !== keepId && !isBusy(s))
    .sort((a, b) => a.meta.lastUsedAt - b.meta.lastUsedAt);
  while (sessions.size >= MAX_WARM_SESSIONS && victims.length > 0) {
    const victim = victims.shift()!;
    disposePyWorker(victim);
    sessions.delete(victim.meta.sessionId);
    notify(victim.meta.sessionId);
  }
}

function ensureSession(conversationId: string): InternalSession {
  const sessionId = conversationId;
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  pruneSessions(sessionId);
  const meta: SandboxSession = {
    sessionId,
    conversationId,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    diskUsed: 0,
    executionCount: 0,
  };
  const session: InternalSession = {
    meta,
    files: new Map(),
    dirs: new Set(),
    cwd: '',
    pyWorker: null,
    pyWorkerUrl: null,
    pyState: 'uninitialized',
    pyBootPromise: null,
    captureDepth: 0,
  };
  sessions.set(sessionId, session);
  return session;
}

function transitionPyState(session: InternalSession, next: PyRuntimeState): void {
  if (canTransitionPyRuntime(session.pyState, next)) {
    session.pyState = next;
  }
}

function ensurePyWorker(session: InternalSession): Worker {
  if (session.pyWorker) return session.pyWorker;
  const url = blobUrl(PYTHON_WORKER_SOURCE);
  const w = new Worker(url);
  session.pyWorker = w;
  session.pyWorkerUrl = url;
  return w;
}

function disposePyWorker(session: InternalSession, nextState: PyRuntimeState = 'uninitialized'): void {
  if (session.pyWorker) { try { session.pyWorker.terminate(); } catch { /* noop */ } }
  if (session.pyWorkerUrl) { try { URL.revokeObjectURL(session.pyWorkerUrl); } catch { /* noop */ } }
  session.pyWorker = null;
  session.pyWorkerUrl = null;
  session.pyBootPromise = null;
  transitionPyState(session, nextState);
}

function filesArray(session: InternalSession): SandboxFile[] {
  return Array.from(session.files.values());
}

/** Base64 without spreading a large array into one call (stack overflow risk). */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Canonical VFS path. Model-authored paths can carry stray whitespace in a
 * segment (" notes.md", " sandbox/notes.md"); trimming keeps those files
 * reachable by the tool paths read_file and run_shell use.
 */
function sanitizeVfsPath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '.')
    .join('/');
}

function putFile(
  conversationId: string,
  path: string,
  contentB64: string,
  bytes: number,
  mimeType: string,
): SandboxFile {
  const session = ensureSession(conversationId);
  const filePath = sanitizeVfsPath(path) || path;
  const file: SandboxFile = { path: filePath, contentB64, bytes, mimeType, updatedAt: Date.now() };
  session.files.set(filePath, file);
  session.meta.diskUsed = filesArray(session).reduce((total, entry) => total + entry.bytes, 0);
  notify(conversationId);
  return file;
}

interface WorkerResponse {
  id: string;
  ok: boolean;
  stdout: string;
  stderr: string;
  outputs: Array<Omit<SandboxOutputChunk, 'id' | 'timestamp'>>;
  files?: SandboxFile[];
  changedFiles?: string[];
  error?: string;
}

interface StreamChunkMsg {
  id: string;
  __stream: true;
  chunk: Omit<SandboxOutputChunk, 'id' | 'timestamp'>;
}

type PendingResult = WorkerResponse | { timedOut: true } | { cancelled: true };

// Per-session pending python execution — enables cooperative cancel().
interface PendingRun {
  resolve: (r: PendingResult) => void;
  timer: ReturnType<typeof setTimeout>;
  handler: (ev: MessageEvent) => void;
  worker: Worker;
  onDispose: () => void;
}
const pendingBySession = new Map<string, PendingRun>();

function runWithWorker(
  worker: Worker,
  payload: Record<string, unknown>,
  timeoutMs: number,
  onTimeout: () => void,
  opts?: { sessionId?: string; onStream?: (c: Omit<SandboxOutputChunk, 'id' | 'timestamp'>) => void },
): Promise<PendingResult> {
  return new Promise((resolve) => {
    const id = uuidv7();
    let settled = false;
    const finish = (v: PendingResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeEventListener('message', handler);
      worker.removeEventListener('error', onError);
      worker.removeEventListener('messageerror', onError);
      if (opts?.sessionId) pendingBySession.delete(opts.sessionId);
      resolve(v);
    };
    const timer = setTimeout(() => { onTimeout(); finish({ timedOut: true }); }, timeoutMs);
    // A blob worker blocked by the content-security policy, out of memory, or
    // failing to parse never posts a message. Without this listener the run sat
    // until the whole timeout and then blamed the code for a timeout.
    const onError = (event: Event) => {
      const detail = event as unknown as { message?: unknown };
      const message = typeof detail.message === 'string' ? detail.message : 'the worker crashed';
      finish({
        id,
        ok: false,
        stdout: '',
        stderr: '',
        outputs: [],
        error: `The sandbox worker failed to run: ${message}. The browser blocked it or it ran out of memory; retry, or answer without executing code.`,
      });
      onTimeout();
    };

    const handler = (ev: MessageEvent<WorkerResponse | StreamChunkMsg>) => {
      const data = ev.data as WorkerResponse | StreamChunkMsg;
      if (!data || data.id !== id) return;
      if ((data as StreamChunkMsg).__stream) {
        try { opts?.onStream?.((data as StreamChunkMsg).chunk); } catch { /* noop */ }
        return;
      }
      finish(data as WorkerResponse);
    };
    worker.addEventListener('message', handler);
    worker.addEventListener('error', onError);
    worker.addEventListener('messageerror', onError);
    if (opts?.sessionId) {
      pendingBySession.set(opts.sessionId, { resolve: finish, timer, handler, worker, onDispose: onTimeout });
    }
    worker.postMessage({ ...payload, id });
  });
}

function decorateOutputs(raw: WorkerResponse['outputs']): SandboxOutputChunk[] {
  return (raw || []).map((o) => ({ id: uuidv7(), timestamp: Date.now(), ...o }));
}

function failureResult(
  req: SandboxExecutionRequest,
  executionId: string,
  startedAt: number,
  status: SandboxExecutionResult['status'],
  error: string,
): SandboxExecutionResult {
  const endedAt = Date.now();
  return {
    executionId, sessionId: req.sessionId, language: req.language, code: req.code,
    startedAt, endedAt, durationMs: endedAt - startedAt,
    status, outputs: [], stdout: '', stderr: '', changedFiles: [], error,
  };
}

function applyVfsBack(session: InternalSession, files: SandboxFile[] | undefined, limits: SandboxLimits): void {
  if (!files) return;
  let total = 0;
  for (const f of files) total += f.bytes;
  if (total > limits.maxDiskBytes) {
    // Reject the write entirely — better than silent partial state.
    throw new Error(`Sandbox disk quota exceeded (${total} > ${limits.maxDiskBytes} bytes)`);
  }
  session.files.clear();
  for (const f of files) {
    const clean = sanitizeVfsPath(f.path);
    if (!clean) continue;
    session.files.set(clean, clean === f.path ? f : { ...f, path: clean });
  }
  session.meta.diskUsed = filesArray(session).reduce((sum, entry) => sum + entry.bytes, 0);
}

function browserAccessFor(session: InternalSession, conversationId: string): BrowserVfsAccess {
  return {
    readFiles: () => filesArray(session),
    setFile: (file) => {
      session.files.set(file.path, file);
      session.meta.diskUsed = filesArray(session).reduce((sum, entry) => sum + entry.bytes, 0);
      notify(conversationId);
    },
    deleteFile: (path) => {
      const removed = session.files.delete(path);
      if (removed) {
        session.meta.diskUsed = filesArray(session).reduce((sum, entry) => sum + entry.bytes, 0);
        notify(conversationId);
      }
      return removed;
    },
  };
}

/** Record one browser VFS mutation as a revisioned change set. Nested calls reuse the outer capture. */
function captureBrowserChange<T>(
  conversationId: string,
  objective: string,
  tool: string,
  run: () => T,
): T {
  const session = ensureSession(conversationId);
  if (session.captureDepth > 0) return run();
  session.captureDepth += 1;
  const access = browserAccessFor(session, conversationId);
  const capture = beginBrowserCapture(conversationId, objective, access);
  try {
    const result = run();
    finishBrowserCapture(capture, access, { tool, process: 'browser-sandbox', surface: 'browser' });
    return result;
  } catch (error) {
    // A failed operation may still have changed files; record the partial change honestly.
    try {
      finishBrowserCapture(capture, access, { tool, process: 'browser-sandbox', surface: 'browser' });
    } catch { /* keep the original error */ }
    throw error;
  } finally {
    session.captureDepth -= 1;
  }
}

async function captureBrowserChangeAsync<T>(
  conversationId: string,
  objective: string,
  tool: string,
  run: () => Promise<T>,
): Promise<T> {
  const session = ensureSession(conversationId);
  if (session.captureDepth > 0) return run();
  session.captureDepth += 1;
  const access = browserAccessFor(session, conversationId);
  const capture = beginBrowserCapture(conversationId, objective, access);
  try {
    const result = await run();
    finishBrowserCapture(capture, access, { tool, process: 'browser-sandbox', surface: 'browser' });
    return result;
  } catch (error) {
    try {
      finishBrowserCapture(capture, access, { tool, process: 'browser-sandbox', surface: 'browser' });
    } catch { /* keep the original error */ }
    throw error;
  } finally {
    session.captureDepth -= 1;
  }
}

export const sandboxManager = {
  subscribe(cb: (sessionId: string) => void): () => void {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },

  getSession(conversationId: string): SandboxSession | null {
    return sessions.get(conversationId)?.meta ?? null;
  },

  listFiles(conversationId: string): SandboxFile[] {
    const s = sessions.get(conversationId);
    return s ? filesArray(s) : [];
  },

  /** Remove one file. Returns true when a file was removed. */
  removeFile(conversationId: string, path: string): boolean {
    if (!sessions.get(conversationId)) return false;
    return captureBrowserChange(conversationId, `Remove ${path}`, 'sandbox.remove_file', () => {
      const s = sessions.get(conversationId);
      if (!s) return false;
      const removed = s.files.delete(path);
      if (removed) notify(conversationId);
      return removed;
    });
  },

  /** Move one file, keeping its bytes and type. Returns false when missing. */
  moveFile(conversationId: string, fromPath: string, toPath: string): boolean {
    if (!sessions.get(conversationId)?.files.get(fromPath)) return false;
    return captureBrowserChange(conversationId, `Move ${fromPath} to ${toPath}`, 'sandbox.move_file', () => {
      const s = sessions.get(conversationId);
      const entry = s?.files.get(fromPath);
      if (!s || !entry) return false;
      s.files.delete(fromPath);
      s.files.set(toPath, { ...entry, path: toPath, updatedAt: Date.now() });
      notify(conversationId);
      return true;
    });
  },

  reset(conversationId: string): void {
    const s = sessions.get(conversationId);
    if (s) disposePyWorker(s);
    clearBrowserChanges(conversationId);
    sessions.delete(conversationId);
    notify(conversationId);
  },

  writeFile(conversationId: string, path: string, text: string, mimeType = 'text/plain'): SandboxFile {
    return captureBrowserChange(conversationId, `Write ${path}`, 'sandbox.write_file', () => {
      const bytes = new TextEncoder().encode(text);
      return putFile(conversationId, path, bytesToBase64(bytes), bytes.length, mimeType);
    });
  },

  /** Write raw bytes (remote artifacts may be binary). */
  writeBinaryFile(
    conversationId: string,
    path: string,
    bytes: Uint8Array,
    mimeType = 'application/octet-stream',
  ): SandboxFile {
    return captureBrowserChange(conversationId, `Write binary ${path}`, 'sandbox.write_binary_file', () =>
      putFile(conversationId, path, bytesToBase64(bytes), bytes.length, mimeType),
    );
  },

  /** Content-hash revisions of the browser VFS for one conversation. */
  listRevisions(conversationId: string) {
    return listBrowserRevisions(conversationId);
  },

  /** Change sets recorded for browser VFS mutations, newest first. */
  listChangeSets(conversationId: string) {
    return listBrowserChangeSets(conversationId);
  },

  inspectChangeSet(conversationId: string, changeSetId: string) {
    return inspectBrowserChangeSet(conversationId, changeSetId);
  },

  /** Conflict-aware rollback of one browser change set. */
  rollbackChangeSet(conversationId: string, changeSetId: string, options: { allowThreeWayMerge?: boolean } = {}): BrowserRollbackResult {
    const session = sessions.get(conversationId);
    if (!session) {
      return {
        ok: false, code: 'NOT_FOUND', reason: 'change set not found', conflicts: [],
        changeSet: null, compensatingChangeSetId: null, mergedPaths: [],
      };
    }
    return rollbackBrowserChangeSet(conversationId, changeSetId, browserAccessFor(session, conversationId), options);
  },

  readFile(conversationId: string, path: string): string | null {
    const s = sessions.get(conversationId);
    if (!s) return null;
    const f = s.files.get(path) ?? s.files.get(sanitizeVfsPath(path));
    if (!f) return null;
    try {
      const bin = Uint8Array.from(atob(f.contentB64), c => c.charCodeAt(0));
      return new TextDecoder().decode(bin);
    } catch { return null; }
  },

  /**
   * Raw file bytes as base64. `readFile` decodes UTF-8, which destroys an image
   * or a PDF on the way out; artifacts store those encoded instead.
   */
  readFileBase64(conversationId: string, path: string): string | null {
    const s = sessions.get(conversationId);
    if (!s) return null;
    const f = s.files.get(path) ?? s.files.get(sanitizeVfsPath(path));
    return f ? f.contentB64 : null;
  },

  /** Run a POSIX-ish shell command (ls, cat, mkdir, mv, cp, rm, grep, find, …). */
  async runShell(
    conversationId: string,
    command: string,
    onStream?: (c: Omit<SandboxOutputChunk, 'id' | 'timestamp'>) => void,
    stdin?: string,
  ): Promise<SandboxExecutionResult> {
    return captureBrowserChangeAsync(conversationId, `Run shell: ${command.slice(0, 80)}`, 'sandbox.run_shell', () =>
      this.runShellInternal(conversationId, command, onStream, stdin),
    );
  },

  async runShellInternal(
    conversationId: string,
    command: string,
    onStream?: (c: Omit<SandboxOutputChunk, 'id' | 'timestamp'>) => void,
    stdin?: string,
  ): Promise<SandboxExecutionResult> {
    const trimmed = command.trim();
    const parsed = trimmed ? splitCommandArgs(trimmed) : { ok: false as const, error: 'Empty command.' };
    if (parsed.ok && parsed.args.length > 0) {
      const cmd = parsed.args[0]!.value;
      if (cmd === 'python' || cmd === 'python3') {
        const rest = parsed.args.slice(1).map((a) => a.value);
        if (rest[0] === '-c') {
          return this.execute(
            { sessionId: conversationId, language: 'python', code: rest[1] ?? '', stdin },
            onStream,
          );
        }
        if (rest[0] && !rest[0].startsWith('-')) {
          const scriptPath = rest[0].replace(/\\/g, '/').replace(/^\/+(?:sandbox\/)?/i, '');
          const scriptText = this.readFile(conversationId, scriptPath);
          if (scriptText === null) {
            const now = Date.now();
            const err = `python: can't open file '${rest[0]}': No such file or directory`;
            return {
              executionId: uuidv7(),
              sessionId: conversationId,
              language: 'shell',
              code: command,
              startedAt: now,
              endedAt: now,
              durationMs: 0,
              status: 'error',
              outputs: [],
              stdout: '',
              stderr: err,
              changedFiles: [],
              error: err,
            };
          }
          return this.execute(
            { sessionId: conversationId, language: 'python', code: scriptText, stdin },
            onStream,
          );
        }
        const now = Date.now();
        const err = "sandbox: only 'python -c <code>' or 'python <script.py>' is supported";
        return {
          executionId: uuidv7(),
          sessionId: conversationId,
          language: 'shell',
          code: command,
          startedAt: now,
          endedAt: now,
          durationMs: 0,
          status: 'error',
          outputs: [],
          stdout: '',
          stderr: err,
          changedFiles: [],
          error: err,
        };
      }
    }

    const session = ensureSession(conversationId);
    const executionId = uuidv7();
    const startedAt = Date.now();
    session.meta.lastUsedAt = startedAt;
    session.meta.executionCount += 1;

    const vfs: LocalShellVfs = {
      dirs: session.dirs,
      hasFile: (filePath) => session.files.has(filePath),
      listFilePaths: () => Array.from(session.files.keys()),
      readText: (filePath) => this.readFile(conversationId, filePath),
      writeText: (filePath, text, mimeType = 'text/plain') => {
        const bytes = new TextEncoder().encode(text);
        const file: SandboxFile = {
          path: filePath,
          contentB64: bytesToBase64(bytes),
          bytes: bytes.length,
          mimeType,
          updatedAt: Date.now(),
        };
        session.files.set(filePath, file);
      },
      deleteFile: (filePath) => session.files.delete(filePath),
      copyFileEntry: (src, dst) => {
        const entry = session.files.get(src);
        if (!entry) return;
        session.files.set(dst, { ...entry, path: dst, updatedAt: Date.now() });
      },
    };

    const outcome = runLocalShell(command, vfs, stdin, session.cwd);
    if (outcome.cwd !== undefined) {
      session.cwd = outcome.cwd;
    }
    session.meta.diskUsed = filesArray(session).reduce((total, entry) => total + entry.bytes, 0);

    if (onStream) {
      if (outcome.stdout) {
        try { onStream({ kind: 'stdout', text: outcome.stdout }); } catch { /* noop */ }
      }
      if (outcome.stderr) {
        try { onStream({ kind: 'stderr', text: outcome.stderr }); } catch { /* noop */ }
      }
    }

    notify(conversationId);
    const endedAt = Date.now();
    return {
      executionId,
      sessionId: conversationId,
      language: 'shell',
      code: command,
      startedAt,
      endedAt,
      durationMs: endedAt - startedAt,
      status: outcome.status,
      outputs: [],
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      changedFiles: outcome.changedFiles,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
  },

  /** Install Python packages via micropip (best-effort, pure-python wheels). */
  async installPackages(
    conversationId: string,
    packages: string[],
    onStream?: (c: Omit<SandboxOutputChunk, 'id' | 'timestamp'>) => void,
  ): Promise<SandboxExecutionResult> {
    return this.execute({
      sessionId: conversationId,
      language: 'python',
      code: '',
      action: 'install',
      packages,
    } as SandboxExecutionRequest & { action: 'install'; packages: string[] }, onStream);
  },

  /** Cancel the in-flight execution for a session (Python only for now). */
  cancel(conversationId: string): boolean {
    const p = pendingBySession.get(conversationId);
    if (!p) return false;
    try { p.onDispose(); } catch { /* noop */ }
    p.resolve({ cancelled: true });
    return true;
  },

  async execute(
    req: SandboxExecutionRequest,
    onStream?: (chunk: Omit<SandboxOutputChunk, 'id' | 'timestamp'>) => void,
  ): Promise<SandboxExecutionResult> {
    return captureBrowserChangeAsync(req.sessionId, `Execute ${req.language}`, `sandbox.execute.${req.language}`, () =>
      this.executeInternal(req, onStream),
    );
  },

  async executeInternal(
    req: SandboxExecutionRequest,
    onStream?: (chunk: Omit<SandboxOutputChunk, 'id' | 'timestamp'>) => void,
  ): Promise<SandboxExecutionResult> {
    const session = ensureSession(req.sessionId);
    const limits = mergeLimits(DEFAULT_SANDBOX_LIMITS, req.limits);
    const executionId = uuidv7();
    const startedAt = Date.now();
    session.meta.lastUsedAt = startedAt;
    session.meta.executionCount += 1;

    // No Worker global means this host cannot run the browser sandbox at all
    // (a Node process driving the browser manager, or a locked-down page).
    // Report it as a failed execution the model can act on: throwing here
    // escaped the executor with a bare "Worker is not defined".
    if (typeof (globalThis as { Worker?: unknown }).Worker === 'undefined') {
      return failureResult(
        req, executionId, startedAt, 'error',
        'The sandbox runtime is unavailable here (no Web Worker). Use another tool, or answer without executing code.',
      );
    }

    let response: PendingResult;
    const action = (req as unknown as { action?: string }).action;

    if (req.language === 'python' || action === 'shell' || action === 'install') {
      const worker = ensurePyWorker(session);
      if (session.pyState !== 'ready') {
        if (!session.pyBootPromise) {
          transitionPyState(session, 'booting');
          // Boot the runtime on its own clock. Previously the CDN download was
          // inside the execution timeout, so first runs timed out loading Pyodide.
          session.pyBootPromise = runWithWorker(
            worker,
            { action: 'boot' },
            PYODIDE_BOOT_TIMEOUT_MS,
            () => disposePyWorker(session, 'error'),
            { onStream },
          );
        }
        const boot = await session.pyBootPromise;
        session.pyBootPromise = null;
        if ('timedOut' in boot) {
          disposePyWorker(session, 'error');
          return failureResult(
            req, executionId, startedAt, 'timeout',
            `The Python runtime did not finish booting within ${Math.round(PYODIDE_BOOT_TIMEOUT_MS / 1000)}s. It is downloaded from cdn.jsdelivr.net on first use — check the network connection or content-security policy, then retry.`,
          );
        }
        if ('cancelled' in boot) {
          transitionPyState(session, 'uninitialized');
          return failureResult(req, executionId, startedAt, 'cancelled', 'Execution cancelled by user.');
        }
        if (!boot.ok) {
          disposePyWorker(session, 'error');
          return failureResult(
            req, executionId, startedAt, 'error',
            `The Python runtime failed to load: ${boot.error ?? 'unknown error'}. The sandbox loads Pyodide from cdn.jsdelivr.net — check the network connection or content-security policy, then retry.`,
          );
        }
        transitionPyState(session, 'ready');
      }
      response = await runWithWorker(
        worker,
        {
          action,
          code: req.code,
          stdin: req.stdin,
          command: (req as unknown as { command?: string }).command,
          packages: (req as unknown as { packages?: string[] }).packages,
          files: filesArray(session),
          limits,
        },
        limits.timeoutMs,
        () => disposePyWorker(session),
        { sessionId: req.sessionId, onStream },
      );
    } else if (req.language === 'javascript' || req.language === 'typescript') {
      // Serve the JS sandbox worker from its own origin path so WORKER_CSP can
      // grant 'unsafe-eval' without exposing it to the document CSP.
      let url: string | null = null;
      let worker: Worker;
      try {
        worker = new Worker('/js-sandbox-worker.js');
      } catch {
        url = blobUrl(JS_WORKER_SOURCE);
        worker = new Worker(url);
      }
      try {
        response = await runWithWorker(
          worker,
          {
            code: req.code,
            files: filesArray(session),
            limits,
            networkAllowed: limits.networkAllowed,
          },
          limits.timeoutMs,
          () => { try { worker.terminate(); } catch { /* noop */ } },
          { sessionId: req.sessionId, onStream },
        );
      } finally {
        try { worker.terminate(); } catch { /* noop */ }
        if (url) { try { URL.revokeObjectURL(url); } catch { /* noop */ } }
      }
    } else {
      return {
        executionId, sessionId: req.sessionId, language: req.language, code: req.code,
        startedAt, endedAt: Date.now(), durationMs: 0,
        status: 'error', outputs: [], stdout: '', stderr: '',
        changedFiles: [], error: `Language "${req.language}" is not supported in this sandbox.`,
      };
    }

    const endedAt = Date.now();
    if ('timedOut' in response) {
      notify(req.sessionId);
      return {
        executionId, sessionId: req.sessionId, language: req.language, code: req.code,
        startedAt, endedAt, durationMs: endedAt - startedAt,
        status: 'timeout', outputs: [], stdout: '', stderr: '',
        changedFiles: [],
        error: `Execution exceeded ${limits.timeoutMs}ms wall-clock limit and was terminated.`,
      };
    }
    if ('cancelled' in response) {
      notify(req.sessionId);
      return {
        executionId, sessionId: req.sessionId, language: req.language, code: req.code,
        startedAt, endedAt, durationMs: endedAt - startedAt,
        status: 'cancelled', outputs: [], stdout: '', stderr: '',
        changedFiles: [], error: 'Execution cancelled by user.',
      };
    }

    const resp = response;
    if (
      !resp.ok &&
      (req.language === 'typescript' || req.language === 'javascript') &&
      /SyntaxError|Unexpected token|Unexpected identifier|Expected|Cannot use import statement/i.test(resp.error ?? '')
    ) {
      const looksLikeTs = req.language === 'typescript'
        || /\b(?:interface|type|enum|implements|readonly)\b|:\s*(?:string|number|boolean|unknown|any|void|never|Record<|Array<)/.test(req.code);
      const hasTrailingToolTags = /(?:<\/parameter\s*>|<\/function\s*>|<\/tool_call\s*>)\s*$/i.test(req.code);
      if (hasTrailingToolTags) {
        resp.error = `${resp.error ?? 'Syntax error'} — trailing tool-call closing tags (</parameter>, </function>, </tool_call>) leaked into the code string. Resend only the executable code without those tags.`;
      } else if (looksLikeTs) {
        resp.error = `${resp.error ?? 'Syntax error'} — the sandbox executes plain JavaScript; TypeScript type annotations are not compiled. Resend the code as JavaScript with the types removed.`;
      } else if (/import|export/i.test(resp.error ?? '')) {
        resp.error = `${resp.error ?? 'Syntax error'} — use CommonJS require('fs'|'path'|'util'|'assert'|'crypto'|'url'|'os') in this sandbox.`;
      }
    }
    try {
      applyVfsBack(session, resp.files, limits);
    } catch (err) {
      resp.ok = false;
      resp.error = err instanceof Error ? err.message : String(err);
    }

    notify(req.sessionId);
    return {
      executionId, sessionId: req.sessionId, language: req.language, code: req.code,
      startedAt, endedAt, durationMs: endedAt - startedAt,
      status: resp.ok ? 'success' : 'error',
      outputs: decorateOutputs(resp.outputs),
      stdout: resp.stdout ?? '',
      stderr: resp.stderr ?? '',
      changedFiles: resp.changedFiles ?? [],
      error: resp.error,
    };
  },
};
