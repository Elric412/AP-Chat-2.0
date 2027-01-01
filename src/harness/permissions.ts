/**
 * Two-layer permission and sandbox system.
 *
 * Authorization (this file's rule layer, delegating to the execution
 * kernel policy) decides what may run. Isolation (the sandbox adapters)
 * decides what a running process can reach. Neither layer impersonates
 * the other.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import picomatch from 'picomatch';
import { execFileSync } from 'node:child_process';
import { POLICY_VERSION } from '../execution/types';
import { approvalBindingKey, approvalIsUsable, type ApprovalBinding } from '../execution/policy';
import type { ApprovalRecord } from '../execution/types';
import { HarnessError } from './types';
import { executableIsEnforced, isInsideRoot, resolvePathWithinRoot, resolveProcessPolicy, type ProcessPolicy } from './execution-policy';
import { PYTHON_AUDIT_GUARD } from './python-audit-guard';

const PYTHON_SAFE_FLAGS: ReadonlySet<string> = new Set(['-I', '-u', '-B', '-O', '-OO', '-E', '-s', '-S']);

/**
 * Wrap every Python invocation in the shared audit guard. This is the same
 * boundary for run_code and shell/background scripts: the script path must be
 * a real file inside the workspace, and the guard is installed before user
 * code runs so subprocess, network and host-path access cannot use an
 * interpreter flag or a separate script route to bypass it.
 */
function guardPythonArgs(policy: ReturnType<typeof resolveProcessPolicy>, workspaceRoot: string): string[] {
  if (policy.executable !== 'python' && policy.executable !== 'python3') return [...policy.args];
  const flags: string[] = [];
  let script: string | null = null;
  const rest: string[] = [];
  for (const arg of policy.args) {
    if (script === null) {
      if (arg.startsWith('-')) {
        if (!PYTHON_SAFE_FLAGS.has(arg)) throw new Error(`Python option "${arg}" is not permitted; pass a script file inside the workspace.`);
        flags.push(arg);
        continue;
      }
      script = arg;
    } else {
      rest.push(arg);
    }
  }
  if (script === null) throw new Error('Python execution requires a script file inside the workspace.');
  const candidate = path.isAbsolute(script) ? script : path.resolve(policy.cwd, script);
  const check = resolvePathWithinRoot(workspaceRoot, candidate);
  if (!check.ok) throw new Error('Python script path is outside the authorized workspace.');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(check.path);
  } catch {
    throw new Error(`Python script was not found inside the workspace: ${script}`);
  }
  if (!stat.isFile()) throw new Error('Python script must be a regular file inside the workspace.');
  // `-I` removes the script directory from sys.path, so a sibling module in
  // the workspace would not import. Both paths are inside the audited root.
  const scriptDir = path.dirname(check.path);
  const packagesDir = path.join(workspaceRoot, '.python-packages');
  const wrapper = [
    'import runpy, sys, os',
    PYTHON_AUDIT_GUARD,
    `for _p in (${JSON.stringify(packagesDir)}, ${JSON.stringify(scriptDir)}):`,
    '    if os.path.isdir(_p) and _p not in sys.path: sys.path.insert(0, _p)',
    `sys.argv = ${JSON.stringify([script, ...rest])}`,
    `runpy.run_path(${JSON.stringify(check.path)}, run_name='__main__')`,
    '',
  ].join('\n');
  return [...(flags.includes('-I') ? flags : [...flags, '-I']), '-c', wrapper];
}

export type PermissionDecision = 'allow' | 'ask' | 'deny';

export interface PermissionRule {
  readonly id: string;
  readonly action: string;
  readonly resourceGlob: string;
  readonly decision: PermissionDecision;
  readonly ceiling?: boolean;
}

export interface PermissionRequest {
  readonly principal: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly action: string;
  readonly resource: string;
  readonly surface: string;
}

export interface PermissionVerdict {
  readonly decision: PermissionDecision;
  readonly matchedRule: string | null;
  readonly policyVersion: string;
  readonly reason: string;
}

const ruleSchema = z.object({
  id: z.string().min(1),
  action: z.string().min(1),
  resourceGlob: z.string().min(1),
  decision: z.enum(['allow', 'ask', 'deny']),
  ceiling: z.boolean().optional(),
});

export const PROTECTED_GLOBS: readonly string[] = [
  '**/.env', '**/.env.*', '**/id_rsa*', '**/id_ed25519*', '**/*.pem', '**/*.key',
  '**/.ssh/**', '**/.aws/**', '**/.config/gh/**',
];

