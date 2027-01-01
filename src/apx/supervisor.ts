/**
 * APX lifecycle supervisor.
 *
 * It owns artifact installation, instance activation, dependency ordering,
 * registry generation commits, draining and disposal. Kernel execution records
 * are untouched: the supervisor never writes run state, and a provider executes
 * only inside the kernel's dispatch path.
 *
 * Instances are activated as isolated candidates first. A candidate registers
 * no kernel tool and touches no generation until every check has passed; only
 * then is a new immutable generation published in one step. A failure leaves the
 * previous generation authoritative.
 */

import { hashContent } from '../execution/graph';
import type { ExecutionKernel } from '../execution/kernel';
import { ApxRegistry, type ProviderRuntime } from './registry';
import { PluginContext } from '../plugin/context';
import { PluginHost } from '../plugin/host';
import {
  contractHash,
  providerKernelToolId,
  riskFor,
  validateCapabilityContract,
} from './contracts';
import {
  createArtifact,
  manifestDigest,
  resolveDependencyPlan,
  reviewPermissions,
  verifyArtifactIntegrity,
} from './manifest';
import { PermissionGrantService } from './grants';
import { ProviderGateway, pinnedKernelToolIds } from './execution';
import { ApxUiBridge, type UiCommandHandler } from './ui';
import { createExternalImplementation, type ExternalProtocolAdapter } from './external';
import {
  assertArtifactTransition,
  assertInstanceTransition,
} from './lifecycle';
import {
  allowedPermissionSet,
  isApxActiveInProfile,
  profileFor,
  scopeFromPath,
  scopePath,
  sideEffectAtMost,
} from './scopes';
import {
  APX_API_VERSION,
  APX_POLICY_VERSION,
  APX_RUNTIME_VERSION,
} from './types';
import type {
  ApxHealthFinding,
  ApxHealthReport,
  ApxPersistedState,
  ArtifactRecord,
  CapabilityContract,
  CapabilityImplementation,
  DeclarativeWorkflow,
  GenerationProvider,
  PermissionId,
  PluginArtifact,
  PluginInstance,
  PluginManifest,
  ProfileId,
  RegistryGeneration,
  ScopeRef,
} from './types';
import type { ApxStore } from './store';

export interface ApxPluginModule {
  /** Untrusted until validated; sealed into an artifact at install. */
  manifest: unknown;
  /** Native/developer code. Declarative and external plugins omit it. */
  apply?: (api: ApxPluginApi) => void | Promise<void>;
  /** External protocol transport, injected by the host. */
  adapter?: ExternalProtocolAdapter;
}

export interface ApxPluginApi {
  readonly instanceId: string;
  readonly pluginId: string;
  readonly version: string;
  readonly profile: ProfileId;
  /** Only services this plugin declared in `requires.services`. */
  getService<T>(name: string): T;
  /** Only services this plugin declared in `provides.services`. */
  provideService(name: string, value: unknown): void;
  config<T extends Record<string, unknown> = Record<string, unknown>>(): T;
  provideCapability(
    contract: CapabilityContract,
    implementation: CapabilityImplementation,
    options?: { priority?: number },
  ): void;
  registerCommand(commandId: string, handler: UiCommandHandler): void;
  /** Plugin-owned cleanup: timers, subscriptions, listeners. Reverse-ordered. */
  onDispose(cleanup: () => void): void;
  log(level: 'info' | 'warn' | 'error', message: string, detail?: Record<string, unknown>): void;
}

export interface InstallOptions {
  scope: ScopeRef;
  profile: ProfileId;
  config?: Record<string, unknown>;
  /** Session overrides win over saved configuration for this activation only. */
  sessionConfig?: Record<string, unknown>;
  /** Host-trusted built-ins may be auto-approved; user content may not. */
  autoApproveHost?: boolean;
  approvedBy?: string;
}

export interface InstallResult {
  ok: boolean;
  artifactId: string;
  instanceId: string | null;
  status: ArtifactRecord['status'] | null;
  pendingPermissions: PermissionId[];
  errors: string[];
  warnings: string[];
}

export interface EnableResult {
  ok: boolean;
  instanceId: string;
  status: PluginInstance['status'];
  generationId: string | null;
  reasons: string[];
}

export interface UpdateResult {
  ok: boolean;
  instanceId: string;
  fromVersion: string;
  toVersion: string;
  generationId: string | null;
  status: 'COMMITTED' | 'ROLLED_BACK';
  reasons: string[];
}

interface CandidateProvider {
  contract: CapabilityContract;
  implementation: CapabilityImplementation;
  priority: number;
}

interface ActivePluginContext {
  api: ApxPluginApi;
  context: PluginContext;
  cleanup: Array<() => void>;
  /** Candidate service values; only published to the host after a generation commit. */
  services: Array<{ name: string; value: unknown }>;
  uiContributions: PluginManifest['provides']['ui'];
  commands: Array<{ commandId: string; handler: UiCommandHandler }>;
}

export interface SupervisorOptions {
  kernel: ExecutionKernel;
  store: ApxStore;
  now?: () => number;
  host?: PluginHost;
  /** Overrides for tests/diagnostics; default is the real clock. */
  drainTimeoutMs?: number;
}

const MAX_GENERATION_HISTORY = 50;
const MAX_DIAGNOSTICS = 200;

export class ApxSupervisor {
  public readonly registry = new ApxRegistry();
  public readonly grants: PermissionGrantService;
  public readonly ui = new ApxUiBridge();
  public readonly gateway: ProviderGateway;
  private readonly kernel: ExecutionKernel;
  private readonly store: ApxStore;
  private readonly now: () => number;
  private readonly host: PluginHost;
  private readonly drainTimeoutMs: number;
  private readonly modules = new Map<string, ApxPluginModule>();
  private readonly contexts = new Map<string, ActivePluginContext>();
  private readonly runtimeByInstance = new Map<string, ProviderRuntime[]>();
  private readonly ownedTools = new Set<string>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly disposedInstances = new Set<string>();
  private readonly serviceValues = new Map<string, { value: unknown; instanceId: string }>();
  private readonly instanceById = new Map<string, PluginInstance>();
  private readonly artifactById = new Map<string, ArtifactRecord>();
  private readonly artifactByKey = new Map<string, ArtifactRecord>();
  private readonly generationIndexById = new Map<string, number>();
  private readonly requiredPermsCache = new WeakMap<PluginManifest, PermissionId[]>();
  private state: ApxPersistedState;

  constructor(options: SupervisorOptions) {
    this.kernel = options.kernel;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.host = options.host ?? new PluginHost();
    this.drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
    this.state = this.store.load();
    this.rebuildIndexes();
    this.grants = new PermissionGrantService(
      () => this.state.grants,
      (grants) => {
        this.state.grants = grants;
        this.persist();
      },
      this.now,
    );
    this.gateway = new ProviderGateway({
      kernel: this.kernel,
      registry: this.registry,
      grants: this.grants,
      now: this.now,
    });
  }

  private rebuildIndexes(): void {
    this.instanceById.clear();
    for (const instance of this.state.instances) {
      this.instanceById.set(instance.id, instance);
    }
    this.artifactById.clear();
    this.artifactByKey.clear();
    for (const record of this.state.artifacts) {
      this.artifactById.set(record.artifactId, record);
      this.artifactByKey.set(`${record.pluginId}\0${record.version}`, record);
    }
    this.generationIndexById.clear();
    for (let i = 0; i < this.state.generations.length; i++) {
      this.generationIndexById.set(this.state.generations[i].id, i);
    }
  }

  // ── Inventory ────────────────────────────────────────────────────────

  public listArtifacts(): ArtifactRecord[] {
    return this.state.artifacts.map((artifact) => structuredClone(artifact));
  }

  public listInstances(): PluginInstance[] {
    return this.state.instances.map((instance) => structuredClone(instance));
  }

  public getInstance(instanceId: string): PluginInstance | null {
    const instance = this.instanceById.get(instanceId);
    return instance ? structuredClone(instance) : null;
  }

