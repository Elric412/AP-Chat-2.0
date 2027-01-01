import { type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { parseShellCommand, type ServerSandboxManager } from '../sandbox/server-sandbox-manager';
import { isServerlessReadOnlyHost } from '../storage/paths';

/** The only capability the task store needs from its workspace root owner. */
export interface ShellTaskRootProvider {
  getOrCreateSession(conversationId: string): { sandboxDir: string };
}
import { prepareSandboxLaunch, type PreparedProcessLaunch } from '../../harness/permissions';
import { resolveProcessPolicy } from '../../harness/execution-policy';
import {
  ProcessCancelledError,
  ProcessTimeoutError,
  launchContextFor,
  runPreparedProcess,
  spawnPrepared,
  terminateProcessTree,
} from '../../harness/process-launcher';
import { uuidv7 } from '../../lib/uuid';

export type ShellTaskStatus =
  | 'running'
  | 'exited'
  | 'signaled'
  | 'timed_out'
  | 'cancelled'
  | 'failed_to_start'
  | 'interrupted';

export const VALID_SHELL_TASK_TRANSITIONS: Readonly<Record<ShellTaskStatus, readonly ShellTaskStatus[]>> = {
  running: ['exited', 'signaled', 'timed_out', 'cancelled', 'failed_to_start', 'interrupted'],
  exited: [],
  signaled: [],
  timed_out: [],
  cancelled: [],
  failed_to_start: [],
  interrupted: [],
};

export function canTransitionShellTask(from: ShellTaskStatus, to: ShellTaskStatus): boolean {
  if (from === to) return true;
  return VALID_SHELL_TASK_TRANSITIONS[from]?.includes(to) ?? false;
}

function transitionShellTaskStatus(record: { status: ShellTaskStatus }, next: ShellTaskStatus): boolean {
  if (!canTransitionShellTask(record.status, next)) return false;
  record.status = next;
  return true;
}

export type ShellOutputStream = 'stdout' | 'stderr' | 'combined';

export interface ShellTaskRecord {
  taskId: string;
  conversationId: string;
  command: string;
  pid: number | null;
  cwd: string;
  status: ShellTaskStatus;
  exitCode: number | null;
  signal: string | null;
  timeoutResolved: boolean;
  startedAt: number;
  endedAt: number | null;
  timeoutMs: number;
  stdout: string;
  stderr: string;
  /** Chronological stdout and stderr with `[stderr] ` prefixes. */
  combined: string;
  /** Count of output chunks produced; the "is there anything new" cursor. */
  outputSeq: number;
  /** True when the full output is still readable from this process. */
  outputRetained: boolean;
  /** True when the process was started in a PTY. */
  interactive?: boolean;
  note?: string;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 15 * 60_000;
const MAX_TASKS_PER_CONVERSATION = 32;
const MAX_OUTPUT_CHARS = 2_000_000;
/** Grace period between SIGTERM and SIGKILL for a whole process tree. */
const KILL_GRACE_MS = 2_000;

/**
 * Clamp a requested background timeout.
 *
 * Fractional, negative and absurd values are refused rather than floored:
 * silently turning `0.5` seconds into 0 or `9e9` into forever changes how long
 * a process runs, which is a safety decision, not a formatting one.
 */
export function normalizeShellTimeout(value: unknown, fallback = DEFAULT_TIMEOUT_MS): { ok: true; ms: number } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') return { ok: true, ms: fallback };
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return { ok: false, error: `timeout_ms must be a whole number of milliseconds; received ${JSON.stringify(value)}.` };
  }
  if (parsed < MIN_TIMEOUT_MS) return { ok: false, error: `timeout_ms must be at least ${MIN_TIMEOUT_MS}; received ${parsed}.` };
  if (parsed > MAX_TIMEOUT_MS) return { ok: true, ms: MAX_TIMEOUT_MS };
  return { ok: true, ms: parsed };
}

const LONG_RUNNING_SCRIPT = /(^|[/._-])(serve|server|watch|dev|daemon|loop|worker)([/._-]|$)/i;
const PYTHON = /^python3?(\.\d+)?$/;

export function shellOutputWindow(text: string, offset: number, limitChars = 8000): { text: string; nextOffset: number; omittedTailChars: number } {
  const start = Math.max(0, Math.min(offset, text.length));
  const slice = text.slice(start, start + limitChars);
  return { text: slice, nextOffset: start + slice.length, omittedTailChars: Math.max(0, text.length - (start + slice.length)) };
}

/** Wait budget: bounded, but a wait may be shorter than the start-timeout floor. */
function waitBudget(timeoutMs: unknown, fallback: number): number {
  const value = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : fallback;
  return Math.max(1, Math.min(value, MAX_TIMEOUT_MS));
}

