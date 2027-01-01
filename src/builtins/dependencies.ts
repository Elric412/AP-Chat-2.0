/**
 * Skill dependency & environment manifest analysis.
 *
 * Pure, browser-safe parser that inspects declared dependency files inside a
 * skill directory (`requirements.txt`, `pyproject.toml`, `uv.lock`, `Pipfile`,
 * `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `environment.yml`).
 *
 * Never installs packages, never spawns processes, and never grants network or
 * filesystem permissions.
 */

export type SkillDependencyEcosystem = 'python' | 'node' | 'conda' | 'rust' | 'go' | 'unknown';

export interface SkillDependencyManifest {
  /** Relative path within the skill directory. */
  path: string;
  ecosystem: SkillDependencyEcosystem;
  kind: 'manifest' | 'lockfile';
  dependencies: string[];
  devDependencies?: string[];
  runtimeConstraints?: Record<string, string>;
  notes?: string[];
}

export interface SkillDependencyReport {
  manifests: SkillDependencyManifest[];
  pythonPackages: string[];
  nodePackages: string[];
  condaPackages: string[];
  requiresPython?: string;
  requiresNode?: string;
  hasLockfile: boolean;
}

const PYTHON_STDLIB_COMMON = new Set([
  '__future__', 'abc', 'argparse', 'array', 'ast', 'asyncio', 'base64', 'bisect',
  'calendar', 'cmath', 'collections', 'colorsys', 'concurrent', 'configparser',
  'contextlib', 'copy', 'csv', 'ctypes', 'dataclasses', 'datetime', 'decimal',
  'difflib', 'email', 'enum', 'errno', 'fnmatch', 'fractions', 'functools', 'gc',
  'getopt', 'glob', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'importlib',
  'inspect', 'io', 'itertools', 'json', 'keyword', 'linecache', 'locale', 'logging',
  'lzma', 'math', 'mimetypes', 'multiprocessing', 'numbers', 'operator', 'os',
  'pathlib', 'pickle', 'platform', 'pprint', 'queue', 'random', 're', 'secrets',
  'select', 'shlex', 'shutil', 'signal', 'socket', 'sqlite3', 'ssl', 'stat',
  'statistics', 'string', 'struct', 'subprocess', 'sys', 'tarfile', 'tempfile',
  'textwrap', 'threading', 'time', 'timeit', 'traceback', 'types', 'typing',
  'unicodedata', 'unittest', 'urllib', 'uuid', 'warnings', 'weakref', 'xml', 'zipfile',
  'zlib', 'zoneinfo', 'tomllib',
]);

function normalizePkgName(spec: string): string {
  return spec.split(/[<>=!~;[\s]/)[0].trim();
}

function parseRequirementsTxt(path: string, content: string): SkillDependencyManifest {
  const deps: string[] = [];
  const notes: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('-')) {
      if (line.startsWith('-r ') || line.startsWith('--requirement ')) {
        notes.push(`References nested requirements file: ${line}`);
      }
      continue;
    }
    deps.push(line);
  }
  return {
    path,
    ecosystem: 'python',
    kind: 'manifest',
    dependencies: deps,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

function parsePyprojectToml(path: string, content: string): SkillDependencyManifest {
  const deps: string[] = [];
  const devDeps: string[] = [];
  const runtimeConstraints: Record<string, string> = {};

  const pyReq = content.match(/requires-python\s*=\s*["']([^"']+)["']/i);
  if (pyReq) runtimeConstraints.python = pyReq[1];

  const extractTomlArray = (pattern: RegExp): string[] => {
    const match = content.match(pattern);
    if (!match) return [];
    const items: string[] = [];
    const strRe = /["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = strRe.exec(match[1])) !== null) {
      if (m[1].trim()) items.push(m[1].trim());
    }
    return items;
  };

  deps.push(...extractTomlArray(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m));
  devDeps.push(...extractTomlArray(/^\s*dev\s*=\s*\[([\s\S]*?)\]/m));

  return {
    path,
    ecosystem: 'python',
    kind: 'manifest',
    dependencies: [...new Set(deps)],
    ...(devDeps.length > 0 ? { devDependencies: [...new Set(devDeps)] } : {}),
    ...(Object.keys(runtimeConstraints).length > 0 ? { runtimeConstraints } : {}),
  };
}

function parsePackageJson(path: string, content: string): SkillDependencyManifest {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const depsObj = (parsed.dependencies && typeof parsed.dependencies === 'object' ? parsed.dependencies : {}) as Record<string, unknown>;
    const devObj = (parsed.devDependencies && typeof parsed.devDependencies === 'object' ? parsed.devDependencies : {}) as Record<string, unknown>;
    const engines = (parsed.engines && typeof parsed.engines === 'object' ? parsed.engines : {}) as Record<string, unknown>;
    const deps = Object.entries(depsObj).map(([k, v]) => `${k}@${String(v)}`);
    const devDeps = Object.entries(devObj).map(([k, v]) => `${k}@${String(v)}`);
    const runtimeConstraints: Record<string, string> = {};
    if (typeof engines.node === 'string') runtimeConstraints.node = engines.node;
    return {
      path,
      ecosystem: 'node',
      kind: 'manifest',
      dependencies: deps,
      ...(devDeps.length > 0 ? { devDependencies: devDeps } : {}),
      ...(Object.keys(runtimeConstraints).length > 0 ? { runtimeConstraints } : {}),
    };
  } catch {
    return {
      path,
      ecosystem: 'node',
      kind: 'manifest',
      dependencies: [],
      notes: ['Could not parse package.json as valid JSON.'],
    };
  }
}

