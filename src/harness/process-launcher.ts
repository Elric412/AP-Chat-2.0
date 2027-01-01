/**
 * The one process-launch and lifecycle boundary.
 *
 * Every model-controlled process — foreground shell, Python execution,
 * background tasks and PTY sessions — receives a `PreparedProcessLaunch` from
 * `prepareSandboxLaunch` and starts through this module. That keeps process
 * group ownership, timeout escalation, cancellation, output ceilings, resource
 * limits and cleanup in one place instead of re-derived by each route.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { isInsideRoot, prlimitBinary } from './execution-policy';
import type { PreparedProcessLaunch } from './permissions';

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
const FORCE_SETTLE_MS = 1_500;

export interface ResourceLimits {
  readonly memoryBytes?: number;
  readonly cpuSeconds?: number;
  readonly maxProcesses?: number;
}

export interface SpawnTarget {
  readonly executable: string;
  readonly args: readonly string[];
}

/**
 * Wrap a prepared launch with OS resource ceilings when the host supports
 * `prlimit`. The limits apply to the whole process tree because children
 * inherit rlimits. When `prlimit` is absent the launch still runs under its
 * wall-clock timeout and output boundary; the capability is not faked.
 */
export function spawnTargetFor(launch: PreparedProcessLaunch, limits?: ResourceLimits): SpawnTarget {
  const prlimit = prlimitBinary();
  if (!prlimit || !limits) return { executable: launch.executable, args: [...launch.args] };
  const args: string[] = [];
  if (limits.memoryBytes && Number.isFinite(limits.memoryBytes)) args.push(`--as=${Math.max(1, Math.floor(limits.memoryBytes))}`);
  if (limits.cpuSeconds && Number.isFinite(limits.cpuSeconds)) args.push(`--cpu=${Math.max(1, Math.floor(limits.cpuSeconds))}`);
  if (limits.maxProcesses && Number.isFinite(limits.maxProcesses)) args.push(`--nproc=${Math.max(1, Math.floor(limits.maxProcesses))}`);
  if (args.length === 0) return { executable: launch.executable, args: [...launch.args] };
  return { executable: prlimit, args: [...args, '--', launch.executable, ...launch.args] };
}

function defaultLimits(timeoutMs: number): ResourceLimits {
  return {
    memoryBytes: 2 * 1024 * 1024 * 1024,
    cpuSeconds: Math.max(2, Math.ceil(timeoutMs / 1000) + 2),
    maxProcesses: 256,
  };
}

export class ProcessLaunchError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'ProcessLaunchError';
  }
}

export class ProcessCancelledError extends Error {
  constructor(readonly stdout: string, readonly stderr: string) {
    super('Execution cancelled.');
    this.name = 'ProcessCancelledError';
  }
}

export class ProcessTimeoutError extends Error {
  constructor(message: string, readonly stdout: string, readonly stderr: string) {
    super(message);
    this.name = 'ProcessTimeoutError';
  }
}

/**
 * Terminate a process and its descendants only.
 *
 * On POSIX the process is started in its own group, so signalling the negative
 * pid reaches every child. On Windows `taskkill /T` is the equivalent. No pid
 * that this handle does not own is ever signalled.
 */
export function terminateProcessTree(
  pid: number | null,
  child: Pick<ChildProcess, 'exitCode' | 'kill'> | null,
  signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
): void {
  if (!pid) {
    try { child?.kill(signal); } catch { /* already gone */ }
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      try { child?.kill(); } catch { /* already gone */ }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try { child?.kill(signal); } catch { /* already gone */ }
  }
}

export interface LaunchContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly executable: string;
  readonly args: readonly string[];
}

/** Verify the prepared contract again immediately before spawning. */
export function launchContextFor(launch: PreparedProcessLaunch, limits?: ResourceLimits): LaunchContext {
  if (!isInsideRoot(launch.cwd, launch.workspaceRoot)) {
    throw new ProcessLaunchError('Working directory escaped the prepared workspace.', 'sandbox_contract');
  }
  const target = spawnTargetFor(launch, limits);
  return {
    cwd: launch.cwd,
    env: { ...launch.env },
    executable: target.executable,
    args: target.args,
  };
}

export interface SpawnPreparedOptions {
  readonly limits?: ResourceLimits;
  readonly detached?: boolean;
}

export interface SpawnPreparedResult {
  readonly child: ChildProcess;
  readonly context: LaunchContext;
}