  public getArtifactByKey(pluginId: string, version: string): PluginArtifact | null {
    const record = this.artifactByKey.get(`${pluginId}\0${version}`);
    if (!record) return null;
    return {
      id: `${record.pluginId}@${record.version}`,
      pluginId: record.pluginId,
      version: record.version,
      publisher: record.manifest.publisher,
      runtime: record.runtime,
      apiVersion: record.manifest.apiVersion,
      manifest: record.manifest,
      digest: record.digest,
      trust: record.trust,
      sealedAt: record.installedAt ?? record.updatedAt,
    };
  }

  public activeGeneration(): RegistryGeneration | null {
    return this.registry.activeGeneration();
  }

  public listGenerations(): RegistryGeneration[] {
    return this.registry.listGenerations();
  }

  public workflows(profile?: ProfileId): Array<{
    instanceId: string;
    pluginId: string;
    version: string;
    digest: string;
    workflow: DeclarativeWorkflow;
    scopePath: string;
  }> {
    const entries: Array<{
      instanceId: string;
      pluginId: string;
      version: string;
      digest: string;
      workflow: DeclarativeWorkflow;
      scopePath: string;
    }> = [];
    for (const instance of this.state.instances) {
      if (instance.status !== 'ACTIVE') continue;
      if (profile && instance.profile !== profile) continue;
      const artifact = this.getArtifactByKey(instance.pluginId, instance.version);
      const workflow = artifact?.manifest.workflow;
      if (!artifact || !workflow) continue;
      if (!workflow.profiles.includes(instance.profile)) continue;
      entries.push({
        instanceId: instance.id,
        pluginId: instance.pluginId,
        version: instance.version,
        digest: artifact.digest,
        workflow,
        scopePath: instance.scopePath,
      });
    }
    return entries;
  }

  public getWorkflowByInstance(instanceId: string): {
    instance: PluginInstance;
    artifact: PluginArtifact;
    workflow: DeclarativeWorkflow;
  } | null {
    const instance = this.instanceById.get(instanceId);
    if (!instance || instance.status !== 'ACTIVE') return null;
    const artifact = this.getArtifactByKey(instance.pluginId, instance.version);
    if (!artifact?.manifest.workflow) return null;
    return { instance, artifact, workflow: artifact.manifest.workflow };
  }

  // ── Install / permissions ────────────────────────────────────────────

  public registerModule(module: ApxPluginModule): { artifactId: string } {
    const created = createArtifact(module.manifest);
    if (!created.ok) throw new Error(created.errors.join('; '));
    this.modules.set(created.artifact.id, module);
    return { artifactId: created.artifact.id };
  }

