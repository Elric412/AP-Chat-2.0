/**
 * Environment Provisioning Manager.
 *
 * One authoritative coordinator above WorkspaceRuntime: inspect → detect →
 * plan → acquire/install → configure PATH → verify → persist manifest. It
 * reuses workspace identity, policy and lifecycle owned by WorkspaceService and
 * never creates a second workspace manager.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceService } from '../workspace-service';
import type { WorkspaceRuntime } from '../../../workspace/types';
import { DownloadCache } from './cache';
import {
  resolveDependencyCommand,
  type DependencyCommand,
} from './dependency-commands';
import {
  detectProjectRequirements,
  type ProjectFileSnapshot,
} from './detection';
import { withEnvironmentLock, LockCancelledError, LockTimeoutError } from './locks';
import {
  computeEnvironmentFingerprint,
  hashContent,
  loadEnvironmentManifest,
  saveEnvironmentManifest,
} from './manifest';
import { platformKey } from './platform';
import { createProviderRegistry, type ProviderRegistry } from './providers';
import {
  PNPM_DEFAULT_VERSION,
  YARN_CLASSIC_DEFAULT_VERSION,
  YARN_MODERN_DEFAULT_VERSION,
} from './providers/package-manager';
import type { ProviderContext, RuntimeProvider } from './providers/types';
import type {
  BackendProvisioningCapabilities,
  DependencyState,
  DetectedProject,
  EnvironmentManifest,
  EnvironmentPlan,
  PackageManagerRequirement,
  ProvisioningBudget,
  ProvisioningOperation,
  ProvisioningReport,
  ProvisioningRequest,
  ProvisioningRuntimeName,
  ProvisioningStep,
  ProvisioningStepPlan,
  RuntimeDescriptor,
  RuntimeRequirement,
  VerificationResult,
} from './types';
import { DEFAULT_PROVISIONING_BUDGET } from './types';
import { satisfiesVersion, selectHighestVersion } from './version';

export interface EnvironmentProvisioningManagerOptions {
  readonly service: WorkspaceService;
  readonly providers?: ProviderRegistry;
  readonly fetchImpl?: typeof fetch;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly now?: () => number;
  readonly budget?: Partial<ProvisioningBudget>;
}

interface PlannedTarget {
  readonly runtime: ProvisioningRuntimeName;
  readonly requirement: RuntimeRequirement;
  readonly range: string;
  readonly exactVersion: string;
  readonly yarnGeneration?: 'classic' | 'modern';
}

interface BuildPlanResult {
  readonly plan: EnvironmentPlan;
  readonly project: DetectedProject;
  readonly files: ProjectFileSnapshot;
  readonly existing: readonly RuntimeDescriptor[];
  readonly selected: Map<string, RuntimeDescriptor>;
  readonly targets: Map<string, PlannedTarget>;
  readonly needsPythonVenv: boolean;
  readonly dependencyManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'uv' | null;
  readonly backend: 'local' | 'remote';
}

const ROOT_FILES = [
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
  'bun.lock', 'bun.lockb', '.nvmrc', '.node-version', '.npmrc', '.yarnrc.yml', 'pnpm-workspace.yaml',
  'tsconfig.json', 'vite.config.ts', 'vite.config.js', 'next.config.js', 'next.config.ts',
  'eslint.config.js', '.eslintrc', '.prettierrc',
  'pyproject.toml', 'uv.lock', 'requirements.txt', 'requirements-dev.txt', 'Pipfile', 'Pipfile.lock',
  '.python-version', 'setup.py', 'setup.cfg', '.venv/pyvenv.cfg',
  'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'rust-toolchain',
  'go.mod', 'go.sum',
] as const;

const PROVIDER_FOR_REQUIREMENT: Readonly<Record<string, ProvisioningRuntimeName>> = {
  node: 'node', npm: 'node', npx: 'node', pnpm: 'pnpm', yarn: 'yarn', bun: 'bun',
  python: 'python', pip: 'python', uv: 'uv', rust: 'rust', cargo: 'rust', rustc: 'rust', go: 'go',
};

const EXECUTABLE_FOR_RUNTIME: Readonly<Record<string, string>> = {
  node: 'node', bun: 'bun', pnpm: 'pnpm', yarn: 'yarn', python: 'python3', uv: 'uv', rust: 'cargo', go: 'go',
};

const DOWNLOAD_ESTIMATES: Readonly<Record<string, number>> = {
  node: 35 * 1024 * 1024,
  bun: 95 * 1024 * 1024,
  pnpm: 4 * 1024 * 1024,
  yarn: 3 * 1024 * 1024,
  uv: 16 * 1024 * 1024,
  python: 60 * 1024 * 1024,
  rust: 180 * 1024 * 1024,
  go: 75 * 1024 * 1024,
};

const NETWORK_FOR_RUNTIME: Readonly<Record<string, readonly string[]>> = {
  node: ['nodejs.org'], bun: ['github.com', 'objects.githubusercontent.com'],
  pnpm: ['registry.npmjs.org'], yarn: ['registry.npmjs.org'], uv: ['github.com', 'objects.githubusercontent.com'],
  python: ['github.com', 'objects.githubusercontent.com'], rust: ['static.rust-lang.org'], go: ['go.dev', 'dl.google.com'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clip(value: string, max = 500): string {
  const single = value.replace(/\s+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function emptyDependencyState(): DependencyState {
  return { installRequired: false, lockfile: null, hasInstalledTree: false, packages: [], pythonVenv: null };
}

function providerRuntimeFor(name: ProvisioningRuntimeName): ProvisioningRuntimeName {
  return PROVIDER_FOR_REQUIREMENT[name] ?? name;
}

function rangeMatchesDescriptor(descriptor: RuntimeDescriptor, range: string, generation?: 'classic' | 'modern'): boolean {
  if (descriptor.runtime === 'rust' && !/\d/.test(range)) return true;
  if (!range || range === '*' || range === 'latest' || range === 'lts/*') {
    if (descriptor.runtime === 'yarn' && generation) {
      const major = Number.parseInt(descriptor.version, 10);
      return generation === 'modern' ? major >= 2 : major === 1;
    }
    return true;
  }
  if (descriptor.runtime === 'yarn' && generation) {
    const major = Number.parseInt(descriptor.version, 10);
    if (generation === 'modern' ? major < 2 : major !== 1) return false;
  }
  return satisfiesVersion(descriptor.version, range);
}

function requirementForRuntime(runtime: ProvisioningRuntimeName): RuntimeRequirement {
  return { name: runtime, version: '*', reason: 'package manager requirement' };
}

function defaultYarnVersion(generation: 'classic' | 'modern' | undefined): string {
  return generation === 'modern' ? YARN_MODERN_DEFAULT_VERSION : YARN_CLASSIC_DEFAULT_VERSION;
}

function packageManagerVersion(pm: PackageManagerRequirement | null, runtime: ProvisioningRuntimeName): string | null {
  if (!pm || pm.name !== runtime) return null;
  if (pm.version) return pm.version;
  if (runtime === 'pnpm') return PNPM_DEFAULT_VERSION;
  if (runtime === 'yarn') return defaultYarnVersion(pm.yarnGeneration);
  return null;
}

/** Pure backend capability description; reports real limits instead of guessing. */
export function backendProvisioningCapabilities(backend: 'local' | 'remote', networkMode: 'restricted' | 'open'): BackendProvisioningCapabilities {
  if (backend === 'local') {
    return {
      backend: 'local',
      persistentRuntimeStorage: true,
      persistentDependencyInstall: true,
      sharedPackageCaches: true,
      outboundDownloads: true,
      networkRestriction: 'policy-only',
      processSupervision: true,
      filesystemPermissions: true,
      architectureDiscovery: true,
      runtimeReuse: true,
      workspaceSuspendResume: true,
      managedRuntimeInstall: true,
      detail: 'Local workspaces persist runtimes, dependencies and shared caches under the service data directory. Network egress is controlled by the workspace policy; OS isolation depends on the host sandbox backend.',
    };
  }
  return {
    backend: 'remote',
    persistentRuntimeStorage: false,
    persistentDependencyInstall: true,
    sharedPackageCaches: false,
    outboundDownloads: networkMode === 'open',
    networkRestriction: 'backend',
    processSupervision: true,
    filesystemPermissions: true,
    architectureDiscovery: true,
    runtimeReuse: true,
    workspaceSuspendResume: true,
    managedRuntimeInstall: false,
    detail: 'The remote sandbox image supplies its own runtimes and workspace dependencies persist in the workspace. Acquiring new runtime toolchains into a managed store is not supported by this backend yet; missing image runtimes are reported explicitly.',
  };
}

