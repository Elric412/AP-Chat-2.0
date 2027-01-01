/**
 * Deterministic project and task requirement detection.
 *
 * This module is pure: callers pass a snapshot of root-relative files. The
 * manager collects those files from the workspace runtime, so detection works
 * the same for local and remote backends and is easy to unit test.
 */

import type {
  DependencyState,
  DetectedProject,
  PackageManagerRequirement,
  ProvisioningEcosystem,
  RuntimeRequirement,
} from './types';
import type { WorkspacePackageManager } from '../../../workspace/types';

export type ProjectFileSnapshot = Readonly<Record<string, string | null>>;

const JS_LOCKFILES: readonly { readonly file: string; readonly manager: WorkspacePackageManager }[] = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'bun.lock', manager: 'bun' },
  { file: 'bun.lockb', manager: 'bun' },
  { file: 'package-lock.json', manager: 'npm' },
  { file: 'npm-shrinkwrap.json', manager: 'npm' },
];

const FRAMEWORK_BY_PACKAGE: Readonly<Record<string, string>> = {
  react: 'react',
  'react-dom': 'react',
  next: 'next',
  vite: 'vite',
  vue: 'vue',
  svelte: 'svelte',
  '@angular/core': 'angular',
  express: 'express',
  fastify: 'fastify',
  nestjs: 'nestjs',
  '@nestjs/core': 'nestjs',
  tailwindcss: 'tailwindcss',
  typescript: 'typescript',
  vitest: 'vitest',
  jest: 'jest',
  playwright: 'playwright',
  '@playwright/test': 'playwright',
  prisma: 'prisma',
  drizzle: 'drizzle',
  eslint: 'eslint',
  prettier: 'prettier',
};

const SYSTEM_DEPENDENCY_HINTS: Readonly<Record<string, string>> = {
  'node-gyp': 'python3 and a C/C++ build toolchain for node-gyp native builds',
  'better-sqlite3': 'python3 and a C/C++ build toolchain for better-sqlite3',
  sharp: 'native libvips or prebuilt sharp binaries',
  canvas: 'native cairo/pango libraries for canvas',
  playwright: 'Playwright browser binaries (installed separately from npm packages)',
  '@playwright/test': 'Playwright browser binaries (installed separately from npm packages)',
  'node-pty': 'python3 and a C/C++ build toolchain for node-pty',
  cryptography: 'Rust toolchain for source builds of cryptography',
};

