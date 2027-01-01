/**
 * The one process-execution policy boundary.
 *
 * Foreground shell, background tasks, PTY sessions, sandbox `run_shell` and
 * interpreter entry points all resolve their argv here before a process can
 * start. Authorization decides *whether* a command may run; this module
 * decides *how* it may run: which executable, which arguments, which working
 * directory, which environment and which limits.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface ProcessRequest {
  /** Executable name or path, never a shell string. */
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly roots: readonly string[];
  readonly timeoutMs?: number;
  readonly networkAllowed?: boolean;
  /** Only the guarded run_code path may launch the Python interpreter. */
  readonly allowInterpreter?: boolean;
}

export interface ProcessPolicy {
  readonly executable: string;
  readonly resolvedExecutable: string;
  readonly commandCategory: CommandCategory;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly networkAllowed: boolean;
  readonly sandboxEnforced: boolean;
  readonly detail: string;
}

export type CommandCategory =
  | 'workspace'
  | 'runtime'
  | 'package_manager'
  | 'test_build'
  | 'vcs'
  | 'python';

export const COMMAND_POLICY_CATEGORIES = {
  workspace: [
    'ls', 'pwd', 'cat', 'echo', 'mkdir', 'rm', 'mv', 'cp', 'touch',
    'head', 'tail', 'wc', 'grep', 'find', 'sort', 'uniq', 'cut', 'tr',
    'diff', 'date', 'sleep',
  ],
  runtime: ['node', 'bun'],
  package_manager: ['npm', 'npx', 'pnpm', 'yarn', 'pip', 'pip3', 'uv'],
  test_build: ['tsc', 'vitest', 'vite', 'eslint', 'prettier', 'pytest'],
  vcs: ['git'],
  python: ['python', 'python3'],
} as const satisfies Readonly<Record<CommandCategory, readonly string[]>>;

const CATEGORY_BY_COMMAND = new Map<string, CommandCategory>();
// SAFETY: COMMAND_POLICY_CATEGORIES keys are exclusively CommandCategory literals verified by satisfies above.
for (const [category, commands] of Object.entries(COMMAND_POLICY_CATEGORIES) as Array<[CommandCategory, readonly string[]]>) {
  for (const cmd of commands) {
    CATEGORY_BY_COMMAND.set(cmd, category);
  }
}

export const EXECUTABLE_ALLOWLIST: ReadonlySet<string> = new Set(CATEGORY_BY_COMMAND.keys());

export function getCommandCategory(executable: string): CommandCategory | null {
  return CATEGORY_BY_COMMAND.get(executable) ?? null;
}

export interface CommandRejectionDiagnostic {
  readonly executable: string;
  readonly policy: 'command_allowlist' | 'privileged_blocked' | 'shell_blocked';
  readonly reason: string;
  readonly alternative: string;
}

const PRIVILEGED_COMMANDS = new Set(['sudo', 'su', 'doas', 'mount', 'umount', 'chown', 'chmod', 'kill', 'pkill', 'systemctl', 'service', 'docker', 'podman']);
const SHELL_COMMANDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh', 'env']);

export function describeCommandRejection(rawExecutable: string): CommandRejectionDiagnostic {
  const name = baseName(rawExecutable.trim());
  if (SHELL_COMMANDS.has(name)) {
    return {
      executable: name,
      policy: 'shell_blocked',
      reason: `"${name}" is not allowed because nested shells and environment forwarding bypass command policy.`,
      alternative: 'Invoke the allow-listed command directly, or use run_code for scripting.',
    };
  }
  if (PRIVILEGED_COMMANDS.has(name)) {
    return {
      executable: name,
      policy: 'privileged_blocked',
      reason: `"${name}" is a privileged or host-administration command and is blocked inside the workspace sandbox.`,
      alternative: 'Restrict operations to workspace files and allow-listed development tools.',
    };
  }
  return {
    executable: name,
    policy: 'command_allowlist',
    reason: `"${name}" is not in the allowed command policy.`,
    alternative: `Use one of: ${Array.from(EXECUTABLE_ALLOWLIST).join(', ')}, or run_code (Python/JavaScript/TypeScript).`,
  };
}

// Per-argument exact guards for flags that turn allowed utilities into
// arbitrary launchers, network clients, or out-of-workspace file readers.
const FIND_DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprintf', '-fls', '-fprint', '-fprint0',
]);
const PYTHON_DANGEROUS_FLAGS: ReadonlySet<string> = new Set(['-c', '--command', '-i', '--interactive', '-e', '-m', '-']);
const NODE_DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  '-e', '--eval', '-p', '--print', '-i', '--interactive', '-r', '--require', '--import', '--loader',
]);
const GIT_DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--exec-path', '--upload-pack', '--receive-pack', '--git-dir', '--work-tree', '--config-env',
]);
const PKG_DANGEROUS_FLAGS: ReadonlySet<string> = new Set(['--script-shell', '--prefix', '--global', '-g']);

