/**
 * Dynamic Capability Factory integration.
 *
 * Three levels, with an explicit boundary at each:
 *
 *   1. Run-scoped composition — compiled and executed as a kernel run, never
 *      installed, disposed explicitly or by expiry.
 *   2. Saved declarative extension — validated with the *existing* capability
 *      factory (schema checks + contract tests), then installed as a normal
 *      declarative artifact that requires host approval.
 *   3. Trusted native extension — authored code, installed as a `developer`
 *      runtime only by an explicit host action. There is no APX API through
 *      which an agent can install executable source.
 */

import { CapabilityRegistry, buildCapability, runCapabilityContractTests, validateCapability, type CapabilityDraft } from '../execution/capabilities';
import { effectSemanticsFor, effectKindRank, riskFor } from './contracts';
import type { ApxHost } from './host';
import { sealManifest, validateManifest } from './manifest';
import type { ApxSupervisor, InstallResult } from './supervisor';
import { maxSideEffect, profileFor, scopePath as scopePathOf } from './scopes';
import type { EffectSemantics } from '../execution/types';
import type {
  CapabilityContract,
  DeclarativeWorkflow,
  ProfileId,
  ResolvedProvider,
  ScopeRef,
} from './types';

export interface CompositionRequest {
  userId: string;
  scope: ScopeRef;
  profile: ProfileId;
  workflow: DeclarativeWorkflow;
  preferredProviderId?: string | null;
}

export interface CompositionSaveRequest {
  compositionId: string;
  principal: string;
  /** Operator approval is mandatory for Level 2. */
  approvedBy: string | null;
  config?: Record<string, unknown>;
}

export interface Composition {
  id: string;
  workflow: DeclarativeWorkflow;
  profile: ProfileId;
  scopePath: string;
  createdAt: number;
  expiresAt: number;
  active: boolean;
  execute(input: Record<string, unknown>): Promise<import('./types').ApxInvocationResult>;
  dispose(): void;
}

export interface FactoryIntegration {
  composeRunScoped(request: CompositionRequest, options?: { ttlMs?: number }): {
    ok: boolean;
    composition?: Composition;
    problems: string[];
  };
  saveAsExtension(request: CompositionSaveRequest): Promise<{
    ok: boolean;
    problems: string[];
    install?: InstallResult;
    enable?: { ok: boolean; reasons: string[] };
  }>;
}

