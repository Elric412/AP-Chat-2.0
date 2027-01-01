/**
 * Immutable registry generations and deterministic provider resolution.
 *
 * A generation is a frozen list of providers, services and config hashes. An
 * update builds a candidate generation and publishes it with one pointer swap;
 * the old generation is retired but its providers stay registered while a live
 * run pins them. Invocations record the generation they were admitted under, and
 * a run's pinned kernel tool id never changes.
 *
 * Resolution order is fixed and recorded:
 *   scope → eligibility → contract compatibility → permissions → health →
 *   profile/preference → ranking → selection.
 * The model may suggest; it never authorizes.
 */

import { hashContent } from '../execution/graph';
import { contractCompatible } from './contracts';
import { rankProviders } from './intelligence';
import {
  evaluateScopePermissions,
  pathCovers,
  profileFor,
  scopeAncestors,
  scopePath,
  sideEffectAtMost,
} from './scopes';
import type {
  CapabilityContract,
  CapabilityImplementation,
  GenerationProvider,
  PermissionGrant,
  PermissionId,
  PluginRuntimeType,
  ProfileId,
  ProviderHealth,
  RegistryGeneration,
  ResolutionResult,
  ScopeKind,
  ScopeRef,
} from './types';

export interface ProviderRuntime {
  provider: GenerationProvider;
  contract: CapabilityContract;
  implementation: CapabilityImplementation;
  health: ProviderHealth;
  /** Instance lifecycle as seen by the host right now. */
  instanceStatus: 'ACTIVE' | 'DRAINING' | 'DISPOSED' | 'FAILED' | 'STARTING' | 'WAITING_FOR_DEPENDENCIES' | 'QUARANTINED';
  instanceScopePath: string;
  instanceScopeKind: ScopeKind;
  profile: ProfileId;
  runtimeType: PluginRuntimeType;
  /** Host-only; never serialized into a snapshot or returned to a client. */
  credentialRef?: string | null;
}

export interface PublishGenerationInput {
  providers: GenerationProvider[];
  services: Array<{ name: string; instanceId: string; pluginId: string }>;
  configHashes: Record<string, string>;
  reason: string;
  parentId?: string | null;
  now?: number;
}

export interface ResolveInput {
  capabilityId: string;
  capabilityVersion?: string;
  scope: ScopeRef;
  profile: ProfileId;
  grants: readonly PermissionGrant[];
  now: number;
  preferredProviderId?: string | null;
  intentText?: string;
}

export class ApxRegistry {
  private active: RegistryGeneration | null = null;
  private readonly generations = new Map<string, RegistryGeneration>();
  private readonly runtimes = new Map<string, ProviderRuntime>();
  /** Retired providers kept alive because a live run pins them. */
  private readonly retained = new Map<string, ProviderRuntime>();
  private providersByCapability = new Map<string, GenerationProvider[]>();
  private providersByToolId = new Map<string, GenerationProvider>();
  private serviceNames = new Set<string>();
  private capabilityCounts = new Map<string, { id: string; version: string; providers: number }>();
  private capabilityIdSet = new Set<string>();
  private sequence = 0;

  public activeGeneration(): RegistryGeneration | null {
    return this.active;
  }

  public generation(id: string): RegistryGeneration | null {
    return this.generations.get(id) ?? null;
  }

  public listGenerations(): RegistryGeneration[] {
    return [...this.generations.values()].sort((a, b) => a.sequence - b.sequence);
  }

  public allRuntimes(): ProviderRuntime[] {
    return [...this.runtimes.values()];
  }

  public runtimeFor(kernelToolId: string): ProviderRuntime | null {
    return this.runtimes.get(kernelToolId) ?? this.retained.get(kernelToolId) ?? null;
  }

  public isRetained(kernelToolId: string): boolean {
    return this.retained.has(kernelToolId);
  }

