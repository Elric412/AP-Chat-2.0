import { parse as parseYaml } from 'yaml';
import { parseTomlSubset, tomlObject, type TomlValue } from './toml';
import {
  type CapabilityProvenance,
  type CommandClassification,
  type CommandIntent,
  type EvidenceClass,
  type PackageEcosystem,
  type Requirement,
  type RequirementAnalysis,
  type RequirementKind,
  type SkillAnalysisInput,
  type SkillSourceFile,
  type SkillWorkflow,
} from './types';

// ---------------------------------------------------------------------------
// Version constraint helpers (used by requirements, compiler, and planner)
// ---------------------------------------------------------------------------

export function parseVersionParts(version: string): number[] {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version);
  if (!match) return [];
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (pa.length === 0 || pb.length === 0) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function clauseSatisfied(version: string, clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed || trimmed === '*') return true;
  const match = /^(>=|<=|==|!=|~=|~|\^|>|<|=)?\s*(\d+(?:\.\d+)*)/.exec(trimmed);
  if (!match) return true; // unknown prose is not a hard constraint
  const op = match[1] ?? '==';
  const target = match[2];
  const cmp = compareVersions(version, target);
  const vParts = parseVersionParts(version);
  const tParts = parseVersionParts(target);
  switch (op) {
    case '>=':
      return cmp >= 0;
    case '<=':
      return cmp <= 0;
    case '>':
      return cmp > 0;
    case '<':
      return cmp < 0;
    case '!=':
      return cmp !== 0;
    case '=':
    case '==':
      return cmp === 0;
    case '~=': {
      // Compatible release: all but the last specified component must match.
      const fixed = target.split('.').length - 1;
      if (cmp < 0) return false;
      if (fixed <= 0) return vParts[0] === tParts[0];
      if (fixed === 1) return vParts[0] === tParts[0];
      return vParts[0] === tParts[0] && vParts[1] === tParts[1];
    }
    case '^':
      return cmp >= 0 && vParts[0] === tParts[0];
    case '~':
      return cmp >= 0 && vParts[0] === tParts[0] && vParts[1] === tParts[1];
    default:
      return true;
  }
}

/** Evaluate a PEP 440-ish or semver-ish constraint string against a version. */
export function versionSatisfies(version: string, spec: string | undefined): boolean {
  const cleaned = (spec ?? '').trim().replace(/^[a-zA-Z]+\s*/, '');
  if (!cleaned || cleaned === '*' || cleaned === 'latest') return true;
  // Allow "3.10+" shorthand.
  if (/^\d+(?:\.\d+)*\+$/.test(cleaned)) return compareVersions(version, cleaned.slice(0, -1)) >= 0;
  const parts = cleaned
    .split(',')
    .flatMap((part) => part.trim().split(/\s+(?=[<>=!~^])/))
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return true;
  return parts.every((clause) => clauseSatisfied(version, clause));
}

export function normalizeVersionSpec(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  const plus = /^(\d+(?:\.\d+)*)\+$/.exec(text);
  if (plus) return `>=${plus[1]}`;
  return text.replace(/\s+/g, '');
}

// ---------------------------------------------------------------------------
// Import and requirement parsing
// ---------------------------------------------------------------------------

const PYTHON_STDLIB = new Set([
  '__future__', 'abc', 'argparse', 'array', 'ast', 'asyncio', 'base64', 'bisect', 'builtins', 'calendar',
  'codecs', 'collections', 'concurrent', 'contextlib', 'copy', 'csv', 'ctypes', 'dataclasses', 'datetime',
  'decimal', 'difflib', 'dis', 'email', 'enum', 'errno', 'fcntl', 'filecmp', 'fnmatch', 'fractions',
  'ftplib', 'functools', 'gc', 'getopt', 'getpass', 'gettext', 'glob', 'gzip', 'hashlib', 'heapq', 'hmac',
  'html', 'http', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword', 'linecache',
  'locale', 'logging', 'lzma', 'math', 'mimetypes', 'multiprocessing', 'numbers', 'operator', 'os',
  'pathlib', 'pdb', 'pickle', 'pkgutil', 'platform', 'plistlib', 'pprint', 'profile', 'pstats', 'pty',
  'queue', 'random', 're', 'readline', 'resource', 'runpy', 'sched', 'secrets', 'select', 'selectors',
  'shelve', 'shlex', 'shutil', 'signal', 'site', 'smtplib', 'socket', 'sqlite3', 'ssl', 'stat', 'statistics',
  'string', 'struct', 'subprocess', 'sys', 'sysconfig', 'tarfile', 'tempfile', 'termios', 'textwrap',
  'threading', 'time', 'timeit', 'token', 'tokenize', 'trace', 'traceback', 'tracemalloc', 'tty', 'types',
  'typing', 'unicodedata', 'unittest', 'urllib', 'uuid', 'venv', 'warnings', 'wave', 'weakref', 'webbrowser',
  'xml', 'xmlrpc', 'zipapp', 'zipfile', 'zlib', 'zoneinfo',
]);

const PYTHON_IMPORT_TO_PACKAGE: Record<string, string> = {
  torch: 'torch',
  transformers: 'transformers',
  numpy: 'numpy',
  pandas: 'pandas',
  scipy: 'scipy',
  sklearn: 'scikit-learn',
  PIL: 'Pillow',
  yaml: 'PyYAML',
  cv2: 'opencv-python',
  matplotlib: 'matplotlib',
  requests: 'requests',
  tqdm: 'tqdm',
  datasets: 'datasets',
  huggingface_hub: 'huggingface-hub',
  tokenizers: 'tokenizers',
  accelerate: 'accelerate',
  safetensors: 'safetensors',
  librosa: 'librosa',
  soundfile: 'soundfile',
  gymnasium: 'gymnasium',
  gym: 'gym',
  pufferlib: 'pufferlib',
  ray: 'ray',
  einops: 'einops',
  sympy: 'sympy',
  numba: 'numba',
  pydantic: 'pydantic',
  fastapi: 'fastapi',
  uvicorn: 'uvicorn',
  pytest: 'pytest',
  bs4: 'beautifulsoup4',
  lxml: 'lxml',
  sqlalchemy: 'SQLAlchemy',
  aiohttp: 'aiohttp',
  httpx: 'httpx',
};

