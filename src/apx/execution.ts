/**
 * The host execution bridge.
 *
 * Every APX capability invocation becomes a kernel tool invocation. That is the
 * whole point: authorization, approvals, idempotency keys, fencing, durable
 * attempts, reconciliation, verification and replay are the kernel's existing
 * responsibility, and APX adds no second execution path.
 *
 * The provider tool revalidates at execution time — not just when the run was
 * created — because a grant may be revoked or an instance disabled between
 * admission and dispatch. It fails closed if the run has no APX snapshot.
 */

import { ExecutionKernel } from '../execution/kernel';
import type { ExecutionStore } from '../execution/store';
import { ToolError } from '../execution/tools';
import type {
  AttemptRecord,
  ExecutableTool,
  RunStatus,
  ToolDescriptor,
  ToolInvocationContext,
  ToolOutcome,
} from '../execution/types';
import { contractSchemaFingerprint, validateJsonSchema, toolDescriptorFor } from './contracts';
import type { PermissionGrantService } from './grants';
import type { ApxRegistry, ProviderRuntime } from './registry';
import { evaluateScopePermissions, scopeFromPath, scopePath } from './scopes';
import type {
  ApxExecutionSnapshot,
  CapabilityContract,
  GenerationProvider,
  PermissionId,
  ProfileId,
  RegistryGeneration,
  ResolvedProvider,
  ScopeRef,
} from './types';
import { APX_POLICY_VERSION, APX_RUNTIME_VERSION, APX_SNAPSHOT_VERSION } from './types';

const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'CREATED',
  'READY',
  'RUNNING',
  'WAITING',
  'SUSPENDED',
  'NEEDS_ATTENTION',
];

export interface ProviderGatewayOptions {
  kernel: ExecutionKernel;
  registry: ApxRegistry;
  grants: PermissionGrantService;
  now?: () => number;
  /** Called after every provider invocation settles; used for health and UI. */
  onInvocation?: (info: {
    kernelToolId: string;
    capabilityId: string;
    instanceId: string;
    ok: boolean;
    latencyMs: number;
  }) => void;
}

export class ProviderGateway {
  private readonly kernel: ExecutionKernel;
  private readonly registry: ApxRegistry;
  private readonly grants: PermissionGrantService;
  private readonly now: () => number;
  private readonly onInvocation?: ProviderGatewayOptions['onInvocation'];
  private readonly inFlight = new Map<string, number>();
  private readonly inFlightInstances = new Map<string, number>();
  private readonly snapshots = new Map<string, ApxExecutionSnapshot>();

  constructor(options: ProviderGatewayOptions) {
    this.kernel = options.kernel;
    this.registry = options.registry;
    this.grants = options.grants;
    this.now = options.now ?? Date.now;
    this.onInvocation = options.onInvocation;
  }

  public inFlightCount(instanceId: string): number {
    return this.inFlightInstances.get(instanceId) ?? 0;
  }