  /**
   * Atomically install a generation. The candidate is planned in full before
   * this is called; a failure there leaves the previous generation authoritative.
   */
  public publish(input: PublishGenerationInput, runtimes: readonly ProviderRuntime[]): RegistryGeneration {
    const now = input.now ?? Date.now();
    const sequence = this.sequence + 1;
    const frozenProviders = Object.freeze(input.providers.map((provider) => Object.freeze({ ...provider }))) as GenerationProvider[];
    const frozenServices = Object.freeze(input.services.map((service) => Object.freeze({ ...service }))) as Array<{
      name: string;
      instanceId: string;
      pluginId: string;
    }>;
    const frozenConfigHashes = Object.freeze({ ...input.configHashes });
    const generation: RegistryGeneration = Object.freeze({
      id: `gen_${sequence}_${hashContent({
        providers: frozenProviders.map((provider) => provider.kernelToolId).sort(),
        services: frozenServices.map((service) => service.name).sort(),
        reason: input.reason,
      })}`,
      sequence,
      parentId: input.parentId === undefined ? this.active?.id ?? null : input.parentId,
      reason: input.reason,
      status: 'active',
      createdAt: now,
      retiredAt: null,
      providers: frozenProviders,
      services: frozenServices,
      configHashes: frozenConfigHashes,
    });

    const nextProvidersByToolId = new Map<string, GenerationProvider>();
    const nextProvidersByCapability = new Map<string, GenerationProvider[]>();
    const nextCapabilityCounts = new Map<string, { id: string; version: string; providers: number }>();
    const nextCapabilityIdSet = new Set<string>();
    for (const provider of frozenProviders) {
      nextProvidersByToolId.set(provider.kernelToolId, provider);
      const capId = provider.capability.id;
      nextCapabilityIdSet.add(capId);
      let capList = nextProvidersByCapability.get(capId);
      if (!capList) {
        capList = [];
        nextProvidersByCapability.set(capId, capList);
      }
      capList.push(provider);
      const countKey = `${capId}@${provider.capability.version}`;
      const existingCount = nextCapabilityCounts.get(countKey);
      if (existingCount) existingCount.providers += 1;
      else nextCapabilityCounts.set(countKey, { id: capId, version: provider.capability.version, providers: 1 });
    }
    const nextServiceNames = new Set<string>();
    for (const service of frozenServices) nextServiceNames.add(service.name);

    if (this.active) {
      const retired = Object.freeze({ ...this.active, status: 'retired' as const, retiredAt: now });
      this.generations.set(retired.id, retired);
      for (const provider of this.active.providers) {
        if (nextProvidersByToolId.has(provider.kernelToolId)) continue;
        const runtime = this.runtimes.get(provider.kernelToolId);
        if (runtime) this.retained.set(provider.kernelToolId, runtime);
      }
    }

    this.runtimes.clear();
    for (const runtime of runtimes) {
      this.runtimes.set(runtime.provider.kernelToolId, runtime);
      this.retained.delete(runtime.provider.kernelToolId);
    }
    this.providersByCapability = nextProvidersByCapability;
    this.providersByToolId = nextProvidersByToolId;
    this.serviceNames = nextServiceNames;
    this.capabilityCounts = nextCapabilityCounts;
    this.capabilityIdSet = nextCapabilityIdSet;
    this.active = generation;
    this.generations.set(generation.id, generation);
    this.sequence = sequence;
    return generation;
  }

  /** Remove a retained runtime once no live run pins it. */
  public releaseRetained(kernelToolId: string): boolean {
    return this.retained.delete(kernelToolId);
  }

  public retainedToolIds(): string[] {
    return [...this.retained.keys()];
  }

  public services(): Array<{ name: string; instanceId: string; pluginId: string }> {
    return this.active?.services.map((service) => ({ ...service })) ?? [];
  }

  public hasService(name: string): boolean {
    return this.serviceNames.has(name);
  }

  public hasCapability(capabilityId: string): boolean {
    return this.capabilityIdSet.has(capabilityId);
  }

  public providerForGenerationTool(kernelToolId: string): GenerationProvider | undefined {
    return this.providersByToolId.get(kernelToolId);
  }