function text(files: ProjectFileSnapshot, name: string): string | null {
  const value = files[name];
  return typeof value === 'string' ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readPackageManagerField(pkg: Record<string, unknown> | null): { name: WorkspacePackageManager; version: string | null } | null {
  if (!pkg || typeof pkg.packageManager !== 'string') return null;
  const match = /^(npm|pnpm|yarn|bun)@([0-9A-Za-z.+_-]+)/.exec(pkg.packageManager.trim());
  if (!match) return null;
  const name = match[1] as WorkspacePackageManager;
  const version = match[2]!.replace(/\+.*$/, '');
  return { name, version: /^\d/.test(version) ? version : null };
}

function parseRuntimeField(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (isRecord(value) && typeof value.version === 'string' && value.version.trim()) return value.version.trim();
  return null;
}

function detectNode(files: ProjectFileSnapshot, task: string): {
  requirements: RuntimeRequirement[];
  ecosystems: ProvisioningEcosystem[];
  frameworks: string[];
  manifests: string[];
  lockfiles: string[];
  packageManager: PackageManagerRequirement | null;
  dependencies: DependencyState;
  conflicts: string[];
  notes: string[];
  systemDependencies: string[];
} {
  const requirements: RuntimeRequirement[] = [];
  const ecosystems = new Set<ProvisioningEcosystem>();
  const frameworks = new Set<string>();
  const manifests: string[] = [];
  const lockfiles: string[] = [];
  const conflicts: string[] = [];
  const notes: string[] = [];
  const systemDependencies = new Set<string>();
  const pkg = parseJsonObject(text(files, 'package.json'));
  const hasPackageJson = text(files, 'package.json') !== null;
  const lockHits = JS_LOCKFILES.filter((entry) => text(files, entry.file) !== null);
  for (const hit of lockHits) lockfiles.push(hit.file);

  const packageManagerField = readPackageManagerField(pkg);
  const managersInLocks = [...new Set(lockHits.map((hit) => hit.manager))];
  let managerName: WorkspacePackageManager | null = null;
  let managerVersion: string | null = null;
  let managerSource: PackageManagerRequirement['source'] = 'lockfile';
  let yarnGeneration: PackageManagerRequirement['yarnGeneration'];
  if (packageManagerField) {
    managerName = packageManagerField.name;
    managerVersion = packageManagerField.version;
    managerSource = 'packageManager';
    if (managersInLocks.length > 0 && !managersInLocks.includes(managerName)) {
      conflicts.push(`package.json declares ${managerName}${managerVersion ? `@${managerVersion}` : ''} but lockfile(s) point to ${managersInLocks.join(', ')}; the explicit packageManager field wins.`);
    }
  } else if (managersInLocks.length > 1) {
    conflicts.push(`Multiple JavaScript lockfiles found (${lockHits.map((hit) => hit.file).join(', ')}); using ${lockHits[0]!.manager} by deterministic precedence.`);
    managerName = lockHits[0]!.manager;
    managerSource = 'lockfile';
  } else if (managersInLocks.length === 1) {
    managerName = managersInLocks[0]!;
    managerSource = 'lockfile';
  } else if (hasPackageJson) {
    managerName = 'npm';
    managerSource = 'default';
  }

  const depNames = new Set<string>();
  const packagesToAdd = new Set<string>();
  let installRequired = false;
  if (pkg) {
    const depBlocks = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies];
    for (const block of depBlocks) {
      if (!isRecord(block)) continue;
      for (const name of Object.keys(block)) depNames.add(name);
    }
    for (const name of depNames) {
      const framework = FRAMEWORK_BY_PACKAGE[name];
      if (framework) frameworks.add(framework);
      const systemHint = SYSTEM_DEPENDENCY_HINTS[name];
      if (systemHint) systemDependencies.add(systemHint);
    }
    if (isRecord(pkg.scripts)) {
      for (const value of Object.values(pkg.scripts)) {
        if (typeof value !== 'string') continue;
        const scriptSystem = Object.entries(SYSTEM_DEPENDENCY_HINTS).find(([name]) => value.includes(name));
        if (scriptSystem) systemDependencies.add(scriptSystem[1]);
      }
    }
    installRequired = depNames.size > 0 && text(files, 'node_modules/.apchat-installed') === null;
    if (depNames.size > 0) notes.push(`${depNames.size} JavaScript package dependency declaration(s) found.`);
  }
  if (hasPackageJson) {
    manifests.push('package.json');
    ecosystems.add('node');
  }

  for (const toolFile of ['tsconfig.json', 'vite.config.ts', 'vite.config.js', 'next.config.js', 'next.config.ts', 'eslint.config.js', '.eslintrc', '.prettierrc']) {
    if (text(files, toolFile) !== null && !manifests.includes(toolFile)) manifests.push(toolFile);
  }
  if (text(files, 'tsconfig.json') !== null) frameworks.add('typescript');
  if (text(files, 'pnpm-workspace.yaml') !== null) notes.push('pnpm workspace configuration detected.');
  if (pkg && (Array.isArray(pkg.workspaces) || isRecord(pkg.workspaces))) {
    notes.push('Monorepo workspaces detected in package.json.');
  }
  const nestedPackages = Object.keys(files).filter((name) => /^(packages|apps|services)\/[^/]+\/package\.json$/.test(name));
  if (nestedPackages.length > 0) {
    notes.push(`${nestedPackages.length} workspace package manifest(s) detected under packages/apps/services.`);
    for (const nested of nestedPackages) {
      const nestedPkg = parseJsonObject(text(files, nested));
      if (!nestedPkg) continue;
      for (const block of [nestedPkg.dependencies, nestedPkg.devDependencies]) {
        if (!isRecord(block)) continue;
        for (const name of Object.keys(block)) {
          const framework = FRAMEWORK_BY_PACKAGE[name];
          if (framework) frameworks.add(framework);
        }
      }
    }
  }

  if (ecosystems.has('node')) {
    const nvmrc = (text(files, '.nvmrc') ?? '').trim();
    const nodeVersionFile = (text(files, '.node-version') ?? '').trim();
    const engines = isRecord(pkg?.engines) ? pkg.engines : null;
    const devEngines = isRecord(pkg?.devEngines) ? pkg.devEngines : null;
    const devRuntime = devEngines && isRecord(devEngines.runtime) ? devEngines.runtime : null;
    const specs: Array<{ spec: string; reason: string }> = [];
    if (nvmrc) specs.push({ spec: nvmrc.replace(/^node-v?/i, '').replace(/^v/i, ''), reason: '.nvmrc' });
    if (nodeVersionFile) specs.push({ spec: nodeVersionFile.replace(/^v/i, ''), reason: '.node-version' });
    if (engines) {
      const spec = parseRuntimeField(engines.node);
      if (spec) specs.push({ spec, reason: 'package.json engines.node' });
    } else if (devRuntime) {
      const name = typeof devRuntime.name === 'string' ? devRuntime.name : 'node';
      if (name === 'node') {
        const spec = parseRuntimeField(devRuntime.version);
        if (spec) specs.push({ spec, reason: 'package.json devEngines.runtime' });
      }
    }
    const primary = specs[0] ?? { spec: '*', reason: 'package.json' };
    const conflicting = specs.find((entry) => entry.spec !== primary.spec);
    if (conflicting) {
      notes.push(`Node version declarations differ (${specs.map((entry) => `${entry.reason}=${entry.spec}`).join('; ')}); using the highest-priority declaration ${primary.reason}.`);
    }
    requirements.push({ name: 'node', version: primary.spec === '*' ? '>=18' : primary.spec, reason: primary.reason });
    if (managerName) {
      if (managerName === 'yarn') {
        const declaredMajor = managerVersion ? Number.parseInt(managerVersion, 10) : Number.NaN;
        const lock = text(files, 'yarn.lock') ?? '';
        const modern = Number.isFinite(declaredMajor)
          ? declaredMajor >= 2
          : text(files, '.yarnrc.yml') !== null || lock.includes('__metadata:');
        yarnGeneration = modern ? 'modern' : 'classic';
      }
      const managerRequirement: PackageManagerRequirement = {
        name: managerName,
        version: managerVersion,
        source: managerSource,
        ...(yarnGeneration ? { yarnGeneration } : {}),
      };
      return {
        requirements,
        ecosystems: [...ecosystems],
        frameworks: [...frameworks].sort(),
        manifests,
        lockfiles,
        packageManager: managerRequirement,
        dependencies: {
          installRequired,
          lockfile: lockfiles[0] ?? null,
          hasInstalledTree: text(files, 'node_modules/.apchat-installed') !== null,
          packages: [...packagesToAdd],
          pythonVenv: null,
        },
        conflicts,
        notes,
        systemDependencies: [...systemDependencies],
      };
    }
  }

  // A task can require Node tooling in an empty or non-Node workspace.
  const lower = task.toLowerCase();
  const taskNode = /\b(node(?:\.js)?|npm|pnpm|yarn|bun|react|vite|next\.?js|typescript|tsx|vue|svelte|angular|express|tailwind|eslint|prettier|vitest|playwright)\b/.test(lower);
  if (!ecosystems.has('node') && taskNode) {
    ecosystems.add('node');
    requirements.push({ name: 'node', version: '>=18', reason: 'task requirement' });
    const wantsBun = /\bbun\b/.test(lower);
    const wantsPnpm = /\bpnpm\b/.test(lower);
    const wantsYarn = /\byarn\b/.test(lower);
    managerName = wantsBun ? 'bun' : wantsPnpm ? 'pnpm' : wantsYarn ? 'yarn' : 'npm';
    managerVersion = null;
    managerSource = 'default';
    if (wantsBun) {
      const nodeIndex = requirements.findIndex((requirement) => requirement.name === 'node');
      if (nodeIndex >= 0) requirements.splice(nodeIndex, 1);
      requirements.push({ name: 'bun', version: '*', reason: 'task requirement' });
    }
    if (wantsYarn) yarnGeneration = /\byarn\s*(?:berry|2|3|4)\b/.test(lower) ? 'modern' : 'classic';
    if (/\breact\b/.test(lower)) frameworks.add('react');
    if (/\bvite\b/.test(lower)) frameworks.add('vite');
    if (/\bnext\.?js\b/.test(lower)) frameworks.add('next');
    if (/\btypescript\b/.test(lower)) frameworks.add('typescript');
    if (/\bplaywright\b/.test(lower)) systemDependencies.add(SYSTEM_DEPENDENCY_HINTS.playwright);
  }
  return {
    requirements,
    ecosystems: [...ecosystems],
    frameworks: [...frameworks].sort(),
    manifests,
    lockfiles,
    packageManager: managerName
      ? { name: managerName, version: managerVersion, source: managerSource, ...(yarnGeneration ? { yarnGeneration } : {}) }
      : null,
    dependencies: { installRequired, lockfile: lockfiles[0] ?? null, hasInstalledTree: false, packages: [], pythonVenv: null },
    conflicts,
    notes,
    systemDependencies: [...systemDependencies],
  };
}