const DISPLAY_TO_PACKAGE: Record<string, string> = {
  pytorch: 'torch',
  torch: 'torch',
  transformers: 'transformers',
  tensorflow: 'tensorflow',
  librosa: 'librosa',
  numpy: 'numpy',
  pandas: 'pandas',
  scipy: 'scipy',
  polars: 'polars',
  pufferlib: 'pufferlib',
  gymnasium: 'gymnasium',
  jax: 'jax',
  flax: 'flax',
  diffusers: 'diffusers',
  accelerate: 'accelerate',
  sentencepiece: 'sentencepiece',
  tokenizers: 'tokenizers',
  'hugging face hub': 'huggingface-hub',
  'huggingface hub': 'huggingface-hub',
  triton: 'triton',
  ray: 'ray',
};

const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel',
  'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net', 'os', 'path',
  'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'timers',
  'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

function packageNameFromImport(moduleName: string): string | undefined {
  if (moduleName.startsWith('.')) return undefined;
  const root = moduleName.split('.')[0];
  return PYTHON_IMPORT_TO_PACKAGE[root] ?? root;
}

/** Strip line comments without touching string literals. */
function stripPythonComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

export function parsePythonImports(source: string): { module: string; line: number }[] {
  const imports: { module: string; line: number }[] = [];
  const lines = source.split(/\r?\n/);
  let inTriple: string | null = null;
  lines.forEach((raw, index) => {
    let line = raw;
    // Track triple-quoted blocks well enough to skip docstrings.
    for (const delim of ['"""', "'''"]) {
      const count = line.split(delim).length - 1;
      if (inTriple === delim) {
        const end = line.indexOf(delim);
        if (end === -1) return;
        line = line.slice(end + 3);
        inTriple = null;
      }
      if (!inTriple && count % 2 === 1) {
        const start = line.indexOf(delim);
        const end = line.indexOf(delim, start + 3);
        if (end !== -1) {
          line = line.slice(0, start) + line.slice(end + 3);
        }
      }
    }
    if (!line.trim()) return;
    const code = stripPythonComment(line);
    const importMatch = /^\s*import\s+(.+)$/.exec(code);
    if (importMatch) {
      for (const part of importMatch[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (name) imports.push({ module: name, line: index + 1 });
      }
      return;
    }
    const fromMatch = /^\s*from\s+(\.+[A-Za-z_][\w.]*|[A-Za-z_][\w.]*)\s+import\b/.exec(code);
    if (fromMatch) {
      imports.push({ module: fromMatch[1], line: index + 1 });
    }
  });
  return imports;
}

export function parseNodeImports(source: string): string[] {
  const modules = new Set<string>();
  const requirePattern = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  const importPattern = /\bfrom\s+['"]([^'"]+)['"]/g;
  for (const pattern of [requirePattern, importPattern]) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source))) {
      const name = match[1];
      if (name.startsWith('.') || name.startsWith('/') || name.startsWith('node:')) continue;
      const root = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0];
      if (!NODE_BUILTINS.has(root)) modules.add(root);
    }
  }
  return [...modules];
}

export function parseRequirementLine(raw: string): { name: string; spec?: string; extras?: string } | undefined {
  let line = raw.trim();
  if (!line || line.startsWith('#') || line.startsWith('-')) return undefined;
  line = line.split(/\s+#/)[0].trim();
  // Drop environment markers and direct URL fragments from the spec; the
  // dependency name is still useful, the marker is caller-visible in prose.
  line = line.split(';')[0].trim();
  if (!line || line.includes('://') || line.includes(' @ ')) return undefined;
  const match = /^([A-Za-z0-9_.-]+)(?:\[([^\]]+)\])?\s*(.*)$/.exec(line);
  if (!match) return undefined;
  const spec = match[3]?.trim();
  return {
    name: match[1],
    ...(spec ? { spec } : {}),
    ...(match[2] ? { extras: match[2] } : {}),
  };
}

function extractFrontmatter(markdown: string): { frontmatter?: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return { body: markdown };
  try {
    const parsed = parseYaml(match[1]);
    return {
      ...(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? { frontmatter: parsed as Record<string, unknown> }
        : {}),
      body: markdown.slice(match[0].length),
    };
  } catch {
    return { body: markdown.slice(match[0].length) };
  }
}

function provenance(
  source: CapabilityProvenance['source'],
  locator: string,
  confidence: number,
  evidence: EvidenceClass,
  note?: string,
): CapabilityProvenance {
  return { source, locator, confidence, evidence, ...(note ? { note } : {}) };
}

function requirementId(kind: RequirementKind, name: string, ecosystem: string | undefined, optional: boolean): string {
  const safe = name.toLowerCase().replace(/[^a-z0-9_.+-]+/g, '-');
  return `${kind}:${ecosystem ?? 'any'}:${safe}${optional ? ':optional' : ''}`;
}

class RequirementCollector {
  private readonly byId = new Map<string, Requirement>();

  add(input: {
    kind: RequirementKind;
    name: string;
    spec?: string;
    ecosystem?: PackageEcosystem | 'any';
    optional?: boolean;
    evidence: EvidenceClass;
    confidence: number;
    reason: string;
    provenance: CapabilityProvenance;
  }): void {
    const name = input.name.trim();
    if (!name) return;
    const optional = Boolean(input.optional) || input.evidence === 'optional';
    const id = requirementId(input.kind, name, input.ecosystem, optional);
    const existing = this.byId.get(id);
    if (!existing) {
      this.byId.set(id, {
        id,
        kind: input.kind,
        name,
        ...(input.spec ? { spec: input.spec } : {}),
        ...(input.ecosystem ? { ecosystem: input.ecosystem } : {}),
        optional,
        evidence: input.evidence,
        confidence: input.confidence,
        reason: input.reason,
        provenance: [input.provenance],
      });
      return;
    }
    // Prefer stronger evidence for the spec, merge provenance.
    const rank: Record<EvidenceClass, number> = {
      explicit: 6, parsed: 5, inferred: 4, optional: 3, unverified: 2, environment_specific: 2, illustrative: 1,
    };
    const stronger = rank[input.evidence] > rank[existing.evidence];
    this.byId.set(id, {
      ...existing,
      ...(stronger && input.spec ? { spec: input.spec } : {}),
      ...(existing.spec ? {} : input.spec ? { spec: input.spec } : {}),
      ...(stronger ? { evidence: input.evidence, confidence: Math.max(existing.confidence, input.confidence) } : {}),
      provenance: [...existing.provenance, input.provenance],
    });
  }