export class PermissionEngine {
  private readonly rules: readonly PermissionRule[];

  constructor(rules: readonly PermissionRule[]) {
    this.rules = rules.map((rule) => ruleSchema.parse(rule));
  }

  decide(request: PermissionRequest): PermissionVerdict {
    const resource = request.resource.replace(/\\/g, '/');
    for (const glob of PROTECTED_GLOBS) {
      if (picomatch.isMatch(resource, glob, { dot: true })) {
        return { decision: 'deny', matchedRule: 'immutable:protected-path', policyVersion: POLICY_VERSION, reason: `Protected path ${resource} is never accessible.` };
      }
    }
    if (request.action.includes('..') || resource.startsWith('../') || resource.includes('/../')) {
      return { decision: 'deny', matchedRule: 'immutable:traversal', policyVersion: POLICY_VERSION, reason: 'Path traversal is refused.' };
    }
    let lastMatch: PermissionRule | null = null;
    for (const rule of this.rules) {
      if (rule.action !== '*' && rule.action !== request.action) continue;
      if (picomatch.isMatch(resource, rule.resourceGlob, { dot: true })) lastMatch = rule;
    }
    if (lastMatch?.decision === 'deny') {
      return { decision: 'deny', matchedRule: lastMatch.id, policyVersion: POLICY_VERSION, reason: `Rule ${lastMatch.id} denies ${request.action}.` };
    }
    if (lastMatch?.decision === 'ask') {
      return { decision: 'ask', matchedRule: lastMatch.id, policyVersion: POLICY_VERSION, reason: `Rule ${lastMatch.id} requires approval for ${request.action}.` };
    }
    if (lastMatch?.decision === 'allow') {
      return { decision: 'allow', matchedRule: lastMatch.id, policyVersion: POLICY_VERSION, reason: `Rule ${lastMatch.id} allows ${request.action}.` };
    }
    return { decision: 'ask', matchedRule: null, policyVersion: POLICY_VERSION, reason: 'No matching rule; ask by default.' };
  }

  approvalBinding(request: PermissionRequest, paramsHash: string, operation: string): ApprovalBinding {
    return {
      principal: request.principal,
      toolId: request.action,
      operation,
      target: request.resource,
      paramsHash,
      scope: `${request.tenantId}:${request.workspaceId}:${request.sessionId}:${request.agentId}:${request.surface}`,
      policyVersion: POLICY_VERSION,
    };
  }

  checkApproval(record: ApprovalRecord, request: PermissionRequest, paramsHash: string, operation: string, now: number): void {
    const result = approvalIsUsable(record, this.approvalBinding(request, paramsHash, operation), now);
    if (!result.ok) {
      throw new HarnessError('approval_invalid', result.reason, 'Request a fresh approval for the exact changed operation.');
    }
  }

  bindingKey(request: PermissionRequest, paramsHash: string, operation: string): string {
    return approvalBindingKey(this.approvalBinding(request, paramsHash, operation));
  }
}

export type SandboxProfileName = 'read-only' | 'workspace-write' | 'elevated' | 'trusted-local' | 'full-access';

/**
 * How a launch will be isolated:
 *  - `os`: an enforced OS sandbox (bubblewrap) wraps the process.
 *  - `trusted-local`: no OS backend is available and the selected policy
 *    explicitly permits policy-only execution. The capability report and the
 *    result record say so; it is never described as isolated.
 *  - `unavailable` is never returned as a launch: it throws (`sandbox_unavailable`).
 */
export type LaunchIsolation = 'os' | 'trusted-local';

export interface SandboxCapability {
  readonly platform: string;
  readonly adapter: 'bubblewrap' | 'linux-namespaces' | 'seatbelt' | 'job-objects' | 'none' | 'browser-vfs';
  readonly enforced: boolean;
  readonly filesystemIsolation: boolean;
  readonly networkIsolation: boolean;
  readonly processContainment: boolean;
  readonly detail: string;
}

function commandExists(name: string): boolean {
  try { execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], { stdio: 'ignore' }); return true; } catch { return false; }
}