function detectPython(files: ProjectFileSnapshot, task: string): {
  requirements: RuntimeRequirement[];
  ecosystems: ProvisioningEcosystem[];
  manifests: string[];
  packageManager: PackageManagerRequirement | null;
  dependencies: DependencyState;
  systemDependencies: string[];
  notes: string[];
} {
  const manifests: string[] = [];
  const ecosystems: ProvisioningEcosystem[] = [];
  const requirements: RuntimeRequirement[] = [];
  const notes: string[] = [];
  const systemDependencies: string[] = [];
  const pyManifests = ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'Pipfile', 'Pipfile.lock', 'setup.py', 'setup.cfg', 'uv.lock'];
  for (const name of pyManifests) if (text(files, name) !== null) manifests.push(name);
  const lower = task.toLowerCase();
  const taskPython = /\b(python3?|pip3?|uv|pytest|django|flask|fastapi|numpy|pandas|jupyter|pyproject)\b/.test(lower) || /\.py\b/.test(lower);
  if (manifests.length === 0 && !taskPython) {
    return { requirements, ecosystems, manifests, packageManager: null, dependencies: { installRequired: false, lockfile: null, hasInstalledTree: false, packages: [], pythonVenv: null }, systemDependencies, notes };
  }
  ecosystems.push('python');
  const versionFile = (text(files, '.python-version') ?? '').trim().replace(/^python-?/i, '');
  const pyproject = text(files, 'pyproject.toml') ?? '';
  const requiresMatch = /requires-python\s*=\s*["']([^"']+)["']/.exec(pyproject);
  const spec = versionFile || requiresMatch?.[1] || '>=3.10';
  const reason = versionFile ? '.python-version' : requiresMatch ? 'pyproject.toml requires-python' : manifests.length > 0 ? 'Python project manifest' : 'task requirement';
  requirements.push({ name: 'python', version: spec, reason });

  let manager: PackageManagerRequirement | null = null;
  if (text(files, 'uv.lock') !== null || /\[tool\.uv\]/.test(pyproject)) {
    manager = { name: 'uv', version: null, source: text(files, 'uv.lock') !== null ? 'lockfile' : 'config' };
  } else if (pyproject) {
    manager = { name: 'uv', version: null, source: 'config' };
  } else if (text(files, 'requirements.txt') !== null || text(files, 'requirements-dev.txt') !== null) {
    manager = { name: 'uv', version: null, source: 'config' };
    notes.push('requirements.txt detected; uv is preferred with pip as fallback when uv is unavailable.');
  } else if (manifests.some((name) => name.startsWith('Pipfile') || name.startsWith('setup.'))) {
    manager = { name: 'pip', version: null, source: 'config' };
  }
  if (manifests.length > 0 || taskPython) requirements.push({ name: 'pip', version: '*', reason: 'Python package compatibility', optional: true });
  const lockfile = text(files, 'uv.lock') !== null ? 'uv.lock' : text(files, 'requirements.txt') !== null ? 'requirements.txt' : null;
  const hasDeps = manifests.some((name) => name.startsWith('requirements') || name === 'pyproject.toml' || name === 'uv.lock' || name === 'Pipfile');
  const venvPresent = text(files, '.venv/pyvenv.cfg') !== null;
  if (manifests.some((name) => name === 'requirements.txt') && /cryptography|numpy|pandas|psycopg|pillow|lxml/i.test(text(files, 'requirements.txt') ?? '')) {
    systemDependencies.push('some Python packages may require native build headers or wheels for this platform');
  }
  return {
    requirements,
    ecosystems,
    manifests,
    packageManager: manager,
    dependencies: { installRequired: hasDeps && !venvPresent, lockfile, hasInstalledTree: venvPresent, packages: [], pythonVenv: '.venv' },
    systemDependencies,
    notes,
  };
}