  values(): Requirement[] {
    return [...this.byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
}

// ---------------------------------------------------------------------------
// Dependency manifest parsers
// ---------------------------------------------------------------------------

function versionSpecFromToml(value: TomlValue | undefined): string | undefined {
  if (typeof value === 'string') return normalizeVersionSpec(value);
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const version = value.version;
    if (typeof version === 'string') return normalizeVersionSpec(version);
  }
  return undefined;
}

function parsePyproject(content: string, locator: string, collector: RequirementCollector, warnings: string[]): void {
  const parsed = parseTomlSubset(content);
  if (!parsed.ok || !parsed.value) {
    warnings.push(`${locator}: ${parsed.error ?? 'unable to parse TOML'}`);
    return;
  }
  const project = tomlObject(parsed.value.project);
  if (project) {
    if (typeof project['requires-python'] === 'string') {
      collector.add({
        kind: 'runtime',
        name: 'python',
        spec: normalizeVersionSpec(project['requires-python']),
        ecosystem: 'python',
        evidence: 'parsed',
        confidence: 0.98,
        reason: 'project.requires-python',
        provenance: provenance('dependency_manifest', `${locator}#project.requires-python`, 0.98, 'parsed'),
      });
    }
    if (Array.isArray(project.dependencies)) {
      for (const entry of project.dependencies) {
        if (typeof entry !== 'string') continue;
        const req = parseRequirementLine(entry);
        if (!req) continue;
        collector.add({
          kind: 'package',
          name: req.name,
          ...(req.spec ? { spec: normalizeVersionSpec(req.spec) } : {}),
          ecosystem: 'python',
          evidence: 'parsed',
          confidence: 0.95,
          reason: 'project.dependencies',
          provenance: provenance('dependency_manifest', `${locator}#project.dependencies`, 0.95, 'parsed'),
        });
      }
    }
    const optional = tomlObject(project['optional-dependencies']);
    if (optional) {
      for (const [group, entries] of Object.entries(optional)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (typeof entry !== 'string') continue;
          const req = parseRequirementLine(entry);
          if (!req) continue;
          collector.add({
            kind: 'package',
            name: req.name,
            ...(req.spec ? { spec: normalizeVersionSpec(req.spec) } : {}),
            ecosystem: 'python',
            optional: true,
            evidence: 'optional',
            confidence: 0.92,
            reason: `optional dependency group: ${group}`,
            provenance: provenance('dependency_manifest', `${locator}#project.optional-dependencies.${group}`, 0.92, 'optional'),
          });
        }
      }
    }
  }
  const tool = tomlObject(parsed.value.tool);
  const poetry = tool ? tomlObject(tool.poetry) : undefined;
  const poetryDeps = poetry ? tomlObject(poetry.dependencies) : undefined;
  if (poetryDeps) {
    for (const [name, value] of Object.entries(poetryDeps)) {
      if (name.toLowerCase() === 'python') {
        const spec = versionSpecFromToml(value);
        if (spec) {
          collector.add({
            kind: 'runtime',
            name: 'python',
            spec,
            ecosystem: 'python',
            evidence: 'parsed',
            confidence: 0.95,
            reason: 'tool.poetry.dependencies.python',
            provenance: provenance('dependency_manifest', `${locator}#tool.poetry.dependencies.python`, 0.95, 'parsed'),
          });
        }
        continue;
      }
      const optional = typeof value === 'object' && value !== null && !Array.isArray(value) && value.optional === true;
      const spec = versionSpecFromToml(value);
      collector.add({
        kind: 'package',
        name,
        ...(spec ? { spec } : {}),
        ecosystem: 'python',
        optional,
        evidence: optional ? 'optional' : 'parsed',
        confidence: 0.94,
        reason: optional ? 'optional poetry dependency' : 'tool.poetry.dependencies',
        provenance: provenance('dependency_manifest', `${locator}#tool.poetry.dependencies.${name}`, 0.94, optional ? 'optional' : 'parsed'),
      });
    }
  }
  const groups = tool ? tomlObject(tool.uv) : undefined;
  const devGroups = groups ? groups['dependency-groups'] : undefined;
  const depGroups = devGroups ? tomlObject(devGroups) : undefined;
  if (depGroups) {
    for (const [group, entries] of Object.entries(depGroups)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry !== 'string') continue;
        const req = parseRequirementLine(entry);
        if (!req) continue;
        collector.add({
          kind: 'package',
          name: req.name,
          ...(req.spec ? { spec: normalizeVersionSpec(req.spec) } : {}),
          ecosystem: 'python',
          optional: true,
          evidence: 'optional',
          confidence: 0.9,
          reason: `optional group: ${group}`,
          provenance: provenance('dependency_manifest', `${locator}#tool.uv.dependency-groups.${group}`, 0.9, 'optional'),
        });
      }
    }
  }
}

function parseCargoToml(content: string, locator: string, collector: RequirementCollector, warnings: string[]): void {
  const parsed = parseTomlSubset(content);
  if (!parsed.ok || !parsed.value) {
    warnings.push(`${locator}: ${parsed.error ?? 'unable to parse TOML'}`);
    return;
  }
  const pkg = tomlObject(parsed.value.package);
  if (pkg && typeof pkg['rust-version'] === 'string') {
    collector.add({
      kind: 'runtime',
      name: 'rust',
      spec: normalizeVersionSpec(pkg['rust-version']),
      ecosystem: 'cargo',
      evidence: 'parsed',
      confidence: 0.95,
      reason: 'package.rust-version',
      provenance: provenance('dependency_manifest', `${locator}#package.rust-version`, 0.95, 'parsed'),
    });
  }
  for (const [sectionName, optionalSection] of [['dependencies', false], ['dev-dependencies', true], ['build-dependencies', true]] as const) {
    const section = tomlObject(parsed.value[sectionName]);
    if (!section) continue;
    for (const [name, value] of Object.entries(section)) {
      const spec = versionSpecFromToml(value);
      collector.add({
        kind: 'package',
        name,
        ...(spec ? { spec } : {}),
        ecosystem: 'cargo',
        optional: optionalSection,
        evidence: optionalSection ? 'optional' : 'parsed',
        confidence: 0.94,
        reason: sectionName,
        provenance: provenance('dependency_manifest', `${locator}#${sectionName}.${name}`, 0.94, optionalSection ? 'optional' : 'parsed'),
      });
    }
  }
}