export class EnvironmentProvisioningManager {
  private readonly service: WorkspaceService;
  private readonly providers: ProviderRegistry;
  private readonly fetchImpl: typeof fetch;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly now: () => number;
  private readonly budget: ProvisioningBudget;
  private readonly cache: DownloadCache;

  constructor(options: EnvironmentProvisioningManagerOptions) {
    this.service = options.service;
    this.providers = options.providers ?? createProviderRegistry();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.now = options.now ?? (() => Date.now());
    this.budget = {
      ...DEFAULT_PROVISIONING_BUDGET,
      ...(options.budget ?? {}),
    };
    this.cache = new DownloadCache(this.service.environmentCacheRoot());
  }

  private providerContext(signal?: AbortSignal): ProviderContext {
    return {
      storeRoot: this.service.environmentStoreRoot(),
      cache: this.cache,
      platform: this.platform,
      arch: this.arch,
      fetchImpl: this.fetchImpl,
      ...(signal ? { signal } : {}),
      maxDownloadBytes: this.budget.maxDownloadBytes,
      maxInstallBytes: this.budget.maxInstallBytes,
    };
  }

  private async workspaceSnapshot(runtime: WorkspaceRuntime): Promise<ProjectFileSnapshot> {
    const files: Record<string, string | null> = {};
    const read = async (name: string): Promise<void> => {
      try {
        const stat = await runtime.stat(name);
        if (!stat || stat.kind !== 'file') return;
        if (stat.size > 2 * 1024 * 1024) return;
        const result = await runtime.readText(name, { limit: 4_000 });
        if (!result.binary) files[name] = result.content;
      } catch {
        // Missing or unreadable manifests are absent, not invented.
      }
    };
    await Promise.all(ROOT_FILES.map((name) => read(name)));
    for (const parent of ['packages', 'apps', 'services']) {
      try {
        const entries = await runtime.list(parent);
        for (const entry of entries.filter((item) => item.kind === 'directory').slice(0, 40)) {
          await read(`${entry.path}/package.json`);
        }
      } catch {
        // Directory absent.
      }
    }
    try {
      const stat = await runtime.stat('node_modules');
      if (stat?.kind === 'directory') files['node_modules/.apchat-installed'] = 'present';
    } catch { /* absent */ }
    return files;
  }

  private async snapshotHashes(files: ProjectFileSnapshot, project: DetectedProject): Promise<{ lockfileHashes: Record<string, string>; manifestHashes: Record<string, string> }> {
    const lockfileHashes: Record<string, string> = {};
    const manifestHashes: Record<string, string> = {};
    const lockSet = new Set([
      ...project.lockfiles,
      'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
      'uv.lock', 'requirements.txt', 'Pipfile.lock', 'Cargo.lock', 'go.sum',
    ]);
    for (const [name, content] of Object.entries(files)) {
      if (content === null) continue;
      if (lockSet.has(name)) lockfileHashes[name] = hashContent(content);
      else if (name.endsWith('package.json') || name.endsWith('Cargo.toml') || name === 'go.mod' || name === 'pyproject.toml' || name === '.nvmrc' || name === '.node-version' || name === '.python-version' || name === 'rust-toolchain.toml' || name === 'rust-toolchain' || name === 'pnpm-workspace.yaml' || name === '.yarnrc.yml') {
        manifestHashes[name] = hashContent(content);
      }
    }
    return { lockfileHashes, manifestHashes };
  }