  /** Bounded drain used by disable/update before disposal. */
  public async waitForDrain(instanceId: string, timeoutMs = 5_000): Promise<boolean> {
    const deadline = this.now() + timeoutMs;
    while (this.inFlightCount(instanceId) > 0) {
      if (this.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return true;
  }

  public createTool(provider: GenerationProvider, contract: CapabilityContract): ExecutableTool {
    const descriptor: ToolDescriptor = toolDescriptorFor(contract, {
      pluginId: provider.pluginId,
      providerVersion: provider.provider.version,
    });
    const tool: ExecutableTool = {
      descriptor,
      execute: (input, ctx) => this.execute(provider, input, ctx),
    };
    if (contract.reconcilable) {
      tool.reconcile = async (logicalActionId, input, ctx) => {
        const runtime = this.registry.runtimeFor(provider.kernelToolId);
        if (!runtime?.implementation.reconcile) {
          return { state: 'unknown' };
        }
        const result = await runtime.implementation.reconcile(
          logicalActionId,
          input,
          this.toInvocationContext(runtime, ctx),
        );
        if (result.state !== 'succeeded' || !result.output) return result;
        const validation = validateJsonSchema(contract.output, result.output);
        if (!validation.ok) {
          // The outcome text is untrusted; an invalid shape cannot be recorded
          // as a successful reconciliation.
          return { state: 'unknown' };
        }
        return {
          ...result,
          output: { ok: true, result: result.output },
        };
      };
    }
    return tool;
  }

  public readSnapshot(runId: string): ApxExecutionSnapshot | null {
    const cached = this.snapshots.get(runId);
    if (cached) return cached;
    const snapshot = readApxSnapshot(this.kernel.store, runId);
    if (snapshot) this.snapshots.set(runId, snapshot);
    return snapshot;
  }

  private async execute(
    provider: GenerationProvider,
    input: Record<string, unknown>,
    ctx: ToolInvocationContext,
  ): Promise<ToolOutcome> {
    const runtime = this.registry.runtimeFor(provider.kernelToolId);
    if (!runtime) {
      throw new ToolError(
        `provider ${provider.provider.id}@${provider.provider.version} is not loaded; refusing to fabricate a result`,
        'policy_denied',
      );
    }
    if (runtime.provider.instanceId !== provider.instanceId) {
      throw new ToolError('provider identity does not match the registered instance', 'policy_denied');
    }

    const snapshot = this.readSnapshot(ctx.runId);
    if (!snapshot) {
      throw new ToolError('run has no APX execution snapshot; ungoverned invocation refused', 'policy_denied');
    }
    const pinned = snapshot.providers.find((entry) => entry.kernelToolId === provider.kernelToolId);
    if (!pinned) {
      throw new ToolError(
        `provider ${provider.kernelToolId} is not the provider pinned by this run's snapshot`,
        'policy_denied',
      );
    }
    if (runtime.instanceStatus !== 'ACTIVE') {
      throw new ToolError(
        `plugin instance ${runtime.provider.instanceId} is ${runtime.instanceStatus}; invocation refused`,
        'policy_denied',
      );
    }
    if (runtime.health.status === 'unavailable') {
      throw new ToolError(`provider ${provider.provider.id} is unhealthy`, 'policy_denied');
    }

    const scope = scopeFromPath(snapshot.scopePath);
    const required: PermissionId[] = [
      'capability.invoke',
      ...runtime.contract.requiredPermissions,
    ];
    const permission = evaluateScopePermissions({
      instanceId: runtime.provider.instanceId,
      capabilityId: runtime.contract.id,
      scope,
      resolvedScopePath: snapshot.scopePath,
      profile: snapshot.profile,
      required,
      grants: this.grants.grantsForInstanceReadonly(runtime.provider.instanceId),
      now: this.now(),
    });
    if (!permission.allowed) {
      throw new ToolError(
        `authorization denied at execution time: ${permission.reasons.join('; ') || permission.missing.join(', ')}`,
        'policy_denied',
      );
    }

    const inputValidation = validateJsonSchema(runtime.contract.input, input);
    if (!inputValidation.ok) {
      throw new ToolError(
        `input failed the capability contract: ${inputValidation.errors.join('; ')}`,
        'policy_denied',
      );
    }

    const active = this.inFlight.get(provider.kernelToolId) ?? 0;
    if (active >= runtime.contract.maxConcurrency) {
      throw new ToolError(
        `provider ${provider.provider.id} is at its concurrency limit (${runtime.contract.maxConcurrency})`,
        'transient',
      );
    }

    this.bump(provider, 1);
    const startedAt = this.now();
    try {
      const result = await runtime.implementation.execute(
        input,
        this.toInvocationContext(runtime, ctx),
      );
      const outputValidation = validateJsonSchema(runtime.contract.output, result.output);
      if (!outputValidation.ok) {
        throw new ToolError(
          `provider output failed the capability contract: ${outputValidation.errors.join('; ')}`,
        );
      }
      const latencyMs = this.now() - startedAt;
      this.recordHealth(provider, true, latencyMs);
      return {
        ok: true,
        output: {
          ok: true,
          result: result.output,
          ...(runtime.runtimeType === 'external' ? { untrusted: true } : {}),
        },
        externalRef: result.externalRef ?? null,
        artifacts: result.artifacts,
      };
    } catch (error) {
      this.recordHealth(provider, false, this.now() - startedAt);
      throw error;
    } finally {
      this.bump(provider, -1);
    }
  }

  private bump(provider: GenerationProvider, delta: number): void {
    const toolId = provider.kernelToolId;
    const next = Math.max(0, (this.inFlight.get(toolId) ?? 0) + delta);
    if (next === 0) this.inFlight.delete(toolId);
    else this.inFlight.set(toolId, next);
    const instanceId = provider.instanceId;
    const instanceNext = Math.max(0, (this.inFlightInstances.get(instanceId) ?? 0) + delta);
    if (instanceNext === 0) this.inFlightInstances.delete(instanceId);
    else this.inFlightInstances.set(instanceId, instanceNext);
  }

  private recordHealth(provider: GenerationProvider, ok: boolean, latencyMs: number): void {
    const runtime = this.registry.runtimeFor(provider.kernelToolId);
    if (!runtime) return;
    const invocations = runtime.health.invocations + 1;
    const failures = runtime.health.failures + (ok ? 0 : 1);
    const previous = runtime.health.latencyMs;
    const alpha = 0.3;
    const updated = {
      status:
        failures > 0 && failures / invocations > 0.5
          ? ('degraded' as const)
          : runtime.health.status === 'healthy'
            ? ('healthy' as const)
            : runtime.health.status,
      checkedAt: this.now(),
      invocations,
      failures,
      latencyMs: previous === 0 ? latencyMs : previous * (1 - alpha) + latencyMs * alpha,
    };
    this.registry.recordHealth(provider.kernelToolId, updated);
    this.onInvocation?.({
      kernelToolId: provider.kernelToolId,
      capabilityId: provider.capability.id,
      instanceId: provider.instanceId,
      ok,
      latencyMs,
    });
  }

  private toInvocationContext(runtime: ProviderRuntime, ctx: ToolInvocationContext) {
    return {
      invocationId: ctx.attemptId,
      runId: ctx.runId,
      nodeId: ctx.nodeId,
      capabilityId: runtime.contract.id,
      providerId: runtime.provider.provider.id,
      signal: ctx.signal,
      workspaceDir: ctx.workspaceDir,
      artifactDir: ctx.artifactDir,
      credentialRef: runtime.credentialRef ?? null,
      logger: (level: 'info' | 'warn' | 'error', message: string, detail?: Record<string, unknown>) => {
        if (level === 'error') console.error(`[apx:${runtime.provider.pluginId}] ${message}`, detail ?? '');
        else if (level === 'warn') console.warn(`[apx:${runtime.provider.pluginId}] ${message}`, detail ?? '');
      },
    };
  }
}

// ─── Snapshot helpers ──────────────────────────────────────────────────

export interface SnapshotBuildInput {
  runId: string;
  generation: RegistryGeneration;
  profile: ProfileId;
  scope: ScopeRef;
  workflow: { id: string; version: string; artifactDigest: string } | null;
  /** The plugin instance that owns the workflow, when it is an installed plugin. */
  workflowInstance?: ApxExecutionSnapshot['plugins'][number] | null;
  providers: readonly ResolvedProvider[];
  grants: ReturnType<PermissionGrantService['snapshotFor']>;
}

const generationProviderIndexCache = new WeakMap<
  RegistryGeneration,
  { len: number; byToolId: Map<string, GenerationProvider> }
>();

function providerIndexForGeneration(generation: RegistryGeneration): Map<string, GenerationProvider> {
  const cached = generationProviderIndexCache.get(generation);
  if (cached && cached.len === generation.providers.length) return cached.byToolId;
  const byToolId = new Map<string, GenerationProvider>();
  for (const provider of generation.providers) {
    byToolId.set(provider.kernelToolId, provider);
  }
  generationProviderIndexCache.set(generation, { len: generation.providers.length, byToolId });
  return byToolId;
}

export function buildApxSnapshot(input: SnapshotBuildInput): ApxExecutionSnapshot {
  let generationProviders: GenerationProvider[];
  if (input.providers.length <= 4) {
    const byToolId = providerIndexForGeneration(input.generation);
    generationProviders = [];
    const seenToolIds = new Set<string>();
    for (const selected of input.providers) {
      if (seenToolIds.has(selected.kernelToolId)) continue;
      seenToolIds.add(selected.kernelToolId);
      const match = byToolId.get(selected.kernelToolId);
      if (match) generationProviders.push(match);
    }
  } else {
    const selectedIds = new Set(input.providers.map((provider) => provider.kernelToolId));
    generationProviders = input.generation.providers.filter((provider) =>
      selectedIds.has(provider.kernelToolId),
    );
  }

  const instances = new Map<string, ApxExecutionSnapshot['plugins'][number]>();
  const capabilities = new Array<ApxExecutionSnapshot['capabilities'][number]>(generationProviders.length);
  const providers = new Array<ApxExecutionSnapshot['providers'][number]>(generationProviders.length);

  for (let i = 0; i < generationProviders.length; i++) {
    const provider = generationProviders[i];
    if (!instances.has(provider.instanceId)) {
      instances.set(provider.instanceId, {
        instanceId: provider.instanceId,
        pluginId: provider.pluginId,
        version: provider.pluginVersion,
        artifactDigest: provider.artifactDigest,
        configHash: provider.configHash,
        runtime: provider.runtime,
      });
    }
    capabilities[i] = {
      capabilityId: provider.capability.id,
      capabilityVersion: provider.capability.version,
      contractHash: provider.contractHash,
    };
    providers[i] = {
      capabilityId: provider.capability.id,
      providerId: provider.provider.id,
      providerVersion: provider.provider.version,
      kernelToolId: provider.kernelToolId,
      instanceId: provider.instanceId,
      artifactDigest: provider.artifactDigest,
    };
  }
  if (input.workflowInstance) instances.set(input.workflowInstance.instanceId, input.workflowInstance);

  const toolSchemaFingerprints: Record<string, string> = {};
  for (const provider of input.providers) {
    toolSchemaFingerprints[provider.kernelToolId] = contractSchemaFingerprint(provider.contract);
  }

  return {
    snapshotVersion: APX_SNAPSHOT_VERSION,
    apxRuntimeVersion: APX_RUNTIME_VERSION,
    policyVersion: APX_POLICY_VERSION,
    runId: input.runId,
    generationId: input.generation.id,
    profile: input.profile,
    scopePath: scopePath(input.scope),
    workflow: input.workflow,
    plugins: [...instances.values()],
    capabilities,
    providers,
    grants: input.grants,
    toolSchemaFingerprints,
  };
}

export function readApxSnapshot(reader: { listJournal(runId: string, sinceRunSeq?: number): Array<{ kind: string; payload: Record<string, unknown> }> }, runId: string): ApxExecutionSnapshot | null {
  const entries = reader.listJournal(runId).filter((entry) => entry.kind === 'apx_snapshot');
  const entry = entries[entries.length - 1];
  const snapshot = entry?.payload?.snapshot as ApxExecutionSnapshot | undefined;
  if (!snapshot) return null;
  if (snapshot.snapshotVersion !== APX_SNAPSHOT_VERSION) return null;
  if (!Array.isArray(snapshot.providers) || typeof snapshot.generationId !== 'string') return null;
  return snapshot;
}

/** Kernel tool ids still referenced by a non-terminal run. */
export function pinnedKernelToolIds(store: ExecutionStore, prefix = 'apx.'): Set<string> {
  const pinned = new Set<string>();
  const graphs = store.listLatestGraphsForStatuses([...ACTIVE_RUN_STATUSES], 5_000);
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      if (node.tool && node.tool.startsWith(prefix)) pinned.add(node.tool);
    }
  }
  return pinned;
}

/**
 * True when the attempt that ran (or is about to run) is still the provider the
 * snapshot pinned. Used by diagnostics and tests; never used to reroute a run.
 */
export function attemptMatchesSnapshot(attempt: AttemptRecord, snapshot: ApxExecutionSnapshot): boolean {
  return snapshot.providers.some(
    (provider) =>
      provider.kernelToolId === attempt.toolId && provider.providerVersion === attempt.toolVersion,
  );
}

export function snapshotSummary(snapshot: ApxExecutionSnapshot): Record<string, unknown> {
  return {
    generationId: snapshot.generationId,
    profile: snapshot.profile,
    scopePath: snapshot.scopePath,
    plugins: snapshot.plugins.map((plugin) => `${plugin.pluginId}@${plugin.version}`),
    providers: snapshot.providers.map(
      (provider) => `${provider.capabilityId}->${provider.providerId}@${provider.providerVersion}`,
    ),
    workflow: snapshot.workflow ? `${snapshot.workflow.id}@${snapshot.workflow.version}` : null,
  };
}