/**
 * A deterministic long-running rule for the background-first policy.
 *
 * Guessing duration from a command line is guesswork, so this matches a short,
 * named list instead: a blocking `sleep`, a following `tail -f`, or a python
 * script whose name says it runs until stopped. Anything with a pipe, chain or
 * redirect stays in the foreground path, because the background runner only
 * accepts one parsed argv.
 */
export function isLongRunningShellCommand(command: string): boolean {
  const parsed = parseShellCommand(command.trim());
  if (!parsed) return false;
  const base = parsed.command.split('/').pop() ?? parsed.command;
  if (base === 'sleep') return true;
  if (base === 'tail' && parsed.args.includes('-f')) return true;
  if (PYTHON.test(base)) {
    const script = parsed.args.find((arg) => !arg.startsWith('-'));
    if (script && LONG_RUNNING_SCRIPT.test(script)) return true;
  }
  return false;
}

function signalExitCode(signal: string): number | null {
  if (signal === 'SIGKILL') return 137;
  if (signal === 'SIGTERM') return 143;
  if (signal === 'SIGINT') return 130;
  return null;
}

interface Waiter {
  resolve: () => void;
  afterSeq: number;
}

interface PtyProcessLike {
  pid: number;
  onData: (listener: (data: string) => void) => void;
  onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: (signal?: string) => void;
}

interface PtyModuleLike {
  spawn: (file: string, args: string[], options: {
    name?: string;
    cols?: number;
    rows?: number;
    cwd?: string;
    env?: Readonly<Record<string, string>>;
  }) => PtyProcessLike;
}

function loadPtyModule(): PtyModuleLike | null {
  try {
    // SAFETY: node-pty is an optional native module; only its spawn function is used, and load failure is reported, never faked.
    const loaded = createRequire(import.meta.url)('node-pty') as PtyModuleLike;
    return typeof loaded.spawn === 'function' ? loaded : null;
  } catch {
    return null;
  }
}

let serverlessPtyProbe: { available: boolean; detail: string } | null = null;

export function probePtySupport(): { available: boolean; detail: string } {
  // Never load the native node-pty addon on serverless hosts: interactive
  // terminals cannot work there, and a native load failure can kill the
  // process. Report the limitation without touching the module.
  if (isServerlessReadOnlyHost()) {
    serverlessPtyProbe ??= {
      available: false,
      detail: 'Interactive PTY sessions are unavailable on serverless hosts.',
    };
    return serverlessPtyProbe;
  }
  const loaded = loadPtyModule();
  if (loaded) return { available: true, detail: `node-pty loaded on ${process.platform}; interactive PTY sessions are available.` };
  return { available: false, detail: 'node-pty is not installed or failed to load on this host; interactive PTY is unavailable.' };
}

interface Entry {
  record: ShellTaskRecord;
  child: ChildProcess | null;
  pty: PtyProcessLike | null;
  timer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  outputWaiters: Set<Waiter>;
  exitWaiters: Set<() => void>;
}

/** Task metadata persistence. Output logs are opt-in through appendOutput. */
export interface ShellTaskPersistence {
  load(): ShellTaskRecord[];
  save(record: ShellTaskRecord): void;
  forget(taskId: string): void;
  appendOutput?(taskId: string, stream: 'stdout' | 'stderr', text: string): void;
}

function stripBuffers(record: ShellTaskRecord): ShellTaskRecord {
  return { ...record, stdout: '', stderr: '', combined: '', outputRetained: false };
}

export interface FileShellTaskPersistenceOptions {
  /** Append bounded output logs to `<taskId>.log` alongside metadata. */
  readonly persistOutput?: boolean;
  /** Per-task cap for persisted output bytes (default 512 KiB). */
  readonly maxLogBytesPerTask?: number;
}

const DEFAULT_TASK_LOG_BYTES = 512 * 1024;

function restoreLogBuffers(taskId: string, dir: string): { stdout: string; stderr: string; combined: string; found: boolean } {
  let stdout = '';
  let stderr = '';
  let combined = '';
  let found = false;
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(dir, `${taskId}.log`), 'utf-8');
  } catch {
    return { stdout, stderr, combined, found: false };
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { stream?: unknown; text?: unknown };
      if (typeof parsed.text !== 'string') continue;
      const stream = parsed.stream === 'stderr' ? 'stderr' : 'stdout';
      if (stream === 'stderr') stderr = appendBounded(stderr, parsed.text);
      else stdout = appendBounded(stdout, parsed.text);
      combined = appendBounded(combined, stream === 'stderr' ? `[stderr] ${parsed.text}` : parsed.text);
      found = true;
    } catch {
      // A torn tail line after a crash is skipped, never trusted.
    }
  }
  return { stdout, stderr, combined, found };
}