const LOCAL_BIN_COMMANDS: ReadonlySet<string> = new Set(['tsc', 'vitest', 'vite', 'eslint', 'prettier']);

function baseName(executable: string): string {
  return executable.split(/[\\/]/).pop() ?? executable;
}

function resolveWorkspaceBinary(executable: string, roots: readonly string[]): string | null {
  if (!LOCAL_BIN_COMMANDS.has(executable)) return null;
  for (const root of roots) {
    const names = process.platform === 'win32' ? [`${executable}.cmd`, executable] : [executable];
    for (const name of names) {
      const candidate = path.join(root, 'node_modules', '.bin', name);
      const checked = resolvePathWithinRoot(root, candidate);
      if (!checked.ok) continue;
      try {
        if (fs.statSync(checked.path).isFile()) return checked.path;
      } catch {
        // Binary not installed locally.
      }
    }
  }
  return null;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 15 * 60_000;
const MAX_SYMLINK_HOPS = 40;
const ISOLATION_PROBE_TTL_MS = 60_000;

let cachedIsolationProbe: { value: IsolationProbe; expiresAt: number } | null = null;

export function clearIsolationProbeCache(): void {
  cachedIsolationProbe = null;
}

/** Canonical path with symlinks resolved where the path exists. */
export function canonicalPath(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // The longest existing prefix resolves; the remainder is lexical. This
    // still defeats a symlinked parent pointing outside the root.
    let current = resolved;
    const rest: string[] = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(current), ...rest.reverse());
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return resolved;
        rest.push(path.basename(current));
        current = parent;
      }
    }
  }
}

function relativeInside(base: string, target: string): string | null {
  const rel = path.relative(base, target);
  if (rel === '') return '';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel;
}

export type SafePathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolve a path and prove that every component — including symlinks and
 * dangling symlinks — stays inside `root`.
 *
 * `canonicalPath` alone cannot see a dangling symlink: realpath fails, and the
 * fallback treats the link name as an ordinary component, so a later write
 * through the link would land outside the root. This walks the path one
 * component at a time, resolving symlinks itself with a hop limit, and rejects
 * any target that leaves the canonical root.
 */
export function resolvePathWithinRoot(root: string, candidate: string): SafePathResult {
  const rootAbs = path.resolve(root);
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(rootAbs);
  } catch {
    // A root that does not exist can only be checked lexically.
    canonicalRoot = rootAbs;
  }
  const abs = path.resolve(candidate);
  const rel = relativeInside(rootAbs, abs) ?? relativeInside(canonicalRoot, abs);
  if (rel === null) return { ok: false, reason: 'Path is outside the authorized workspace.' };
  if (rel === '') return { ok: true, path: canonicalRoot };

  let current = canonicalRoot;
  let hops = 0;
  const pending = rel.split(path.sep).filter((part) => part.length > 0 && part !== '.');
  while (pending.length > 0) {
    const part = pending.shift();
    if (part === undefined) break;
    if (part === '..') return { ok: false, reason: 'Path traversal is refused.' };
    const next = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      // SAFETY: fs.lstatSync throws NodeJS.ErrnoException carrying an optional string code.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // The rest of the path does not exist yet, so no later component can
        // be a symlink. Keep assembling lexically under the verified parent.
        current = next;
        continue;
      }
      return { ok: false, reason: `Cannot inspect path component: ${code ?? 'error'}` };
    }
    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return { ok: false, reason: 'Symlink depth limit exceeded.' };
      let target: string;
      try {
        target = fs.readlinkSync(next);
      } catch {
        return { ok: false, reason: 'Cannot read symlink target.' };
      }
      const resolvedTarget = path.resolve(current, target);
      const targetRel = relativeInside(canonicalRoot, resolvedTarget);
      if (targetRel === null) return { ok: false, reason: 'Symlink target escapes the authorized workspace.' };
      current = canonicalRoot;
      if (targetRel.length > 0) {
        pending.unshift(...targetRel.split(path.sep).filter((item) => item.length > 0));
      }
      continue;
    }
    current = next;
  }
  const finalRel = relativeInside(canonicalRoot, current);
  if (finalRel === null) return { ok: false, reason: 'Path escapes the authorized workspace.' };
  return { ok: true, path: current };
}

export function isInsideRoot(candidate: string, root: string): boolean {
  return resolvePathWithinRoot(root, candidate).ok;
}

export type IsolationBackend = 'bubblewrap' | 'linux-namespaces' | 'none';
export interface IsolationProbe { enforced: boolean; detail: string; backend?: IsolationBackend; }