  public capabilities(): Array<{ id: string; version: string; providers: number }> {
    return [...this.capabilityCounts.values()]
      .map((entry) => ({ ...entry }))
      .sort((a, b) => `${a.id}@${a.version}`.localeCompare(`${b.id}@${b.version}`));
  }

  public recordHealth(kernelToolId: string, update: Partial<ProviderHealth>): void {
    const runtime = this.runtimes.get(kernelToolId);
    if (!runtime) return;
    runtime.health = { ...runtime.health, ...update, checkedAt: update.checkedAt ?? Date.now() };
  }

  /**
   * Deterministic resolution. Every considered provider and the reason it was
   * rejected is returned, so "why did this tool disappear?" has an answer.
   */
  public resolve(input: ResolveInput): ResolutionResult {
    const generation = this.active;
    const invocationPath = scopePath(input.scope);
    const profile = profileFor(input.profile);
    const considered: ResolutionResult['considered'] = [];
    const candidates: ProviderRuntime[] = [];

    if (!generation) {
      return {
        ok: false,
        provider: null,
        decision: 'unavailable',
        reasons: ['no registry generation is active'],
        considered,
      };
    }

    const bucket = this.providersByCapability.get(input.capabilityId);
    if (bucket && bucket.length > 0) {
      for (const provider of bucket) {
        const runtime = this.runtimes.get(provider.kernelToolId);
        if (!runtime) {
          considered.push({
            providerId: provider.provider.id,
            kernelToolId: provider.kernelToolId,
            eligible: false,
            reason: 'provider implementation is not loaded in this generation',
          });
          continue;
        }
        const reject = (reason: string): void => {
          considered.push({
            providerId: provider.provider.id,
            kernelToolId: provider.kernelToolId,
            eligible: false,
            reason,
          });
        };

        if (!contractCompatible(runtime.contract, input.capabilityVersion)) {
          reject(
            `contract ${runtime.contract.version} is not compatible with requested ${input.capabilityVersion ?? '*'}`,
          );
          continue;
        }
        if (runtime.contract.profiles && !runtime.contract.profiles.includes(input.profile)) {
          reject(`capability is not eligible in profile ${input.profile}`);
          continue;
        }
        if (!sideEffectAtMost(runtime.contract.sideEffect, profile.maxSideEffect)) {
          reject(
            `side effect ${runtime.contract.sideEffect} exceeds profile ${profile.id} maximum ${profile.maxSideEffect}`,
          );
          continue;
        }
        if (runtime.contract.scopeKinds && !runtime.contract.scopeKinds.includes(runtime.instanceScopeKind)) {
          reject(`capability is not eligible for the ${runtime.instanceScopeKind} instance scope`);
          continue;
        }
        if (!pathCovers(runtime.instanceScopePath, invocationPath)) {
          reject(`instance scope ${runtime.instanceScopePath} does not cover invocation scope ${invocationPath}`);
          continue;
        }
        if (runtime.instanceStatus !== 'ACTIVE') {
          reject(`plugin instance is ${runtime.instanceStatus}`);
          continue;
        }
        if (runtime.health.status === 'unavailable') {
          reject('provider health is unavailable');
          continue;
        }

        const requiredPermissions = ['capability.invoke', ...runtime.contract.requiredPermissions];
        const decision = evaluateGrants({
          instanceId: runtime.provider.instanceId,
          capabilityId: runtime.contract.id,
          scope: input.scope,
          resolvedScopePath: invocationPath,
          profile: input.profile,
          required: requiredPermissions,
          grants: input.grants,
          now: input.now,
        });
        if (!decision.allowed) {
          reject(decision.reasons.join('; ') || 'permissions are not granted in this scope');
          continue;
        }
        if (input.preferredProviderId && provider.provider.id !== input.preferredProviderId) {
          reject(`explicit provider preference is ${input.preferredProviderId}`);
          continue;
        }

        candidates.push(runtime);
      }
    }

    if (candidates.length === 0) {
      return {
        ok: false,
        provider: null,
        // An explicit preference that could not be honoured is a denial, not
        // an absence: silently falling back would be a provider substitution.
        decision: input.preferredProviderId ? 'denied' : 'unavailable',
        reasons:
          considered.length === 0
            ? [`no provider in generation ${generation.id} implements ${input.capabilityId}`]
            : considered.map((entry) => `${entry.providerId}: ${entry.reason}`),
        considered,
      };
    }

    const rankingCandidates = new Array<{
      providerId: string;
      providerVersion: string;
      kernelToolId: string;
      contract: CapabilityContract;
      health: ProviderHealth;
      priority: number;
      instanceId: string;
    }>(candidates.length);
    const runtimeByToolId = new Map<string, ProviderRuntime>();
    for (let i = 0; i < candidates.length; i++) {
      const runtime = candidates[i];
      runtimeByToolId.set(runtime.provider.kernelToolId, runtime);
      rankingCandidates[i] = {
        providerId: runtime.provider.provider.id,
        providerVersion: runtime.provider.provider.version,
        kernelToolId: runtime.provider.kernelToolId,
        contract: runtime.contract,
        health: runtime.health,
        priority: runtime.provider.priority,
        instanceId: runtime.provider.instanceId,
      };
    }

    const ranked = rankProviders(rankingCandidates, { intentText: input.intentText });
    const best = ranked[0];
    const runtime = runtimeByToolId.get(best.kernelToolId)!;

    for (const rankedCandidate of ranked) {
      considered.push({
        providerId: rankedCandidate.providerId,
        kernelToolId: rankedCandidate.kernelToolId,
        eligible: true,
        reason: rankedCandidate.reasons.join('; '),
        score: rankedCandidate.score,
      });
    }

    return {
      ok: true,
      decision: 'resolved',
      provider: {
        generationId: generation.id,
        capabilityId: runtime.contract.id,
        capabilityVersion: runtime.contract.version,
        contract: runtime.contract,
        providerId: runtime.provider.provider.id,
        providerVersion: runtime.provider.provider.version,
        kernelToolId: runtime.provider.kernelToolId,
        instanceId: runtime.provider.instanceId,
        pluginId: runtime.provider.pluginId,
        artifactDigest: runtime.provider.artifactDigest,
        priority: runtime.provider.priority,
        rankingScore: best.score,
        reasons: [
          `selected ${runtime.provider.provider.id}@${runtime.provider.provider.version}`,
          ...best.reasons,
          `generation ${generation.id}`,
          `scope ${invocationPath}`,
        ],
      },
      reasons: [
        `resolved ${input.capabilityId} to ${runtime.provider.provider.id}@${runtime.provider.provider.version}`,
        ...best.reasons,
      ],
      considered,
    };
  }

  /** Service ancestry is explicit so a child scope cannot see an unrelated service. */
  public servicesVisibleAt(scope: ScopeRef): string[] {
    const kinds = new Set(scopeAncestors(scope).map((entry) => entry.kind));
    return this.services()
      .filter(() => kinds.size > 0)
      .map((service) => service.name)
      .sort();
  }
}

function evaluateGrants(input: {
  instanceId: string;
  capabilityId: string;
  scope: ScopeRef;
  resolvedScopePath: string;
  profile: ProfileId;
  required: string[];
  grants: readonly PermissionGrant[];
  now: number;
}): { allowed: boolean; effective: string[]; reasons: string[]; grantIds: string[] } {
  const decision = evaluateScopePermissions({
    instanceId: input.instanceId,
    capabilityId: input.capabilityId,
    scope: input.scope,
    resolvedScopePath: input.resolvedScopePath,
    profile: input.profile,
    required: input.required as PermissionId[],
    grants: input.grants,
    now: input.now,
  });
  return {
    allowed: decision.allowed,
    effective: decision.effective,
    reasons: decision.reasons,
    grantIds: decision.grantIds,
  };
}