/** One JSON file per task next to the conversation sandboxes. */
export function createFileShellTaskPersistence(
  dir: string,
  options: FileShellTaskPersistenceOptions = {},
): ShellTaskPersistence {
  const persistOutput = options.persistOutput === true;
  const maxLogBytes = Math.max(4_096, options.maxLogBytesPerTask ?? DEFAULT_TASK_LOG_BYTES);
  const logBytes = new Map<string, number>();
  const truncated = new Set<string>();
  const ensure = () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // A read-only data dir must not break shell tasks; durability degrades.
    }
  };
  const logPathFor = (taskId: string) => path.join(dir, `${taskId}.log`);
  return {
    load() {
      ensure();
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
      } catch {
        return [];
      }
      const records: ShellTaskRecord[] = [];
      for (const name of names) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8')) as ShellTaskRecord;
          if (!parsed || typeof parsed.taskId !== 'string') continue;
          if (!persistOutput) {
            records.push({ ...parsed, stdout: '', stderr: '', combined: '', outputRetained: false });
            continue;
          }
          const restored = restoreLogBuffers(parsed.taskId, dir);
          records.push({ ...parsed, stdout: restored.stdout, stderr: restored.stderr, combined: restored.combined, outputRetained: restored.found });
        } catch {
          // A corrupt record is skipped, not trusted.
        }
      }
      return records;
    },
    save(record) {
      ensure();
      try {
        fs.writeFileSync(path.join(dir, `${record.taskId}.json`), JSON.stringify(stripBuffers(record)));
      } catch {
        // Losing the metadata copy does not change the live process outcome.
      }
    },
    appendOutput(taskId, stream, text) {
      if (!persistOutput || !text) return;
      ensure();
      try {
        if (truncated.has(taskId)) return;
        const line = JSON.stringify({ stream, text });
        const lineBytes = Buffer.byteLength(line, 'utf-8') + 1;
        let used = logBytes.get(taskId);
        if (used === undefined) {
          try { used = fs.statSync(logPathFor(taskId)).size; } catch { used = 0; }
        }
        if (used + lineBytes > maxLogBytes) {
          const marker = JSON.stringify({ stream: 'stdout', text: '\n[output log truncated; further output is not persisted]\n' });
          if (used + Buffer.byteLength(marker, 'utf-8') + 1 <= maxLogBytes) {
            fs.appendFileSync(logPathFor(taskId), `${marker}\n`, 'utf-8');
          }
          truncated.add(taskId);
          logBytes.set(taskId, maxLogBytes);
          return;
        }
        fs.appendFileSync(logPathFor(taskId), `${line}\n`, 'utf-8');
        logBytes.set(taskId, used + lineBytes);
      } catch {
        // Log durability degrades without affecting the running process.
      }
    },
    forget(taskId) {
      logBytes.delete(taskId);
      truncated.delete(taskId);
      try {
        fs.unlinkSync(path.join(dir, `${taskId}.json`));
      } catch {
        // already gone
      }
      try {
        fs.unlinkSync(logPathFor(taskId));
      } catch {
        // already gone
      }
    },
  };
}

function appendBounded(current: string, chunk: string): string {
  if (current.length >= MAX_OUTPUT_CHARS) return current;
  return current + chunk.slice(0, MAX_OUTPUT_CHARS - current.length);
}

export class ServerShellTaskStore {
  private tasks = new Map<string, Entry>();
  /** Push listeners for live output (terminal stream, SSE), keyed by task id. */
  private readonly outputSubscribers = new Map<string, Set<(notice: { outputSeq: number; status: ShellTaskStatus }) => void>>();

  constructor(
    private readonly sandbox: ShellTaskRootProvider,
    private readonly persistence: ShellTaskPersistence | null = null,
  ) {
    this.reconcile();
  }

  /**
   * A restart does not resume a process. Tasks that were running when the
   * process died are marked `interrupted`; nothing is marked completed and no
   * pid is acted on without a live child in this process.
   */
  private reconcile(): void {
    if (!this.persistence) return;
    for (const record of this.persistence.load()) {
      if (record.status !== 'running') {
        // Completed records stay visible so process history survives a restart.
        this.tasks.set(record.taskId, {
          record,
          child: null,
          pty: null,
          timer: null,
          killTimer: null,
          outputWaiters: new Set(),
          exitWaiters: new Set(),
        });
        continue;
      }
      const logsPreserved = record.outputRetained === true && (record.stdout.length > 0 || record.stderr.length > 0);
      const interrupted: ShellTaskRecord = {
        ...record,
        status: 'interrupted',
        endedAt: record.endedAt ?? Date.now(),
        outputRetained: logsPreserved,
        note: logsPreserved
          ? 'The server restarted while this task was running. Its process is not owned by this process any more, so the outcome is unknown; saved output logs are still readable. Check the files it may have written before re-running it.'
          : 'The server restarted while this task was running. Its process is not owned by this process any more, so the outcome is unknown: check the files it may have written before re-running it.',
      };
      this.tasks.set(record.taskId, {
        record: interrupted,
        child: null,
        pty: null,
        timer: null,
        killTimer: null,
        outputWaiters: new Set(),
        exitWaiters: new Set(),
      });
      this.persistence.save(interrupted);
    }
  }

