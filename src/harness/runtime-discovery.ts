import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn';

export interface RuntimeBinaryInfo {
  readonly available: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly source: 'workspace-bin' | 'system-path' | 'current-runtime' | 'missing';
}

export interface RuntimeCapabilities {
  readonly workspaceRoot: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly detectedAt: number;
  readonly node: RuntimeBinaryInfo;
  readonly packageManager: {
    readonly preferred: PackageManagerName | null;
    readonly lockfile: string | null;
    readonly managers: Readonly<Record<PackageManagerName, RuntimeBinaryInfo>>;
  };
  readonly python: {
    readonly python3: RuntimeBinaryInfo;
    readonly python: RuntimeBinaryInfo;
    readonly pytest: RuntimeBinaryInfo;
  };
  readonly tooling: Readonly<{
    tsc: RuntimeBinaryInfo;
    vitest: RuntimeBinaryInfo;
    vite: RuntimeBinaryInfo;
    eslint: RuntimeBinaryInfo;
    prettier: RuntimeBinaryInfo;
    tsx: RuntimeBinaryInfo;
    oxlint: RuntimeBinaryInfo;
    git: RuntimeBinaryInfo;
  }>;
  readonly sandbox: Readonly<{
    bubblewrap: RuntimeBinaryInfo;
    unshare: RuntimeBinaryInfo;
    prlimit: RuntimeBinaryInfo;
  }>;
  readonly projectScripts: Readonly<Record<string, string>>;
  readonly testFrameworks: readonly string[];
  readonly buildTools: readonly string[];
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_500;
const cache = new Map<string, { value: RuntimeCapabilities; expiresAt: number }>();

const LOCKFILE_MAP: ReadonlyArray<readonly [string, PackageManagerName]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

function findInWorkspaceBin(workspaceRoot: string, name: string): string | null {
  const candidates = process.platform === 'win32'
    ? [path.join(workspaceRoot, 'node_modules', '.bin', `${name}.cmd`), path.join(workspaceRoot, 'node_modules', '.bin', name)]
    : [path.join(workspaceRoot, 'node_modules', '.bin', name)];
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Missing local binary is normal.
    }
  }
  return null;
}

function findInPath(name: string): string | null {
  const envPath = process.env.PATH ?? '';
  if (!envPath) return null;
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (process.platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Keep scanning PATH entries.
      }
    }
  }
  return null;
}

function readVersion(executable: string, args: readonly string[]): string | null {
  try {
    const res = spawnSync(executable, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    if (res.status !== 0) return null;
    const raw = (res.stdout || res.stderr || '').trim().split(/\r?\n/, 1)[0]?.trim();
    return raw ? raw.slice(0, 120) : null;
  } catch {
    return null;
  }
}

function probeBinary(
  workspaceRoot: string,
  name: string,
  versionArgs: readonly string[],
  options: { preferWorkspaceBin?: boolean; includeVersions?: boolean } = {},
): RuntimeBinaryInfo {
  const localPath = options.preferWorkspaceBin ? findInWorkspaceBin(workspaceRoot, name) : null;
  const resolved = localPath ?? findInPath(name);
  if (!resolved) {
    return { available: false, path: null, version: null, source: 'missing' };
  }
  return {
    available: true,
    path: resolved,
    version: options.includeVersions ? readVersion(resolved, versionArgs) : null,
    source: localPath ? 'workspace-bin' : 'system-path',
  };
}

const stringRecordSchema = z.record(z.string(), z.string());
const packageJsonSchema = z.object({
  scripts: stringRecordSchema.optional(),
  dependencies: stringRecordSchema.optional(),
  devDependencies: stringRecordSchema.optional(),
});

interface PackageJsonSummary {
  readonly scripts: Readonly<Record<string, string>>;
  readonly deps: ReadonlySet<string>;
}

interface LockfileDetection {
  readonly lockfile: string | null;
  readonly manager: PackageManagerName | null;
}

function readPackageJson(workspaceRoot: string): PackageJsonSummary {
  const pkgPath = path.join(workspaceRoot, 'package.json');
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const parsed = packageJsonSchema.safeParse(raw);
    if (!parsed.success) {
      return { scripts: {}, deps: new Set<string>() } satisfies PackageJsonSummary;
    }
    const scripts = parsed.data.scripts ?? {};
    const deps = new Set<string>([
      ...Object.keys(parsed.data.dependencies ?? {}),
      ...Object.keys(parsed.data.devDependencies ?? {}),
    ]);
    return { scripts, deps } satisfies PackageJsonSummary;
  } catch {
    return { scripts: {}, deps: new Set<string>() } satisfies PackageJsonSummary;
  }
}

function detectLockfile(workspaceRoot: string): LockfileDetection {
  for (const [filename, manager] of LOCKFILE_MAP) {
    try {
      if (fs.statSync(path.join(workspaceRoot, filename)).isFile()) {
        return { lockfile: filename, manager } satisfies LockfileDetection;
      }
    } catch {
      // Lockfile not present.
    }
  }
  return { lockfile: null, manager: null } satisfies LockfileDetection;
}

export interface DiscoverRuntimeOptions {
  readonly includeVersions?: boolean;
  readonly ttlMs?: number;
  readonly forceRefresh?: boolean;
}

export function clearRuntimeDiscoveryCache(): void {
  cache.clear();
}