const LINUX_NS_PROBE_SCRIPT = [
  'set -eu',
  'STAGE="$1"',
  'mount --make-rprivate /',
  'mount -t tmpfs -o size=16m,mode=0755 tmpfs "$STAGE"',
  'mkdir -p "$STAGE/usr" "$STAGE/bin" "$STAGE/lib" "$STAGE/lib64" "$STAGE/proc" "$STAGE/old_root"',
  'for d in /usr /bin /lib /lib64; do',
  '  if [ -d "$d" ]; then mount --bind "$d" "$STAGE$d" && mount -o remount,ro,bind "$STAGE$d"; fi',
  'done',
  'mount -t proc proc "$STAGE/proc"',
  'cd "$STAGE"',
  'pivot_root . old_root',
  'umount -l /old_root',
  'rmdir /old_root',
  'exec setpriv --no-new-privs --bounding-set -all --inh-caps -all --ambient-caps -all -- /bin/sh -c \'test "$$" -eq 1 && grep -q "NoNewPrivs:[[:space:]]*1" /proc/self/status && grep -q "CapEff:[[:space:]]*0000000000000000" /proc/self/status && ! touch /usr/.apchat_probe 2>/dev/null\'',
].join('\n');

function probeLinuxNamespaces(): IsolationProbe {
  const required = ['unshare', 'mount', 'umount', 'pivot_root', 'setpriv'];
  for (const bin of required) {
    const check = spawnSync('which', [bin], { stdio: 'ignore', timeout: 2_000 });
    if (check.status !== 0) {
      return {
        enforced: false,
        backend: 'none',
        detail: `bubblewrap is missing and Linux namespace helper "${bin}" is unavailable; OS isolation is not enforced.`,
      };
    }
  }
  const stageDir = path.join(os.tmpdir(), 'apchat-ns-root');
  try {
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return {
      enforced: false,
      backend: 'none',
      detail: `Cannot prepare namespace staging directory (${error instanceof Error ? error.message : String(error)}); OS isolation is not enforced.`,
    };
  }
  const probe = spawnSync(
    'unshare',
    ['--kill-child', '--mount', '--pid', '--fork', '--uts', '--ipc', '--net', '--', '/bin/sh', '-c', LINUX_NS_PROBE_SCRIPT, 'apchat-ns-probe', stageDir],
    { stdio: 'ignore', timeout: 5_000 },
  );
  if (probe.status === 0) {
    return {
      enforced: true,
      backend: 'linux-namespaces',
      detail: 'Linux namespaces (unshare + pivot_root + setpriv) passed PID, mount, network, read-only root, no-new-privs and dropped-capability checks.',
    };
  }
  return {
    enforced: false,
    backend: 'none',
    detail: 'bubblewrap is missing and Linux namespace isolation (unshare + pivot_root + setpriv) cannot be enforced here.',
  };
}

/** Serverless function hosts cannot run an OS sandbox and block the probes. */
export function isServerlessFunctionHost(): boolean {
  return Boolean(
    process.env.VERCEL ||
      process.env.VERCEL_ENV ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.NOW_REGION,
  );
}

export function executableIsEnforced(): IsolationProbe {
  const now = Date.now();
  if (cachedIsolationProbe && cachedIsolationProbe.expiresAt > now) {
    return cachedIsolationProbe.value;
  }
  let value: IsolationProbe;
  if (isServerlessFunctionHost()) {
    value = {
      enforced: false,
      backend: 'none',
      detail: 'No OS sandbox backend is available on this serverless function host.',
    };
  } else if (process.platform === 'linux') {
    const probe = spawnSync('bwrap', ['--ro-bind', '/', '/', '--proc', '/proc', '--unshare-net', '--', '/bin/true'], { stdio: 'ignore', timeout: 5_000 });
    if (probe.status === 0) {
      value = { enforced: true, backend: 'bubblewrap', detail: 'bubblewrap ran a namespace test process successfully.' };
    } else {
      value = probeLinuxNamespaces();
    }
  } else {
    value = { enforced: false, backend: 'none', detail: `No verified OS isolation backend on ${process.platform}.` };
  }
  cachedIsolationProbe = { value, expiresAt: now + ISOLATION_PROBE_TTL_MS };
  return value;
}

/** True when a prlimit binary is available for per-process resource ceilings. */
export function prlimitBinary(): string | null {
  if (process.platform !== 'linux') return null;
  for (const candidate of ['/usr/bin/prlimit', '/bin/prlimit']) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

function validateTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < MIN_TIMEOUT_MS) {
    throw new Error(`timeout_ms must be a whole number of at least ${MIN_TIMEOUT_MS}.`);
  }
  return Math.min(value, MAX_TIMEOUT_MS);
}