export function createCompositionFactory(deps: {
  host: ApxHost;
  supervisor: ApxSupervisor;
  now?: () => number;
}): FactoryIntegration {
  const now = deps.now ?? Date.now;
  const compositions = new Map<string, Composition>();

  return {
    composeRunScoped(request, options = {}) {
      const profile = profileFor(request.profile);
      const problems: string[] = [];
      if (!profile.apxActive) problems.push(`APX is inactive in profile ${request.profile}`);
      if (!request.workflow.profiles.includes(request.profile)) {
        problems.push(`workflow is not available in profile ${request.profile}`);
      }
      if (!workflowWithinCeiling(request.workflow, profile.maxSideEffect)) {
        problems.push(`workflow declares a side effect above profile ${request.profile}`);
      }
      if (request.workflow.steps.length === 0) problems.push('composition has no steps');
      const preview = deps.host.previewWorkflow({
        userId: request.userId,
        scope: request.scope,
        profile: request.profile,
        workflow: request.workflow,
        // Composition previews validate structure and eligible providers; the
        // concrete input is validated when the composition executes.
        allowMissingInputs: true,
        preferredProviderId: request.preferredProviderId ?? null,
      });
      if (!preview.ok) problems.push(...preview.problems);
      if (problems.length > 0) return { ok: false, problems };

      const id = `composition_${Math.random().toString(36).slice(2, 10)}`;
      const scopePath = (() => {
        const segments: string[] = [];
        let current: ScopeRef | undefined = request.scope;
        while (current) {
          segments.unshift(`${current.kind}/${current.id}`);
          current = current.parent;
        }
        return `/${segments.join('/')}`;
      })();
      const composition: Composition = {
        id,
        workflow: structuredClone(request.workflow),
        profile: request.profile,
        scopePath,
        createdAt: now(),
        expiresAt: now() + (options.ttlMs ?? 15 * 60_000),
        active: true,
        async execute(input) {
          if (!composition.active) throw new Error('composition is no longer available');
          if (now() > composition.expiresAt) {
            composition.active = false;
            throw new Error('composition expired');
          }
          return deps.host.invokeAdHocWorkflow({
            userId: request.userId,
            scope: request.scope,
            profile: request.profile,
            workflow: composition.workflow,
            input,
            preferredProviderId: request.preferredProviderId ?? null,
            workflowDigest: `ephemeral:${id}`,
          });
        },
        dispose() {
          composition.active = false;
          compositions.delete(id);
        },
      };
      compositions.set(id, composition);
      return { ok: true, composition, problems: [] };
    },

    async saveAsExtension(request) {
      const composition = compositions.get(request.compositionId);
      if (!composition || !composition.active) {
        return { ok: false, problems: ['composition is unknown or disposed'] };
      }
      if (!request.approvedBy) {
        return { ok: false, problems: ['saving an executable composition requires explicit host approval'] };
      }
      const origin = deps.supervisor.scopeForPath(composition.scopePath);
      const originPreview = deps.host.previewWorkflow({
        userId: request.principal,
        scope: origin,
        profile: composition.profile,
        workflow: composition.workflow,
        allowMissingInputs: true,
      });
      if (!originPreview.ok) return { ok: false, problems: originPreview.problems };

      // A saved extension must live in a durable scope whose active plugins
      // satisfy its dependencies. Run/agent scopes are execution-local and are
      // never used for installation; walk up to the nearest viable ancestor.
      const providerPlugins = [...new Set(originPreview.providers.map((provider) => provider.pluginId))];
      const pluginsActiveAt = (candidate: ScopeRef): boolean =>
        providerPlugins.every((pluginId) =>
          deps.supervisor
            .listInstances()
            .some(
              (instance) =>
                instance.pluginId === pluginId &&
                instance.status === 'ACTIVE' &&
                instance.scopePath === scopePathOf(candidate),
            ),
        );
      let scope: ScopeRef | undefined = origin;
      while (scope && (scope.kind === 'run' || scope.kind === 'agent' || !pluginsActiveAt(scope))) {
        scope = scope.parent;
      }
      if (!scope) {
        return {
          ok: false,
          problems: ['no durable scope with active providers exists for this composition'],
        };
      }
      const preview = deps.host.previewWorkflow({
        userId: request.principal,
        scope,
        profile: composition.profile,
        workflow: composition.workflow,
        allowMissingInputs: true,
      });
      if (!preview.ok) return { ok: false, problems: preview.problems };

      const factoryCheck = validateWithCapabilityFactory(composition.workflow, preview.providers);
      if (!factoryCheck.ok) return { ok: false, problems: factoryCheck.problems };

      const manifest = buildWorkflowManifest({
        workflow: composition.workflow,
        providers: preview.providers,
        profile: composition.profile,
        createdBy: request.principal,
      });
      const validation = validateManifest(manifest);
      if (!validation.ok || !validation.manifest) {
        return { ok: false, problems: validation.errors };
      }
      const sealed = sealManifest(validation.manifest);
      const install = await deps.supervisor.install(
        { manifest: sealed },
        {
          scope,
          profile: composition.profile,
          config: request.config,
          autoApproveHost: false,
        },
      );
      // A staged install reports `ok: false` while permissions are pending; that
      // is expected here because the operator approval is the next step.
      if (!install.instanceId || install.errors.length > 0) {
        return { ok: false, problems: install.errors.length > 0 ? install.errors : ['installation failed'], install };
      }
      const approval = deps.supervisor.approveInstance(install.instanceId, request.approvedBy);
      if (!approval.ok) {
        return { ok: false, problems: ['approval failed; required permissions are still pending'], install };
      }
      const enable = await deps.supervisor.enable(install.instanceId);
      if (!enable.ok) {
        return {
          ok: false,
          problems: enable.reasons,
          install,
          enable: { ok: false, reasons: enable.reasons },
        };
      }
      composition.dispose();
      return { ok: true, problems: [], install, enable: { ok: true, reasons: enable.reasons } };
    },
  };
}

/**
 * Use the existing capability factory as the validator. No second capability
 * registry is created: a throwaway registry exists only for the duration of
 * this check, and the kernel tool registry is the tool universe.
 */
