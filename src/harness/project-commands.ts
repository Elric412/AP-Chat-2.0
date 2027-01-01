import fs from 'node:fs';
import path from 'node:path';
import { prepareSandboxLaunch, type LaunchIsolation, type SandboxProfileName } from './permissions';
import { ProcessCancelledError, ProcessTimeoutError, runPreparedProcess } from './process-launcher';
import { discoverRuntimeCapabilities } from './runtime-discovery';
import { HarnessError } from './types';

export type ProjectCommandKind =
  | 'test'
  | 'typecheck'
  | 'lint'
  | 'build'
  | 'vitest'
  | 'pytest'
  | 'git_status'
  | 'git_diff_check';

export type ProjectCommandErrorKind =
  | 'runtime_missing'
  | 'permission_denied'
  | 'sandbox_unavailable'
  | 'launch_failure'
  | 'invalid_args'
  | 'timeout'
  | 'cancelled'
  | 'non_zero_exit';

export interface ProjectCommandRequest {
  readonly kind: ProjectCommandKind;
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly args?: readonly string[];
  readonly profile?: SandboxProfileName;
  readonly requireOsIsolation?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export interface ProjectCommandResult {
  readonly ok: boolean;
  readonly kind: ProjectCommandKind;
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly changedFiles: readonly string[];
  readonly isolation: LaunchIsolation | null;
  readonly sandboxAdapter: string | null;
  readonly sandboxEnforced: boolean;
  readonly degradedReason: string | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly errorKind: ProjectCommandErrorKind | null;
  readonly error: string | null;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '__pycache__']);
const MAX_SNAPSHOT_FILES = 2_500;
const MAX_SNAPSHOT_DEPTH = 6;

function snapshotWorkspace(root: string): Map<string, number> {
  const mtimes = new Map<string, number>();
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_SNAPSHOT_DEPTH || visited >= MAX_SNAPSHOT_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_SNAPSHOT_FILES) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      try {
        mtimes.set(path.relative(root, full).split(path.sep).join('/'), fs.statSync(full).mtimeMs);
      } catch {
        // File disappeared mid-scan.
      }
    }
  };
  walk(root, 0);
  return mtimes;
}

function diffWorkspace(before: Map<string, number>, after: Map<string, number>): string[] {
  const changed: string[] = [];
  for (const [rel, mtime] of after) {
    if (before.get(rel) !== mtime) changed.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) changed.push(rel);
  }
  return changed.sort();
}

function resolveInvocation(request: ProjectCommandRequest):
  | { ok: true; command: string; args: string[] }
  | { ok: false; errorKind: ProjectCommandErrorKind; error: string } {
  const caps = discoverRuntimeCapabilities(request.workspaceRoot);
  const extra = request.args ? [...request.args] : [];
  const pm = caps.packageManager.preferred;

  switch (request.kind) {
    case 'test': {
      if (!caps.projectScripts.test) {
        return { ok: false, errorKind: 'runtime_missing', error: 'No "test" script is defined in package.json.' };
      }
      if (!pm) {
        return { ok: false, errorKind: 'runtime_missing', error: 'No supported package manager (npm, pnpm, yarn) was found on PATH.' };
      }
      return { ok: true, command: pm, args: pm === 'yarn' ? ['test', ...extra] : ['test', '--', ...extra] };
    }
    case 'typecheck':
    case 'lint':
    case 'build': {
      if (caps.projectScripts[request.kind]) {
        if (!pm) {
          return { ok: false, errorKind: 'runtime_missing', error: 'No supported package manager (npm, pnpm, yarn) was found on PATH.' };
        }
        const args = pm === 'yarn'
          ? [request.kind, ...extra]
          : extra.length > 0
            ? ['run', request.kind, '--', ...extra]
            : ['run', request.kind];
        return { ok: true, command: pm, args };
      }
      if (request.kind === 'typecheck' && caps.tooling.tsc.available) {
        return { ok: true, command: 'tsc', args: ['--noEmit', ...extra] };
      }
      if (request.kind === 'lint' && caps.tooling.eslint.available) {
        return { ok: true, command: 'eslint', args: extra.length > 0 ? extra : ['.'] };
      }
      if (request.kind === 'build' && caps.tooling.vite.available) {
        return { ok: true, command: 'vite', args: ['build', ...extra] };
      }
      return { ok: false, errorKind: 'runtime_missing', error: `No "${request.kind}" script or local tool is available in this workspace.` };
    }
    case 'vitest': {
      if (!caps.tooling.vitest.available) {
        return { ok: false, errorKind: 'runtime_missing', error: 'vitest is not installed in node_modules/.bin or on PATH.' };
      }
      return { ok: true, command: 'vitest', args: ['run', ...extra] };
    }
    case 'pytest': {
      if (!caps.python.pytest.available) {
        return { ok: false, errorKind: 'runtime_missing', error: 'pytest is not installed on PATH.' };
      }
      return { ok: true, command: 'pytest', args: extra };
    }
    case 'git_status': {
      if (!caps.tooling.git.available) {
        return { ok: false, errorKind: 'runtime_missing', error: 'git is not installed on PATH.' };
      }
      return { ok: true, command: 'git', args: ['status', '--short', ...extra] };
    }
    case 'git_diff_check': {
      if (!caps.tooling.git.available) {
        return { ok: false, errorKind: 'runtime_missing', error: 'git is not installed on PATH.' };
      }
      return { ok: true, command: 'git', args: ['diff', '--check', ...extra] };
    }
    default:
      return { ok: false, errorKind: 'invalid_args', error: `Unsupported project command kind: ${String(request.kind)}` };
  }
}