function parseEnvironmentYml(content: string, locator: string, collector: RequirementCollector, warnings: string[]): void {
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (error) {
    warnings.push(`${locator}: ${(error as Error).message}`);
    return;
  }
  if (typeof parsed !== 'object' || parsed === null) return;
  const deps = (parsed as Record<string, unknown>).dependencies;
  if (!Array.isArray(deps)) return;
  for (const dep of deps) {
    if (typeof dep === 'string') {
      const match = /^([A-Za-z0-9_.-]+)\s*(.*)$/.exec(dep);
      if (!match) continue;
      const name = match[1];
      const spec = match[2]?.trim();
      if (name.toLowerCase() === 'python') {
        collector.add({
          kind: 'runtime',
          name: 'python',
          ...(spec ? { spec: normalizeVersionSpec(spec) } : {}),
          ecosystem: 'python',
          evidence: 'parsed',
          confidence: 0.95,
          reason: 'conda environment.yml dependency',
          provenance: provenance('dependency_manifest', locator, 0.95, 'parsed'),
        });
      } else {
        collector.add({
          kind: 'package',
          name,
          ...(spec ? { spec: normalizeVersionSpec(spec) } : {}),
          ecosystem: 'conda',
          evidence: 'parsed',
          confidence: 0.9,
          reason: 'conda environment.yml dependency',
          provenance: provenance('dependency_manifest', locator, 0.9, 'parsed'),
        });
      }
    } else if (typeof dep === 'object' && dep !== null && Array.isArray((dep as Record<string, unknown>).pip)) {
      for (const pipEntry of (dep as { pip: unknown[] }).pip) {
        if (typeof pipEntry !== 'string') continue;
        const req = parseRequirementLine(pipEntry);
        if (!req) continue;
        collector.add({
          kind: 'package',
          name: req.name,
          ...(req.spec ? { spec: normalizeVersionSpec(req.spec) } : {}),
          ecosystem: 'python',
          evidence: 'parsed',
          confidence: 0.93,
          reason: 'pip subsection of environment.yml',
          provenance: provenance('dependency_manifest', `${locator}#pip`, 0.93, 'parsed'),
        });
      }
    }
  }
}

function parsePackageJson(content: string, locator: string, collector: RequirementCollector, warnings: string[]): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    warnings.push(`${locator}: ${(error as Error).message}`);
    return;
  }
  if (typeof parsed !== 'object' || parsed === null) return;
  const record = parsed as Record<string, unknown>;
  if (typeof record.engines === 'object' && record.engines !== null) {
    const node = (record.engines as Record<string, unknown>).node;
    if (typeof node === 'string') {
      collector.add({
        kind: 'runtime',
        name: 'node',
        spec: normalizeVersionSpec(node),
        ecosystem: 'node',
        evidence: 'parsed',
        confidence: 0.95,
        reason: 'package.json engines.node',
        provenance: provenance('dependency_manifest', `${locator}#engines.node`, 0.95, 'parsed'),
      });
    }
  }
  const sections: [string, boolean][] = [
    ['dependencies', false],
    ['peerDependencies', false],
    ['optionalDependencies', true],
    ['devDependencies', true],
  ];
  for (const [section, optional] of sections) {
    const deps = record[section];
    if (typeof deps !== 'object' || deps === null) continue;
    for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof spec !== 'string') continue;
      collector.add({
        kind: 'package',
        name,
        spec: normalizeVersionSpec(spec),
        ecosystem: 'node',
        optional,
        evidence: optional ? 'optional' : 'parsed',
        confidence: 0.95,
        reason: section,
        provenance: provenance('dependency_manifest', `${locator}#${section}.${name}`, 0.95, optional ? 'optional' : 'parsed'),
      });
    }
  }
}

function parseGoMod(content: string, locator: string, collector: RequirementCollector): void {
  const lines = content.split(/\r?\n/);
  const goMatch = lines.map((line) => /^go\s+(\d+\.\d+(?:\.\d+)?)/.exec(line.trim())).find(Boolean);
  if (goMatch) {
    collector.add({
      kind: 'runtime',
      name: 'go',
      spec: `>=${goMatch[1]}`,
      ecosystem: 'go',
      evidence: 'parsed',
      confidence: 0.95,
      reason: 'go.mod go directive',
      provenance: provenance('dependency_manifest', `${locator}#go`, 0.95, 'parsed'),
    });
  }
  let inRequireBlock = false;
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('require (')) {
      inRequireBlock = true;
      return;
    }
    if (inRequireBlock && trimmed === ')') {
      inRequireBlock = false;
      return;
    }
    const entry = inRequireBlock
      ? trimmed
      : trimmed.startsWith('require ') ? trimmed.slice('require '.length).trim() : '';
    if (!entry || entry.startsWith('//')) return;
    const parts = entry.split(/\s+/);
    if (parts.length < 2) return;
    collector.add({
      kind: 'package',
      name: parts[0],
      spec: parts[1],
      ecosystem: 'go',
      evidence: 'parsed',
      confidence: 0.93,
      reason: 'go.mod require',
      provenance: provenance('dependency_manifest', `${locator}#L${index + 1}`, 0.93, 'parsed'),
    });
  });
}

function parseRequirementsTxt(content: string, locator: string, collector: RequirementCollector, warnings: string[]): void {
  content.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    if (trimmed.startsWith('-r ') || trimmed.startsWith('--requirement')) {
      warnings.push(`${locator}: included requirement files are not followed automatically (${trimmed})`);
      return;
    }
    const optional = /#.*\boptional\b/i.test(trimmed);
    const req = parseRequirementLine(trimmed);
    if (!req) return;
    collector.add({
      kind: 'package',
      name: req.name,
      ...(req.spec ? { spec: normalizeVersionSpec(req.spec) } : {}),
      ecosystem: 'python',
      optional,
      evidence: optional ? 'optional' : 'parsed',
      confidence: 0.94,
      reason: optional ? 'optional requirements.txt entry' : 'requirements.txt',
      provenance: provenance('dependency_manifest', `${locator}#L${index + 1}`, 0.94, optional ? 'optional' : 'parsed'),
    });
  });
}