export function validateWithCapabilityFactory(
  workflow: DeclarativeWorkflow,
  providers: readonly ResolvedProvider[],
): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const draft = capabilityDraftFor(workflow, providers);
  const capability = buildCapability(draft, 'GENERATED');
  const factory = new CapabilityRegistry();
  const capabilityById = new Map<string, ReturnType<typeof buildCapability>>();
  capabilityById.set(capability.id, capability);
  const ctx = {
    tools: new Map(
      providers.map((provider) => [
        provider.kernelToolId,
        {
          id: provider.kernelToolId,
          version: provider.providerVersion,
          description: provider.contract.description,
          effect: effectSemanticsFor(provider.contract),
          risk: riskFor(provider.contract),
          resources: ['.'],
          inputSchema: { requiredKeys: requiredKeysOf(provider.contract) },
          limits: { timeoutMs: provider.contract.timeoutMs, maxArtifactBytes: 4 * 1024 * 1024, maxOutputChars: 20_000 },
          alwaysRequiresApproval: provider.contract.requiresApproval === true || provider.contract.sideEffect === 'destructive',
        },
      ]),
    ),
    verifierIds: new Set(['execution.result_ok']),
    capabilities: new Map([...capabilityById.entries()].map(([id, definition]) => [id, definition])),
    limits: { maxSteps: 24 },
  };
  const validation = validateCapability(capability, ctx);
  problems.push(...validation.errors);
  if (problems.length === 0) {
    const tests = runCapabilityContractTests(capability, ctx);
    if (!tests.ok) {
      problems.push(
        ...tests.results
          .filter((result) => !result.passed)
          .map((result) => `contract test ${result.name}: expected ${result.expected}, observed ${result.observed}`),
      );
    }
  }
  return { ok: problems.length === 0, problems };
}

function capabilityDraftFor(
  workflow: DeclarativeWorkflow,
  providers: readonly ResolvedProvider[],
): CapabilityDraft {
  const effects: EffectSemantics[] = providers.map((provider) => effectSemanticsFor(provider.contract));
  const maxEffect = effects
    .map((effect) => effect.kind)
    .sort((a, b) => effectKindRank(a) - effectKindRank(b))
    .pop() ?? 'read_only';
  return {
    id: `workflow.${workflow.id.replace(/[^a-z0-9._-]/gi, '_')}`,
    version: workflow.version,
    description: workflow.description,
    createdBy: 'apx-composition-factory',
    reason: 'validated composition of existing capabilities',
    discoveredFrom: providers.map((provider) => `capability:${provider.capabilityId}`),
    steps: workflow.steps.map((step, index) => ({
      id: step.id,
      kind: 'tool',
      title: step.title,
      dependsOn: [...step.dependsOn],
      tool: providers[index]?.kernelToolId,
      input: { ...step.input },
      acceptance: [`crit_${step.id}`],
    })),
    requires: {
      tools: providers.map((provider) => provider.kernelToolId),
      capabilities: [],
      maxEffect,
    },
    effect: effects[0] ?? effectSemanticsFor(providers[0].contract),
    risk: riskFor(providers[0].contract),
    verifierIds: ['execution.result_ok'],
    inputs: workflow.inputs.map((input) => input.name),
    outputs: ['result'],
    tests: [
      { name: 'composition validates', input: {}, expect: 'succeeds' },
      { name: 'composition revalidates deterministically', input: {}, expect: 'succeeds' },
    ],
  };
}

function buildWorkflowManifest(input: {
  workflow: DeclarativeWorkflow;
  providers: readonly ResolvedProvider[];
  profile: ProfileId;
  createdBy: string;
}): Record<string, unknown> {
  const pluginDependencies = [
    ...new Map(
      input.providers.map((provider) => [
        provider.pluginId,
        { id: provider.pluginId, version: `^${provider.providerVersion}` },
      ]),
    ).values(),
  ];
  return {
    id: `local.workflow.${input.workflow.id.replace(/[^a-z0-9._-]/gi, '_')}`,
    version: input.workflow.version,
    publisher: 'local',
    apiVersion: 'apx/2',
    runtime: 'declarative',
    description: input.workflow.description,
    requires: {
      plugins: pluginDependencies,
      services: [],
      capabilities: [...new Set(input.providers.map((provider) => provider.capabilityId))],
    },
    activation: {
      profiles: [...new Set([input.profile, ...input.workflow.profiles])],
    },
    provides: {
      services: [],
      capabilities: [],
      ui: [],
    },
    permissions: [
      { permission: 'capability.invoke', reason: 'execute the saved workflow', required: true },
    ],
    config: {},
    workflow: input.workflow,
    provenance: { source: 'factory', createdBy: input.createdBy },
  };
}

function workflowWithinCeiling(workflow: DeclarativeWorkflow, ceiling: import('./types').SideEffectClass): boolean {
  return maxSideEffect([workflow.maxSideEffect]) === workflow.maxSideEffect
    ? workflow.maxSideEffect === ceiling ||
        ['pure', 'read_only', 'idempotent_write', 'non_idempotent_write', 'destructive'].indexOf(
          workflow.maxSideEffect,
        ) <=
          ['pure', 'read_only', 'idempotent_write', 'non_idempotent_write', 'destructive'].indexOf(ceiling)
    : false;
}

function requiredKeysOf(contract: CapabilityContract): string[] {
  return Array.isArray(contract.input.required)
    ? contract.input.required.filter((key): key is string => typeof key === 'string')
    : [];
}