  private persist(record: ShellTaskRecord): void {
    this.persistence?.save(record);
  }

  private wakeOutput(entry: Entry): void {
    for (const waiter of [...entry.outputWaiters]) {
      if (entry.record.outputSeq > waiter.afterSeq || entry.record.status !== 'running') {
        entry.outputWaiters.delete(waiter);
        waiter.resolve();
      }
    }
    this.notifyOutput(entry);
  }

  private notifyOutput(entry: Entry): void {
    const listeners = this.outputSubscribers.get(entry.record.taskId);
    if (!listeners) return;
    const notice = { outputSeq: entry.record.outputSeq, status: entry.record.status };
    for (const listener of [...listeners]) {
      try { listener(notice); } catch { /* a dead subscriber cannot break the process */ }
    }
  }

  /**
   * Follow a task's output as it arrives. The listener fires on every write and
   * on every status transition, so a caller can read only what is new instead
   * of polling. Returns an unsubscribe function; throws when the task is unknown
   * or belongs to another session.
   */
  subscribeOutput(
    taskId: string,
    conversationId: string,
    listener: (notice: { outputSeq: number; status: ShellTaskStatus }) => void,
  ): () => void {
    this.owned(taskId, conversationId);
    let listeners = this.outputSubscribers.get(taskId);
    if (!listeners) {
      listeners = new Set();
      this.outputSubscribers.set(taskId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) this.outputSubscribers.delete(taskId);
    };
  }

  private wakeExit(entry: Entry): void {
    for (const resolve of [...entry.exitWaiters]) resolve();
    entry.exitWaiters.clear();
    this.wakeOutput(entry);
  }


  /** Apply the shared execution policy to parsed argv. Roots are the session dir. */
  private policyFor(sessionDir: string, command: string, args: string[], timeoutMs?: number) {
    return resolveProcessPolicy({ executable: command, args, cwd: sessionDir, roots: [sessionDir], timeoutMs });
  }