function detectRust(files: ProjectFileSnapshot, task: string): {
  requirements: RuntimeRequirement[];
  ecosystems: ProvisioningEcosystem[];
  manifests: string[];
  notes: string[];
} {
  const manifests: string[] = [];
  const notes: string[] = [];
  for (const name of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'rust-toolchain']) {
    if (text(files, name) !== null) manifests.push(name);
  }
  const lower = task.toLowerCase();
  const taskRust = /\b(rust|cargo|rustc|rustup)\b|\.rs\b/.test(lower);
  if (manifests.length === 0 && !taskRust) return { requirements: [], ecosystems: [], manifests, notes };
  const toolchainToml = text(files, 'rust-toolchain.toml') ?? '';
  const channelMatch = /channel\s*=\s*["']([^"']+)["']/.exec(toolchainToml);
  const plain = (text(files, 'rust-toolchain') ?? '').trim().split(/\s+/)[0] ?? '';
  const cargoToml = text(files, 'Cargo.toml') ?? '';
  const rustVersion = /rust-version\s*=\s*["']([^"']+)["']/.exec(cargoToml)?.[1];
  const spec = channelMatch?.[1] || plain || (rustVersion ? `>=${rustVersion}` : 'stable');
  const reason = channelMatch || plain ? 'toolchain declaration' : rustVersion ? 'Cargo.toml rust-version' : 'Rust project';
  if (text(files, 'rust-toolchain.toml') !== null && /nightly/.test(spec)) notes.push('Nightly Rust toolchain requested; only the declared toolchain is installed.');
  return {
    requirements: [{ name: 'rust', version: spec, reason }, { name: 'cargo', version: spec, reason }],
    ecosystems: ['rust'],
    manifests,
    notes,
  };
}