function parseLockfilePackages(content: string, path: string, collector: RequirementCollector): void {
  const lower = path.toLowerCase();
  if (lower.endsWith('uv.lock') || lower.endsWith('cargo.lock')) {
    const parsed = parseTomlSubset(content);
    if (!parsed.ok || !parsed.value) return;
    const packages = parsed.value.package;
    if (!Array.isArray(packages)) return;
    for (const entry of packages) {
      const obj = tomlObject(entry);
      if (!obj || typeof obj.name !== 'string') continue;
      const ecosystem: PackageEcosystem = lower.endsWith('cargo.lock') ? 'cargo' : 'python';
      collector.add({
        kind: 'package',
        name: obj.name,
        ...(typeof obj.version === 'string' ? { spec: `==${obj.version}` } : {}),
        ecosystem,
        evidence: 'parsed',
        confidence: 0.9,
        reason: `locked package from ${path.split('/').pop()}`,
        provenance: provenance('lockfile', path, 0.9, 'parsed'),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Command extraction and classification
// ---------------------------------------------------------------------------

interface CodeBlock {
  language: string;
  content: string;
  line: number;
  section: string;
}

function extractCodeBlocks(markdown: string): CodeBlock[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: CodeBlock[] = [];
  let section = '';
  let inFence = false;
  let fence = '';
  let language = '';
  let start = 0;
  let buffer: string[] = [];
  lines.forEach((line, index) => {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!inFence && heading) section = heading[2];
    const fenceMatch = /^```([\w+-]*)\s*$/.exec(line.trim());
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fence = line.trim().slice(0, 3);
        language = fenceMatch[1].toLowerCase();
        start = index + 2; // 1-based line of first content line
        buffer = [];
      } else {
        blocks.push({ language, content: buffer.join('\n'), line: start, section });
        inFence = false;
        buffer = [];
      }
      return;
    }
    if (inFence) buffer.push(line);
  });
  return blocks;
}

function scriptFromCommand(command: string): string | undefined {
  const match = /(?:^|\s)((?:\.\/)?(?:scripts|bin|src|tools)\/[A-Za-z0-9_./-]+\.(?:py|js|mjs|cjs|ts|sh))(?:\s|$)/.exec(command);
  if (!match) return undefined;
  return match[1].replace(/^\.\//, '');
}

export function classifyCommandText(command: string, language: string, locator: string, section = ''): CommandClassification {
  return classifyCommand(command, language, locator, section);
}

function classifyCommand(command: string, language: string, locator: string, section: string): CommandClassification {
  const normalized = command.trim();
  const first = normalized.split(/\s+/)[0] ?? '';
  const isShell = ['bash', 'sh', 'shell', 'zsh', 'console', 'text', ''].includes(language);
  const script = scriptFromCommand(normalized);
  const lower = normalized.toLowerCase();

  const destructive =
    /(^|\s)(rm\s+-rf|rm\s+-fr|dd\s+if=|mkfs|shutdown|reboot|diskutil\s+erase)/.test(lower) ||
    /curl[^|]*\|\s*(ba)?sh/.test(lower) ||
    /wget[^|]*\|\s*(ba)?sh/.test(lower);
  const installs =
    /\b(pip3?|uv\s+pip|uv\s+add|conda|mamba|pixi|npm|pnpm|yarn|bun|cargo|apt-get|apt|apk|brew|pacman)\b[^|;&]*\b(install|add|sync)\b/.test(lower) ||
    /\bsetup\.py\s+install\b/.test(lower);
  const networkFetch =
    /^(curl|wget|git\s+clone|hf\s+download|huggingface-cli\s+download|ollama\s+pull)\b/.test(lower) ||
    /\b(curl|wget)\s+https?:\/\//.test(lower);
  const credential =
    /^(export\s+)?[A-Z][A-Z0-9_]*(?:_TOKEN|_KEY|_SECRET|_PASSWORD)=/.test(normalized) ||
    /\b(hf\s+auth\s+login|huggingface-cli\s+login|wandb\s+login|gh\s+auth\s+login)\b/.test(lower);

  let intent: CommandIntent = 'unknown';
  let risk: CommandClassification['risk'] = 'low';
  let reason = 'command classified by static patterns';

  if (destructive) {
    intent = 'destructive';
    risk = 'high';
    reason = 'destructive or pipe-to-shell command';
  } else if (credential) {
    intent = 'credential';
    risk = 'medium';
    reason = 'sets or requests a credential';
  } else if (installs) {
    intent = 'install';
    risk = 'medium';
    reason = 'installs packages and contacts a package source';
  } else if (networkFetch) {
    intent = 'network_fetch';
    risk = 'medium';
    reason = 'fetches remote content';
  } else if (/\b(torchrun|accelerate\s+launch|deepspeed)\b/.test(lower) || /\bpuffer\s+train\b/.test(lower) || (script && /(^|\/)train(?!_template)[^/]*\.(py|sh)$/.test(script))) {
    intent = 'train';
    risk = 'medium';
    reason = 'launches training or a training template';
  } else if (script && /(env_template|--help|inspect)/.test(lower)) {
    intent = 'inspect';
    reason = 'inspects environment or prints help';
  } else if (script && /(validate|benchmark_vectorization|repro_plan|train_template)/.test(script)) {
    intent = 'validate';
    reason = 'runs a bundled validation or benchmark script';
  } else if (script) {
    intent = 'execute';
    reason = 'runs a bundled skill script';
  } else if (/^(python3?|node|bun|ruby|Rscript|go|cargo|gcc|g\+\+|clang|cmake|make|git|ls|cat|pwd|which|echo|npm|npx|uv|pytest)\b/.test(lower)) {
    intent = /(test|verify|check|validate)/.test(lower) ? 'validate' : 'inspect';
    reason = 'local command';
  }

  const requires: string[] = [];
  const runtimeMap: Record<string, string> = {
    python: 'runtime:python', python3: 'runtime:python', pip: 'package_manager:pip', pip3: 'package_manager:pip',
    uv: 'package_manager:uv', conda: 'package_manager:conda', mamba: 'package_manager:mamba', pixi: 'package_manager:pixi',
    node: 'runtime:node', npm: 'package_manager:npm', pnpm: 'package_manager:pnpm', yarn: 'package_manager:yarn',
    bun: 'runtime:bun', cargo: 'runtime:rust', go: 'runtime:go', ruby: 'runtime:ruby', Rscript: 'runtime:r',
    gcc: 'toolchain:gcc', 'g++': 'toolchain:g++', clang: 'toolchain:clang', cmake: 'toolchain:cmake',
    make: 'toolchain:make', nvcc: 'toolchain:nvcc', git: 'tool:git',
  };
  if (first in runtimeMap) requires.push(runtimeMap[first]);
  if (/\b(pip3?|uv pip|uv add|conda|pipenv|poetry)\b/.test(lower)) requires.push('package_manager:pip');
  if (script) requires.push(`script:${script}`);
  if (/\bnvidia-smi\b/.test(lower)) requires.push('hardware:gpu');
  if (/\b(hf|huggingface-cli)\b/.test(lower)) requires.push('service:huggingface');
  const credentialMatch = /\b([A-Z][A-Z0-9_]*(?:_TOKEN|_KEY|_SECRET|_PASSWORD))\b/.exec(normalized);
  if (credentialMatch) requires.push(`credential:${credentialMatch[1]}`);

  return {
    command: normalized,
    intent,
    risk,
    network: installs || networkFetch || intent === 'credential',
    installs,
    destructive,
    requires: [...new Set(requires)],
    ...(script ? { script } : {}),
    language: language || 'text',
    illustrative: isShell,
    provenance: {
      source: 'skill_markdown',
      locator,
      confidence: 0.7,
      evidence: 'illustrative',
      ...(section ? { note: `section: ${section}` } : {}),
    },
    reason,
  };
}

export function extractMarkdownCommands(markdown: string, filePath: string): { commands: CommandClassification[]; blocks: CodeBlock[] } {
  const blocks = extractCodeBlocks(markdown);
  const commands: CommandClassification[] = [];
  for (const block of blocks) {
    const shellLike = ['bash', 'sh', 'shell', 'zsh', 'console', 'text', ''].includes(block.language);
    if (!shellLike) continue;
    const rawLines = block.content.split(/\r?\n/);
    let pending = '';
    let pendingStart = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i].trim();
      if (!raw || raw.startsWith('#')) continue;
      if (!pending) pendingStart = i;
      pending = pending ? `${pending} ${raw.replace(/\\$/, '').trim()}` : raw;
      if (raw.endsWith('\\')) continue;
      // Multiple commands on one line separated by && or ; are classified as
      // one chain: the risk is the maximum of its parts.
      const full = pending;
      pending = '';
      if (full.length > 500) continue;
      const parts = full.split(/\s*(?:&&|;)\s*/).filter(Boolean);
      const classifications = parts.map((part) =>
        classifyCommand(part, block.language, `${filePath}#L${block.line + pendingStart + i}`, block.section),
      );
      const riskRank = { low: 0, medium: 1, high: 2 } as const;
      const worst = classifications.reduce((a, b) => (riskRank[b.risk] > riskRank[a.risk] ? b : a));
      commands.push({
        ...worst,
        command: full,
        intent: worst.intent,
        network: classifications.some((c) => c.network),
        installs: classifications.some((c) => c.installs),
        destructive: classifications.some((c) => c.destructive),
        requires: [...new Set(classifications.flatMap((c) => c.requires))],
        ...(worst.script ? { script: worst.script } : {}),
        illustrative: true,
        provenance: {
          ...worst.provenance,
          locator: `${filePath}#L${block.line + pendingStart + i}`,
        },
      });
    }
  }
  return { commands, blocks };
}

// ---------------------------------------------------------------------------
// Requirement extraction
// ---------------------------------------------------------------------------

interface ExtractedFrontmatter {
  frontmatter: Record<string, unknown>;
  body: string;
}

function asStringList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value as Record<string, unknown>).map(([key, val]) =>
      typeof val === 'string' ? `${key}${val.trim().startsWith('>') || val.trim().startsWith('<') || val.trim().startsWith('=') || val.trim().startsWith('^') ? '' : '=='}${val}` : key,
    );
  }
  return [];
}