  /**
   * One-shot argv execution with stdin payload. Reuses the argv policy path;
   * the process is spawned directly so stdin can be written, then awaited by
   * the caller through the normal task record. Bounded output via appendBounded.
   */
  startArgvWithStdin(conversationId: string, command: string, args: readonly string[], stdin: string, timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<{ stdout: string; exitCode: number }> {
    const session = this.sandbox.getOrCreateSession(conversationId);
    // Use the prepared launch so the actual sandbox wrapper (bwrap) is used.
    const launch = prepareSandboxLaunch({
      profile: 'workspace-write',
      command,
      args: [...args],
      cwd: session.sandboxDir,
      workspaceRoot: session.sandboxDir,
      networkAllowed: false,
      timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : undefined,
    });
    return this.runPreparedWithStdin(conversationId, launch, stdin, timeoutMs, signal);
  }

  startArgv(conversationId: string, command: string, args: readonly string[], timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS, options: { cwd?: string; displayCommand?: string } = {}): ShellTaskRecord {
    return this.startWithArgv(conversationId, command, [...args], timeoutMs, options, false);
  }

  startPtyArgv(conversationId: string, command: string, args: readonly string[], timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS, options: { cols?: number; rows?: number; cwd?: string; displayCommand?: string } = {}): ShellTaskRecord {
    return this.startWithArgv(conversationId, command, [...args], timeoutMs, options, true);
  }

  /** Launch an already-prepared (policy + sandbox) launch spec directly. */
  startPrepared(conversationId: string, launch: PreparedProcessLaunch, timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS, options: { cwd?: string; displayCommand?: string } = {}): ShellTaskRecord {
    const timeout = normalizeShellTimeout(timeoutMs ?? launch.timeoutMs, DEFAULT_TIMEOUT_MS);
    if (!timeout.ok) throw new Error(timeout.error);
    this.sandbox.getOrCreateSession(conversationId);
    const owned = [...this.tasks.values()].filter((entry) => entry.record.conversationId === conversationId && entry.record.status === 'running');
    if (owned.length >= MAX_TASKS_PER_CONVERSATION) throw new Error('Too many running shell tasks for this conversation.');
    const taskId = uuidv7();
    const cwd = options.cwd ?? launch.cwd;
    const record: ShellTaskRecord = {
      taskId, conversationId, command: options.displayCommand ?? launch.renderedCommand, pid: null, cwd,
      status: 'running', exitCode: null, signal: null, timeoutResolved: false,
      startedAt: Date.now(), endedAt: null, timeoutMs: timeout.ms,
      stdout: '', stderr: '', combined: '', outputSeq: 0, outputRetained: true,
    };
    let child: ChildProcess | null = null;
    const entry: Entry = { record, child, pty: null, timer: null, killTimer: null, outputWaiters: new Set(), exitWaiters: new Set() };
    this.tasks.set(taskId, entry);
    try {
      const spawned = spawnPrepared(launch, { detached: process.platform !== 'win32' });
      child = spawned.child;
      record.pid = typeof child.pid === 'number' ? child.pid : null;
      entry.child = child;
    } catch (err) {
      transitionShellTaskStatus(record, 'failed_to_start');
      record.error = err instanceof Error ? err.message : String(err);
      record.endedAt = Date.now();
      record.outputRetained = false;
      this.persist(record);
      return { ...record };
    }
    this.persist(record);
    const onData = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      if (stream === 'stdout') record.stdout = appendBounded(record.stdout, text);
      else record.stderr = appendBounded(record.stderr, text);
      record.combined = appendBounded(record.combined, stream === 'stderr' ? `[stderr] ${text}` : text);
      record.outputSeq += 1;
      this.persistence?.appendOutput?.(record.taskId, stream, text);
      this.wakeOutput(entry);
    };
    child.stdout?.on('data', onData('stdout'));
    child.stderr?.on('data', onData('stderr'));
    child.on('error', (err) => { if (transitionShellTaskStatus(record, 'failed_to_start')) { record.error = err.message; record.endedAt = Date.now(); } this.finish(entry); });
    child.on('close', (code, signal) => {
      record.endedAt = Date.now();
      if (record.status === 'cancelled') { record.signal = signal ?? record.signal; if (record.exitCode === null) record.exitCode = signal ? signalExitCode(signal) : code; }
      else if (record.status === 'timed_out') { record.signal = signal ?? 'SIGTERM'; record.exitCode = signal ? signalExitCode(signal) : code; }
      else if (signal) { if (transitionShellTaskStatus(record, 'signaled')) { record.signal = signal; record.exitCode = signalExitCode(signal); } }
      else { if (transitionShellTaskStatus(record, 'exited')) { record.exitCode = code; } }
      if (record.status === 'exited' && record.exitCode === 1 && record.stderr.trim() === '' && /^grep(?:\s|$)/.test(record.command)) {
        record.note = 'grep found no matches (exit code 1).';
      }
      this.finish(entry);
    });
    entry.timer = setTimeout(() => { if (record.status !== 'running' || !transitionShellTaskStatus(record, 'timed_out')) return; record.timeoutResolved = true; this.terminateTree(entry, 'SIGTERM'); entry.killTimer = setTimeout(() => { if (record.status === 'timed_out' && (entry.child && entry.child.exitCode === null)) this.terminateTree(entry, 'SIGKILL'); }, KILL_GRACE_MS); }, timeout.ms);
    return { ...record };
  }