export function probeSandbox(): SandboxCapability {
  if (process.platform === 'linux') {
    const probe = executableIsEnforced();
    const adapter: SandboxCapability['adapter'] = probe.enforced
      ? (probe.backend === 'linux-namespaces' ? 'linux-namespaces' : 'bubblewrap')
      : 'none';
    return {
      platform: 'linux',
      adapter,
      enforced: probe.enforced,
      filesystemIsolation: probe.enforced,
      networkIsolation: probe.enforced,
      processContainment: probe.enforced,
      detail: probe.enforced
        ? adapter === 'linux-namespaces'
          ? 'Linux namespaces (unshare + pivot_root + setpriv) passed verification; filesystem, PID, network, no-new-privs and dropped-capability isolation are enforced.'
          : 'bubblewrap passed a namespace test; filesystem, PID and network isolation are enforced.'
        : `${probe.detail} Policy rules still apply, but no process is reported as sandboxed.`,
    };
  }
  if (process.platform === 'darwin') {
    if (commandExists('sandbox-exec')) {
      return { platform: 'darwin', adapter: 'seatbelt', enforced: false, filesystemIsolation: false, networkIsolation: false, processContainment: false, detail: 'sandbox-exec exists but Seatbelt profiles are deprecated upstream; treated as unavailable until a supported profile is verified.' };
    }
    return { platform: 'darwin', adapter: 'none', enforced: false, filesystemIsolation: false, networkIsolation: false, processContainment: false, detail: 'No macOS sandbox adapter available.' };
  }
  if (process.platform === 'win32') {
    return { platform: 'win32', adapter: 'job-objects', enforced: false, filesystemIsolation: false, networkIsolation: false, processContainment: true, detail: 'Job Objects can contain the process tree; they are not a filesystem or network sandbox.' };
  }
  return { platform: process.platform, adapter: 'none', enforced: false, filesystemIsolation: false, networkIsolation: false, processContainment: false, detail: 'No OS sandbox adapter for this platform.' };
}

export interface PlatformCapabilityMatrixEntry {
  readonly platform: 'linux' | 'darwin' | 'win32';
  readonly adapter: SandboxCapability['adapter'];
  readonly filesystemIsolation: boolean;
  readonly networkIsolation: boolean;
  readonly processContainment: boolean;
  readonly status: 'enforced' | 'partial' | 'unavailable';
  readonly notes: string;
}

export function getSandboxCapabilityMatrix(): readonly PlatformCapabilityMatrixEntry[] {
  const current = probeSandbox();
  return [
    {
      platform: 'linux',
      adapter: process.platform === 'linux' ? current.adapter : 'bubblewrap',
      filesystemIsolation: process.platform === 'linux' ? current.filesystemIsolation : false,
      networkIsolation: process.platform === 'linux' ? current.networkIsolation : false,
      processContainment: process.platform === 'linux' ? current.processContainment : false,
      status: process.platform === 'linux' ? (current.enforced ? 'enforced' : 'unavailable') : 'unavailable',
      notes: 'Requires working bubblewrap (bwrap) or Linux namespaces (unshare + pivot_root + setpriv).',
    },
    {
      platform: 'darwin',
      adapter: 'seatbelt',
      filesystemIsolation: false,
      networkIsolation: false,
      processContainment: false,
      status: 'unavailable',
      notes: 'Seatbelt profiles are deprecated upstream; not claimed as enforced.',
    },
    {
      platform: 'win32',
      adapter: 'job-objects',
      filesystemIsolation: false,
      networkIsolation: false,
      processContainment: true,
      status: 'partial',
      notes: 'Job Objects contain process trees only, not filesystem or network access.',
    },
  ];
}

export interface PreparedProcessLaunch {
  readonly command: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly workingDirectory: string;
  readonly env: Readonly<Record<string, string>>;
  readonly environment: Readonly<Record<string, string>>;
  readonly workspaceRoot: string;
  readonly profile: SandboxProfileName;
  readonly adapter: SandboxCapability['adapter'];
  readonly sandboxAdapter: SandboxCapability['adapter'];
  readonly capability: SandboxCapability;
  readonly capabilities: SandboxCapability;
  readonly filesystemIsolation: boolean;
  readonly networkIsolation: boolean;
  readonly processContainment: boolean;
  readonly isolation: LaunchIsolation;
  readonly timeoutMs: number | undefined;
  readonly timeout: number | undefined;
  readonly degradedReason: string | null;
  /** Human-readable original command for task records. */
  readonly renderedCommand: string;
}

// Backwards-compatible alias for the earlier contract name.
export type SandboxLaunch = PreparedProcessLaunch;

export type ChildEnvironment = Readonly<Record<string, string>>;

export function scrubEnvironment(overrides: ChildEnvironment): ChildEnvironment {
  const allowed = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM'];
  const inherited = allowed.flatMap((key) => {
    const value = process.env[key];
    return value ? [[key, value] as const] : [];
  });
  const env: Record<string, string> = Object.fromEntries([...inherited, ...Object.entries(overrides)]);
  return env;
}