function parseProseRequirements(
  markdown: string,
  filePath: string,
  collector: RequirementCollector,
  options: { allowGlobal: boolean },
): void {
  // Strip fenced code blocks: commands there are illustrative and must not be
  // promoted into hard requirements.
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  const lines = withoutFences.split(/\r?\n/);
  let section = '';
  lines.forEach((line, index) => {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      section = heading[2];
      return;
    }
    if (!line.trim()) return;
    if (/^-\s+link:/.test(line)) return; // asset-link lists are not prose requirements
    const segments = line.split(/;\s*/);
    for (const rawSegment of segments) {
      const segment = rawSegment.trim();
      if (!segment) continue;
      const optional = /\b(optional|gated|separate|if (?:you )?need|may need)\b/i.test(segment);
      const evidence: EvidenceClass = optional ? 'optional' : 'inferred';
      const locator = `${filePath}#L${index + 1}`;
      const prov = provenance('skill_markdown', locator, 0.68, evidence, section ? `section: ${section}` : undefined);

      // Runtime versions.
      for (const match of segment.matchAll(/\bPython\s+(\d+\.\d+(?:\.\d+)?)\s*\+/gi)) {
        collector.add({
          kind: 'runtime', name: 'python', spec: `>=${match[1]}`, ecosystem: 'python', optional, evidence,
          confidence: 0.72, reason: 'Python version stated in skill documentation', provenance: prov,
        });
      }
      // Named package versions.
      const packagePattern = /\b(PyTorch|torch|transformers|TensorFlow|tensorflow|librosa|NumPy|numpy|pandas|SciPy|scipy|Polars|polars|PufferLib|pufferlib|Gymnasium|gymnasium|JAX|jax|Diffusers|diffusers|Accelerate|accelerate|SentencePiece|sentencepiece|Tokenizers|tokenizers|Hugging Face Hub|huggingface_hub|triton|Ray|ray)\s*(?:>=|==|~=|\^|~)?\s*(\d+(?:\.\d+)+)(\+?)/gi;
      for (const match of segment.matchAll(packagePattern)) {
        const display = match[1].toLowerCase();
        const name = DISPLAY_TO_PACKAGE[display] ?? display;
        const spec = `${match[3] ? '>=' : '>='}${match[2]}`;
        collector.add({
          kind: 'package', name, spec, ecosystem: 'python', optional, evidence,
          confidence: 0.7, reason: 'package version stated in skill documentation', provenance: prov,
        });
      }
      // Hardware.
      if (/\b(GPU|CUDA|NVIDIA)\b/.test(segment) && /\b(require|requires|needed|needs|training|available|accelerat)/i.test(segment)) {
        collector.add({
          kind: 'hardware', name: 'gpu', optional, evidence,
          confidence: 0.62, reason: 'GPU/CUDA mentioned in skill documentation', provenance: prov,
        });
      }
      // Credentials.
      for (const match of segment.matchAll(/\b([A-Z][A-Z0-9_]*(?:_TOKEN|_KEY|_SECRET|_PASSWORD))\b/g)) {
        const optionalCredential = optional || /\b(gated|if you|when using)\b/i.test(segment);
        collector.add({
          kind: 'credential', name: match[1], optional: optionalCredential, evidence: 'environment_specific',
          confidence: 0.65, reason: 'credential referenced in skill documentation', provenance: prov,
        });
      }
      // External service / network hints.
      if (options.allowGlobal && /\b(Hugging Face Hub|Hugging Face|model hub|download(?:s|ing)? (?:a |the )?(?:model|dataset|weights))\b/i.test(segment)) {
        collector.add({
          kind: 'network', name: 'huggingface', spec: 'outbound', optional: true, evidence: 'environment_specific',
          confidence: 0.55, reason: 'documentation mentions remote model/dataset access', provenance: prov,
        });
      }
    }
  });
}