  startPtyPrepared(conversationId: string, launch: PreparedProcessLaunch, timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS, options: { cols?: number; rows?: number; displayCommand?: string } = {}): ShellTaskRecord {
    const timeout = normalizeShellTimeout(timeoutMs ?? launch.timeoutMs, DEFAULT_TIMEOUT_MS);
    if (!timeout.ok) throw new Error(timeout.error);
    const ptyModule = loadPtyModule();
    if (!ptyModule) throw new Error('Interactive terminal unavailable: node-pty is not installed or failed to load on this host.');
    this.sandbox.getOrCreateSession(conversationId);
    const owned = [...this.tasks.values()].filter((entry) => entry.record.conversationId === conversationId && entry.record.status === 'running');
    if (owned.length >= MAX_TASKS_PER_CONVERSATION) throw new Error('Too many running shell tasks for this conversation.');
    const taskId = uuidv7();
    const cwd = launch.cwd;
    const record: ShellTaskRecord = {
      taskId, conversationId, command: options.displayCommand ?? launch.renderedCommand, pid: null, cwd,
      status: 'running', exitCode: null, signal: null, timeoutResolved: false,
      startedAt: Date.now(), endedAt: null, timeoutMs: timeout.ms,
      stdout: '', stderr: '', combined: '', outputSeq: 0, outputRetained: true, interactive: true,
    };
    const entry: Entry = { record, child: null, pty: null, timer: null, killTimer: null, outputWaiters: new Set(), exitWaiters: new Set() };
    this.tasks.set(taskId, entry);
    try {
      const context = launchContextFor(launch);
      const pty = ptyModule.spawn(context.executable, [...context.args], {
        name: 'xterm-256color',
        cols: Math.max(20, Math.min(500, Math.floor(options.cols ?? 120))),
        rows: Math.max(5, Math.min(200, Math.floor(options.rows ?? 32))),
        cwd: context.cwd,
        env: { ...context.env, TERM: 'xterm-256color' },
      });
      entry.pty = pty;
      record.pid = pty.pid;
    } catch (err) {
      transitionShellTaskStatus(record, 'failed_to_start');
      record.error = err instanceof Error ? err.message : String(err);
      record.endedAt = Date.now();
      record.outputRetained = false;
      this.persist(record);
      return { ...record };
    }
    this.persist(record);
    const pty = entry.pty!;
    pty.onData((data) => { record.stdout = appendBounded(record.stdout, data); record.combined = appendBounded(record.combined, data); record.outputSeq += 1; this.persistence?.appendOutput?.(record.taskId, 'stdout', data); this.wakeOutput(entry); });
    pty.onExit((event) => { record.endedAt = Date.now(); if (transitionShellTaskStatus(record, 'exited')) { record.exitCode = event.exitCode; } else if (record.exitCode === null) record.exitCode = event.exitCode; this.finish(entry); });
    entry.timer = setTimeout(() => { if (record.status !== 'running' || !transitionShellTaskStatus(record, 'timed_out')) return; record.timeoutResolved = true; this.terminateTree(entry, 'SIGTERM'); entry.killTimer = setTimeout(() => { if (record.status === 'timed_out' && entry.pty) this.terminateTree(entry, 'SIGKILL'); }, KILL_GRACE_MS); }, timeout.ms);
    return { ...record };
  }

  /** One-shot prepared launch with stdin. */
  async runPreparedWithStdin(conversationId: string, launch: PreparedProcessLaunch, stdin: string, timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<{ stdout: string; exitCode: number }> {
    this.sandbox.getOrCreateSession(conversationId);
    const limit = normalizeShellTimeout(timeoutMs ?? launch.timeoutMs, DEFAULT_TIMEOUT_MS);
    const ms = limit.ok ? limit.ms : DEFAULT_TIMEOUT_MS;
    try {
      const result = await runPreparedProcess(launch, {
        signal,
        stdin,
        timeoutMs: ms,
        maxOutputBytes: 2 * 1024 * 1024,
      });
      return { stdout: result.stdout, exitCode: result.exitCode ?? -1 };
    } catch (error) {
      if (error instanceof ProcessTimeoutError) return { stdout: error.stdout, exitCode: -1 };
      if (error instanceof ProcessCancelledError) throw new Error('Command hook was cancelled.');
      throw error;
    }
  }

  private startWithArgv(
    conversationId: string,
    command: string,
    args: string[],
    timeoutMs: number | unknown,
    options: { cols?: number; rows?: number; cwd?: string; displayCommand?: string },
    isPty: boolean,
  ): ShellTaskRecord {
    const timeout = normalizeShellTimeout(timeoutMs);
    if (!timeout.ok) throw new Error(timeout.error);
    const session = this.sandbox.getOrCreateSession(conversationId);
    const launch = prepareSandboxLaunch({
      profile: 'workspace-write',
      command,
      args,
      cwd: session.sandboxDir,
      workspaceRoot: session.sandboxDir,
      networkAllowed: false,
      timeoutMs: timeout.ms,
    });
    if (isPty) {
      return this.startPtyPrepared(conversationId, launch, timeout.ms, {
        cols: options.cols,
        rows: options.rows,
        displayCommand: options.displayCommand,
      });
    }
    return this.startPrepared(conversationId, launch, timeout.ms, {
      cwd: options.cwd,
      displayCommand: options.displayCommand,
    });
  }

  start(conversationId: string, command: string, timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS): ShellTaskRecord {
    const timeout = normalizeShellTimeout(timeoutMs);
    if (!timeout.ok) throw new Error(timeout.error);
    const session = this.sandbox.getOrCreateSession(conversationId);
    const parsed = parseShellCommand(command.trim());
    if (!parsed) throw new Error('Command blocked: shell operators, redirects, chaining and newlines are not allowed');
    return this.startWithArgv(conversationId, parsed.command, parsed.args, timeout.ms, { displayCommand: command.trim() }, false);
  }

  /**
   * Start one command inside a real terminal (PTY).
   *
   * The PTY gives the child terminal behaviour (line editing, prompts) and an
   * input channel. Output lands in the same bounded buffers and cursor waits
   * as a piped task, so existing read/wait calls work unchanged. A PTY is not
   * a sandbox: the command still passes the same prepared launch policy.
   */
  startPty(
    conversationId: string,
    command: string,
    timeoutMs: number | unknown = DEFAULT_TIMEOUT_MS,
    options: { cols?: number; rows?: number } = {},
  ): ShellTaskRecord {
    const timeout = normalizeShellTimeout(timeoutMs);
    if (!timeout.ok) throw new Error(timeout.error);
    const ptyModule = loadPtyModule();
    if (!ptyModule) throw new Error('Interactive terminal unavailable: node-pty is not installed or failed to load on this host.');
    const session = this.sandbox.getOrCreateSession(conversationId);
    const parsed = parseShellCommand(command.trim());
    if (!parsed) throw new Error('Command blocked: shell operators, redirects, chaining and newlines are not allowed');
    const launch = prepareSandboxLaunch({
      profile: 'workspace-write',
      command: parsed.command,
      args: parsed.args,
      cwd: session.sandboxDir,
      workspaceRoot: session.sandboxDir,
      networkAllowed: false,
      timeoutMs: timeout.ms,
    });
    return this.startPtyPrepared(conversationId, launch, timeout.ms, {
      cols: options.cols,
      rows: options.rows,
      displayCommand: command.trim(),
    });
  }

  /** Write input to a PTY task. Piped tasks have no stdin channel. */
  writeInput(taskId: string, conversationId: string, data: string): ShellTaskRecord {
    const entry = this.owned(taskId, conversationId);
    if (!entry.pty) throw new Error('This task is not an interactive terminal session. Start it with the pty option to send input.');
    if (entry.record.status !== 'running') throw new Error('The terminal session has already ended.');
    entry.pty.write(data);
    return { ...entry.record };
  }

  /** Resize a PTY task. Piped tasks ignore terminal size. */
  resize(taskId: string, conversationId: string, cols: number, rows: number): ShellTaskRecord {
    const entry = this.owned(taskId, conversationId);
    if (!entry.pty) throw new Error('This task is not an interactive terminal session. Start it with the pty option to resize it.');
    entry.pty.resize(
      Math.max(20, Math.min(500, Math.floor(cols))),
      Math.max(5, Math.min(200, Math.floor(rows))),
    );
    return { ...entry.record };
  }

  private finish(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.killTimer) clearTimeout(entry.killTimer);
    entry.timer = null;
    entry.killTimer = null;
    this.persist(entry.record);
    this.wakeExit(entry);
  }