  public async install(module: ApxPluginModule, options: InstallOptions): Promise<InstallResult> {
    const created = createArtifact(module.manifest);
    if (!created.ok) {
      return {
        ok: false,
        artifactId: '',
        instanceId: null,
        status: null,
        pendingPermissions: [],
        errors: created.errors,
        warnings: [],
      };
    }
    const artifact = created.artifact;
    const integrity = verifyArtifactIntegrity(artifact);
    if (!integrity.ok) {
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId: null,
        status: null,
        pendingPermissions: [],
        errors: integrity.errors,
        warnings: [],
      };
    }
    if (!isApxActiveInProfile(options.profile)) {
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId: null,
        status: null,
        pendingPermissions: [],
        errors: [`APX is not active in profile ${options.profile}; Chat mode does not load extensions`],
        warnings: [],
      };
    }
    const profile = profileFor(options.profile);
    if (!profile.runtimeTypes.includes(artifact.runtime)) {
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId: null,
        status: null,
        pendingPermissions: [],
        errors: [`runtime ${artifact.runtime} is not permitted in profile ${options.profile}`],
        warnings: [],
      };
    }
    if (!artifact.manifest.activation.profiles.includes(options.profile)) {
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId: null,
        status: null,
        pendingPermissions: [],
        errors: [`plugin is not activatable in profile ${options.profile}`],
        warnings: [],
      };
    }

    const targetScopePath = scopePath(options.scope);
    const existingRecord = this.artifactByKey.get(`${artifact.pluginId}\0${artifact.version}`);
    const instanceId = this.instanceIdFor(artifact.pluginId, targetScopePath, options.profile);
    const existingInstance = this.instanceById.get(instanceId);

    if (existingRecord) {
      if (existingRecord.digest !== artifact.digest) {
        return {
          ok: false,
          artifactId: artifact.id,
          instanceId: null,
          status: existingRecord.status,
          pendingPermissions: [],
          errors: [`${artifact.id} is already installed with a different digest; versions are immutable`],
          warnings: [],
        };
      }
      if (
        existingInstance &&
        existingInstance.pluginId === artifact.pluginId &&
        existingInstance.version === artifact.version &&
        existingInstance.scopePath === targetScopePath &&
        existingInstance.profile === options.profile
      ) {
        return {
          ok: existingRecord.status === 'INSTALLED',
          artifactId: existingRecord.artifactId,
          instanceId: existingInstance.id,
          status: existingRecord.status,
          pendingPermissions: this.pendingPermissions(existingInstance.id),
          errors: [],
          warnings: ['artifact is already installed in this scope'],
        };
      }
    }

    if (artifact.manifest.requires.plugins.length > 0) {
      const installedArtifacts = this.artifactObjects();
      const plan = resolveDependencyPlan(
        [...installedArtifacts.filter((candidate) => candidate.id !== artifact.id), artifact],
        [artifact.pluginId],
      );
      if (!plan.ok) {
        return {
          ok: false,
          artifactId: artifact.id,
          instanceId: null,
          status: 'FAILED',
          pendingPermissions: [],
          errors: [
            ...plan.errors,
            ...plan.missing.map((entry) => `missing dependency ${entry}`),
            ...plan.conflicts,
            ...plan.cycles.map((cycle) => `dependency cycle ${cycle.join(' -> ')}`),
          ],
          warnings: [],
        };
      }
    } else if (artifact.apiVersion !== APX_API_VERSION) {
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId: null,
        status: 'FAILED',
        pendingPermissions: [],
        errors: [`${artifact.pluginId}@${artifact.version} targets unsupported API ${artifact.apiVersion}`],
        warnings: [],
      };
    }

    if (existingInstance && existingInstance.version !== artifact.version) {
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId,
        status: existingRecord?.status ?? null,
        pendingPermissions: [],
        errors: [
          `${artifact.pluginId} is already installed at ${existingInstance.version} in this scope; use update instead`,
        ],
        warnings: [],
      };
    }

    const config = this.resolveConfig(artifact.manifest, options.config, options.sessionConfig);
    if (!config.ok) {
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId: null,
        status: null,
        pendingPermissions: [],
        errors: config.errors,
        warnings: [],
      };
    }

    const record: ArtifactRecord = existingRecord ?? {
      artifactId: artifact.id,
      pluginId: artifact.pluginId,
      version: artifact.version,
      digest: artifact.digest,
      trust: artifact.trust,
      runtime: artifact.runtime,
      status: 'DISCOVERED',
      manifest: artifact.manifest,
      installedAt: null,
      updatedAt: this.now(),
      error: null,
      provenance: artifact.manifest.provenance ?? { source: 'authored' },
    };
    this.upsertArtifactRecord(record);
    if (record.status === 'DISCOVERED' || record.status === 'FAILED' || record.status === 'QUARANTINED') {
      assertArtifactTransition(record.status, 'STAGED');
      record.status = 'STAGED';
    }
    record.updatedAt = this.now();
    this.modules.set(artifact.id, module);

    const required = this.requiredPermissions(artifact.manifest);
    const allowedPerms = allowedPermissionSet(options.profile);
    const profileAllowed: PermissionId[] = [];
    const blockedByProfile: PermissionId[] = [];
    for (const permission of required) {
      if (allowedPerms.has(permission)) profileAllowed.push(permission);
      else blockedByProfile.push(permission);
    }
    const pending = this.grants.pending({
      instanceId,
      scope: options.scope,
      profile: options.profile,
      required: profileAllowed,
    });
    if (blockedByProfile.length > 0) {
      assertArtifactTransition(record.status, 'FAILED');
      record.status = 'FAILED';
      record.error = `profile ${options.profile} does not allow ${blockedByProfile.join(', ')}`;
      record.updatedAt = this.now();
      this.persist();
      return {
        ok: false,
        artifactId: artifact.id,
        instanceId,
        status: record.status,
        pendingPermissions: blockedByProfile,
        errors: [record.error],
        warnings: [],
      };
    }

    if (record.status === 'STAGED') {
      assertArtifactTransition(record.status, 'VERIFIED');
      record.status = 'VERIFIED';
    }
    const instance: PluginInstance = {
      id: instanceId,
      artifactId: artifact.id,
      pluginId: artifact.pluginId,
      version: artifact.version,
      digest: artifact.digest,
      runtime: artifact.runtime,
      status: 'WAITING_FOR_DEPENDENCIES',
      enabled: false,
      scopePath: targetScopePath,
      profile: options.profile,
      config: config.value,
      configHash: hashContent(config.value),
      services: [],
      capabilityIds: artifact.manifest.provides.capabilities.map((contract) => contract.id),
      activatedAt: null,
      updatedAt: this.now(),
      error: null,
    };
    if (existingInstance) {
      const existingIndex = this.state.instances.indexOf(existingInstance);
      if (existingIndex >= 0) this.state.instances[existingIndex] = instance;
      else this.state.instances.push(instance);
    } else {
      this.state.instances.push(instance);
    }
    this.instanceById.set(instanceId, instance);

    const shouldAutoApprove = options.autoApproveHost === true && artifact.trust === 'host';
    let status: ArtifactRecord['status'] = 'STAGED';
    if (record.status === 'INSTALLED') status = 'INSTALLED';
    else if (pending.length === 0 || shouldAutoApprove) {
      if (shouldAutoApprove) {
        for (const permission of pending) {
          this.grants.grant({
            instanceId,
            pluginId: artifact.pluginId,
            permission,
            scopePath: instance.scopePath,
            grantedBy: 'host:auto',
          });
        }
      }
      assertArtifactTransition(record.status, 'INSTALLED');
      record.status = 'INSTALLED';
      record.installedAt = this.now();
      status = 'INSTALLED';
    }
    record.updatedAt = this.now();
    this.persist();

    return {
      ok: status === 'INSTALLED',
      artifactId: artifact.id,
      instanceId,
      status,
      pendingPermissions: status === 'INSTALLED' ? [] : pending,
      errors: [],
      warnings: [],
    };
  }

  /** Human review: grants exactly the manifest's required permissions. */
  public approveInstance(instanceId: string, principal: string): { ok: boolean; pending: PermissionId[] } {
    const instance = this.instanceById.get(instanceId);
    if (!instance) return { ok: false, pending: [] };
    const record = this.artifactById.get(instance.artifactId);
    if (!record) return { ok: false, pending: [] };
    const required = this.requiredPermissions(record.manifest);
    const allowedPerms = allowedPermissionSet(instance.profile);
    const blocked = required.filter((permission) => !allowedPerms.has(permission));
    if (blocked.length > 0) return { ok: false, pending: blocked };
    for (const permission of required) {
      this.grants.grant({
        instanceId,
        pluginId: instance.pluginId,
        permission,
        scopePath: instance.scopePath,
        grantedBy: principal,
        approvalRef: `review:${instance.artifactId}`,
      });
    }
    if (record.status === 'STAGED' || record.status === 'VERIFIED') {
      assertArtifactTransition(record.status, 'INSTALLED');
      record.status = 'INSTALLED';
      record.installedAt = this.now();
      record.updatedAt = this.now();
    }
    this.persist();
    return { ok: true, pending: this.pendingPermissions(instanceId) };
  }

  public pendingPermissions(instanceId: string): PermissionId[] {
    const instance = this.instanceById.get(instanceId);
    if (!instance) return [];
    const record = this.artifactById.get(instance.artifactId);
    if (!record) return [];
    return this.grants.pending({
      instanceId,
      scope: this.scopeForPath(instance.scopePath),
      profile: instance.profile,
      required: this.requiredPermissions(record.manifest),
    });
  }

  public revokePermission(grantId: string): boolean {
    return this.grants.revoke(grantId);
  }

  public grantsFor(instanceId: string) {
    return this.grants.grantsFor(instanceId);
  }

  /** Configuration is validated on write; it takes effect on the next activation. */
  public configure(
    instanceId: string,
    patch: Record<string, unknown>,
  ): { ok: boolean; config?: Record<string, unknown>; errors: string[]; restartRequired: boolean } {
    const instance = this.instanceById.get(instanceId);
    if (!instance) return { ok: false, errors: ['unknown instance'], restartRequired: false };
    const record = this.artifactById.get(instance.artifactId);
    if (!record) return { ok: false, errors: ['artifact is missing'], restartRequired: false };
    const merged = this.resolveConfig(record.manifest, { ...instance.config, ...patch });
    if (!merged.ok) return { ok: false, errors: merged.errors, restartRequired: false };
    const nextHash = hashContent(merged.value);
    const restartRequired = instance.status === 'ACTIVE' && nextHash !== instance.configHash;
    instance.config = merged.value;
    instance.configHash = nextHash;
    instance.updatedAt = this.now();
    this.persist();
    return {
      ok: true,
      config: merged.value,
      errors: [],
      restartRequired,
    };
  }

  // ── Activation ───────────────────────────────────────────────────────

  public async enable(instanceId: string): Promise<EnableResult> {
    return this.withLock(instanceId, async () => this.enableLocked(instanceId));
  }

  private async enableLocked(instanceId: string): Promise<EnableResult> {
    const instance = this.instanceById.get(instanceId);
    if (!instance) {
      return { ok: false, instanceId, status: 'FAILED', generationId: null, reasons: ['unknown instance'] };
    }
    if (instance.status === 'ACTIVE') {
      return {
        ok: true,
        instanceId,
        status: 'ACTIVE',
        generationId: this.activeGeneration()?.id ?? null,
        reasons: ['already active'],
      };
    }
    const record = this.artifactById.get(instance.artifactId);
    if (!record) {
      return { ok: false, instanceId, status: 'FAILED', generationId: null, reasons: ['artifact is missing'] };
    }
    if (record.status !== 'INSTALLED' && record.status !== 'DISABLED') {
      return {
        ok: false,
        instanceId,
        status: instance.status,
        generationId: null,
        reasons: [`artifact is ${record.status}; permission review is still pending`],
      };
    }
    const checks = this.activationChecks(instance, record);
    if (!checks.ok) {
      assertInstanceTransition(instance.status, 'WAITING_FOR_DEPENDENCIES');
      instance.status = 'WAITING_FOR_DEPENDENCIES';
      instance.error = checks.reasons.join('; ');
      instance.updatedAt = this.now();
      this.persist();
      return {
        ok: false,
        instanceId,
        status: instance.status,
        generationId: null,
        reasons: checks.reasons,
      };
    }

    assertInstanceTransition(instance.status, 'STARTING');
    instance.status = 'STARTING';
    instance.error = null;
    instance.updatedAt = this.now();
    this.persist();

    instance.configHash = hashContent(instance.config);
    let prepared: { runtimes: ProviderRuntime[]; context: ActivePluginContext } | null = null;
    try {
      prepared = await this.prepareInstance(instance, record, this.modules.get(instance.artifactId));
      this.assertCandidateCompleteness(instance, record, prepared.context);
      const generation = this.commitGeneration(
        [`enable ${instance.pluginId}@${instance.version}`],
        new Map(this.runtimeByInstance).set(instanceId, prepared.runtimes),
      );
      this.runtimeByInstance.set(instanceId, prepared.runtimes);
      this.contexts.set(instanceId, prepared.context);
      this.activateServices(instanceId, prepared.context);
      this.installUi(instance, prepared.context);
      this.disposedInstances.delete(instanceId);
      assertInstanceTransition(instance.status, 'ACTIVE');
      instance.status = 'ACTIVE';
      instance.enabled = true;
      instance.services = record.manifest.provides.services.map((service) => service.name);
      instance.activatedAt = this.now();
      instance.updatedAt = this.now();
      if (instance.configHash !== hashContent(instance.config)) instance.configHash = hashContent(instance.config);
      this.persist();
      return {
        ok: true,
        instanceId,
        status: 'ACTIVE',
        generationId: generation.id,
        reasons: [`activated in generation ${generation.id}`],
      };
    } catch (error) {
      if (prepared) {
        this.disposeCandidate(prepared);
      }
      assertInstanceTransition(instance.status, 'FAILED');
      instance.status = 'FAILED';
      instance.error = error instanceof Error ? error.message : String(error);
      instance.updatedAt = this.now();
      this.record('error', `activation of ${instance.pluginId}@${instance.version} failed`, {
        instanceId,
        error: instance.error,
      });
      this.persist();
      return {
        ok: false,
        instanceId,
        status: instance.status,
        generationId: this.activeGeneration()?.id ?? null,
        reasons: [instance.error],
      };
    }
  }

  /** Build providers and run plugin code in isolation; publishes nothing. */
  private async prepareInstance(
    instance: PluginInstance,
    record: ArtifactRecord,
    module: ApxPluginModule | undefined,
  ): Promise<{ runtimes: ProviderRuntime[]; context: ActivePluginContext }> {
    const manifest = record.manifest;
    if ((manifest.runtime === 'native' || manifest.runtime === 'developer') && !module?.apply) {
      throw new Error(`no host module is registered for ${record.artifactId}`);
    }
    if (manifest.runtime === 'external' && !module?.adapter) {
      throw new Error(`no external protocol adapter is registered for ${record.artifactId}`);
    }

    const context = new PluginContext(this.host.root);
    const cleanup: Array<() => void> = [];
    const candidates: CandidateProvider[] = [];
    const localServices = new Map<string, unknown>();
    const collectedCommands: Array<{ commandId: string; handler: UiCommandHandler }> = [];
    const config = structuredClone(instance.config);

    const api: ApxPluginApi = {
      instanceId: instance.id,
      pluginId: instance.pluginId,
      version: instance.version,
      profile: instance.profile,
      getService: <T,>(name: string): T => {
        if (!manifest.requires.services.includes(name)) {
          throw new Error(`plugin ${manifest.id} did not declare a dependency on service ${name}`);
        }
        if (localServices.has(name)) return localServices.get(name) as T;
        const service = this.serviceValues.get(name);
        if (!service) throw new Error(`service ${name} is not provided by an active plugin`);
        return service.value as T;
      },
      provideService: (name, value) => {
        if (!manifest.provides.services.some((service) => service.name === name)) {
          throw new Error(`plugin ${manifest.id} did not declare service ${name}`);
        }
        if (localServices.has(name)) throw new Error(`service ${name} is provided twice by ${manifest.id}`);
        const current = this.serviceValues.get(name);
        if (current && current.instanceId !== instance.id) {
          throw new Error(`service ${name} is already provided by ${current.instanceId}`);
        }
        // Staged locally: an update must not expose a half-prepared service,
        // and a failed candidate must not replace the live one.
        localServices.set(name, value);
      },
      config: <T extends Record<string, unknown>>() => structuredClone(config) as T,
      provideCapability: (contract, implementation, options = {}) => {
        const declared = manifest.provides.capabilities.find(
          (candidate) => candidate.id === contract.id && candidate.version === contract.version,
        );
        if (!declared) {
          throw new Error(`plugin ${manifest.id} provided undeclared capability ${contract.id}@${contract.version}`);
        }
        if (contractHash(declared) !== contractHash(contract)) {
          throw new Error(
            `plugin ${manifest.id} changed the reviewed contract of ${contract.id}@${contract.version}`,
          );
        }
        const validation = validateCapabilityContract(contract);
        if (!validation.ok) throw new Error(validation.errors.join('; '));
        if (candidates.some((candidate) => candidate.contract.id === contract.id)) {
          throw new Error(`plugin ${manifest.id} provided ${contract.id} twice`);
        }
        if (typeof implementation.execute !== 'function') {
          throw new Error(`implementation for ${contract.id} has no execute function`);
        }
        if ((contract.reconcilable ?? false) && typeof implementation.reconcile !== 'function') {
          throw new Error(`contract ${contract.id} is reconcilable but its implementation has no reconcile()`);
        }
        const priority = options.priority ?? 0.5;
        if (!Number.isFinite(priority) || priority < 0 || priority > 1) {
          throw new Error(`priority for ${contract.id} must be between 0 and 1`);
        }
        candidates.push({ contract, implementation, priority });
      },
      registerCommand: (commandId, handler) => {
        const declared = manifest.provides.ui.find(
          (contribution) => contribution.commandId === commandId || contribution.id === commandId,
        );
        if (!declared) throw new Error(`command ${commandId} is not declared in the manifest`);
        collectedCommands.push({ commandId, handler });
      },
      onDispose: (fn) => {
        cleanup.push(fn);
      },
      log: (level, message, detail) => {
        if (level === 'error') console.error(`[apx:${manifest.id}] ${message}`, detail ?? '');
        else if (level === 'warn') console.warn(`[apx:${manifest.id}] ${message}`, detail ?? '');
      },
    };

    try {
      if (module?.apply) {
        await module.apply(api);
      }
      if (manifest.runtime === 'external') {
        for (const contract of manifest.provides.capabilities) {
          candidates.push({
            contract,
            implementation: createExternalImplementation(manifest, contract, module!.adapter!),
            priority: 0.5,
          });
        }
      }
      for (const declared of manifest.provides.capabilities) {
        if (!candidates.some((candidate) => candidate.contract.id === declared.id)) {
          throw new Error(`plugin ${manifest.id} declared ${declared.id} but never provided an implementation`);
        }
      }
      for (const declared of manifest.provides.services) {
        if (!localServices.has(declared.name)) {
          throw new Error(`plugin ${manifest.id} declared service ${declared.name} but never provided it`);
        }
      }
      for (const contribution of manifest.provides.ui) {
        if (contribution.kind !== 'command' && contribution.kind !== 'context-menu') continue;
        const commandId = contribution.commandId ?? contribution.id;
        if (!collectedCommands.some((command) => command.commandId === commandId)) {
          throw new Error(`command ${commandId} was declared but no handler was registered`);
        }
      }
    } catch (error) {
      this.ui.unregister(instance.id);
      for (const dispose of [...cleanup].reverse()) {
        try {
          dispose();
        } catch {
          // Candidate cleanup must not mask the activation failure.
        }
      }
      context.dispose();
      throw error;
    }

    const runtimes: ProviderRuntime[] = candidates.map((candidate) => ({
      provider: {
        instanceId: instance.id,
        pluginId: manifest.id,
        pluginVersion: instance.version,
        artifactDigest: instance.digest,
        configHash: instance.configHash,
        runtime: manifest.runtime,
        capability: { id: candidate.contract.id, version: candidate.contract.version },
        provider: { id: `${manifest.id}:${candidate.contract.id}`, version: instance.version },
        kernelToolId: providerKernelToolId(manifest.id, candidate.contract.id, instance.version),
        contractHash: contractHash(candidate.contract),
        priority: candidate.priority,
      },
      contract: candidate.contract,
      implementation: candidate.implementation,
      health: {
        status: 'healthy',
        checkedAt: this.now(),
        invocations: 0,
        failures: 0,
        latencyMs: 0,
      },
      instanceStatus: 'ACTIVE',
      instanceScopePath: instance.scopePath,
      instanceScopeKind: this.scopeForPath(instance.scopePath).kind,
      profile: instance.profile,
      runtimeType: manifest.runtime,
    }));

    for (const runtime of runtimes) {
      if (runtime.implementation.healthCheck) {
        try {
          const health = runtime.implementation.healthCheck();
          runtime.health.status = health.status;
          runtime.health.detail = health.detail ?? null;
        } catch (error) {
          runtime.health.status = 'unavailable';
          runtime.health.detail = error instanceof Error ? error.message : String(error);
        }
      }
    }

    const apiContext: ActivePluginContext = {
      api,
      context,
      cleanup,
      services: [...localServices.entries()].map(([name, value]) => ({ name, value })),
      uiContributions: manifest.provides.ui,
      commands: collectedCommands,
    };
    return { runtimes, context: apiContext };
  }

  private assertCandidateCompleteness(
    instance: PluginInstance,
    record: ArtifactRecord,
    context: ActivePluginContext,
  ): void {
    if (context.uiContributions.length > 0) {
      const granted = this.grants.evaluate({
        instanceId: instance.id,
        scope: this.scopeForPath(instance.scopePath),
        profile: instance.profile,
        required: ['ui.contribute'],
      });
      if (!granted.allowed) {
        throw new Error('UI contributions require the ui.contribute permission');
      }
    }
    for (const contract of record.manifest.provides.capabilities) {
      if (!sideEffectAtMost(contract.sideEffect, profileFor(instance.profile).maxSideEffect)) {
        throw new Error(
          `capability ${contract.id} side effect ${contract.sideEffect} exceeds profile ${instance.profile}`,
        );
      }
      if (riskFor(contract) === 'critical' && contract.sideEffect !== 'destructive') {
        throw new Error(`capability ${contract.id} has inconsistent risk classification`);
      }
    }
  }

  private activationChecks(
    instance: PluginInstance,
    record: ArtifactRecord,
  ): { ok: boolean; reasons: string[] } {
    const reasons: string[] = [];
    const manifest = record.manifest;
    const profile = profileFor(instance.profile);
    if (!isApxActiveInProfile(instance.profile)) reasons.push(`APX is inactive in profile ${instance.profile}`);
    if (!profile.runtimeTypes.includes(record.runtime)) {
      reasons.push(`runtime ${record.runtime} is not permitted in profile ${instance.profile}`);
    }
    if (!manifest.activation.profiles.includes(instance.profile)) {
      reasons.push(`plugin is not activatable in profile ${instance.profile}`);
    }
    const scope = this.scopeForPath(instance.scopePath);
    const activationScopes = manifest.activation.scopes ?? profile.activationScopes;
    if (!activationScopes.includes(scope.kind)) {
      reasons.push(`plugin cannot be activated in a ${scope.kind} scope`);
    }
    if (record.status !== 'INSTALLED' && record.status !== 'DISABLED') {
      reasons.push(`artifact is ${record.status}`);
    }
    const pending = this.grants.pending({
      instanceId: instance.id,
      scope,
      profile: instance.profile,
      required: this.requiredPermissions(manifest),
    });
    if (pending.length > 0) reasons.push(`permissions are not granted: ${pending.join(', ')}`);

    for (const dependency of manifest.requires.plugins) {
      const installed = this.state.instances.find(
        (candidate) =>
          candidate.pluginId === dependency.id &&
          candidate.status === 'ACTIVE' &&
          candidate.scopePath === instance.scopePath,
      );
      if (!installed && !dependency.optional) reasons.push(`plugin dependency ${dependency.id} is not active`);
    }

    const reqServices = manifest.activation.requiresServices?.length
      ? [...manifest.requires.services, ...manifest.activation.requiresServices]
      : manifest.requires.services;
    const reqCapabilities = manifest.activation.requiresCapabilities?.length
      ? [...manifest.requires.capabilities, ...manifest.activation.requiresCapabilities]
      : manifest.requires.capabilities;

    if (reqServices.length > 0 || reqCapabilities.length > 0) {
      let stagedServices: Set<string> | null = null;
      let stagedCapabilities: Set<string> | null = null;
      const ensureStaged = () => {
        if (stagedServices && stagedCapabilities) return;
        stagedServices = new Set<string>();
        stagedCapabilities = new Set<string>();
        for (const runtimes of this.runtimeByInstance.values()) {
          for (const runtime of runtimes) {
            stagedCapabilities.add(runtime.provider.capability.id);
            const artifact = this.artifactByKey.get(
              `${runtime.provider.pluginId}\0${runtime.provider.pluginVersion}`,
            );
            for (const service of artifact?.manifest.provides.services ?? []) stagedServices.add(service.name);
          }
        }
      };

      for (const service of reqServices) {
        if (!this.registry.hasService(service)) {
          ensureStaged();
          if (!stagedServices!.has(service)) reasons.push(`required service ${service} is not active`);
        }
      }
      for (const capability of reqCapabilities) {
        if (!this.registry.hasCapability(capability)) {
          ensureStaged();
          if (!stagedCapabilities!.has(capability)) reasons.push(`required capability ${capability} is not active`);
        }
      }
    }
    return { ok: reasons.length === 0, reasons };
  }

  // ── Generation commit and disposal ───────────────────────────────────

  private commitGeneration(
    reasons: string[],
    runtimeByInstance: Map<string, ProviderRuntime[]>,
  ): RegistryGeneration {
    const providers: GenerationProvider[] = [];
    const allRuntimes: ProviderRuntime[] = [];
    const services: Array<{ name: string; instanceId: string; pluginId: string }> = [];
    const activeServiceNames = new Set<string>();
    const configHashes: Record<string, string> = {};
    for (const [instanceId, runtimes] of runtimeByInstance) {
      const instance = this.instanceById.get(instanceId);
      if (!instance) continue;
      configHashes[instanceId] = instance.configHash;
      for (const runtime of runtimes) {
        providers.push(runtime.provider);
        allRuntimes.push(runtime);
      }
      const artifact = this.artifactById.get(instance.artifactId);
      for (const service of artifact?.manifest.provides.services ?? []) {
        if (activeServiceNames.has(service.name)) {
          throw new Error(`service ${service.name} is provided by more than one active plugin`);
        }
        activeServiceNames.add(service.name);
        services.push({ name: service.name, instanceId, pluginId: instance.pluginId });
      }
    }

    const registered: string[] = [];
    try {
      for (const runtime of allRuntimes) {
        const toolId = runtime.provider.kernelToolId;
        if (this.ownedTools.has(toolId)) continue;
        const existing = this.kernel.tools.get(toolId);
        if (existing) {
          if (existing.descriptor.version !== runtime.provider.provider.version) {
            throw new Error(`kernel tool ${toolId} already exists with a different version`);
          }
          // A retained registration from a previous generation is identical.
          continue;
        }
        this.kernel.tools.register(this.gateway.createTool(runtime.provider, runtime.contract));
        registered.push(toolId);
      }
      const generation = this.registry.publish(
        {
          providers,
          services,
          configHashes,
          reason: reasons.join('; '),
          now: this.now(),
        },
        allRuntimes,
      );
      for (const toolId of registered) this.ownedTools.add(toolId);
      this.pruneTools(generation);
      this.rememberGeneration(generation);
      this.persist();
      return generation;
    } catch (error) {
      for (const toolId of registered) this.kernel.tools.unregister(toolId);
      throw error;
    }
  }

  /**
   * A tool that is no longer in the active generation is withdrawn unless a
   * live run pins it. Pinned tools stay registered for exactly those runs.
   */
  private pruneTools(generation: RegistryGeneration): void {
    const retiredTools: string[] = [];
    for (const toolId of this.ownedTools) {
      if (!this.registry.providerForGenerationTool(toolId)) retiredTools.push(toolId);
    }
    if (retiredTools.length === 0) return;
    const pinned = pinnedKernelToolIds(this.kernel.store);
    for (const toolId of retiredTools) {
      if (pinned.has(toolId)) continue;
      this.kernel.tools.unregister(toolId);
      this.ownedTools.delete(toolId);
      this.registry.releaseRetained(toolId);
    }
    void generation;
  }

  /** Called after runs finish so retained old-generation tools can be freed. */
  public releaseUnusedRetained(): number {
    const retiredTools: string[] = [];
    for (const toolId of this.ownedTools) {
      if (!this.registry.providerForGenerationTool(toolId)) retiredTools.push(toolId);
    }
    if (retiredTools.length === 0) return 0;
    const pinned = pinnedKernelToolIds(this.kernel.store);
    let released = 0;
    for (const toolId of retiredTools) {
      if (pinned.has(toolId)) continue;
      this.kernel.tools.unregister(toolId);
      this.ownedTools.delete(toolId);
      this.registry.releaseRetained(toolId);
      released += 1;
    }
    return released;
  }

  private disposeCandidate(candidate: { runtimes: ProviderRuntime[]; context: ActivePluginContext }): void {
    const instanceId = candidate.context.api.instanceId;
    this.ui.unregister(instanceId);
    for (const runtime of candidate.runtimes) {
      if (this.ownedTools.has(runtime.provider.kernelToolId)) {
        this.kernel.tools.unregister(runtime.provider.kernelToolId);
        this.ownedTools.delete(runtime.provider.kernelToolId);
      }
    }
    this.disposeContext(candidate.context);
  }

  /** Publish candidate services after a successful generation commit. */
  private activateServices(instanceId: string, context: ActivePluginContext): void {
    for (const service of context.services) {
      this.serviceValues.set(service.name, { value: service.value, instanceId });
    }
  }

  private disposeContext(context: ActivePluginContext): void {
    for (const service of context.services) {
      if (this.serviceValues.get(service.name)?.value === service.value) {
        this.serviceValues.delete(service.name);
      }
    }
    for (const cleanup of [...context.cleanup].reverse()) {
      try {
        cleanup();
      } catch (error) {
        this.record('warn', 'plugin cleanup threw', {
          instanceId: context.api.instanceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    context.cleanup.length = 0;
    try {
      context.context.dispose();
    } catch (error) {
      this.record('warn', 'plugin context disposal threw', {
        instanceId: context.api.instanceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  public async disable(instanceId: string): Promise<EnableResult> {
    return this.withLock(instanceId, async () => this.disableLocked(instanceId));
  }

  private async disableLocked(instanceId: string): Promise<EnableResult> {
    const instance = this.instanceById.get(instanceId);
    if (!instance) {
      return { ok: false, instanceId, status: 'FAILED', generationId: null, reasons: ['unknown instance'] };
    }
    if (instance.status === 'DISPOSED' || this.disposedInstances.has(instanceId)) {
      return {
        ok: true,
        instanceId,
        status: 'DISPOSED',
        generationId: this.activeGeneration()?.id ?? null,
        reasons: ['already disposed'],
      };
    }
    if (instance.status === 'ACTIVE' || instance.status === 'DRAINING') {
      if (instance.status === 'ACTIVE') assertInstanceTransition(instance.status, 'DRAINING');
      instance.status = 'DRAINING';
      instance.updatedAt = this.now();
      this.persist();
      const drained = await this.gateway.waitForDrain(instanceId, this.drainTimeoutMs);
      if (!drained) {
        this.record('warn', 'disposal proceeded with an invocation still in flight', { instanceId });
      }
    }

    const nextRuntimes = new Map(this.runtimeByInstance);
    nextRuntimes.delete(instanceId);
    let generationId = this.activeGeneration()?.id ?? null;
    try {
      // Publish first: from this point new invocations cannot resolve this
      // instance, even if disposal below were to fail.
      const generation = this.commitGeneration([`disable ${instance.pluginId}@${instance.version}`], nextRuntimes);
      generationId = generation.id;
      this.runtimeByInstance.delete(instanceId);
    } catch (error) {
      assertInstanceTransition(instance.status, 'FAILED');
      instance.status = 'FAILED';
      instance.error = error instanceof Error ? error.message : String(error);
      instance.updatedAt = this.now();
      this.persist();
      return { ok: false, instanceId, status: instance.status, generationId, reasons: [instance.error] };
    }

    const context = this.contexts.get(instanceId);
    if (context) {
      this.disposeContext(context);
      this.contexts.delete(instanceId);
    }
    this.ui.unregister(instanceId);
    assertInstanceTransition(instance.status, 'DISPOSED');
    instance.status = 'DISPOSED';
    instance.enabled = false;
    instance.services = [];
    instance.updatedAt = this.now();
    this.disposedInstances.add(instanceId);
    this.persist();
    return {
      ok: true,
      instanceId,
      status: instance.status,
      generationId,
      reasons: [`disposed; generation ${generationId}`],
    };
  }

  public async uninstall(instanceId: string): Promise<{ ok: boolean; reasons: string[] }> {
    const disabled = await this.disable(instanceId);
    if (!disabled.ok) return { ok: false, reasons: disabled.reasons };
    const instance = this.instanceById.get(instanceId);
    if (!instance) return { ok: true, reasons: ['instance already removed'] };
    const record = this.artifactById.get(instance.artifactId);
    if (record) {
      assertArtifactTransition(record.status, 'REMOVAL_PENDING');
      record.status = 'REMOVAL_PENDING';
      record.updatedAt = this.now();
      assertArtifactTransition(record.status, 'REMOVED');
      record.status = 'REMOVED';
      record.updatedAt = this.now();
    }
    this.instanceById.delete(instanceId);
    this.state.instances = this.state.instances.filter((candidate) => candidate.id !== instanceId);
    this.modules.delete(instance.artifactId);
    this.persist();
    return { ok: true, reasons: [`uninstalled ${instance.pluginId}@${instance.version}`] };
  }

  /**
   * Controlled update: candidate prepared in isolation, new generation
   * published atomically, old instance drained and disposed. A candidate that
   * fails leaves the previous generation and the previous version in place.
   */
  public async update(instanceId: string, module: ApxPluginModule): Promise<UpdateResult> {
    return this.withLock(instanceId, async () => this.updateLocked(instanceId, module));
  }

  private async updateLocked(instanceId: string, module: ApxPluginModule): Promise<UpdateResult> {
    const instance = this.instanceById.get(instanceId);
    if (!instance) {
      return { ok: false, instanceId, fromVersion: '', toVersion: '', generationId: null, status: 'ROLLED_BACK', reasons: ['unknown instance'] };
    }
    const fromVersion = instance.version;
    const created = createArtifact(module.manifest);
    if (!created.ok) {
      return { ok: false, instanceId, fromVersion, toVersion: '', generationId: null, status: 'ROLLED_BACK', reasons: created.errors };
    }
    const artifact = created.artifact;
    if (artifact.pluginId !== instance.pluginId) {
      return { ok: false, instanceId, fromVersion, toVersion: artifact.version, generationId: null, status: 'ROLLED_BACK', reasons: ['artifact id does not match the instance'] };
    }
    const previous = this.artifactById.get(instance.artifactId);
    if (!previous) {
      return { ok: false, instanceId, fromVersion, toVersion: artifact.version, generationId: null, status: 'ROLLED_BACK', reasons: ['current artifact is missing'] };
    }
    const review = reviewPermissions(artifact, this.getArtifactByKey(instance.pluginId, fromVersion));
    if (review.escalated.length > 0) {
      const scope = this.scopeForPath(instance.scopePath);
      for (const permission of review.escalated) {
        const granted = this.grants.evaluate({
          instanceId,
          scope,
          profile: instance.profile,
          required: [permission as PermissionId],
        });
        if (!granted.allowed) {
          return {
            ok: false,
            instanceId,
            fromVersion,
            toVersion: artifact.version,
            generationId: null,
            status: 'ROLLED_BACK',
            reasons: [`update requests a new permission (${permission}); host approval is required first`],
          };
        }
      }
    }
    const candidateRecord: ArtifactRecord = {
      artifactId: artifact.id,
      pluginId: artifact.pluginId,
      version: artifact.version,
      digest: artifact.digest,
      trust: artifact.trust,
      runtime: artifact.runtime,
      status: 'INSTALLED',
      manifest: artifact.manifest,
      installedAt: this.now(),
      updatedAt: this.now(),
      error: null,
      provenance: artifact.manifest.provenance ?? { source: 'authored' },
    };
    this.upsertArtifactRecord(candidateRecord);
    this.modules.set(artifact.id, module);

    const candidateInstance: PluginInstance = {
      ...instance,
      artifactId: artifact.id,
      version: artifact.version,
      digest: artifact.digest,
      configHash: hashContent(instance.config),
      updatedAt: this.now(),
    };
    let prepared: { runtimes: ProviderRuntime[]; context: ActivePluginContext } | null = null;
    try {
      prepared = await this.prepareInstance(candidateInstance, candidateRecord, module);
      this.assertCandidateCompleteness(candidateInstance, candidateRecord, prepared.context);
      const nextRuntimes = new Map(this.runtimeByInstance);
      nextRuntimes.set(instanceId, prepared.runtimes);
      const generation = this.commitGeneration(
        [`update ${instance.pluginId} ${fromVersion} -> ${artifact.version}`],
        nextRuntimes,
      );
      // New admissions now use the new generation; let the old implementation
      // finish its in-flight invocation before its context is disposed.
      await this.gateway.waitForDrain(instanceId, this.drainTimeoutMs);
      const oldContext = this.contexts.get(instanceId);
      this.runtimeByInstance.set(instanceId, prepared.runtimes);
      this.contexts.set(instanceId, prepared.context);
      this.activateServices(instanceId, prepared.context);
      if (oldContext) this.disposeContext(oldContext);
      this.installUi(candidateInstance, prepared.context);
      instance.artifactId = artifact.id;
      instance.version = artifact.version;
      instance.digest = artifact.digest;
      instance.configHash = hashContent(instance.config);
      instance.services = artifact.manifest.provides.services.map((service) => service.name);
      assertInstanceTransition(instance.status, 'ACTIVE');
      instance.status = 'ACTIVE';
      instance.enabled = true;
      instance.updatedAt = this.now();
      assertArtifactTransition(candidateRecord.status, 'INSTALLED');
      candidateRecord.status = 'INSTALLED';
      const oldRecord = this.artifactByKey.get(`${instance.pluginId}\0${fromVersion}`);
      if (oldRecord) {
        assertArtifactTransition(oldRecord.status, 'DISABLED');
        oldRecord.status = 'DISABLED';
        oldRecord.updatedAt = this.now();
      }
      this.persist();
      return {
        ok: true,
        instanceId,
        fromVersion,
        toVersion: artifact.version,
        generationId: generation.id,
        status: 'COMMITTED',
        reasons: [`activated ${artifact.id} in generation ${generation.id}`],
      };
    } catch (error) {
      if (prepared) this.disposeCandidate(prepared);
      this.artifactById.delete(artifact.id);
      this.artifactByKey.delete(`${artifact.pluginId}\0${artifact.version}`);
      this.state.artifacts = this.state.artifacts.filter((record) => record.artifactId !== artifact.id);
      this.persist();
      return {
        ok: false,
        instanceId,
        fromVersion,
        toVersion: artifact.version,
        generationId: this.activeGeneration()?.id ?? null,
        status: 'ROLLED_BACK',
        reasons: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  // ── Recovery ─────────────────────────────────────────────────────────

  /**
   * Restore installed configuration and activation state. A missing module or a
   * digest mismatch is reported and that instance fails closed; the rest of the
   * inventory still recovers.
   */
  public async recover(): Promise<{ ok: boolean; recovered: number; failed: number; reasons: string[] }> {
    const reasons: string[] = [];
    let recovered = 0;
    let failed = 0;
    for (const record of this.state.artifacts) {
      const artifact = this.getArtifactByKey(record.pluginId, record.version);
      if (!artifact) continue;
      const integrity = verifyArtifactIntegrity(artifact);
      if (!integrity.ok) {
        assertArtifactTransition(record.status, 'QUARANTINED');
        record.status = 'QUARANTINED';
        record.error = integrity.errors.join('; ');
        record.updatedAt = this.now();
        reasons.push(`${record.artifactId} quarantined: ${record.error}`);
        failed += 1;
      }
    }
    this.persist();
    const enabled = this.state.instances.filter((instance) => instance.enabled);
    const records = new Map(
      this.state.artifacts.map((record) => [record.artifactId, record] as const),
    );
    const order = this.orderInstancesByDependency(enabled, records);
    for (const instance of order) {
      const record = records.get(instance.artifactId);
      if (!record || record.status === 'QUARANTINED' || record.status === 'REMOVED') {
        assertInstanceTransition(instance.status, 'FAILED');
        instance.status = 'FAILED';
        instance.error = 'artifact is unavailable after recovery';
        instance.updatedAt = this.now();
        failed += 1;
        reasons.push(`${instance.pluginId}: ${instance.error}`);
        continue;
      }
      const module = this.modules.get(instance.artifactId);
      const checks = this.activationChecks(instance, record);
      if (!checks.ok) {
        assertInstanceTransition(instance.status, 'WAITING_FOR_DEPENDENCIES');
        instance.status = 'WAITING_FOR_DEPENDENCIES';
        instance.error = checks.reasons.join('; ');
        instance.updatedAt = this.now();
        failed += 1;
        reasons.push(`${instance.pluginId}: ${checks.reasons.join('; ')}`);
        continue;
      }
      if (instance.status === 'ACTIVE') {
        assertInstanceTransition(instance.status, 'DRAINING');
        instance.status = 'DRAINING';
        assertInstanceTransition(instance.status, 'DISPOSED');
        instance.status = 'DISPOSED';
      }
      assertInstanceTransition(instance.status, 'STARTING');
      instance.status = 'STARTING';
      try {
        const prepared = await this.prepareInstance(instance, record, module);
        this.runtimeByInstance.set(instance.id, prepared.runtimes);
        this.contexts.set(instance.id, prepared.context);
        assertInstanceTransition(instance.status, 'ACTIVE');
        instance.status = 'ACTIVE';
        instance.error = null;
        instance.activatedAt = this.now();
        instance.updatedAt = this.now();
        recovered += 1;
      } catch (error) {
        assertInstanceTransition(instance.status, 'FAILED');
        instance.status = 'FAILED';
        instance.error = error instanceof Error ? error.message : String(error);
        instance.updatedAt = this.now();
        failed += 1;
        reasons.push(`${instance.pluginId}: ${instance.error}`);
      }
    }
    if (this.runtimeByInstance.size > 0) {
      try {
        this.commitGeneration(['recovery'], this.runtimeByInstance);
        for (const [instanceId, context] of this.contexts) {
          const instance = this.instanceById.get(instanceId);
          if (instance?.status === 'ACTIVE') {
            this.activateServices(instanceId, context);
            this.installUi(instance, context);
          }
        }
      } catch (error) {
        reasons.push(`generation recovery failed: ${error instanceof Error ? error.message : String(error)}`);
        failed += 1;
      }
    }
    this.persist();
    return { ok: failed === 0, recovered, failed, reasons };
  }

  // ── Health / diagnostics ─────────────────────────────────────────────

  public health(): ApxHealthReport {
    const findings: ApxHealthFinding[] = [];
    const generation = this.activeGeneration();
    if (!generation) {
      findings.push({
        id: 'no-generation',
        severity: 'info',
        area: 'activation',
        message: 'no APX registry generation has been published',
      });
    }
    for (const instance of this.state.instances) {
      if (instance.status === 'FAILED') {
        findings.push({
          id: `instance-failed:${instance.id}`,
          severity: 'warning',
          area: 'activation',
          message: `${instance.pluginId}@${instance.version} is FAILED: ${instance.error ?? 'no reason recorded'}`,
        });
      }
      if (instance.status === 'WAITING_FOR_DEPENDENCIES') {
        findings.push({
          id: `instance-waiting:${instance.id}`,
          severity: 'info',
          area: 'activation',
          message: `${instance.pluginId}@${instance.version} is waiting: ${instance.error ?? 'dependencies unavailable'}`,
        });
      }
    }
    for (const runtime of this.registry.allRuntimes()) {
      if (runtime.health.status === 'unavailable') {
        findings.push({
          id: `provider-unavailable:${runtime.provider.kernelToolId}`,
          severity: 'warning',
          area: 'resolution',
          message: `${runtime.provider.provider.id} reports unavailable: ${runtime.health.detail ?? 'no detail'}`,
        });
      }
    }
    const revoked = this.state.grants.filter((grant) => grant.revokedAt !== null).length;
    const pending = this.state.instances.reduce(
      (total, instance) => total + this.pendingPermissions(instance.id).length,
      0,
    );
    if (pending > 0) {
      findings.push({
        id: 'pending-permissions',
        severity: 'info',
        area: 'inventory',
        message: `${pending} required permission(s) are awaiting host review`,
      });
    }
    for (const diagnostic of this.state.diagnostics.slice(-20)) {
      if (diagnostic.level === 'error') {
        findings.push({
          id: `diagnostic:${diagnostic.at}:${hashContent(diagnostic.message)}`,
          severity: 'warning',
          area: 'storage',
          message: diagnostic.message,
          detail: diagnostic.detail,
        });
      }
    }
    return {
      ok: !findings.some((finding) => finding.severity === 'critical'),
      checkedAt: this.now(),
      generationId: generation?.id ?? null,
      findings,
      metrics: {
        artifacts: this.state.artifacts.filter((artifact) => artifact.status !== 'REMOVED').length,
        instancesActive: this.state.instances.filter((instance) => instance.status === 'ACTIVE').length,
        instancesFailed: this.state.instances.filter((instance) => instance.status === 'FAILED').length,
        providers: generation?.providers.length ?? 0,
        revokedGrants: revoked,
        pendingPermissions: pending,
      },
    };
  }

  public diagnostics(): ApxPersistedState['diagnostics'] {
    return this.state.diagnostics.map((entry) => ({ ...entry }));
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  public scopeForPath(path: string): ScopeRef {
    return scopeFromPath(path);
  }

  private installUi(instance: PluginInstance, context: ActivePluginContext): void {
    if (context.uiContributions.length === 0 && context.commands.length === 0) return;
    this.ui.register(instance.id, instance.pluginId, context.uiContributions);
    for (const command of context.commands) {
      this.ui.registerCommand(instance.id, command.commandId, command.handler);
    }
  }

  /** Dependency-first order for recovery; unknown dependencies are reported later. */
  private orderInstancesByDependency(
    instances: readonly PluginInstance[],
    records: Map<string, ArtifactRecord>,
  ): PluginInstance[] {
    const byPlugin = new Map(instances.map((instance) => [instance.pluginId, instance]));
    const ordered: PluginInstance[] = [];
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (instance: PluginInstance): void => {
      if (done.has(instance.id)) return;
      if (visiting.has(instance.pluginId)) return;
      visiting.add(instance.pluginId);
      for (const dependency of records.get(instance.artifactId)?.manifest.requires.plugins ?? []) {
        const target = byPlugin.get(dependency.id);
        if (target) visit(target);
      }
      visiting.delete(instance.pluginId);
      done.add(instance.id);
      ordered.push(instance);
    };
    for (const instance of instances) visit(instance);
    return ordered;
  }

  private instanceIdFor(pluginId: string, path: string, profile: ProfileId): string {
    return `inst_${hashContent({ pluginId, scopePath: path, profile }).slice(0, 20)}`;
  }

  private requiredPermissions(manifest: PluginManifest): PermissionId[] {
    const cached = this.requiredPermsCache.get(manifest);
    if (cached) return cached;
    const all = new Set<PermissionId>(['capability.invoke']);
    for (const request of manifest.permissions) {
      if (request.required) all.add(request.permission);
    }
    for (const contract of manifest.provides.capabilities) {
      for (const perm of contract.requiredPermissions) all.add(perm);
    }
    const sorted = [...all].sort();
    this.requiredPermsCache.set(manifest, sorted);
    return sorted;
  }

  private artifactObjects(): PluginArtifact[] {
    return this.state.artifacts
      .filter((record) => record.status !== 'REMOVED')
      .map((record) => ({
        id: record.artifactId,
        pluginId: record.pluginId,
        version: record.version,
        publisher: record.manifest.publisher,
        runtime: record.runtime,
        apiVersion: record.manifest.apiVersion,
        manifest: record.manifest,
        digest: record.digest,
        trust: record.trust,
        sealedAt: record.installedAt ?? record.updatedAt,
      }));
  }

  private resolveConfig(
    manifest: PluginManifest,
    overrides: Record<string, unknown> = {},
    session: Record<string, unknown> = {},
  ): { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] } {
    const value: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(manifest.config)) {
      if (field.default !== undefined) value[key] = field.default;
    }
    const layers = [overrides, session];
    const errors: string[] = [];
    for (const layer of layers) {
      for (const [key, raw] of Object.entries(layer ?? {})) {
        const field = manifest.config[key];
        if (!field) {
          errors.push(`configuration key ${key} is not declared by the plugin`);
          continue;
        }
        const actual = typeof raw;
        const expected = field.type === 'number' ? 'number' : field.type;
        if (actual !== expected) {
          errors.push(`configuration ${key} must be a ${field.type}`);
          continue;
        }
        if (field.enum && !field.enum.some((candidate) => candidate === raw)) {
          errors.push(`configuration ${key} is not one of its declared values`);
          continue;
        }
        value[key] = raw;
      }
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
  }

  private upsertArtifactRecord(record: ArtifactRecord): void {
    const existing = this.artifactById.get(record.artifactId);
    if (existing) {
      const index = this.state.artifacts.indexOf(existing);
      if (index >= 0) this.state.artifacts[index] = record;
      else this.state.artifacts.push(record);
    } else {
      this.state.artifacts.push(record);
    }
    this.artifactById.set(record.artifactId, record);
    this.artifactByKey.set(`${record.pluginId}\0${record.version}`, record);
  }

  private rememberGeneration(generation: RegistryGeneration): void {
    const existingIndex = this.generationIndexById.get(generation.id);
    if (existingIndex !== undefined) {
      this.state.generations[existingIndex] = generation;
    } else {
      this.generationIndexById.set(generation.id, this.state.generations.length);
      this.state.generations.push(generation);
      if (this.state.generations.length > MAX_GENERATION_HISTORY) {
        this.state.generations = this.state.generations.slice(-MAX_GENERATION_HISTORY);
        this.generationIndexById.clear();
        for (let i = 0; i < this.state.generations.length; i++) {
          this.generationIndexById.set(this.state.generations[i].id, i);
        }
      }
    }
    this.state.activeGenerationId = generation.id;
  }

  private record(level: 'info' | 'warn' | 'error', message: string, detail?: Record<string, unknown>): void {
    this.state.diagnostics.push({ at: this.now(), level, message, detail });
    if (this.state.diagnostics.length > MAX_DIAGNOSTICS) {
      this.state.diagnostics = this.state.diagnostics.slice(-MAX_DIAGNOSTICS);
    }
  }

  private persist(): void {
    this.store.save(this.state);
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    this.locks.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** Diagnostics for tests and the UI: exact pins in the live generation. */
  public generationSummary(): {
    id: string;
    sequence: number;
    providers: Array<{ capabilityId: string; providerId: string; version: string; kernelToolId: string }>;
    services: string[];
    configHashes: Record<string, string>;
  } | null {
    const generation = this.activeGeneration();
    if (!generation) return null;
    return {
      id: generation.id,
      sequence: generation.sequence,
      providers: generation.providers.map((provider) => ({
        capabilityId: provider.capability.id,
        providerId: provider.provider.id,
        version: provider.provider.version,
        kernelToolId: provider.kernelToolId,
      })),
      services: generation.services.map((service) => service.name),
      configHashes: { ...generation.configHashes },
    };
  }

  /** For diagnostics only; never used in resolution decisions. */
  public runtimeVersions(): Record<string, string> {
    const versions: Record<string, string> = {
      api: APX_API_VERSION,
      runtime: APX_RUNTIME_VERSION,
      policy: APX_POLICY_VERSION,
    };
    for (const runtime of this.registry.allRuntimes()) {
      versions[runtime.provider.kernelToolId] = runtime.provider.provider.version;
    }
    return versions;
  }

  public effectDisposalCount(instanceId: string): number {
    return this.contexts.get(instanceId)?.cleanup.length ?? 0;
  }

  public manifestDigestOf(instanceId: string): string | null {
    const instance = this.instanceById.get(instanceId);
    if (!instance) return null;
    const record = this.artifactById.get(instance.artifactId);
    return record ? manifestDigest(record.manifest) : null;
  }
}