export interface SandboxLaunchInput {
  readonly profile: SandboxProfileName;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly networkAllowed?: boolean;
  /** Only the guarded run_code path may launch Python. */
  readonly allowInterpreter?: boolean;
  readonly timeoutMs?: number;
  /**
   * Extra non-secret environment entries for the child. Dangerous names
   * (PATH, HOME, LD_*, NODE_OPTIONS, …) are refused; PYTHONPATH entries must
   * resolve inside the workspace.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Trusted runtime-manager environment (managed PATH, venv/home roots). The
   * caller is the workspace runtime, not model input. Only safe runtime keys
   * are accepted; credential-shaped names are still refused.
   */
  readonly managedEnv?: Readonly<Record<string, string>>;
  /**
   * Read-only directories that must be mounted inside the OS sandbox (for
   * example the application-managed runtime store). Ignored in trusted-local
   * mode, where the host filesystem is already visible.
   */
  readonly managedReadOnlyPaths?: readonly string[];
  /**
   * When true, a profile that normally wants OS isolation refuses to run on a
   * host with no verified backend instead of using policy-only execution.
   * Elevated profiles always require an enforced backend.
   */
  readonly requireOsIsolation?: boolean;
  /**
   * Run a full shell line through the OS-enforced sandbox. Only valid for
   * `workspace-write` with `requireOsIsolation`; the bwrap boundary, not the
   * argv allowlist, is the guarantee for this path.
   */
  readonly isolatedShellCommand?: string;
}

interface ProtectedMask {
  readonly path: string;
  readonly kind: 'file' | 'dir';
}

const PROTECTED_DIR_SEGMENTS = ['.ssh', '.aws', path.join('.config', 'gh')];
const PROTECTED_FILE_PATTERNS = ['.env', '.env.local', '.env.production', '.env.development', '.env.test'];

function isProtectedName(relativePath: string, name: string): boolean {
  if (PROTECTED_FILE_PATTERNS.includes(name)) return true;
  if (name.startsWith('.env.')) return true;
  if (/^id_(rsa|ed25519)/.test(name)) return true;
  if (name.endsWith('.pem') || name.endsWith('.key')) return true;
  const normalized = relativePath.split(path.sep).join('/');
  return PROTECTED_DIR_SEGMENTS.some((segment) => normalized.includes(segment.split(path.sep).join('/')));
}

/**
 * Find protected files and directories inside the workspace to mask inside the
 * sandbox. Bounded so a huge repository cannot stall a launch; the protected
 * path policy remains in force regardless.
 */
function collectProtectedMasks(root: string): ProtectedMask[] {
  const masks: ProtectedMask[] = [];
  const skipDirs = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || visited > 4_000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++visited > 4_000) return;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      const normalized = rel.split(path.sep).join('/');
      const dirSegment = PROTECTED_DIR_SEGMENTS.find((segment) =>
        normalized === segment.split(path.sep).join('/')
        || normalized.endsWith(`/${segment.split(path.sep).join('/')}`),
      );
      if (dirSegment && entry.isDirectory()) {
        masks.push({ path: full, kind: 'dir' });
        continue; // do not walk inside: the whole directory is masked
      }
      if (entry.isFile() && isProtectedName(rel, entry.name)) {
        masks.push({ path: full, kind: 'file' });
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && !skipDirs.has(entry.name)) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return masks;
}