  /**
   * Terminate this task's process tree only.
   *
   * The child was spawned as a group leader, so a negative pid reaches its
   * descendants. On Windows the group id is not usable, so `taskkill /T` is the
   * tested equivalent. No arbitrary pid is ever signalled.
   */
  private terminateTree(entry: Entry, signal: 'SIGTERM' | 'SIGKILL'): void {
    const pid = entry.record.pid;
    if (!pid) return;
    if (entry.pty) {
      try { entry.pty.kill(signal); } catch { /* already gone */ }
      // node-pty has no process-group kill; on POSIX the PTY child is a session
      // leader, so signalling its group also reaches anything it spawned.
      if (process.platform !== 'win32') {
        try { process.kill(-pid, signal); } catch { /* group already gone */ }
      }
      return;
    }
    if (!entry.child || entry.child.exitCode !== null) return;
    terminateProcessTree(pid, entry.child, signal);
  }

  private owned(taskId: string, conversationId: string): Entry {
    const entry = this.tasks.get(taskId);
    if (!entry || entry.record.conversationId !== conversationId) throw new Error('Shell task not found (ownership check failed).');
    return entry;
  }

  get(taskId: string, conversationId: string): ShellTaskRecord {
    return { ...this.owned(taskId, conversationId).record };
  }