function detectGo(files: ProjectFileSnapshot, task: string): {
  requirements: RuntimeRequirement[];
  ecosystems: ProvisioningEcosystem[];
  manifests: string[];
  dependencies: DependencyState;
  notes: string[];
} {
  const manifests: string[] = [];
  const notes: string[] = [];
  for (const name of ['go.mod', 'go.sum']) if (text(files, name) !== null) manifests.push(name);
  const lower = task.toLowerCase();
  const taskGo = /\bgolang\b|\bgo\s+(?:app|application|program|project|module|server|cli|code|script|binary|service)\b|\.go\b/.test(lower);
  if (manifests.length === 0 && !taskGo) return { requirements: [], ecosystems: [], manifests, dependencies: { installRequired: false, lockfile: null, hasInstalledTree: false, packages: [], pythonVenv: null }, notes };
  const goMod = text(files, 'go.mod') ?? '';
  const toolchain = /^\s*toolchain\s+go(\S+)/m.exec(goMod)?.[1];
  const goVersion = /^\s*go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(goMod)?.[1];
  const spec = toolchain || goVersion || '>=1.22';
  return {
    requirements: [{ name: 'go', version: spec, reason: toolchain ? 'go.mod toolchain' : goVersion ? 'go.mod go directive' : 'Go project' }],
    ecosystems: ['go'],
    manifests,
    dependencies: { installRequired: false, lockfile: text(files, 'go.sum') !== null ? 'go.sum' : null, hasInstalledTree: false, packages: [], pythonVenv: null },
    notes,
  };
}