function buildBubblewrapLaunch(input: SandboxLaunchInput, policy: ReturnType<typeof resolveProcessPolicy>, canonicalRoot: string, canonicalCwd: string, capability: SandboxCapability, extraEnv: Record<string, string> = {}, managedEnv: Record<string, string> = {}): PreparedProcessLaunch {
  const env = scrubEnvironment({
    HOME: canonicalRoot,
    PATH: managedEnv.PATH ?? policy.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: policy.env.LANG ?? 'en_US.UTF-8',
    NODE_ENV: 'sandbox',
    ...extraEnv,
    ...managedEnv,
  });

  const args: string[] = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop', 'ALL',
  ];
  if (!input.networkAllowed) args.push('--unshare-net');

  // Read-only system runtime. `/opt` and the host `/etc` tree are not exposed.
  for (const candidate of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32']) {
    if (fs.existsSync(candidate)) args.push('--ro-bind', candidate, candidate);
  }
  args.push('--tmpfs', '/etc');
  for (const candidate of ['/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/alternatives', '/etc/localtime', '/etc/timezone', '/etc/nsswitch.conf', '/etc/mime.types']) {
    if (fs.existsSync(candidate)) args.push('--ro-bind', candidate, candidate);
  }
  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');

  // Application-managed runtime roots are mounted read-only before the
  // workspace bind. Each path is absolute, canonical and non-root.
  for (const mountPath of input.managedReadOnlyPaths ?? []) {
    if (!path.isAbsolute(mountPath) || mountPath === path.parse(mountPath).root) continue;
    let canonical: string;
    try { canonical = fs.realpathSync(mountPath); } catch { continue; }
    if (!fs.existsSync(canonical)) continue;
    args.push('--ro-bind', canonical, canonical);
  }

  // Workspace mount. Secret masks come AFTER the workspace bind so they win.
  if (input.profile === 'workspace-write') args.push('--bind', canonicalRoot, canonicalRoot);
  else args.push('--ro-bind', canonicalRoot, canonicalRoot);

  for (const mask of collectProtectedMasks(canonicalRoot)) {
    if (mask.kind === 'file') {
      args.push('--ro-bind', '/dev/null', mask.path);
    } else {
      args.push('--tmpfs', mask.path, '--remount-ro', mask.path);
    }
  }

  args.push('--chdir', canonicalCwd, '--', policy.resolvedExecutable, ...policy.args);
  const renderedCommand = [policy.executable, ...policy.args].join(' ');

  return {
    command: 'bwrap',
    executable: 'bwrap',
    args,
    argv: args,
    cwd: canonicalCwd,
    workingDirectory: canonicalCwd,
    env,
    environment: env,
    workspaceRoot: canonicalRoot,
    profile: input.profile,
    adapter: 'bubblewrap',
    sandboxAdapter: 'bubblewrap',
    capability,
    capabilities: capability,
    filesystemIsolation: true,
    networkIsolation: !input.networkAllowed,
    processContainment: true,
    isolation: 'os',
    timeoutMs: policy.timeoutMs,
    timeout: policy.timeoutMs,
    degradedReason: null,
    renderedCommand,
  };
}

/**
 * Static POSIX bootstrap executed inside private mount/PID/IPC/UTS/(net)
 * namespaces. All dynamic paths, flags, mask entries, and the target argv are
 * supplied solely as positional parameters — never interpolated into shell text.
 */
const LINUX_NAMESPACE_BOOTSTRAP = [
  'set -eu',
  'STAGE="$1"',
  'WS="$2"',
  'CWD="$3"',
  'MODE="$4"',
  'NET="$5"',
  'MASK_COUNT="$6"',
  'shift 6',
  'mount --make-rprivate /',
  'mount -t tmpfs -o size=64m,mode=0755 tmpfs "$STAGE"',
  'mkdir -p "$STAGE/etc" "$STAGE/dev" "$STAGE/proc" "$STAGE/tmp" "$STAGE/old_root"',
  'for d in /usr /bin /sbin /lib /lib64 /lib32; do',
  '  if [ -d "$d" ]; then',
  '    mkdir -p "$STAGE$d"',
  '    mount --bind "$d" "$STAGE$d"',
  '    mount -o remount,ro,bind "$STAGE$d"',
  '  fi',
  'done',
  'mount -t tmpfs -o mode=0755 tmpfs "$STAGE/etc"',
  'for f in /etc/ld.so.cache /etc/ld.so.conf /etc/ld.so.conf.d /etc/alternatives /etc/localtime /etc/timezone /etc/nsswitch.conf /etc/mime.types; do',
  '  if [ -d "$f" ]; then',
  '    mkdir -p "$STAGE$f"',
  '    mount --bind "$f" "$STAGE$f"',
  '    mount -o remount,ro,bind "$STAGE$f"',
  '  elif [ -f "$f" ]; then',
  '    : > "$STAGE$f"',
  '    mount --bind "$f" "$STAGE$f"',
  '    mount -o remount,ro,bind "$STAGE$f"',
  '  fi',
  'done',
  'if [ "$NET" = "1" ]; then',
  '  for f in /etc/resolv.conf /etc/hosts /etc/ssl /etc/ca-certificates; do',
  '    if [ -d "$f" ]; then',
  '      mkdir -p "$STAGE$f"',
  '      mount --bind "$f" "$STAGE$f"',
  '      mount -o remount,ro,bind "$STAGE$f"',
  '    elif [ -f "$f" ]; then',
  '      : > "$STAGE$f"',
  '      mount --bind "$f" "$STAGE$f"',
  '      mount -o remount,ro,bind "$STAGE$f"',
  '    fi',
  '  done',
  'fi',
  'mount -t proc proc "$STAGE/proc"',
  'mount -t tmpfs -o mode=1777 tmpfs "$STAGE/tmp"',
  'for d in null zero urandom random tty full; do',
  '  if [ -e "/dev/$d" ]; then',
  '    : > "$STAGE/dev/$d"',
  '    mount --bind "/dev/$d" "$STAGE/dev/$d"',
  '  fi',
  'done',
  'mkdir -p "$STAGE$WS"',
  'mount --bind "$WS" "$STAGE$WS"',
  'if [ "$MODE" != "rw" ]; then',
  '  mount -o remount,ro,bind "$STAGE$WS"',
  'fi',
  'i=0',
  'while [ "$i" -lt "$MASK_COUNT" ]; do',
  '  KIND="$1"',
  '  MPATH="$2"',
  '  shift 2',
  '  TARGET="$STAGE$MPATH"',
  '  if [ ! -L "$TARGET" ]; then',
  '    if [ "$KIND" = "f" ] && [ -f "$TARGET" ]; then',
  '      mount --bind /dev/null "$TARGET"',
  '    elif [ "$KIND" = "d" ] && [ -d "$TARGET" ]; then',
  '      mount -t tmpfs -o mode=0555,ro tmpfs "$TARGET"',
  '    fi',
  '  fi',
  '  i=$((i + 1))',
  'done',
  'cd "$STAGE"',
  'pivot_root . old_root',
  'umount -l /old_root',
  'rmdir /old_root',
  'cd "$CWD"',
  'exec setpriv --no-new-privs --bounding-set -all --inh-caps -all --ambient-caps -all -- "$@"',
].join('\n');