  /** Every process record owned by one conversation/workspace, newest first. */
  list(conversationId: string): ShellTaskRecord[] {
    return [...this.tasks.values()]
      .filter((entry) => entry.record.conversationId === conversationId)
      .map((entry) => ({ ...entry.record }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * Cursor read over one stream. Cursors are UTF-16 character offsets, the same
   * unit `slice` uses, so a continuation never repeats or skips a character.
   */
  readOutput(
    taskId: string,
    conversationId: string,
    offset = 0,
    limitChars = 8000,
    stream: ShellOutputStream = 'stdout',
  ): {
    text: string;
    nextOffset: number;
    omittedTailChars: number;
    status: ShellTaskStatus;
    stream: ShellOutputStream;
    outputSeq: number;
    outputRetained: boolean;
  } {
    const { record } = this.owned(taskId, conversationId);
    const source = stream === 'stderr' ? record.stderr : stream === 'combined' ? record.combined : record.stdout;
    const win = shellOutputWindow(source, offset, limitChars);
    return { ...win, status: record.status, stream, outputSeq: record.outputSeq, outputRetained: record.outputRetained };
  }

  /** Combined stdout+stderr read; the default for polling a build log. */
  readCombined(taskId: string, conversationId: string, offset = 0, limitChars = 8000) {
    return this.readOutput(taskId, conversationId, offset, limitChars, 'combined');
  }

  async waitForExit(taskId: string, conversationId: string, timeoutMs = 30_000): Promise<ShellTaskRecord> {
    const entry = this.owned(taskId, conversationId);
    if (entry.record.status !== 'running') return { ...entry.record };
    const waitMs = waitBudget(timeoutMs, 30_000);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        entry.exitWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      entry.exitWaiters.add(done);
    });
    return { ...entry.record };
  }

  /**
   * Wait until output *arrives*, not until the process ends.
   *
   * `afterSeq` is the `outputSeq` the caller last observed. A chunk that lands
   * between the caller's read and this registration is caught by the check
   * before registering, so the race cannot lose a wake-up. stdout and stderr
   * both increment the sequence.
   */
  async waitForOutput(
    taskId: string,
    conversationId: string,
    timeoutMs = 30_000,
    options: { afterSeq?: number } = {},
  ): Promise<ShellTaskRecord> {
    const entry = this.owned(taskId, conversationId);
    const afterSeq = Number.isFinite(options.afterSeq) ? Number(options.afterSeq) : entry.record.outputSeq;
    if (entry.record.status !== 'running' || entry.record.outputSeq > afterSeq) return { ...entry.record };
    const waitMs = waitBudget(timeoutMs, 30_000);
    await new Promise<void>((resolve) => {
      let settled = false;
      const waiter: Waiter = {
        afterSeq,
        resolve: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.outputWaiters.delete(waiter);
          resolve();
        },
      };
      const timer = setTimeout(waiter.resolve, waitMs);
      // Re-check after registration: output may have arrived in this tick.
      entry.outputWaiters.add(waiter);
      if (entry.record.outputSeq > afterSeq) waiter.resolve();
    });
    return { ...entry.record };
  }

  cancel(taskId: string, conversationId: string): ShellTaskRecord {
    const entry = this.owned(taskId, conversationId);
    if (transitionShellTaskStatus(entry.record, 'cancelled')) {
      this.terminateTree(entry, 'SIGTERM');
      entry.killTimer = setTimeout(() => {
        if (entry.record.status === 'cancelled' && (entry.pty || (entry.child && entry.child.exitCode === null))) this.terminateTree(entry, 'SIGKILL');
      }, KILL_GRACE_MS);
      this.persist(entry.record);
    }
    return { ...entry.record };
  }

  /** Clear timers and waiters; used on shutdown. Running children are killed. */
  dispose(): void {
    for (const entry of this.tasks.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      if (entry.record.status === 'running') this.terminateTree(entry, 'SIGTERM');
      entry.outputWaiters.clear();
      entry.exitWaiters.clear();
    }
  }
}

/**
 * A durable store a shell task can be persisted into, structurally typed so the
 * shell layer does not depend on the jobs implementation (the server supplies
 * the execution database, tests supply a fake).
 */
export interface ShellTaskDurableStore {
  putShellTask(record: ShellTaskRecord): void;
  listShellTasks(): ShellTaskRecord[];
  deleteShellTask(taskId: string): void;
}

/** Adapter over the executions database that the background jobs already own. */
export function createDurableShellTaskPersistence(store: ShellTaskDurableStore): ShellTaskPersistence {
  return {
    load: () => store.listShellTasks(),
    save: (record) => store.putShellTask(stripBuffers(record)),
    forget: (taskId) => store.deleteShellTask(taskId),
  };
}

/** The server installs its durable store once, at boot. */
let configuredPersistence: ShellTaskPersistence | null = null;
export function configureShellTaskPersistence(persistence: ShellTaskPersistence | null): void {
  configuredPersistence = persistence;
  storesByManager = new WeakMap();
}

/**
 * One store per sandbox manager, so task ownership is tied to its sessions.
 * Records persist in the jobs database when the server configured it, otherwise
 * beside the sandboxes so a restart still reconciles instead of forgetting.
 */
let storesByManager = new WeakMap<ServerSandboxManager, ServerShellTaskStore>();
export function shellTasksFor(manager: ServerSandboxManager): ServerShellTaskStore {
  let store = storesByManager.get(manager);
  if (!store) {
    const persistence = configuredPersistence ?? createFileShellTaskPersistence(path.join(manager.rootDir, '.shell-tasks'));
    store = new ServerShellTaskStore(manager, persistence);
    storesByManager.set(manager, store);
  }
  return store;
}