export function extractRequirements(input: SkillAnalysisInput): RequirementAnalysis {
  const collector = new RequirementCollector();
  const commands: CommandClassification[] = [];
  const warnings: string[] = [];
  const filesInspected: string[] = [];
  const markdownFile = input.files.find((file) => file.path.endsWith('SKILL.md')) ?? input.files.find((file) => file.kind === 'skill_markdown');
  const scriptModules = new Set(
    input.files
      .filter((file) => /\.(py|js|mjs|cjs|ts)$/.test(file.path))
      .map((file) => file.path.split('/').pop()!.replace(/\.(py|js|mjs|cjs|ts)$/, '')),
  );

  // Manifest requirements are scoped per workflow and are attached by
  // buildWorkflows(); this pipeline extracts skill-level evidence only.

  // 2. SKILL.md frontmatter + prose + commands + illustrative imports.
  if (markdownFile) {
    filesInspected.push(markdownFile.path);
    let frontmatter: Record<string, unknown>;
    let body: string;
    if (input.frontmatter) {
      frontmatter = { ...input.frontmatter };
      body = markdownFile.content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
    } else {
      const parsed = extractFrontmatter(markdownFile.content) as ExtractedFrontmatter;
      frontmatter = parsed.frontmatter ?? {};
      body = parsed.body;
    }

    // Frontmatter compatibility fields.
    for (const field of ['compatibility', 'requires', 'requirements', 'dependencies'] as const) {
      const value = frontmatter[field];
      if (value === undefined) continue;
      const entries = asStringList(value);
      for (const entry of entries) {
        for (const segment of entry.split(/[;\n]/)) {
          const text = segment.trim();
          if (!text) continue;
          const optional = /\boptional\b/i.test(text);
          const evidence: EvidenceClass = optional ? 'optional' : 'explicit';
          const prov = provenance('frontmatter', `SKILL.md#frontmatter.${field}`, 0.85, evidence);
          for (const match of text.matchAll(/\bPython\s+(\d+\.\d+(?:\.\d+)?)\s*\+/gi)) {
            collector.add({
              kind: 'runtime', name: 'python', spec: `>=${match[1]}`, ecosystem: 'python', optional, evidence,
              confidence: 0.85, reason: `frontmatter ${field}`, provenance: prov,
            });
          }
          for (const match of text.matchAll(/\b(PyTorch|torch|transformers|librosa|numpy|pandas|scipy|pufferlib|gymnasium|ray)\s*(>=|==|~=)?\s*(\d+(?:\.\d+)+)(\+?)/gi)) {
            const name = DISPLAY_TO_PACKAGE[match[1].toLowerCase()] ?? match[1].toLowerCase();
            const spec = match[4] || match[2] === '>=' || !match[2] ? `>=${match[3]}` : `${match[2]}${match[3]}`;
            collector.add({
              kind: 'package', name, spec, ecosystem: 'python', optional, evidence,
              confidence: 0.85, reason: `frontmatter ${field}`, provenance: prov,
            });
          }
          if (/\b(GPU|CUDA)\b/i.test(text)) {
            collector.add({
              kind: 'hardware', name: 'gpu', optional, evidence, confidence: 0.8,
              reason: `frontmatter ${field}`, provenance: prov,
            });
          }
          for (const match of text.matchAll(/\b([A-Z][A-Z0-9_]*(?:_TOKEN|_KEY|_SECRET|_PASSWORD))\b/g)) {
            collector.add({
              kind: 'credential', name: match[1], optional, evidence, confidence: 0.8,
              reason: `frontmatter ${field}`, provenance: prov,
            });
          }
          const simple = /^([a-zA-Z][a-zA-Z0-9_-]*)$/.exec(text);
          if (simple && !/^(python|gpu|cuda|node|bun)$/i.test(simple[1])) {
            // Free-form dependency name in frontmatter: infer runtime from
            // known names, otherwise record an unverified package.
            const knownRuntime = ['python3', 'node', 'bun', 'go', 'rust', 'ruby', 'r', 'java'].includes(simple[1].toLowerCase());
            collector.add({
              kind: knownRuntime ? 'runtime' : 'package',
              name: knownRuntime ? (simple[1].toLowerCase() === 'python3' ? 'python' : simple[1].toLowerCase()) : simple[1],
              ecosystem: 'python',
              optional, evidence, confidence: 0.7,
              reason: `frontmatter ${field}`, provenance: prov,
            });
          }
        }
      }
    }

    const { commands: markdownCommands, blocks } = extractMarkdownCommands(body, markdownFile.path);
    commands.push(...markdownCommands);

    // Illustrative Python blocks: imports are recorded as inferred requirements
    // only when clearly outside a shell example, with low confidence.
    for (const block of blocks) {
      if (block.language !== 'python' && block.language !== 'py') continue;
      const imports = parsePythonImports(block.content);
      for (const entry of imports) {
        const root = entry.module.split('.')[0];
        if (PYTHON_STDLIB.has(root) || scriptModules.has(root)) continue;
        const pkg = packageNameFromImport(entry.module);
        if (!pkg) continue;
        const locator = `${markdownFile.path}#L${block.line + entry.line - 1}`;
        collector.add({
          kind: 'package', name: pkg, ecosystem: 'python', optional: true, evidence: 'illustrative',
          confidence: 0.45, reason: 'import in illustrative documentation block',
          provenance: provenance('skill_markdown', locator, 0.45, 'illustrative', block.section ? `section: ${block.section}` : undefined),
        });
      }
    }

    parseProseRequirements(body, markdownFile.path, collector, { allowGlobal: false });
  }

  // 3. Dependency manifests and lockfiles (real parsers).
  for (const file of input.files) {
    const base = file.path.split('/').pop() ?? file.path;
    try {
      if (base === 'pyproject.toml') {
        filesInspected.push(file.path);
        parsePyproject(file.content, file.path, collector, warnings);
      } else if (base === 'Cargo.toml') {
        filesInspected.push(file.path);
        parseCargoToml(file.content, file.path, collector, warnings);
      } else if (base === 'requirements.txt' || /(^|[-_.])requirements[-_.]?.*\.txt$/.test(base)) {
        filesInspected.push(file.path);
        parseRequirementsTxt(file.content, file.path, collector, warnings);
      } else if (base === 'environment.yml' || base === 'environment.yaml' || base === 'conda.yml') {
        filesInspected.push(file.path);
        parseEnvironmentYml(file.content, file.path, collector, warnings);
      } else if (base === 'package.json') {
        filesInspected.push(file.path);
        parsePackageJson(file.content, file.path, collector, warnings);
      } else if (base === 'go.mod') {
        filesInspected.push(file.path);
        parseGoMod(file.content, file.path, collector);
      } else if (base === 'uv.lock' || base === 'Cargo.lock') {
        filesInspected.push(file.path);
        parseLockfilePackages(file.content, file.path, collector);
      }
    } catch (error) {
      warnings.push(`${file.path}: ${(error as Error).message}`);
    }
  }

  // 4. Script imports (inferred, non-stdlib, non-local).
  for (const file of input.files) {
    if (!/\.(py|js|mjs|cjs|ts)$/.test(file.path)) continue;
    filesInspected.push(file.path);
    if (file.path.endsWith('.py')) {
      for (const entry of parsePythonImports(file.content)) {
        const root = entry.module.split('.')[0];
        if (PYTHON_STDLIB.has(root) || scriptModules.has(root)) continue;
        // Only infer from a script's own imports if the package is in the
        // known map; unknown imports can be local packages and are flagged as
        // unverified packages with lower confidence.
        const pkg = packageNameFromImport(entry.module);
        if (!pkg) continue;
        const known = root in PYTHON_IMPORT_TO_PACKAGE;
        const thirdParty = !scriptModules.has(root);
        if (!thirdParty) continue;
        collector.add({
          kind: 'package', name: pkg, ecosystem: 'python', optional: false,
          evidence: 'inferred', confidence: known ? 0.66 : 0.4,
          reason: `import ${entry.module} in ${file.path}`,
          provenance: provenance('script_analysis', `${file.path}#L${entry.line}`, known ? 0.66 : 0.4, 'inferred'),
        });
      }
    } else {
      for (const pkg of parseNodeImports(file.content)) {
        collector.add({
          kind: 'package', name: pkg, ecosystem: 'node', optional: false,
          evidence: 'inferred', confidence: 0.6,
          reason: `module import in ${file.path}`,
          provenance: provenance('script_analysis', file.path, 0.6, 'inferred'),
        });
      }
    }
  }

  // 5. Skills without manifests: record a service/node requirement from
  // inferred runtime commands, but keep illustrative commands separate.
  if (!input.manifest) {
    for (const command of commands) {
      if (command.language === 'python' || command.language === 'py') {
        for (const entry of parsePythonImports(command.command)) {
          const root = entry.module.split('.')[0];
          if (PYTHON_STDLIB.has(root)) continue;
          const pkg = packageNameFromImport(entry.module);
          if (pkg) {
            collector.add({
              kind: 'package', name: pkg, ecosystem: 'python', optional: true, evidence: 'illustrative',
              confidence: 0.35, reason: 'import in illustrative command',
              provenance: provenance('skill_markdown', command.provenance.locator, 0.35, 'illustrative'),
            });
          }
        }
      }
    }
  }

  return {
    skillId: input.skillId,
    requirements: collector.values(),
    commands,
    warnings: [...new Set(warnings)],
    filesInspected: [...new Set(filesInspected)],
  };
}