function buildLinuxNamespaceLaunch(
  input: SandboxLaunchInput,
  policy: ReturnType<typeof resolveProcessPolicy>,
  canonicalRoot: string,
  canonicalCwd: string,
  capability: SandboxCapability,
  extraEnv: Record<string, string> = {},
  managedEnv: Record<string, string> = {},
): PreparedProcessLaunch {
  const env = scrubEnvironment({
    HOME: canonicalRoot,
    PATH: managedEnv.PATH ?? policy.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: policy.env.LANG ?? 'en_US.UTF-8',
    NODE_ENV: 'sandbox',
    ...extraEnv,
    ...managedEnv,
  });

  const stageDir = path.join(os.tmpdir(), 'apchat-ns-root');
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  const masks = collectProtectedMasks(canonicalRoot);
  const maskArgs: string[] = [];
  for (const mask of masks) {
    maskArgs.push(mask.kind === 'file' ? 'f' : 'd', mask.path);
  }

  const args: string[] = [
    '--kill-child',
    '--mount',
    '--pid',
    '--fork',
    '--ipc',
    '--uts',
  ];
  if (!input.networkAllowed) args.push('--net');
  args.push(
    '--',
    '/bin/sh',
    '-c',
    LINUX_NAMESPACE_BOOTSTRAP,
    'apchat-ns-sandbox',
    stageDir,
    canonicalRoot,
    canonicalCwd,
    input.profile === 'workspace-write' ? 'rw' : 'ro',
    input.networkAllowed ? '1' : '0',
    String(masks.length),
    ...maskArgs,
    policy.resolvedExecutable,
    ...policy.args,
  );

  const renderedCommand = [policy.executable, ...policy.args].join(' ');
  return {
    command: 'unshare',
    executable: 'unshare',
    args,
    argv: args,
    cwd: canonicalCwd,
    workingDirectory: canonicalCwd,
    env,
    environment: env,
    workspaceRoot: canonicalRoot,
    profile: input.profile,
    adapter: 'linux-namespaces',
    sandboxAdapter: 'linux-namespaces',
    capability,
    capabilities: capability,
    filesystemIsolation: true,
    networkIsolation: !input.networkAllowed,
    processContainment: true,
    isolation: 'os',
    timeoutMs: policy.timeoutMs,
    timeout: policy.timeoutMs,
    degradedReason: null,
    renderedCommand,
  };
}

const BLOCKED_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'SHELL', 'IFS', 'BASH_ENV', 'ENV', 'PYTHONSTARTUP',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'NODE_OPTIONS',
]);

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}

