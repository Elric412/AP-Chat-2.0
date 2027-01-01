/**
 * APX core contracts: manifests, dependencies, scopes, contracts, lifecycles,
 * generations, activation rollback, concurrent lifecycle operations and
 * idempotent disposal.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createArtifact, resolveDependencyPlan, verifyArtifactIntegrity } from '../apx/manifest';
import { validateManifest } from '../apx/manifest';
import { providerKernelToolId, toolDescriptorFor, validateCapabilityContract, validateJsonSchema } from '../apx/contracts';
import { satisfiesRange } from '../apx/contracts';
import {
  assertInstanceTransition,
  canTransitionInvocation,
  LifecycleError,
} from '../apx/lifecycle';
import {
  evaluateScopePermissions,
  narrowPermissions,
  profileFor,
  scopePath,
} from '../apx/scopes';
import { ApxRegistry, type ProviderRuntime } from '../apx/registry';
import {
  APP_SCOPE,
  ECHO_CONTRACT,
  RUN_SCOPE,
  cleanupApxHarnesses,
  createHarness,
  echoManifest,
  echoModule,
  failingDisposeModule,
  failingModule,
} from './apx-fixtures';
import type { PermissionGrant } from '../apx/types';

afterEach(cleanupApxHarnesses);

function grant(overrides: Partial<PermissionGrant> = {}): PermissionGrant {
  return {
    id: 'grant_test',
    instanceId: 'inst_test',
    pluginId: 'apx.echo',
    permission: 'capability.invoke',
    scopePath: scopePath(APP_SCOPE),
    capabilityId: null,
    grantedBy: 'tester',
    grantedAt: 0,
    expiresAt: null,
    revokedAt: null,
    approvalRef: null,
    ...overrides,
  };
}

function runtimeFor(version = '1.0.0'): ProviderRuntime {
  return {
    provider: {
      instanceId: 'inst_test',
      pluginId: 'apx.echo',
      pluginVersion: version,
      artifactDigest: `digest_${version}`,
      configHash: 'config_hash',
      runtime: 'native',
      capability: { id: 'apx.echo.transform', version },
      provider: { id: 'apx.echo:apx.echo.transform', version },
      kernelToolId: providerKernelToolId('apx.echo', 'apx.echo.transform', version),
      contractHash: `contract_${version}`,
      priority: 0.5,
    },
    contract: {
      ...echoManifestContract(),
      version,
    },
    implementation: { execute: async () => ({ output: { text: 'ok' } }) },
    health: { status: 'healthy', checkedAt: 0, invocations: 0, failures: 0, latencyMs: 0 },
    instanceStatus: 'ACTIVE',
    instanceScopePath: scopePath(APP_SCOPE),
    instanceScopeKind: 'application',
    profile: 'agent',
    runtimeType: 'native',
  };
}

function echoManifestContract() {
  return {
    id: 'apx.echo.transform',
    version: '1.0.0',
    description: 'echo',
    input: { type: 'object' as const, properties: { text: { type: 'string' } }, required: ['text'] },
    output: { type: 'object' as const, properties: { text: { type: 'string' } }, required: ['text'] },
    sideEffect: 'pure' as const,
    requiredPermissions: ['capability.invoke' as const],
    timeoutMs: 1000,
    maxConcurrency: 2,
    idempotent: true,
  };
}

describe('manifests and artifacts', () => {
  it('rejects unknown manifest keys and unsupported API versions', () => {
    const unknownKey = validateManifest({ ...echoManifest(), surprise: true });
    expect(unknownKey.ok).toBe(false);

    const badApi = validateManifest({ ...echoManifest(), apiVersion: 'apx/1' });
    expect(badApi.ok).toBe(false);
    expect(badApi.errors.some((error) => error.includes('apiVersion'))).toBe(true);
  });

  it('seals a digest and refuses a tampered artifact', () => {
    const created = createArtifact(echoManifest());
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.artifact.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyArtifactIntegrity(created.artifact).ok).toBe(true);

    const tampered = structuredClone(created.artifact);
    tampered.manifest.description = 'tampered after sealing';
    const verification = verifyArtifactIntegrity(tampered);
    expect(verification.ok).toBe(false);
    expect(verification.errors.some((error) => error.includes('digest'))).toBe(true);
  });

  it('requires declarative plugins to declare a workflow and a permission for every capability need', () => {
    const missingWorkflow = validateManifest({
      ...echoManifest(),
      runtime: 'declarative',
      provides: { services: [], capabilities: [], ui: [] },
      workflow: undefined,
    });
    expect(missingWorkflow.ok).toBe(false);

    const undeclaredPermission = validateManifest({
      ...echoManifest(),
      permissions: [],
      provides: {
        services: [],
        capabilities: [
          {
            ...echoManifestContract(),
            requiredPermissions: ['capability.invoke', 'fs.write'],
          },
        ],
        ui: [],
      },
    });
    expect(undeclaredPermission.ok).toBe(false);
    expect(undeclaredPermission.errors.some((error) => error.includes('fs.write'))).toBe(true);
  });

  it('detects dependency cycles instead of choosing an arbitrary order', () => {
    const cycleManifest = (id: string, dependency: string) => ({
      ...echoManifest(),
      id,
      publisher: 'local',
      activation: { profiles: ['agent'] },
      requires: { plugins: [{ id: dependency, version: '^1.0.0' }], services: [], capabilities: [] },
      provides: { services: [], capabilities: [], ui: [] },
      permissions: [{ permission: 'capability.invoke' as const, reason: 'test', required: true }],
    });
    const a = createArtifact(cycleManifest('cycle.a', 'cycle.b'));
    const b = createArtifact(cycleManifest('cycle.b', 'cycle.a'));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    const plan = resolveDependencyPlan([a.artifact, b.artifact], ['cycle.a']);
    expect(plan.ok).toBe(false);
    expect(plan.cycles.length).toBeGreaterThan(0);
  });

  it('understands the semver ranges the manifest schema publishes', () => {
    expect(satisfiesRange('1.2.3', '^1.0.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.0.0')).toBe(false);
    expect(satisfiesRange('1.2.9', '~1.2.0')).toBe(true);
    expect(satisfiesRange('1.3.0', '~1.2.0')).toBe(false);
    expect(satisfiesRange('1.2.3', '>=1.2.0')).toBe(true);
    expect(satisfiesRange('1.2.3', '2.0.0')).toBe(false);
  });
});

describe('capability contracts', () => {
  it('validates input and output schemas and rejects undeclared fields', () => {
    const contract = ECHO_CONTRACT;
    expect(validateJsonSchema(contract.input, { text: 'ok' }).ok).toBe(true);
    expect(validateJsonSchema(contract.input, { text: 4 }).ok).toBe(false);
    expect(validateJsonSchema(contract.input, { text: 'ok', extra: true }).ok).toBe(false);
    expect(validateCapabilityContract(contract).ok).toBe(true);
    expect(validateCapabilityContract({ ...contract, output: { type: 'string' } }).ok).toBe(false);
  });

  it('derives the kernel effect contract from the declared side effect', () => {
    const descriptor = toolDescriptorFor(echoManifestContract(), {
      pluginId: 'apx.echo',
      providerVersion: '1.0.0',
    });
    expect(descriptor.effect.kind).toBe('read_only');
    expect(descriptor.effect.safeToRetry).toBe('always');
    expect(descriptor.id).toBe('apx.apx_echo.apx_echo_transform.v1_0_0');

    const destructive = toolDescriptorFor(
      { ...echoManifestContract(), sideEffect: 'destructive', idempotent: false },
      { pluginId: 'apx.danger', providerVersion: '1.0.0' },
    );
    expect(destructive.effect.kind).toBe('non_idempotent_write');
    expect(destructive.alwaysRequiresApproval).toBe(true);
    expect(destructive.risk).toBe('critical');
  });
});

describe('scopes and permissions', () => {
  it('inherits a parent grant but cannot widen it', () => {
    const decision = evaluateScopePermissions({
      instanceId: 'inst_test',
      capabilityId: 'apx.echo.transform',
      scope: RUN_SCOPE,
      profile: 'agent',
      required: ['capability.invoke'],
      grants: [grant()],
      now: 10,
    });
    expect(decision.allowed).toBe(true);

    const widened = evaluateScopePermissions({
      instanceId: 'inst_test',
      capabilityId: 'apx.echo.transform',
      scope: RUN_SCOPE,
      profile: 'agent',
      required: ['capability.invoke', 'fs.write'],
      grants: [grant()],
      now: 10,
    });
    expect(widened.allowed).toBe(false);
    expect(widened.missing).toEqual(['fs.write']);

    const child = narrowPermissions(['capability.invoke'], ['capability.invoke', 'fs.write']);
    expect(child.ok).toBe(false);
  });

  it('ignores revoked, expired and profile-disallowed grants', () => {
    const revoked = evaluateScopePermissions({
      instanceId: 'inst_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      required: ['capability.invoke'],
      grants: [grant({ revokedAt: 5 })],
      now: 10,
    });
    expect(revoked.allowed).toBe(false);

    const expired = evaluateScopePermissions({
      instanceId: 'inst_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      required: ['capability.invoke'],
      grants: [grant({ expiresAt: 5 })],
      now: 10,
    });
    expect(expired.allowed).toBe(false);

    const chat = evaluateScopePermissions({
      instanceId: 'inst_test',
      scope: RUN_SCOPE,
      profile: 'chat',
      required: ['capability.invoke'],
      grants: [grant()],
      now: 10,
    });
    expect(chat.allowed).toBe(false);
    expect(profileFor('chat').apxActive).toBe(false);
  });
});

describe('lifecycles', () => {
  it('rejects an impossible transition instead of pretending it happened', () => {
    expect(() => assertInstanceTransition('ACTIVE', 'STARTING')).toThrow(LifecycleError);
    expect(canTransitionInvocation('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransitionInvocation('RUNNING', 'COMPLETED')).toBe(true);
  });
});

describe('registry generations and resolution', () => {
  it('publishes immutable generations and resolves only active providers', () => {
    const registry = new ApxRegistry();
    const v1 = runtimeFor('1.0.0');
    const first = registry.publish(
      { providers: [v1.provider], services: [], configHashes: {}, reason: 'first', now: 1 },
      [v1],
    );
    const firstResolution = registry.resolve({
      capabilityId: 'apx.echo.transform',
      scope: RUN_SCOPE,
      profile: 'agent',
      grants: [grant()],
      now: 10,
    });
    expect(firstResolution.ok).toBe(true);
    expect(firstResolution.provider?.providerVersion).toBe('1.0.0');
    expect(first.status).toBe('active');

    const v2 = runtimeFor('1.1.0');
    const second = registry.publish(
      { providers: [v2.provider], services: [], configHashes: {}, reason: 'second', now: 2 },
      [v2],
    );
    expect(registry.activeGeneration()!.id).toBe(second.id);
    expect(registry.generation(first.id)!.status).toBe('retired');
    // The old runtime is retained for runs that pinned it, not deleted.
    expect(registry.runtimeFor(v1.provider.kernelToolId)).not.toBeNull();
    const secondResolution = registry.resolve({
      capabilityId: 'apx.echo.transform',
      scope: RUN_SCOPE,
      profile: 'agent',
      grants: [grant()],
      now: 11,
    });
    expect(secondResolution.provider?.providerVersion).toBe('1.1.0');
  });

  it('denies explicitly preferred providers that are not eligible', () => {
    const registry = new ApxRegistry();
    const only = runtimeFor('1.0.0');
    registry.publish(
      { providers: [only.provider], services: [], configHashes: {}, reason: 'first', now: 1 },
      [only],
    );
    const result = registry.resolve({
      capabilityId: 'apx.echo.transform',
      scope: RUN_SCOPE,
      profile: 'agent',
      grants: [grant()],
      now: 10,
      preferredProviderId: 'someone.else',
    });
    expect(result.ok).toBe(false);
    expect(result.decision).toBe('denied');
    expect(result.reasons.join(' ')).toContain('explicit provider preference');
  });
});

describe('supervisor lifecycle', () => {
  it('activates, disposes idempotently and re-registers exactly once', async () => {
    const harness = createHarness();
    const echo = echoModule();
    harness.runtime.registerModule(echo);
    const installed = await harness.supervisor.install(echo, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    expect(installed.ok).toBe(true);
    const instanceId = installed.instanceId!;
    const toolId = providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0');

    expect((await harness.supervisor.enable(instanceId)).ok).toBe(true);
    expect(harness.kernel.tools.get(toolId)).not.toBeNull();
    expect(harness.supervisor.registry.hasService('echo.service')).toBe(true);

    const firstDisable = await harness.supervisor.disable(instanceId);
    expect(firstDisable.ok).toBe(true);
    expect(harness.kernel.tools.get(toolId)).toBeNull();
    expect(harness.supervisor.registry.hasService('echo.service')).toBe(false);
    expect(echo.disposals()).toBe(1);

    const secondDisable = await harness.supervisor.disable(instanceId);
    expect(secondDisable.ok).toBe(true);
    expect(echo.disposals()).toBe(1);

    const reenabled = await harness.supervisor.enable(instanceId);
    expect(reenabled.ok).toBe(true);
    expect(harness.kernel.tools.get(toolId)).not.toBeNull();
    const activeProviders = harness.supervisor
      .activeGeneration()!
      .providers.filter((provider) => provider.capability.id === 'apx.echo.transform');
    expect(activeProviders).toHaveLength(1);
    expect(echo.disposals()).toBe(1);
  });

  it('contains a throwing disposer and still retires the instance safely', async () => {
    const harness = createHarness();
    const module = failingDisposeModule();
    harness.runtime.registerModule(module);
    const installed = await harness.supervisor.install(module, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    expect(installed.ok, installed.errors.join('; ')).toBe(true);
    const enabled = await harness.supervisor.enable(installed.instanceId!);
    expect(enabled.ok, enabled.reasons.join('; ')).toBe(true);

    const disabled = await harness.supervisor.disable(installed.instanceId!);
    expect(disabled.ok).toBe(true);
    expect(disabled.status).toBe('DISPOSED');
    expect(harness.supervisor.getInstance(installed.instanceId!)?.status).toBe('DISPOSED');
    expect(harness.supervisor.registry.capabilities()).toHaveLength(0);
    expect(
      harness.supervisor.diagnostics().some((entry) => entry.message.includes('plugin cleanup threw')),
    ).toBe(true);
  });

  it('serialises concurrent enable requests into one activation', async () => {
    const harness = createHarness();
    const echo = echoModule();
    harness.runtime.registerModule(echo);
    const installed = await harness.supervisor.install(echo, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    const instanceId = installed.instanceId!;

    const [first, second] = await Promise.all([
      harness.supervisor.enable(instanceId),
      harness.supervisor.enable(instanceId),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(
      harness.supervisor
        .activeGeneration()!
        .providers.filter((provider) => provider.capability.id === 'apx.echo.transform'),
    ).toHaveLength(1);
  });

  it('rolls a half-finished activation back and keeps the previous generation authoritative', async () => {
    const harness = createHarness();
    const echo = echoModule();
    harness.runtime.registerModule(echo);
    const native = await harness.supervisor.install(echo, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    await harness.supervisor.enable(native.instanceId!);
    const stableGeneration = harness.supervisor.activeGeneration()!.id;

    const failing = failingModule();
    harness.runtime.registerModule(failing);
    const installed = await harness.supervisor.install(failing, { scope: APP_SCOPE, profile: 'agent' });
    expect(installed.ok).toBe(false);
    harness.supervisor.approveInstance(installed.instanceId!, 'tester');
    const enabled = await harness.supervisor.enable(installed.instanceId!);

    expect(enabled.ok).toBe(false);
    expect(enabled.status).toBe('FAILED');
    expect(harness.supervisor.getInstance(installed.instanceId!)?.status).toBe('FAILED');
    expect(harness.supervisor.activeGeneration()!.id).toBe(stableGeneration);
    expect(harness.supervisor.registry.hasService('failing.service')).toBe(false);
  });

  it('reports missing permissions instead of granting them itself', async () => {
    const harness = createHarness();
    const writer = await import('./apx-fixtures').then((module) => module.writerModule());
    harness.runtime.registerModule(writer);
    const installed = await harness.supervisor.install(writer, { scope: APP_SCOPE, profile: 'agent' });
    expect(installed.ok).toBe(false);
    expect(installed.pendingPermissions).toContain('fs.write');

    const enabled = await harness.supervisor.enable(installed.instanceId!);
    expect(enabled.ok).toBe(false);
    expect(enabled.reasons.join(' ')).toContain('permission review');

    expect(harness.supervisor.approveInstance(installed.instanceId!, 'tester').ok).toBe(true);
    expect((await harness.supervisor.enable(installed.instanceId!)).ok).toBe(true);
  });
});