export function detectProjectRequirements(files: ProjectFileSnapshot, task: string): DetectedProject {
  const node = detectNode(files, task);
  const python = detectPython(files, task);
  const rust = detectRust(files, task);
  const go = detectGo(files, task);

  const ecosystems = new Set<ProvisioningEcosystem>([...node.ecosystems, ...python.ecosystems, ...rust.ecosystems, ...go.ecosystems]);
  const manifests = [...new Set([...node.manifests, ...python.manifests, ...rust.manifests, ...go.manifests])];
  const lockfiles = [...new Set([
    ...node.lockfiles,
    ...(python.dependencies.lockfile ? [python.dependencies.lockfile] : []),
    ...(go.dependencies.lockfile ? [go.dependencies.lockfile] : []),
    ...(text(files, 'Cargo.lock') !== null ? ['Cargo.lock'] : []),
  ])];
  const runtimeMap = new Map<string, RuntimeRequirement>();
  for (const requirement of [...node.requirements, ...python.requirements, ...rust.requirements, ...go.requirements]) {
    if (!runtimeMap.has(requirement.name)) runtimeMap.set(requirement.name, requirement);
  }
  for (const requirement of runtimeMap.values()) {
    for (const existing of runtimeMap.values()) {
      // Records the overlap only; resolution against installed binaries happens in the manager.
      if (existing.name === requirement.name && existing.version !== requirement.version) {
        node.conflicts.push(`Conflicting requirements for ${requirement.name}: ${existing.version} (${existing.reason}) vs ${requirement.version} (${requirement.reason}).`);
      }
    }
  }
  const lower = task.toLowerCase();
  const hasFiles = manifests.length > 0 || Object.keys(files).length > 0;
  const staticWeb = !hasFiles
    ? /\b(html|css|static\s+(?:site|website|page)|plain\s+(?:website|web\s+site|html))\b/.test(lower) && !node.requirements.some((item) => item.reason === 'task requirement')
    : ecosystems.size === 0 && Object.keys(files).some((name) => /\.(?:html|css)$/.test(name));
  const projectType: DetectedProject['projectType'] = ecosystems.size > 1
    ? 'polyglot'
    : ecosystems.size === 1
      ? ([...ecosystems][0] as DetectedProject['projectType'])
      : staticWeb
        ? 'static-web'
        : 'empty';
  const allSystem = [...new Set([...node.systemDependencies, ...python.systemDependencies])];
  return {
    projectType,
    ecosystems: [...ecosystems].sort(),
    frameworks: node.frameworks,
    manifests,
    lockfiles,
    packageManager: node.packageManager ?? python.packageManager,
    runtimes: [...runtimeMap.values()],
    dependencies: node.packageManager
      ? node.dependencies
      : python.dependencies,
    systemDependencies: allSystem,
    conflicts: [...new Set(node.conflicts)],
    notes: [...node.notes, ...python.notes, ...rust.notes, ...go.notes],
  };
}