export function discoverRuntimeCapabilities(
  workspaceRoot: string,
  options: DiscoverRuntimeOptions = {},
): RuntimeCapabilities {
  const canonicalRoot = path.resolve(workspaceRoot);
  const includeVersions = options.includeVersions === true;
  const cacheKey = `${canonicalRoot}::v=${includeVersions ? 1 : 0}`;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (!options.forceRefresh && cached && cached.expiresAt > now) {
    return cached.value;
  }

  const managers = {
    npm: probeBinary(canonicalRoot, 'npm', ['--version'], { includeVersions }),
    pnpm: probeBinary(canonicalRoot, 'pnpm', ['--version'], { includeVersions }),
    yarn: probeBinary(canonicalRoot, 'yarn', ['--version'], { includeVersions }),
  } satisfies Record<PackageManagerName, RuntimeBinaryInfo>;

  const lock = detectLockfile(canonicalRoot);
  let preferred: PackageManagerName | null = null;
  if (lock.manager && managers[lock.manager].available) {
    preferred = lock.manager;
  } else if (managers.npm.available) {
    preferred = 'npm';
  } else if (managers.pnpm.available) {
    preferred = 'pnpm';
  } else if (managers.yarn.available) {
    preferred = 'yarn';
  }

  const tooling = {
    tsc: probeBinary(canonicalRoot, 'tsc', ['--version'], { preferWorkspaceBin: true, includeVersions }),
    vitest: probeBinary(canonicalRoot, 'vitest', ['--version'], { preferWorkspaceBin: true, includeVersions }),
    vite: probeBinary(canonicalRoot, 'vite', ['--version'], { preferWorkspaceBin: true, includeVersions }),
    eslint: probeBinary(canonicalRoot, 'eslint', ['--version'], { preferWorkspaceBin: true, includeVersions }),
    prettier: probeBinary(canonicalRoot, 'prettier', ['--version'], { preferWorkspaceBin: true, includeVersions }),
    tsx: probeBinary(canonicalRoot, 'tsx', ['--version'], { preferWorkspaceBin: true, includeVersions }),
    oxlint: probeBinary(canonicalRoot, 'oxlint', ['--version'], { preferWorkspaceBin: true, includeVersions }),
    git: probeBinary(canonicalRoot, 'git', ['--version'], { includeVersions }),
  };

  const python = {
    python3: probeBinary(canonicalRoot, 'python3', ['--version'], { includeVersions }),
    python: probeBinary(canonicalRoot, 'python', ['--version'], { includeVersions }),
    pytest: probeBinary(canonicalRoot, 'pytest', ['--version'], { includeVersions }),
  };

  const sandbox = {
    bubblewrap: probeBinary(canonicalRoot, 'bwrap', ['--version'], { includeVersions: false }),
    unshare: probeBinary(canonicalRoot, 'unshare', ['--version'], { includeVersions: false }),
    prlimit: probeBinary(canonicalRoot, 'prlimit', ['--version'], { includeVersions: false }),
  };

  const pkg = readPackageJson(canonicalRoot);
  const testFrameworks: string[] = [];
  if (tooling.vitest.available || pkg.deps.has('vitest')) testFrameworks.push('vitest');
  if (pkg.deps.has('jest')) testFrameworks.push('jest');
  if (pkg.deps.has('mocha')) testFrameworks.push('mocha');
  if (python.pytest.available) testFrameworks.push('pytest');

  const buildTools: string[] = [];
  if (tooling.vite.available || pkg.deps.has('vite')) buildTools.push('vite');
  if (tooling.tsc.available || pkg.deps.has('typescript')) buildTools.push('tsc');
  if (tooling.eslint.available || pkg.deps.has('eslint')) buildTools.push('eslint');
  if (tooling.oxlint.available || pkg.deps.has('oxlint')) buildTools.push('oxlint');
  if (tooling.prettier.available || pkg.deps.has('prettier')) buildTools.push('prettier');

  const value: RuntimeCapabilities = {
    workspaceRoot: canonicalRoot,
    platform: process.platform,
    arch: process.arch,
    detectedAt: now,
    node: {
      available: true,
      path: process.execPath,
      version: process.version,
      source: 'current-runtime',
    },
    packageManager: {
      preferred,
      lockfile: lock.lockfile,
      managers,
    },
    python,
    tooling,
    sandbox,
    projectScripts: pkg.scripts,
    testFrameworks,
    buildTools,
  };

  cache.set(cacheKey, { value, expiresAt: now + (options.ttlMs ?? DEFAULT_CACHE_TTL_MS) });
  return value;
}

export function formatRuntimeSummary(caps: RuntimeCapabilities): string {
  const availableTools = Object.entries(caps.tooling)
    .filter(([, info]) => info.available)
    .map(([name, info]) => (info.source === 'workspace-bin' ? `${name} (local)` : name));
  const py = caps.python.python3.available
    ? `python3${caps.python.python3.version ? ` (${caps.python.python3.version})` : ''}`
    : caps.python.python.available
      ? 'python'
      : 'unavailable';
  const pm = caps.packageManager.preferred
    ? `${caps.packageManager.preferred}${caps.packageManager.lockfile ? ` (${caps.packageManager.lockfile})` : ''}`
    : 'none';
  return [
    `node ${caps.node.version ?? 'unknown'}`,
    `pm: ${pm}`,
    `python: ${py}`,
    `tools: ${availableTools.length > 0 ? availableTools.join(', ') : 'none'}`,
    `sandbox: bwrap=${caps.sandbox.bubblewrap.available ? 'yes' : 'no'}, prlimit=${caps.sandbox.prlimit.available ? 'yes' : 'no'}`,
  ].join(' | ');
}