/** Validate child environment overrides; credentials and host redirection are refused. */
const MANAGED_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH', 'VIRTUAL_ENV', 'PYTHONPATH', 'RUSTUP_HOME', 'CARGO_HOME',
  'GOCACHE', 'GOMODCACHE', 'GOPATH', 'UV_PYTHON_INSTALL_DIR', 'UV_CACHE_DIR',
  'PIP_CACHE_DIR', 'npm_config_cache', 'npm_config_store_dir', 'YARN_CACHE_FOLDER',
  'BUN_INSTALL_CACHE_DIR', 'PNPM_HOME',
]);

/** Validate the runtime manager's environment, which may set PATH and safe runtime roots. */
export function validateManagedEnv(raw: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!MANAGED_ENV_KEYS.has(key)) {
      throw new HarnessError('process_policy', `Managed environment variable "${key}" is not allowed.`, 'Only PATH and approved runtime roots may be injected.');
    }
    if (typeof value !== 'string' || value.length > 8192 || hasControlChars(value)) {
      throw new HarnessError('process_policy', `Managed environment variable "${key}" has an invalid value.`, 'Use plain text without control characters.');
    }
    if (key === 'PATH' || key === 'PYTHONPATH') {
      for (const segment of value.split(path.delimiter).filter(Boolean)) {
        if (!path.isAbsolute(segment) || hasControlChars(segment)) {
          throw new HarnessError('process_policy', `Managed ${key} entries must be absolute paths.`, 'Use absolute runtime directories only.');
        }
      }
    }
    out[key] = value;
  }
  return out;
}

export function validateLaunchEnv(
  raw: Readonly<Record<string, string>> | undefined,
  workspaceRoot: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
      throw new HarnessError('process_policy', `Environment variable name "${key}" is not valid.`, 'Use letters, digits and underscores only.');
    }
    if (BLOCKED_ENV_KEYS.has(key.toUpperCase())) {
      throw new HarnessError('process_policy', `Environment variable "${key}" cannot be overridden inside the workspace.`, 'Remove that variable from the request.');
    }
    if (typeof value !== 'string' || hasControlChars(value) || value.length > 4096) {
      throw new HarnessError('process_policy', `Environment variable "${key}" has an invalid value.`, 'Use plain text without control characters (max 4096 chars).');
    }
    if (key.toUpperCase() === 'PYTHONPATH') {
      for (const segment of value.split(path.delimiter).filter(Boolean)) {
        const candidate = path.isAbsolute(segment) ? segment : path.resolve(workspaceRoot, segment);
        if (!resolvePathWithinRoot(workspaceRoot, candidate).ok) {
          throw new HarnessError('path_escape', 'PYTHONPATH entries must stay inside the workspace.', 'Use workspace-relative paths only.');
        }
      }
    }
    out[key] = value;
  }
  return out;
}