/**
 * Validate one process request and return the argv it may run with.
 * Throws with a plain reason; callers turn that into their own error shape.
 */
function controlChar(arg: string): boolean {
  for (const ch of arg) { const code = ch.charCodeAt(0); if (code <= 0x1f || code === 0x7f) return true; }
  return false;
}

export function resolveProcessPolicy(request: ProcessRequest): ProcessPolicy {
  if (!request.executable.trim()) {
    throw new Error('An executable is required.');
  }
  const executable = baseName(request.executable.trim());
  const commandCategory = getCommandCategory(executable);
  if (!EXECUTABLE_ALLOWLIST.has(executable) || !commandCategory) {
    const rejection = describeCommandRejection(request.executable);
    throw new Error(`${rejection.reason} ${rejection.alternative}`);
  }
  if (request.args.some((arg) => controlChar(arg))) {
    throw new Error('Arguments must not contain control characters.');
  }
  const isPython = executable === 'python' || executable === 'python3';
  const isPkgManager = commandCategory === 'package_manager';
  for (const arg of request.args) {
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (executable === 'find' && FIND_DANGEROUS_FLAGS.has(flagName)) {
      throw new Error(`Argument "${flagName}" is not permitted with "find".`);
    }
    if (isPython && PYTHON_DANGEROUS_FLAGS.has(flagName)) {
      throw new Error(`Argument "${flagName}" is not permitted with the interpreter; write a script file in the workspace.`);
    }
    if (executable === 'node' && NODE_DANGEROUS_FLAGS.has(flagName)) {
      throw new Error(`Argument "${flagName}" is not permitted with "node"; use run_code or a script file in the workspace.`);
    }
    if (executable === 'git' && GIT_DANGEROUS_FLAGS.has(flagName)) {
      throw new Error(`Argument "${flagName}" is not permitted with "git".`);
    }
    if (isPkgManager && PKG_DANGEROUS_FLAGS.has(flagName)) {
      throw new Error(`Argument "${flagName}" is not permitted with "${executable}".`);
    }
  }
  if (request.roots.length === 0) {
    throw new Error('A workspace root is required.');
  }
  const cwdCheck = resolvePathWithinRoot(request.roots[0], request.cwd);
  if (!cwdCheck.ok) {
    throw new Error('Working directory is outside the authorized workspace.');
  }
  const cwd = canonicalPath(cwdCheck.path);
  if (!request.roots.some((root) => isInsideRoot(cwd, root))) {
    throw new Error('Working directory is outside the authorized workspace.');
  }

  let grepPatternConsumed = false;
  const grepHasExplicitPattern = request.args.some((arg) => arg === '-e' || arg === '-f' || arg.startsWith('--regexp=') || arg.startsWith('--file='));
  for (const arg of request.args) {
    if (executable === 'echo' && !arg.startsWith('-')) {
      continue;
    }
    if (executable === 'grep' && !grepHasExplicitPattern && !grepPatternConsumed && !arg.startsWith('-')) {
      grepPatternConsumed = true;
      continue;
    }
    if (pathArgEscapes(arg, cwd, request.roots)) {
      throw new Error(`Argument "${arg}" accesses a path outside the sandbox.`);
    }
  }

  const localBin = resolveWorkspaceBinary(executable, request.roots);
  const resolvedExecutable = localBin ?? executable;
  const binDir = localBin ? path.dirname(localBin) : null;
  const pathValue = binDir ? `${binDir}${path.delimiter}/usr/local/bin:/usr/bin:/bin` : '/usr/local/bin:/usr/bin:/bin';
  const isolation = executableIsEnforced();
  return {
    executable,
    resolvedExecutable,
    commandCategory,
    args: [...request.args],
    cwd,
    env: {
      PATH: pathValue,
      HOME: cwd,
      LANG: 'en_US.UTF-8',
      NODE_ENV: 'sandbox',
    },
    timeoutMs: validateTimeout(request.timeoutMs),
    networkAllowed: request.networkAllowed === true,
    sandboxEnforced: isolation.enforced,
    detail: isolation.detail,
  };
}

/** True when an argument names a path that exists outside every root. */
export function pathArgEscapes(arg: string, cwd: string, roots: readonly string[]): boolean {
  // Option flags are not paths, but option *values* may be (e.g. --output=/x).
  // Inspect the value after '=' so a path cannot hide behind a flag.
  const candidates: string[] = [];
  if (arg === '--') return false;
  if (arg.startsWith('-')) {
    const eq = arg.indexOf('=');
    if (eq === -1) return false;
    candidates.push(arg.slice(eq + 1));
  } else {
    candidates.push(arg);
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
    if (!roots.some((root) => resolvePathWithinRoot(root, resolved).ok)) return true;
  }
  return false;
}