  /** Inspect system and managed installations without installing or downloading. */
  async inspect(): Promise<readonly RuntimeDescriptor[]> {
    const ctx = this.providerContext();
    const found: RuntimeDescriptor[] = [];
    const seen = new Set<string>();
    for (const provider of this.providers.all()) {
      const candidates: RuntimeDescriptor[] = [];
      const system = provider.detectSystem(ctx);
      if (system) candidates.push(system);
      candidates.push(...provider.listManaged(ctx));
      for (const descriptor of candidates) {
        const key = `${descriptor.runtime}:${descriptor.version}:${descriptor.binaryPath}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(descriptor);
      }
    }
    return found.sort((a, b) => `${a.runtime}:${b.version}`.localeCompare(`${b.runtime}:${b.version}`));
  }

  private resolveExisting(
    requirement: RuntimeRequirement,
    existing: readonly RuntimeDescriptor[],
    yarnGeneration?: 'classic' | 'modern',
  ): RuntimeDescriptor | null {
    const providerRuntime = providerRuntimeFor(requirement.name);
    const matching = existing.filter((descriptor) => descriptor.runtime === providerRuntime && rangeMatchesDescriptor(descriptor, requirement.version, yarnGeneration));
    if (matching.length === 0) return null;
    const chosen = selectHighestVersion(matching.map((item) => item.version), requirement.version === '*' ? '*' : requirement.version);
    return matching.find((item) => item.version === chosen) ?? matching[0] ?? null;
  }

  private canonicalPathConfig(runtimes: ReadonlyMap<string, RuntimeDescriptor | string>, pythonVenv: boolean): string[] {
    const entries: string[] = [];
    for (const runtime of [...runtimes.keys()].sort()) {
      const value = runtimes.get(runtime)!;
      entries.push(`runtime:${runtime}:${typeof value === 'string' ? value : value.version}`);
    }
    entries.push('project:node_modules/.bin');
    if (pythonVenv || runtimes.has('python')) entries.push('project:.venv/bin');
    return entries;
  }

  private plannedDescriptors(selected: Map<string, RuntimeDescriptor>, targets: Map<string, PlannedTarget>, files: ProjectFileSnapshot, project: DetectedProject): Map<string, RuntimeDescriptor> {
    const result = new Map(selected);
    for (const [runtime, target] of targets) {
      if (result.has(runtime)) continue;
      result.set(runtime, {
        runtime: runtime as ProvisioningRuntimeName,
        version: target.exactVersion,
        platform: this.platform,
        arch: this.arch,
        binaryPath: '',
        binDir: '',
        provides: [],
        integrity: null,
        source: 'managed',
        installSource: 'planned',
      });
    }
    // Python project paths are known even before .venv exists.
    const probe = { ...files } as Record<string, string | null>;
    void probe;
    void project;
    return result;
  }

  private async buildPlan(objective: string, options: { readonly signal?: AbortSignal; readonly refresh?: boolean } = {}): Promise<BuildPlanResult> {
    const backend = 'local' as const;
    void backend;
    const existing = await this.inspect();
    // The caller resolves workspace identity before plan; manager methods below
    // supply the runtime-bound version. This helper is used for pure planning.
    const files: ProjectFileSnapshot = {};
    const project = detectProjectRequirements(files, objective);
    return this.buildPlanForWorkspace('unknown', objective, files, project, existing, options);
  }

  async plan(objective: string, _options: { readonly refresh?: boolean } = {}): Promise<EnvironmentPlan> {
    // Public plan() is workspace-bound by the overload below through planForWorkspace.
    void objective;
    throw new Error('Use planForWorkspace with a workspace identity.');
  }

  private buildPlanForWorkspace(
    workspaceId: string,
    objective: string,
    files: ProjectFileSnapshot,
    project: DetectedProject,
    existing: readonly RuntimeDescriptor[],
    _options: { readonly signal?: AbortSignal } = {},
    backend: 'local' | 'remote' = 'local',
  ): Promise<BuildPlanResult> {
    return this.buildPlanResolved(workspaceId, objective, files, project, existing, backend);
  }

  private async buildPlanResolved(
    workspaceId: string,
    objective: string,
    files: ProjectFileSnapshot,
    project: DetectedProject,
    existing: readonly RuntimeDescriptor[],
    backend: 'local' | 'remote',
  ): Promise<BuildPlanResult> {
    const record = this.service.get('__system__', workspaceId);
    return this.buildPlanWithPolicy(record, workspaceId, objective, files, project, existing, backend);
  }

  private async buildPlanWithPolicy(
    record: ReturnType<WorkspaceService['get']>,
    workspaceId: string,
    objective: string,
    files: ProjectFileSnapshot,
    project: DetectedProject,
    existing: readonly RuntimeDescriptor[],
    backend: 'local' | 'remote',
  ): Promise<BuildPlanResult> {
    const policy = record.policy;
    const ctx = this.providerContext();
    const { lockfileHashes, manifestHashes } = await this.snapshotHashes(files, project);
    const selected = new Map<string, RuntimeDescriptor>();
    const targets = new Map<string, PlannedTarget>();
    const blockers: string[] = [];
    const warnings: string[] = [...project.conflicts, ...project.notes];
    const networkRequirements = new Set<string>();
    const requiredVersions: Record<string, string> = {};
    const steps: ProvisioningStepPlan[] = [];
    const requirements = new Map<string, RuntimeRequirement>();
    for (const requirement of project.runtimes) {
      const runtime = providerRuntimeFor(requirement.name);
      const previous = requirements.get(runtime);
      if (!previous) requirements.set(runtime, requirement);
      else if (requirement.version !== previous.version && requirement.version !== '*') requirements.set(runtime, requirement);
    }

    const pm = project.packageManager;
    if (pm) {
      const managerRuntime = pm.name === 'bun' ? 'bun' : pm.name === 'pnpm' ? 'pnpm' : pm.name === 'yarn' ? 'yarn' : null;
      if (managerRuntime) {
        const existingReq = requirements.get(managerRuntime);
        const version = packageManagerVersion(pm, managerRuntime) ?? (managerRuntime === 'bun' ? '*' : '*');
        if (!existingReq || pm.version) {
          requirements.set(managerRuntime, { name: managerRuntime, version, reason: `package manager ${pm.name}` });
        }
      }
    }

    const needsUv = (() => {
      const pythonReq = [...requirements.values()].find((req) => providerRuntimeFor(req.name) === 'python');
      if (!pythonReq) return false;
      const pythonExisting = this.resolveExisting(pythonReq, existing);
      if (pythonExisting) {
        const hasUv = existing.some((item) => item.runtime === 'uv');
        const uvRequirement = [...requirements.values()].find((req) => providerRuntimeFor(req.name) === 'uv');
        return Boolean(uvRequirement) || (Boolean(project.dependencies.installRequired) && !hasUv && pm?.name === 'uv');
      }
      return true;
    })();
    if (needsUv && !requirements.has('uv')) {
      const uvExisting = existing.find((item) => item.runtime === 'uv');
      if (uvExisting) selected.set('uv', uvExisting);
      else requirements.set('uv', { name: 'uv', version: '>=0.4', reason: 'managed Python provider' });
    } else if (requirements.has('uv')) {
      const uvExisting = this.resolveExisting(requirements.get('uv')!, existing);
      if (uvExisting) selected.set('uv', uvExisting);
    }

    const networkAllowed = policy.allowDependencyInstall && policy.networkMode === 'open';
    const targetSpecs: Array<{ runtime: ProvisioningRuntimeName; requirement: RuntimeRequirement; yarnGeneration?: 'classic' | 'modern' }> = [];
    for (const [runtime, requirement] of requirements) {
      const yarnGeneration = runtime === 'yarn' ? pm?.yarnGeneration : undefined;
      const found = this.resolveExisting(requirement, existing, yarnGeneration);
      if (found) {
        selected.set(runtime, found);
        requiredVersions[runtime] = found.version;
        continue;
      }
      targetSpecs.push({ runtime: runtime as ProvisioningRuntimeName, requirement, ...(yarnGeneration ? { yarnGeneration } : {}) });
    }

    for (const { runtime, requirement, yarnGeneration } of targetSpecs) {
      const provider = this.providers.get(runtime);
      let exactVersion = requirement.version.replace(/^[>=^~]+/, '');
      if (!provider) {
        blockers.push(`No runtime provider is registered for ${runtime}.`);
      } else {
        if (!exactVersion || exactVersion === '*' || exactVersion === 'latest' || exactVersion === 'lts/*' || runtime === 'rust' || runtime === 'yarn' || runtime === 'pnpm') {
          const pmVersion = packageManagerVersion(pm, runtime);
          if (runtime === 'yarn') exactVersion = pm?.version ?? defaultYarnVersion(yarnGeneration);
          else if (runtime === 'pnpm') exactVersion = pmVersion ?? PNPM_DEFAULT_VERSION;
          else if (runtime === 'rust') exactVersion = requirement.version;
          else if (networkAllowed && backend === 'local') {
            try { exactVersion = await provider.resolveVersion(requirement.version, this.providerContext()); }
            catch (error) { warnings.push(`Could not resolve ${runtime} version before provisioning: ${error instanceof Error ? error.message : String(error)}`); exactVersion = requirement.version.replace(/^[>=^~]+/, '') || 'managed'; }
          } else {
            exactVersion = requirement.version.replace(/^[>=^~]+/, '') || 'managed';
          }
        }
        if (backend !== 'local') {
          blockers.push(`${runtime} ${exactVersion} is not installed in the remote sandbox image; this backend cannot acquire managed runtimes yet.`);
        } else if (!policy.allowDependencyInstall) {
          blockers.push(`${runtime} ${exactVersion} must be acquired, but dependency installation is disabled by workspace policy.`);
        } else if (policy.networkMode !== 'open') {
          blockers.push(`${runtime} ${exactVersion} must be downloaded, but the workspace network policy is restricted.`);
        }
        targets.set(runtime, { runtime, requirement, range: requirement.version, exactVersion, ...(yarnGeneration ? { yarnGeneration } : {}) });
        const operation: ProvisioningOperation = runtime === 'pnpm' || runtime === 'yarn' ? 'install_package_manager' : 'acquire_runtime';
        steps.push({
          id: `${operation === 'install_package_manager' ? 'package_manager' : 'runtime'}:${runtime}`,
          operation,
          title: operation === 'install_package_manager' ? `Install ${runtime} ${exactVersion}` : `Acquire ${runtime} ${exactVersion}`,
          dependsOn: providerRuntimeDependencies(runtime).filter((dependency) => targets.has(dependency) || selected.has(dependency)).map((dependency) => `runtime:${dependency}`),
          runtime,
          version: exactVersion,
          risk: 'medium',
        });
        for (const host of NETWORK_FOR_RUNTIME[runtime] ?? []) networkRequirements.add(host);
        requiredVersions[runtime] = exactVersion;
      }
    }
    // Ensure acquired Python depends on acquired uv.
    const pythonStepIndex = steps.findIndex((step) => step.id === 'runtime:python');
    if (pythonStepIndex >= 0 && (targets.has('uv') || selected.has('uv'))) {
      const pythonStep = steps[pythonStepIndex]!;
      const depends = new Set([...pythonStep.dependsOn, ...(targets.has('uv') ? ['runtime:uv'] : [])]);
      steps[pythonStepIndex] = { ...pythonStep, dependsOn: [...depends] };
    }

    const pythonProject = project.ecosystems.includes('python');
    const pythonDescriptor = selected.get('python') ?? targets.get('python');
    const needsPythonVenv = Boolean(pythonProject && pythonDescriptor && files['.venv/pyvenv.cfg'] === null);
    const dependencyManager = this.dependencyManagerFor(project, selected, targets);
    const installDependencies = Boolean(project.dependencies.installRequired && dependencyManager);
    const systemDependencies = [...project.systemDependencies];
    const approvedSystem = new Set(record.policy ? [] : []);
    void approvedSystem;
    const requiresSystemApproval = systemDependencies.length > 0;
    if (project.dependencies.installRequired && !dependencyManager) {
      blockers.push('Project dependencies are declared, but no package manager could be selected. Add a manifest or choose a supported package manager.');
    }
    if (installDependencies && dependencyManager) {
      steps.push({
        id: 'dependencies',
        operation: 'install_dependencies',
        title: `Install project dependencies with ${dependencyManager}`,
        dependsOn: [
          ...steps.map((step) => step.id),
          ...(needsPythonVenv ? ['python:venv'] : []),
        ],
        risk: 'medium',
      });
      networkRequirements.add(dependencyManager === 'uv' || dependencyManager === 'pip' ? 'pypi.org' : 'registry.npmjs.org');
    }
    steps.push({
      id: 'configure',
      operation: 'configure_environment',
      title: 'Configure workspace PATH and runtime variables',
      dependsOn: [...steps.filter((step) => step.operation !== 'install_dependencies').map((step) => step.id)],
      risk: 'low',
    });
    if (needsPythonVenv) {
      steps.push({
        id: 'python:venv',
        operation: 'configure_environment',
        title: 'Create the project Python virtual environment',
        dependsOn: ['configure'],
        runtime: 'python',
        risk: 'low',
      });
    }
    if (installDependencies && dependencyManager) {
      const depStepIndex = steps.findIndex((step) => step.id === 'dependencies');
      const current = steps[depStepIndex]!;
      if (!current.dependsOn.includes('configure')) {
        steps[depStepIndex] = { ...current, dependsOn: [...current.dependsOn, 'configure'] };
      }
    }
    steps.push({
      id: 'verify',
      operation: 'verify',
      title: 'Verify runtime binaries, PATH availability and project dependencies',
      dependsOn: steps.map((step) => step.id),
      risk: 'low',
    });

    if (requiresSystemApproval) {
      steps.unshift({
        id: 'system-dependencies',
        operation: 'configure_environment',
        title: `Approve or provide system requirements: ${systemDependencies.slice(0, 3).join('; ')}`,
        dependsOn: [],
        risk: 'high',
        requiresApproval: true,
      });
      for (const step of steps) {
        if (step.id !== 'system-dependencies' && !step.dependsOn.includes('system-dependencies')) {
          const index = steps.indexOf(step);
          steps[index] = { ...step, dependsOn: [...step.dependsOn, 'system-dependencies'] };
        }
      }
    }

    for (const warning of warnings) {
      if (/conflict/i.test(warning)) networkRequirements.add('');
    }
    networkRequirements.delete('');

    const planned = this.plannedDescriptors(selected, targets, files, project);
    const canonicalPaths = this.canonicalPathConfig(new Map([...planned].map(([runtime, descriptor]) => [runtime, descriptor.version])), Boolean(pythonProject));
    const fingerprint = computeEnvironmentFingerprint({
      backend,
      platform: this.platform,
      arch: this.arch,
      runtimes: [...planned.values()],
      packageManager: pm ? { name: pm.name, version: packageManagerVersion(pm, pm.name === 'bun' ? 'bun' : pm.name) ?? pm.version } : null,
      lockfileHashes,
      manifestHashes,
      pathConfiguration: canonicalPaths,
    });
    const estimatedDownloadBytes = [...targets.keys()].reduce((sum, runtime) => sum + (DOWNLOAD_ESTIMATES[runtime] ?? 20 * 1024 * 1024), 0) + (installDependencies ? 8 * 1024 * 1024 : 0);
    const diskEstimateBytes = estimatedDownloadBytes + [...selected.values()].reduce((sum, descriptor) => sum + 0, 0) + (installDependencies ? 60 * 1024 * 1024 : 0);
    const riskLevel: EnvironmentPlan['riskLevel'] = requiresSystemApproval ? 'high' : targets.size > 0 || installDependencies ? 'medium' : 'low';
    const plan: EnvironmentPlan = {
      schemaVersion: 1,
      workspaceId,
      detectedProjectType: project.projectType,
      ecosystems: project.ecosystems,
      packageManager: pm,
      requiredRuntimes: [...requirements.values()],
      requiredRuntimeVersions: requiredVersions,
      requiredDependencies: project.dependencies.packages,
      steps,
      networkRequirements: [...networkRequirements].sort(),
      networkRequired: networkRequirements.size > 0,
      estimatedDownloadBytes,
      diskEstimateBytes,
      riskLevel,
      expectedEnvironmentFingerprint: fingerprint,
      systemDependencies,
      requiresSystemApproval,
      warnings,
      blockers,
      reusePlan: [...selected.values()].map((descriptor) => ({ runtime: descriptor.runtime, version: descriptor.version, source: descriptor.source })),
    };
    return {
      plan,
      project,
      files,
      existing,
      selected,
      targets,
      needsPythonVenv,
      dependencyManager,
      backend,
    };
  }

  private dependencyManagerFor(
    project: DetectedProject,
    selected: Map<string, RuntimeDescriptor>,
    targets: Map<string, PlannedTarget>,
  ): 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'uv' | null {
    const pm = project.packageManager;
    if (pm) {
      if (pm.name === 'npm') return selected.has('node') || targets.has('node') ? 'npm' : null;
      if (pm.name === 'pnpm' || pm.name === 'yarn' || pm.name === 'bun') return selected.has(pm.name) || targets.has(pm.name) ? pm.name : null;
      if (pm.name === 'uv') {
        if (selected.has('uv') || targets.has('uv')) return 'uv';
        return selected.has('python') || targets.has('python') ? 'pip' : null;
      }
      if (pm.name === 'pip') return selected.has('python') || targets.has('python') ? 'pip' : null;
    }
    return null;
  }

  private async buildWorkspacePlan(record: ReturnType<WorkspaceService['get']>, objective: string, runtime: WorkspaceRuntime, signal?: AbortSignal): Promise<BuildPlanResult> {
    const backend = this.service.runtimeBackendFor(record.workspaceId);
    if (backend === 'local') {
      const cached = this.service.executionEnvironmentForWorkspace(record.workspaceId);
      if (cached) runtime.setExecutionEnvironment?.(cached);
    }
    const files = await this.workspaceSnapshot(runtime);
    const project = detectProjectRequirements(files, objective);
    const existing = await this.inspect();
    return this.buildPlanWithPolicy(record, record.workspaceId, objective, files, project, existing, backend);
  }

  private bindingFor(
    record: ReturnType<WorkspaceService['get']>,
    descriptors: ReadonlyMap<string, RuntimeDescriptor>,
    files: ProjectFileSnapshot,
    project: DetectedProject,
    backend: 'local' | 'remote',
  ): { environment: ReturnType<EnvironmentProvisioningManager['buildBinding']> } {
    void files;
    const environment = this.buildBinding(record, descriptors, project, backend);
    return { environment };
  }

  private buildBinding(
    record: ReturnType<WorkspaceService['get']>,
    descriptors: ReadonlyMap<string, RuntimeDescriptor>,
    project: DetectedProject,
    backend: 'local' | 'remote',
  ) {
    const workspaceRoot = this.service.workspaceRoot(record.workspaceId);
    const pathEntries: string[] = [];
    const env: Record<string, string> = {};
    const runtimeDescriptors = [...descriptors.values()];
    for (const descriptor of runtimeDescriptors) {
      if (descriptor.binDir && !pathEntries.includes(descriptor.binDir)) pathEntries.push(descriptor.binDir);
      for (const [key, value] of Object.entries(descriptor.env ?? {})) {
        if (key !== 'PATH' && key !== 'UV_PYTHON_INSTALL_DIR') env[key] = value;
      }
    }
    if (backend === 'local') {
      const projectBin = path.join(workspaceRoot, 'node_modules', '.bin');
      pathEntries.push(projectBin);
      const venvPresent = fs.existsSync(path.join(workspaceRoot, '.venv', 'pyvenv.cfg'));
      if (venvPresent) {
        pathEntries.push(path.join(workspaceRoot, '.venv', 'bin'));
        env.VIRTUAL_ENV = path.join(workspaceRoot, '.venv');
      }
      const cacheRoot = this.service.environmentCacheRoot();
      env.npm_config_cache = path.join(cacheRoot, 'npm');
      env.npm_config_store_dir = path.join(cacheRoot, 'pnpm-store');
      env.YARN_CACHE_FOLDER = path.join(cacheRoot, 'yarn');
      env.BUN_INSTALL_CACHE_DIR = path.join(cacheRoot, 'bun');
      env.PIP_CACHE_DIR = path.join(cacheRoot, 'pip');
      env.UV_CACHE_DIR = path.join(cacheRoot, 'uv');
      env.GOMODCACHE = path.join(cacheRoot, 'go', 'mod');
      env.GOCACHE = path.join(cacheRoot, 'go', 'build');
      if (descriptors.has('uv')) {
        const uv = descriptors.get('uv')!;
        if (uv.source === 'managed' || uv.env?.UV_PYTHON_INSTALL_DIR) env.UV_PYTHON_INSTALL_DIR = path.join(this.service.environmentStoreRoot(), 'python', 'installations');
      }
      env.PATH = `${pathEntries.join(path.delimiter)}${path.delimiter}${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`;
    }
    const { lockfileHashes, manifestHashes } = this.snapshotHashesSync(project);
    const canonicalPaths = this.canonicalPathConfig(new Map(runtimeDescriptors.map((descriptor) => [descriptor.runtime, descriptor.version])), project.ecosystems.includes('python'));
    const fingerprint = computeEnvironmentFingerprint({
      backend,
      platform: this.platform,
      arch: this.arch,
      runtimes: runtimeDescriptors,
      packageManager: project.packageManager ? { name: project.packageManager.name, version: project.packageManager.version } : null,
      lockfileHashes,
      manifestHashes,
      pathConfiguration: canonicalPaths,
    });
    return {
      fingerprint,
      pathEntries,
      env,
      ...(backend === 'local' ? { mountPaths: [this.service.environmentStoreRoot()] } : {}),
    };
  }

  private snapshotHashesSync(project: DetectedProject): { lockfileHashes: Record<string, string>; manifestHashes: Record<string, string> } {
    // Build this from the same snapshot used for planning; callers pass a
    // project whose hashes are already part of the plan fingerprint. The
    // manager reloads the real files when persisting to stay accurate.
    void project;
    return { lockfileHashes: {}, manifestHashes: {} };
  }

  private async liveHashes(files: ProjectFileSnapshot, project: DetectedProject): Promise<{ lockfileHashes: Record<string, string>; manifestHashes: Record<string, string> }> {
    return this.snapshotHashes(files, project);
  }

  private emptyStep(plan: ProvisioningStepPlan): ProvisioningStep {
    return {
      ...plan,
      status: 'pending',
      startedAt: null,
      completedAt: null,
      output: '',
      error: null,
      attempts: 0,
      retryable: false,
    };
  }

  private finalReport(
    workspaceId: string,
    state: ProvisioningReport['state'],
    plan: EnvironmentPlan,
    steps: readonly ProvisioningStep[],
    manifest: EnvironmentManifest | null,
    verification: VerificationResult | null,
    environment: ProvisioningReport['environment'],
    warnings: readonly string[],
    missingCapabilities: readonly string[],
    installationResults: readonly ProvisioningReport['installationResults'][number][],
  ): ProvisioningReport {
    return { workspaceId, state, plan, steps, manifest, verification, environment, warnings, missingCapabilities, installationResults };
  }

  async provisionForWorkspace(
    record: ReturnType<WorkspaceService['get']>,
    runtime: WorkspaceRuntime,
    objective: string,
    options: { readonly signal?: AbortSignal; readonly taskId?: string | null; readonly request?: Partial<ProvisioningRequest> } = {},
  ): Promise<ProvisioningReport> {
    const workspaceId = record.workspaceId;
    const lockDir = path.join(this.service.environmentControlRoot(), 'locks', 'workspaces', workspaceId);
    try {
      return await withEnvironmentLock(lockDir, `workspace ${workspaceId}`, {
        timeoutMs: this.budget.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      }, async () => this.provisionLocked(record, runtime, objective, options));
    } catch (error) {
      const cancelled = error instanceof LockCancelledError;
      const message = error instanceof Error ? error.message : String(error);
      const plan = await this.buildWorkspacePlan(record, objective, runtime, options.signal).then((built) => built.plan).catch(() => null);
      const fallbackPlan: EnvironmentPlan = plan ?? {
        schemaVersion: 1, workspaceId, detectedProjectType: 'empty', ecosystems: [], packageManager: null,
        requiredRuntimes: [], requiredRuntimeVersions: {}, requiredDependencies: [], steps: [],
        networkRequirements: [], networkRequired: false, estimatedDownloadBytes: 0, diskEstimateBytes: 0,
        riskLevel: 'low', expectedEnvironmentFingerprint: '', systemDependencies: [], requiresSystemApproval: false,
        warnings: [], blockers: [message], reusePlan: [],
      };
      return this.finalReport(workspaceId, cancelled ? 'failed' : error instanceof LockTimeoutError ? 'blocked' : 'failed', fallbackPlan, [], null, null, null, [], [message], []);
    }
  }

  private async provisionLocked(
    record: ReturnType<WorkspaceService['get']>,
    runtime: WorkspaceRuntime,
    objective: string,
    options: { readonly signal?: AbortSignal; readonly taskId?: string | null; readonly request?: Partial<ProvisioningRequest> },
  ): Promise<ProvisioningReport> {
    const workspaceId = record.workspaceId;
    const backend = this.service.runtimeBackendFor(workspaceId);
    const previous = loadEnvironmentManifest(this.service.workspaceControlDir(workspaceId), workspaceId);
    const built = await this.buildWorkspacePlan(record, objective, runtime, options.signal);
    const { plan, project, files, existing, selected, targets, needsPythonVenv, dependencyManager } = built;
    const steps = plan.steps.map((step) => this.emptyStep(step));
    const warnings = [...plan.warnings];
    const installationResults: ProvisioningReport['installationResults'][number][] = [];
    const descriptors = new Map(selected);

    const applyBinding = async (): Promise<ReturnType<EnvironmentProvisioningManager['buildBinding']>> => {
      const liveFiles = await this.workspaceSnapshot(runtime);
      const hashData = await this.liveHashes(liveFiles, project);
      const binding = this.buildBinding(record, descriptors, project, backend);
      // Recompute with live lockfile hashes so the persisted fingerprint is
      // derived from the actual workspace at verification time.
      const fingerprint = computeEnvironmentFingerprint({
        backend,
        platform: this.platform,
        arch: this.arch,
        runtimes: [...descriptors.values()],
        packageManager: project.packageManager ? { name: project.packageManager.name, version: project.packageManager.version } : null,
        ...hashData,
        pathConfiguration: this.canonicalPathConfig(new Map([...descriptors].map(([runtime, descriptor]) => [runtime, descriptor.version])), project.ecosystems.includes('python')),
      });
      const environment = { ...binding, fingerprint };
      this.service.setWorkspaceExecutionEnvironment(workspaceId, environment);
      runtime.setExecutionEnvironment?.(environment);
      return environment;
    };

    if (plan.blockers.length > 0) {
      const state = plan.blockers.some((item) => /remote|not supported|provider|platform|arch/i.test(item)) ? 'unsupported' : 'blocked';
      const blockedSteps = steps.map((step) => ({ ...step, status: 'pending' as const, output: plan.blockers.join(' ') }));
      if (previous) {
        try {
          const env = await this.environmentFromManifest(record, previous, project, backend);
          if (env) this.service.setWorkspaceExecutionEnvironment(workspaceId, env);
        } catch { /* previous environment stays untouched */ }
      }
      return this.finalReport(workspaceId, state, plan, blockedSteps, previous, previous?.verification ?? null, null, warnings, plan.blockers, installationResults);
    }

    if (plan.requiresSystemApproval) {
      const approved = new Set(options.request?.approvedSystemDependencies ?? []);
      const missing = plan.systemDependencies.filter((dependency) => !approved.has(dependency));
      if (missing.length > 0) {
        const blockedSteps = steps.map((step) => step.id === 'system-dependencies' ? { ...step, status: 'awaiting_approval' as const, error: 'System-level dependency approval is required.' } : step);
        return this.finalReport(workspaceId, 'blocked', plan, blockedSteps, previous, previous?.verification ?? null, null, warnings, missing.map((item) => `system dependency: ${item}`), installationResults);
      }
    }

    // Fast path: fingerprint matches and the live environment still verifies.
    if (previous && previous.environmentFingerprint === plan.expectedEnvironmentFingerprint) {
      const live = await this.verifyManifestEnvironment(record, runtime, previous, project, backend, files);
      if (live.ok) {
        const environment = await this.environmentFromManifest(record, previous, project, backend);
        this.service.setWorkspaceExecutionEnvironment(workspaceId, environment);
        const reusedSteps = steps.map((step) => ({ ...step, status: 'skipped' as const, output: 'Reused a verified environment with a matching fingerprint.' }));
        for (const descriptor of previous.runtimes) installationResults.push({ runtime: descriptor.runtime, version: descriptor.version, durationMs: 0, reused: true });
        return this.finalReport(workspaceId, 'already_ready', plan, reusedSteps, previous, live, environment, warnings, [], installationResults);
      }
      warnings.push('Persisted environment manifest did not verify; reconciling the workspace environment.');
    }

    const ctx = this.providerContext(options.signal);
    let failed = false;
    let cancelled = false;
    const runStep = async (step: ProvisioningStep): Promise<ProvisioningStep> => {
      if (options.signal?.aborted) throw new LockCancelledError();
      const startedAt = this.now();
      let current: ProvisioningStep = { ...step, status: 'running', startedAt, attempts: step.attempts + 1 };
      try {
        switch (step.operation) {
          case 'acquire_runtime':
          case 'install_package_manager': {
            const runtimeName = step.runtime!;
            const target = targets.get(runtimeName);
            const provider = this.providers.get(runtimeName);
            if (!target || !provider) throw new Error(`No provisioning target or provider for ${runtimeName}.`);
            const again = await this.inspect();
            const reused = this.resolveExisting({ ...target.requirement, version: target.range }, again, target.yarnGeneration);
            if (reused) {
              descriptors.set(runtimeName, reused);
              installationResults.push({ runtime: runtimeName, version: reused.version, durationMs: 0, reused: true });
              return { ...current, status: 'success', completedAt: this.now(), output: `Reused ${runtimeName} ${reused.version} (${reused.source}).` };
            }
            const lockName = path.join(this.service.environmentControlRoot(), 'locks', 'runtimes', runtimeName, `v${target.exactVersion}-${platformKey(this.platform, this.arch)}`);
            const installStarted = this.now();
            const descriptor = await withEnvironmentLock(lockName, `${runtimeName}@${target.exactVersion}`, {
              timeoutMs: this.budget.timeoutMs,
              ...(options.signal ? { signal: options.signal } : {}),
            }, async () => {
              const managed = provider.findManaged(target.range === '*' ? target.exactVersion : target.exactVersion, ctx);
              if (managed) return managed;
              return provider.ensureManaged({
                version: target.exactVersion,
                range: target.range,
                reason: target.requirement.reason,
                workspaceRoot: this.service.workspaceRoot(workspaceId),
                dependencies: {
                  node: descriptors.get('node'),
                  uv: descriptors.get('uv'),
                  rust: descriptors.get('rust'),
                },
              }, ctx);
            });
            const verified = await provider.verify(descriptor, ctx);
            if (!verified.ok) throw new Error(`Installed ${runtimeName} failed verification: ${verified.checks.filter((check) => !check.ok).map((check) => check.detail).join(' ')}`);
            descriptors.set(runtimeName, descriptor);
            installationResults.push({ runtime: runtimeName, version: descriptor.version, durationMs: this.now() - installStarted, reused: false });
            return { ...current, status: 'success', completedAt: this.now(), output: `Installed ${runtimeName} ${descriptor.version} into managed storage.` };
          }
          case 'configure_environment': {
            if (step.id === 'system-dependencies') {
              return { ...current, status: 'success', completedAt: this.now(), output: 'System requirements were explicitly approved; no privileged host installation was attempted.' };
            }
            if (step.id === 'python:venv') {
              if (files['.venv/pyvenv.cfg'] !== null || fs.existsSync(path.join(this.service.workspaceRoot(workspaceId), '.venv', 'pyvenv.cfg'))) {
                return { ...current, status: 'skipped', completedAt: this.now(), output: 'Project Python virtual environment already exists.' };
              }
              const result = await runtime.execute({
                executable: 'python3',
                args: ['-m', 'venv', '.venv'],
                cwd: '.',
                timeoutMs: Math.min(this.budget.timeoutMs, 120_000),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.taskId ? { executionId: options.taskId } : {}),
              });
              if (result.status !== 'success') throw new Error(result.error ?? result.stderr ?? 'Python virtual environment creation failed.');
              return { ...current, status: 'success', completedAt: this.now(), output: 'Created .venv in the workspace.' };
            }
            const binding = await applyBinding();
            return { ...current, status: 'success', completedAt: this.now(), output: `Configured PATH with ${binding.pathEntries.length} directory entry(ies).` };
          }
          case 'install_dependencies': {
            if (!dependencyManager) return { ...current, status: 'skipped', completedAt: this.now(), output: 'No dependency installation was required.' };
            const result = await runtime.installDependencies({
              manager: dependencyManager,
              timeoutMs: Math.min(this.budget.timeoutMs, 10 * 60_000),
              ...(options.taskId ? { executionId: options.taskId } : {}),
            });
            if (result.status !== 'success') throw new Error(result.error ?? result.stderr ?? 'Dependency installation failed.');
            return { ...current, status: 'success', completedAt: this.now(), output: `Dependencies installed with ${dependencyManager}.` };
          }
          case 'verify': {
            const environment = await applyBinding();
            const liveFiles = await this.workspaceSnapshot(runtime);
            const liveProject = detectProjectRequirements(liveFiles, objective);
            const verification = await this.verifyDescriptors(runtime, [...descriptors.values()], liveProject, liveFiles, backend);
            if (!verification.ok) {
              throw new Error(`Environment verification failed: ${verification.checks.filter((check) => !check.ok).map((check) => check.detail).join(' ')}`);
            }
            return { ...current, status: 'success', completedAt: this.now(), output: `Verified ${descriptors.size} runtime(s) and project dependency state for ${environment.fingerprint}.` };
          }
          default:
            return { ...current, status: 'skipped', completedAt: this.now(), output: 'No action required.' };
        }
      } catch (error) {
        if (error instanceof LockCancelledError || options.signal?.aborted) {
          cancelled = true;
          current = { ...current, status: 'cancelled', completedAt: this.now(), error: 'Provisioning was cancelled.' };
          throw error;
        }
        failed = true;
        const message = error instanceof Error ? error.message : String(error);
        return { ...current, status: 'failed', completedAt: this.now(), error: clip(message, 800), retryable: true };
      }
    };

    const completed: ProvisioningStep[] = [];
    try {
      for (const step of steps) {
        const result = await runStep(step);
        completed.push(result);
        if (result.status === 'failed') break;
      }
    } catch (error) {
      cancelled = error instanceof LockCancelledError || options.signal?.aborted === true;
      const remaining = steps.slice(completed.length).map((step) => ({
        ...step,
        ...(cancelled && step === steps[completed.length] ? { status: 'cancelled' as const, error: 'Provisioning was cancelled.' } : {}),
      }));
      const previousEnv = previous ? await this.environmentFromManifest(record, previous, project, backend).catch(() => null) : null;
      this.service.setWorkspaceExecutionEnvironment(workspaceId, previousEnv);
      return this.finalReport(workspaceId, 'failed', plan, [...completed, ...remaining], previous, previous?.verification ?? null, previousEnv, warnings, [cancelled ? 'Provisioning was cancelled.' : error instanceof Error ? error.message : String(error)], installationResults);
    }

    if (failed || completed.some((step) => step.status === 'failed')) {
      const failure = completed.find((step) => step.status === 'failed');
      const previousEnv = previous ? await this.environmentFromManifest(record, previous, project, backend).catch(() => null) : null;
      this.service.setWorkspaceExecutionEnvironment(workspaceId, previousEnv);
      return this.finalReport(workspaceId, 'failed', plan, completed, previous, previous?.verification ?? null, previousEnv, warnings, [failure?.error ?? 'Provisioning failed.'], installationResults);
    }

    const liveFiles = await this.workspaceSnapshot(runtime);
    const liveProject = detectProjectRequirements(liveFiles, objective);
    const binding = await applyBinding();
    const verification = await this.verifyDescriptors(runtime, [...descriptors.values()], liveProject, liveFiles, backend);
    if (!verification.ok) {
      const previousEnv = previous ? await this.environmentFromManifest(record, previous, project, backend).catch(() => null) : null;
      this.service.setWorkspaceExecutionEnvironment(workspaceId, previousEnv);
      return this.finalReport(workspaceId, 'failed', plan, completed, previous, verification, previousEnv, warnings, verification.checks.filter((check) => !check.ok).map((check) => check.detail), installationResults);
    }
    const { lockfileHashes, manifestHashes } = await this.liveHashes(liveFiles, liveProject);
    const environment = {
      ...binding,
      fingerprint: computeEnvironmentFingerprint({
        backend,
        platform: this.platform,
        arch: this.arch,
        runtimes: [...descriptors.values()],
        packageManager: liveProject.packageManager ? { name: liveProject.packageManager.name, version: liveProject.packageManager.version } : null,
        lockfileHashes,
        manifestHashes,
        pathConfiguration: this.canonicalPathConfig(new Map([...descriptors].map(([runtime, descriptor]) => [runtime, descriptor.version])), liveProject.ecosystems.includes('python')),
      }),
    };
    this.service.setWorkspaceExecutionEnvironment(workspaceId, environment);
    const createdAt = this.now();
    const manifest: EnvironmentManifest = {
      schemaVersion: 1,
      workspaceId,
      backend,
      platform: this.platform,
      arch: this.arch,
      runtimes: [...descriptors.values()],
      packageManagers: liveProject.packageManager ? [{
        name: liveProject.packageManager.name,
        version: descriptors.get(liveProject.packageManager.name)?.version ?? liveProject.packageManager.version,
        path: descriptors.get(liveProject.packageManager.name)?.binaryPath ?? null,
      }] : [],
      dependencies: liveProject.dependencies,
      lockfileHashes,
      manifestHashes,
      environmentReferences: Object.keys(environment.env).sort(),
      pathConfiguration: [...environment.pathEntries],
      environmentFingerprint: environment.fingerprint,
      verification,
      creationTime: previous?.creationTime ?? createdAt,
      updateTime: createdAt,
    };
    saveEnvironmentManifest(this.service.workspaceControlDir(workspaceId), manifest);
    return this.finalReport(workspaceId, 'ready', plan, completed, manifest, verification, environment, warnings, [], installationResults);
  }

  private async environmentFromManifest(
    record: ReturnType<WorkspaceService['get']>,
    manifest: EnvironmentManifest,
    project: DetectedProject,
    backend: 'local' | 'remote',
  ): Promise<ReturnType<EnvironmentProvisioningManager['buildBinding']>> {
    const descriptors = new Map(manifest.runtimes.map((descriptor) => [descriptor.runtime, descriptor] as const));
    const binding = this.buildBinding(record, descriptors, project, backend);
    return { ...binding, fingerprint: manifest.environmentFingerprint };
  }

  private async verifyDescriptors(
    runtime: WorkspaceRuntime,
    descriptors: readonly RuntimeDescriptor[],
    project: DetectedProject,
    files: ProjectFileSnapshot,
    backend: 'local' | 'remote',
  ): Promise<VerificationResult> {
    const ctx = this.providerContext();
    const checks: { id: string; ok: boolean; detail: string }[] = [];
    for (const descriptor of descriptors) {
      const provider = this.providers.get(descriptor.runtime);
      if (!provider) {
        checks.push({ id: `${descriptor.runtime}.provider`, ok: false, detail: `No provider registered for ${descriptor.runtime}.` });
        continue;
      }
      if (descriptor.source === 'managed' && !fs.existsSync(descriptor.binaryPath)) {
        checks.push({ id: `${descriptor.runtime}.binary`, ok: false, detail: `Managed binary for ${descriptor.runtime} is missing at ${descriptor.binaryPath}.` });
        continue;
      }
      const verified = await provider.verify(descriptor, ctx);
      checks.push(...verified.checks);
      const probe = EXECUTABLE_FOR_RUNTIME[descriptor.runtime];
      if (probe && backend === 'local' && runtime.isolation().canExecute) {
        const run = await runtime.execute({ executable: probe, args: ['--version'], timeoutMs: 15_000 });
        checks.push({
          id: `${descriptor.runtime}.path`,
          ok: run.status === 'success',
          detail: run.status === 'success' ? `${probe} resolves from the workspace PATH.` : `${probe} was not runnable from the workspace PATH: ${clip(run.error ?? run.stderr, 160)}`,
        });
      } else if (backend === 'local') {
        checks.push({ id: `${descriptor.runtime}.path`, ok: false, detail: 'Process execution is unavailable, so PATH activation could not be verified.' });
      }
    }
    if (project.dependencies.installRequired) {
      if (backend === 'local') {
        const nodeTree = fs.existsSync(path.join(this.serviceRootForRuntime(runtime), 'node_modules'));
        const venv = fs.existsSync(path.join(this.serviceRootForRuntime(runtime), '.venv', 'pyvenv.cfg'));
        const installed = nodeTree || venv;
        checks.push({
          id: 'dependencies.installed',
          ok: installed,
          detail: installed ? 'Project dependency tree exists.' : 'Declared dependencies have not been installed into a project-local tree.',
        });
      } else {
        const nodeTree = await runtime.stat('node_modules').then((stat) => stat?.kind === 'directory').catch(() => false);
        const venv = await runtime.stat('.venv/pyvenv.cfg').then((stat) => stat?.kind === 'file').catch(() => false);
        checks.push({
          id: 'dependencies.installed',
          ok: nodeTree || venv,
          detail: nodeTree || venv ? 'Project dependency tree exists in the remote workspace.' : 'Declared dependencies are not installed in the remote workspace.',
        });
      }
    }
    void files;
    return { ok: checks.every((check) => check.ok), checks, checkedAt: this.now() };
  }

  private serviceRootForRuntime(runtime: WorkspaceRuntime): string {
    return runtime.rootDir;
  }

  private async verifyManifestEnvironment(
    record: ReturnType<WorkspaceService['get']>,
    runtime: WorkspaceRuntime,
    manifest: EnvironmentManifest,
    project: DetectedProject,
    backend: 'local' | 'remote',
    files: ProjectFileSnapshot,
  ): Promise<VerificationResult> {
    if (manifest.workspaceId !== record.workspaceId) {
      return { ok: false, checks: [{ id: 'manifest.identity', ok: false, detail: 'Manifest belongs to a different workspace.' }], checkedAt: this.now() };
    }
    if (manifest.platform !== this.platform || manifest.arch !== this.arch) {
      return { ok: false, checks: [{ id: 'manifest.platform', ok: false, detail: 'Manifest platform or architecture differs from this host.' }], checkedAt: this.now() };
    }
    return this.verifyDescriptors(runtime, manifest.runtimes, project, files, backend);
  }

  async provisionForUser(
    userId: string,
    workspaceId: string,
    objective: string,
    options: { readonly signal?: AbortSignal; readonly taskId?: string | null; readonly request?: Partial<ProvisioningRequest> } = {},
  ): Promise<ProvisioningReport> {
    const { record, runtime } = this.service.runtimeForUser(userId, workspaceId);
    return this.provisionForWorkspace(record, runtime, objective, options);
  }

  async verifyForUser(userId: string, workspaceId: string): Promise<VerificationResult> {
    const { record, runtime } = this.service.runtimeForUser(userId, workspaceId);
    const manifest = loadEnvironmentManifest(this.service.workspaceControlDir(workspaceId), workspaceId);
    const files = await this.workspaceSnapshot(runtime);
    const project = detectProjectRequirements(files, '');
    if (!manifest) {
      return { ok: false, checks: [{ id: 'manifest.present', ok: false, detail: 'No environment manifest has been persisted for this workspace.' }], checkedAt: this.now() };
    }
    return this.verifyManifestEnvironment(record, runtime, manifest, project, this.service.runtimeBackendFor(workspaceId), files);
  }

  async reportForUser(userId: string, workspaceId: string): Promise<ProvisioningReport | null> {
    const { record, runtime } = this.service.runtimeForUser(userId, workspaceId);
    const manifest = loadEnvironmentManifest(this.service.workspaceControlDir(workspaceId), workspaceId);
    if (!manifest) return null;
    const files = await this.workspaceSnapshot(runtime);
    const project = detectProjectRequirements(files, '');
    const built = await this.buildWorkspacePlan(record, '', runtime);
    const verification = await this.verifyManifestEnvironment(record, runtime, manifest, project, this.service.runtimeBackendFor(workspaceId), files);
    const environment = await this.environmentFromManifest(record, manifest, project, this.service.runtimeBackendFor(workspaceId)).catch(() => null);
    return this.finalReport(
      workspaceId,
      verification.ok ? 'already_ready' : 'failed',
      built.plan,
      built.plan.steps.map((step) => ({ ...this.emptyStep(step), status: verification.ok ? 'skipped' : 'failed', output: verification.ok ? 'Loaded from persisted environment manifest.' : 'Persisted environment verification failed.' })),
      manifest,
      verification,
      environment,
      built.plan.warnings,
      verification.ok ? [] : verification.checks.filter((check) => !check.ok).map((check) => check.detail),
      manifest.runtimes.map((descriptor) => ({ runtime: descriptor.runtime, version: descriptor.version, durationMs: 0, reused: true })),
    );
  }

  /** Inspect and prune the shared download cache; active keys can be protected. */
  async pruneCaches(options: { readonly maxBytes?: number; readonly activeKeys?: readonly string[] } = {}) {
    return this.cache.prune({
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      ...(options.activeKeys ? { activeKeys: options.activeKeys } : {}),
      now: this.now(),
    });
  }

  async inspectCache(): Promise<{ readonly entries: number; readonly bytes: number }> {
    const inspected = this.cache.inspect();
    return { entries: inspected.entries.length, bytes: inspected.bytes };
  }

  capabilities(backend: 'local' | 'remote', networkMode: 'restricted' | 'open'): BackendProvisioningCapabilities {
    return backendProvisioningCapabilities(backend, networkMode);
  }

  /** Public inspect entry used by workspace_info and tests. */
  async inspectEnvironment(): Promise<readonly RuntimeDescriptor[]> {
    return this.inspect();
  }
}

function providerRuntimeDependencies(runtime: ProvisioningRuntimeName): ProvisioningRuntimeName[] {
  if (runtime === 'pnpm' || runtime === 'yarn') return ['node'];
  if (runtime === 'python') return ['uv'];
  return [];
}

export function dependencyPreview(manager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'uv', project: DetectedProject): DependencyCommand {
  return resolveDependencyCommand({
    manager,
    lockfile: project.dependencies.lockfile,
    ...(project.packageManager?.yarnGeneration ? { yarnGeneration: project.packageManager.yarnGeneration } : {}),
    pythonLockfile: project.dependencies.lockfile,
    pythonVenv: project.dependencies.pythonVenv,
  });
}