/**
 * Attach workflow-scoped requirements extracted from the manifest plus
 * selected workspace files. Used by buildWorkflows().
 */
export function requirementsForWorkflow(
  workflow: SkillWorkflow,
  analysis: RequirementAnalysis,
  manifest?: SkillAnalysisInput['manifest'],
): SkillWorkflow {
  if (!manifest) return workflow;
  const declared = manifest.workflows.find((entry) => entry.id === workflow.id);
  if (!declared) return workflow;
  return { ...workflow, requirements: mergeWorkflowRequirements(workflow.requirements, analysis.requirements, declared.intent) };
}

function mergeWorkflowRequirements(
  base: readonly Requirement[],
  global: readonly Requirement[],
  intent: SkillWorkflow['intent'],
): Requirement[] {
  if (intent === 'inspect' || intent === 'validate') return [...base];
  const byId = new Map(base.map((req) => [req.id, req]));
  for (const req of global) {
    if (req.kind === 'runtime' || req.kind === 'package' || req.kind === 'hardware' || req.kind === 'credential' || req.kind === 'network') {
      if (!byId.has(req.id)) {
        // Manifest profiles are authoritative about what a workflow needs;
        // only supplement with parsed manifest-dependency requirements.
        if (req.provenance.some((p) => p.source === 'dependency_manifest' || p.source === 'lockfile')) {
          byId.set(req.id, req);
        }
      } else {
        const existing = byId.get(req.id)!;
        if (!existing.spec && req.spec) byId.set(req.id, { ...existing, spec: req.spec });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function workflowScripts(files: readonly SkillSourceFile[]): string[] {
  return files
    .filter((file) => /^(scripts|bin|tools)\//.test(file.path) && /\.(py|js|mjs|cjs|ts|sh)$/.test(file.path))
    .map((file) => file.path)
    .sort();
}