/** Spawn a prepared launch for long-lived routes (background, PTY). */
export function spawnPrepared(launch: PreparedProcessLaunch, options: SpawnPreparedOptions = {}): SpawnPreparedResult {
  const timeoutMs = launch.timeoutMs ?? 120_000;
  const context = launchContextFor(launch, options.limits ?? defaultLimits(timeoutMs));
  const child = spawn(context.executable, [...context.args], {
    cwd: context.cwd,
    env: { ...context.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: options.detached ?? (process.platform !== 'win32'),
    windowsHide: true,
    shell: false,
  });
  return { child, context };
}

export interface RunPreparedOptions {
  readonly signal?: AbortSignal;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly limits?: ResourceLimits;
  readonly onStdout?: (chunk: string) => void;
  readonly onStderr?: (chunk: string) => void;
}

export interface RunPreparedResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly truncated: boolean;
}

/**
 * Run a prepared launch to completion with bounded memory, a wall-clock
 * deadline, cancellation and whole-tree termination. Exit codes are returned,
 * not thrown; cancellation and timeouts reject with typed errors that carry
 * the partial output.
 */
export function runPreparedProcess(
  launch: PreparedProcessLaunch,
  options: RunPreparedOptions = {},
): Promise<RunPreparedResult> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? launch.timeoutMs ?? 120_000);
  const maxOutputBytes = Math.max(1, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);

  if (options.signal?.aborted) {
    return Promise.reject(new ProcessCancelledError('', ''));
  }

  let context: LaunchContext;
  try {
    context = launchContextFor(launch, options.limits ?? defaultLimits(timeoutMs));
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise<RunPreparedResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(context.executable, [...context.args], {
        cwd: context.cwd,
        env: { ...context.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const pid = child.pid ?? null;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let phase: 'running' | 'cancelling' | 'timed_out' | 'settled' = 'running';
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let forceTimer: ReturnType<typeof setTimeout> | null = null;

    interface AppendedOutput {
      readonly text: string;
      readonly bytes: number;
    }

    const append = (current: string, usedBytes: number, chunk: Buffer, stream: 'stdout' | 'stderr'): AppendedOutput => {
      if (usedBytes >= maxOutputBytes) {
        truncated = true;
        return { text: current, bytes: usedBytes };
      }
      const remaining = maxOutputBytes - usedBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.length > remaining) truncated = true;
      const text = slice.toString('utf-8');
      if (stream === 'stdout') options.onStdout?.(text);
      else options.onStderr?.(text);
      return { text: current + text, bytes: usedBytes + slice.length };
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const next = append(stdout, stdoutBytes, chunk, 'stdout');
      stdout = next.text;
      stdoutBytes = next.bytes;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const next = append(stderr, stderrBytes, chunk, 'stderr');
      stderr = next.text;
      stderrBytes = next.bytes;
    });

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const settleResolve = (result: RunPreparedResult): void => {
      if (phase === 'settled') return;
      phase = 'settled';
      cleanup();
      resolve(result);
    };

    const settleReject = (error: Error): void => {
      if (phase === 'settled') return;
      phase = 'settled';
      cleanup();
      reject(error);
    };

    const terminate = (): void => {
      terminateProcessTree(pid, child, 'SIGTERM');
      killTimer = setTimeout(() => {
        terminateProcessTree(pid, child, 'SIGKILL');
      }, KILL_GRACE_MS);
      forceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* already closed */ }
        if (phase !== 'settled') {
          if (phase === 'cancelling') settleReject(new ProcessCancelledError(stdout, stderr));
          else settleReject(new ProcessTimeoutError(`Execution timed out after ${timeoutMs}ms`, stdout, stderr));
        }
      }, KILL_GRACE_MS + FORCE_SETTLE_MS);
    };

    const onAbort = (): void => {
      if (phase !== 'running') return;
      phase = 'cancelling';
      terminate();
    };

    const timer = setTimeout(() => {
      if (phase !== 'running') return;
      phase = 'timed_out';
      terminate();
    }, timeoutMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    child.on('error', (error) => {
      if (phase === 'timed_out') {
        settleReject(new ProcessTimeoutError(`Execution timed out after ${timeoutMs}ms`, stdout, stderr));
        return;
      }
      if (phase === 'cancelling') {
        settleReject(new ProcessCancelledError(stdout, stderr));
        return;
      }
      settleReject(error);
    });

    child.on('close', (code, signal) => {
      if (phase === 'timed_out') {
        settleReject(new ProcessTimeoutError(`Execution timed out after ${timeoutMs}ms`, stdout, stderr));
        return;
      }
      if (phase === 'cancelling') {
        settleReject(new ProcessCancelledError(stdout, stderr));
        return;
      }
      settleResolve({
        stdout,
        stderr,
        exitCode: code ?? null,
        signal: signal ?? null,
        timedOut: false,
        cancelled: false,
        truncated,
      });
    });

    child.stdin?.on('error', () => undefined);
    try {
      if (options.stdin !== undefined) child.stdin?.end(options.stdin.slice(0, 65_536), 'utf-8');
      else child.stdin?.end();
    } catch {
      // closed pipe
    }
  });
}