export function prepareSandboxLaunch(input: SandboxLaunchInput): PreparedProcessLaunch {
  const capability = probeSandbox();
  const rootCheck = resolvePathWithinRoot(input.workspaceRoot, input.cwd);
  if (!rootCheck.ok) {
    throw new HarnessError('path_escape', 'Working directory is outside the workspace.', 'Start processes inside the authorized workspace.');
  }
  const canonicalRoot = canonicalPathOfRoot(input.workspaceRoot);
  const canonicalCwd = canonicalPathOfRoot(rootCheck.path);
  if (!isInsideRoot(canonicalCwd, canonicalRoot)) {
    throw new HarnessError('path_escape', 'Working directory is outside the workspace.', 'Start processes inside the authorized workspace.');
  }
  const workspaceRoot = canonicalRoot;
  const extraEnv = validateLaunchEnv(input.env, workspaceRoot);
  const managedEnv = validateManagedEnv(input.managedEnv);

  let policy: ProcessPolicy;
  if (input.isolatedShellCommand !== undefined) {
    if (input.profile !== 'workspace-write' || input.requireOsIsolation !== true) {
      throw new HarnessError('process_policy', 'A full shell line is only permitted for an OS-isolated workspace.', 'Use the allow-listed command form.');
    }
    if (!capability.enforced || (capability.adapter !== 'bubblewrap' && capability.adapter !== 'linux-namespaces')) {
      throw new HarnessError('sandbox_unavailable', `A full shell line requires an enforced OS sandbox; this host reports: ${capability.detail}`, 'Install bubblewrap or use an explicitly permitted trusted-local workspace.');
    }
    const shellLine = input.isolatedShellCommand;
    if (typeof shellLine !== 'string' || !shellLine.trim() || shellLine.length > 100_000 || shellLine.includes('\0')) {
      throw new HarnessError('process_policy', 'Shell command is empty or exceeds the 100 KB limit.', 'Send a single shell line under 100 KB.');
    }
    const bashPath = ['/bin/bash', '/usr/bin/bash'].find((candidate) => fs.existsSync(candidate));
    if (!bashPath) throw new HarnessError('sandbox_unavailable', 'bash was not found on this host; a full shell line is unavailable.', 'Use allow-listed commands instead.');
    policy = {
      executable: 'bash',
      resolvedExecutable: bashPath,
      commandCategory: 'workspace',
      args: ['-lc', shellLine],
      cwd: canonicalCwd,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8' },
      timeoutMs: input.timeoutMs ?? 120_000,
      networkAllowed: input.networkAllowed === true,
      sandboxEnforced: true,
      detail: `Full shell line inside the ${capability.adapter} workspace boundary.`,
    };
  } else {
    try {
      policy = resolveProcessPolicy({
        executable: input.command,
        args: input.args,
        cwd: canonicalCwd,
        roots: [workspaceRoot],
        networkAllowed: input.networkAllowed,
        allowInterpreter: input.allowInterpreter,
        timeoutMs: input.timeoutMs,
      });
    } catch (error) {
      throw new HarnessError('process_policy', error instanceof Error ? error.message : String(error), 'Use an allow-listed command with workspace-relative arguments.');
    }
    try {
      policy = { ...policy, args: guardPythonArgs(policy, workspaceRoot) };
    } catch (error) {
      throw new HarnessError('process_policy', error instanceof Error ? error.message : String(error), 'Use a script file inside the workspace.');
    }
  }

  const isElevated = input.profile === 'elevated';
  const wantsOs = input.profile === 'read-only' || input.profile === 'workspace-write' || isElevated;
  if (wantsOs && capability.enforced && capability.adapter === 'bubblewrap') {
    return buildBubblewrapLaunch(input, policy, workspaceRoot, canonicalCwd, capability, extraEnv, managedEnv);
  }
  if (wantsOs && capability.enforced && capability.adapter === 'linux-namespaces') {
    return buildLinuxNamespaceLaunch(input, policy, workspaceRoot, canonicalCwd, capability, extraEnv, managedEnv);
  }

  const isolationRequired = isElevated || input.requireOsIsolation === true;
  if (wantsOs && isolationRequired) {
    throw new HarnessError(
      'sandbox_unavailable',
      `The ${input.profile} profile needs an enforced OS sandbox; this host reports: ${capability.detail}`,
      process.platform === 'linux'
        ? 'Install bubblewrap, or run with a policy that explicitly permits trusted-local execution.'
        : 'OS-isolated execution is unavailable on this platform; use an explicitly permitted trusted-local policy.',
    );
  }

  // Policy-only (trusted-local) execution: reported as such, never as isolated.
  const envOverrides: Record<string, string> = input.profile === 'full-access'
    ? {}
    : { HOME: workspaceRoot, PATH: managedEnv.PATH ?? policy.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: policy.env.LANG ?? 'en_US.UTF-8', NODE_ENV: 'sandbox' };
  const env = scrubEnvironment({ ...envOverrides, ...extraEnv, ...managedEnv });
  const degradedReason = wantsOs
    ? `${capability.detail} Policy rules still apply, but OS isolation is not enforced (trusted-local execution).`
    : null;
  const reportCapability: SandboxCapability = wantsOs
    ? { ...capability, detail: degradedReason ?? capability.detail }
    : capability;
  const renderedCommand = [policy.executable, ...policy.args].join(' ');

  if (isElevated) {
    // Unreachable: elevated without OS isolation threw above. Kept explicit.
    throw new HarnessError('sandbox_unavailable', 'Elevated execution requires an enforced OS sandbox.', 'Use a profile that is available on this host.');
  }

  return {
    command: policy.resolvedExecutable,
    executable: policy.resolvedExecutable,
    args: policy.args,
    argv: policy.args,
    cwd: policy.cwd,
    workingDirectory: policy.cwd,
    env,
    environment: env,
    workspaceRoot,
    profile: input.profile,
    adapter: capability.adapter,
    sandboxAdapter: capability.adapter,
    capability: reportCapability,
    capabilities: reportCapability,
    filesystemIsolation: false,
    networkIsolation: false,
    processContainment: false,
    isolation: 'trusted-local',
    timeoutMs: policy.timeoutMs,
    timeout: policy.timeoutMs,
    degradedReason,
    renderedCommand,
  };
}

function canonicalPathOfRoot(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Existing-prefix resolution matches canonicalPath without importing it twice.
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