function parseEnvironmentYml(path: string, content: string): SkillDependencyManifest {
  const deps: string[] = [];
  const runtimeConstraints: Record<string, string> = {};
  let inDeps = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^dependencies\s*:/i.test(trimmed)) {
      inDeps = true;
      continue;
    }
    if (inDeps && /^[a-z_][a-z0-9_-]*\s*:/i.test(rawLine) && !rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      inDeps = false;
      continue;
    }
    if (inDeps && trimmed.startsWith('-')) {
      const item = trimmed.replace(/^-\s*/, '').trim();
      if (!item || item === 'pip:') continue;
      deps.push(item);
      const pyMatch = item.match(/^python\s*([=<>!~].+)$/i);
      if (pyMatch) runtimeConstraints.python = pyMatch[1].trim();
    }
  }
  return {
    path,
    ecosystem: 'conda',
    kind: 'manifest',
    dependencies: deps,
    ...(Object.keys(runtimeConstraints).length > 0 ? { runtimeConstraints } : {}),
  };
}

function parsePipfile(path: string, content: string): SkillDependencyManifest {
  const deps: string[] = [];
  let inPackages = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      inPackages = trimmed === '[packages]';
      continue;
    }
    if (inPackages) {
      const eq = trimmed.indexOf('=');
      if (eq > 0) deps.push(trimmed.slice(0, eq).trim());
    }
  }
  return {
    path,
    ecosystem: 'python',
    kind: 'manifest',
    dependencies: deps,
  };
}

export function analyzeSkillDependencyFiles(
  files: ReadonlyArray<{ path: string; content: string }>,
): SkillDependencyReport {
  const manifests: SkillDependencyManifest[] = [];
  const pythonPackages = new Set<string>();
  const nodePackages = new Set<string>();
  const condaPackages = new Set<string>();
  let requiresPython: string | undefined;
  let requiresNode: string | undefined;
  let hasLockfile = false;

  for (const file of files) {
    const base = (file.path.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase();
    let manifest: SkillDependencyManifest | undefined;

    if (/^requirements(?:-[a-z0-9._-]+)?\.txt$/.test(base)) {
      manifest = parseRequirementsTxt(file.path, file.content);
      for (const dep of manifest.dependencies) pythonPackages.add(normalizePkgName(dep));
    } else if (base === 'pyproject.toml') {
      manifest = parsePyprojectToml(file.path, file.content);
      for (const dep of manifest.dependencies) pythonPackages.add(normalizePkgName(dep));
      if (manifest.runtimeConstraints?.python) requiresPython = manifest.runtimeConstraints.python;
    } else if (base === 'pipfile') {
      manifest = parsePipfile(file.path, file.content);
      for (const dep of manifest.dependencies) pythonPackages.add(normalizePkgName(dep));
    } else if (base === 'uv.lock' || base === 'pipfile.lock') {
      hasLockfile = true;
      manifest = { path: file.path, ecosystem: 'python', kind: 'lockfile', dependencies: [] };
    } else if (base === 'package.json') {
      manifest = parsePackageJson(file.path, file.content);
      for (const dep of manifest.dependencies) nodePackages.add(dep.split('@')[0] || dep);
      if (manifest.runtimeConstraints?.node) requiresNode = manifest.runtimeConstraints.node;
    } else if (base === 'package-lock.json' || base === 'pnpm-lock.yaml' || base === 'yarn.lock') {
      hasLockfile = true;
      manifest = { path: file.path, ecosystem: 'node', kind: 'lockfile', dependencies: [] };
    } else if (base === 'environment.yml' || base === 'environment.yaml' || base === 'conda.yml' || base === 'conda.yaml') {
      manifest = parseEnvironmentYml(file.path, file.content);
      for (const dep of manifest.dependencies) condaPackages.add(normalizePkgName(dep));
      if (manifest.runtimeConstraints?.python && !requiresPython) {
        requiresPython = manifest.runtimeConstraints.python;
      }
    } else if (base === 'cargo.toml') {
      manifest = { path: file.path, ecosystem: 'rust', kind: 'manifest', dependencies: [], notes: ['Rust execution is not supported in the AP-Chat sandbox.'] };
    } else if (base === 'go.mod') {
      manifest = { path: file.path, ecosystem: 'go', kind: 'manifest', dependencies: [], notes: ['Go execution is not supported in the AP-Chat sandbox.'] };
    }

    if (manifest) manifests.push(manifest);
  }

  return {
    manifests,
    pythonPackages: [...pythonPackages].filter(Boolean).sort(),
    nodePackages: [...nodePackages].filter(Boolean).sort(),
    condaPackages: [...condaPackages].filter(Boolean).sort(),
    ...(requiresPython ? { requiresPython } : {}),
    ...(requiresNode ? { requiresNode } : {}),
    hasLockfile,
  };
}

/**
 * Extract likely third-party Python top-level module imports from source code
 * for static compatibility diagnostics. Excludes stdlib and relative imports.
 */
export function detectPythonThirdPartyImports(source: string): string[] {
  const imports = new Set<string>();
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const fromMatch = line.match(/^from\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z0-9_.]+)?\s+import\s+/);
    if (fromMatch) {
      const mod = fromMatch[1];
      if (!PYTHON_STDLIB_COMMON.has(mod)) imports.add(mod);
      continue;
    }
    const importMatch = line.match(/^import\s+([A-Za-z_][A-Za-z0-9_.,\s]*)/);
    if (importMatch) {
      for (const chunk of importMatch[1].split(',')) {
        const mod = chunk.trim().split(/\s+as\s+/)[0].split('.')[0].trim();
        if (mod && !PYTHON_STDLIB_COMMON.has(mod)) imports.add(mod);
      }
    }
  }
  return [...imports].sort();
}