function emptyFailure(
  request: ProjectCommandRequest,
  command: string,
  args: readonly string[],
  start: number,
  errorKind: ProjectCommandErrorKind,
  error: string,
): ProjectCommandResult {
  return {
    ok: false,
    kind: request.kind,
    command,
    args,
    exitCode: null,
    stdout: '',
    stderr: error,
    durationMs: Date.now() - start,
    changedFiles: [],
    isolation: null,
    sandboxAdapter: null,
    sandboxEnforced: false,
    degradedReason: null,
    timedOut: false,
    cancelled: errorKind === 'cancelled',
    errorKind,
    error,
  };
}

/**
 * Run a structured project command through `prepareSandboxLaunch` without a shell.
 */
export async function runProjectCommand(request: ProjectCommandRequest): Promise<ProjectCommandResult> {
  const start = Date.now();
  const resolved = resolveInvocation(request);
  if (!resolved.ok) {
    return emptyFailure(request, request.kind, request.args ?? [], start, resolved.errorKind, resolved.error);
  }

  let launch;
  try {
    launch = prepareSandboxLaunch({
      profile: request.profile ?? 'workspace-write',
      command: resolved.command,
      args: resolved.args,
      cwd: request.cwd ?? request.workspaceRoot,
      workspaceRoot: request.workspaceRoot,
      networkAllowed: false,
      timeoutMs: request.timeoutMs ?? 120_000,
      requireOsIsolation: request.requireOsIsolation,
    });
  } catch (err) {
    const errorKind: ProjectCommandErrorKind =
      err instanceof HarnessError && err.code === 'sandbox_unavailable'
        ? 'sandbox_unavailable'
        : 'permission_denied';
    return emptyFailure(
      request,
      resolved.command,
      resolved.args,
      start,
      errorKind,
      err instanceof Error ? err.message : String(err),
    );
  }

  const before = snapshotWorkspace(launch.workspaceRoot);
  try {
    const result = await runPreparedProcess(launch, {
      signal: request.signal,
      timeoutMs: request.timeoutMs ?? 120_000,
      maxOutputBytes: request.maxOutputBytes ?? 2 * 1024 * 1024,
    });
    const after = snapshotWorkspace(launch.workspaceRoot);
    const changedFiles = diffWorkspace(before, after);
    const ok = result.exitCode === 0;
    return {
      ok,
      kind: request.kind,
      command: resolved.command,
      args: resolved.args,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - start,
      changedFiles,
      isolation: launch.isolation,
      sandboxAdapter: launch.sandboxAdapter,
      sandboxEnforced: launch.isolation === 'os',
      degradedReason: launch.degradedReason,
      timedOut: false,
      cancelled: false,
      errorKind: ok ? null : 'non_zero_exit',
      error: ok ? null : (result.stderr.trim() || `Exited with code ${result.exitCode ?? 'signal'}`),
    };
  } catch (err) {
    const after = snapshotWorkspace(launch.workspaceRoot);
    const changedFiles = diffWorkspace(before, after);
    const timedOut = err instanceof ProcessTimeoutError;
    const cancelled = err instanceof ProcessCancelledError;
    // SAFETY: Node.js process spawn errors expose an optional string code property (e.g. ENOENT).
    const errCode = (err as { code?: string })?.code;
    const errorKind: ProjectCommandErrorKind = cancelled
      ? 'cancelled'
      : timedOut
        ? 'timeout'
        : errCode === 'ENOENT'
          ? 'runtime_missing'
          : 'launch_failure';
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      kind: request.kind,
      command: resolved.command,
      args: resolved.args,
      exitCode: null,
      stdout: '',
      stderr: message,
      durationMs: Date.now() - start,
      changedFiles,
      isolation: launch.isolation,
      sandboxAdapter: launch.sandboxAdapter,
      sandboxEnforced: launch.isolation === 'os',
      degradedReason: launch.degradedReason,
      timedOut,
      cancelled,
      errorKind,
      error: message,
    };
  }
}
