/**
 * Shared extension catalog.
 *
 * One read model over the four extension families AP-Chat already has:
 * built-in packages, declarative workspace plugins, APX native/external
 * packages and MCP integrations. Trust boundaries stay separate; this module
 * only normalizes identity, availability, provenance and capabilities so the
 * host and model can discover extensions consistently.
 */

import type { ApxSupervisor } from '../apx/supervisor';
import type { ArtifactRecord, PluginInstance } from '../apx/types';
import { BUILTIN_PACKAGES, getAllBuiltinPluginPackageViews } from '../builtins/catalog-bridge';
import type { BuiltinCatalogSnapshot, BuiltinLifecycleState } from '../builtins/types';
import { getBuiltinEnablementState } from '../lib/builtin-plugin-state';
import {
  activePluginRoster,
  installedPlugins as snapshotWorkspacePlugins,
  pluginCapabilityCatalog,
  pluginGenerationFingerprint,
  pluginPlatformEvents,
} from './runtime';
import type { PluginCapabilityDescriptor } from './types';

export type ExtensionTrust = 'trusted-builtin' | 'declarative' | 'native-apx' | 'external-mcp';

export type ExtensionRuntimeKind =
  | 'builtin-package'
  | 'workspace-plugin'
  | 'apx-native'
  | 'apx-external'
  | 'mcp-external';

export interface ExtensionIdentity {
  id: string;
  name: string;
  version: string;
  description: string;
  publisher?: string;
  license?: string;
  runtime: ExtensionRuntimeKind;
  trust: ExtensionTrust;
  apiCompatibility: string;
  root?: string;
  provenance?: Record<string, unknown>;
}

export interface ExtensionCatalogEntry {
  identity: ExtensionIdentity;
  active: boolean;
  enabled: boolean;
  state: string;
  health: 'healthy' | 'degraded' | 'unavailable' | 'unknown';
  error?: string;
  generation?: number;
  instanceId?: string;
  capabilities: PluginCapabilityDescriptor[];
  dependencies: string[];
  provenance?: Record<string, unknown>;
}

function builtinStateToCatalogState(
  state: BuiltinLifecycleState,
  packageEnabled: boolean,
): {
  state: string;
  health: ExtensionCatalogEntry['health'];
  active: boolean;
} {
  if (!packageEnabled || state === 'disabled') {
    return { state: 'DISABLED', health: 'unknown', active: false };
  }
  switch (state) {
    case 'enabled':
    case 'available':
      return { state: 'ACTIVE', health: 'healthy', active: true };
    case 'degraded':
      return { state: 'DEGRADED', health: 'degraded', active: false };
    case 'unavailable':
      return { state: 'FAILED', health: 'unavailable', active: false };
    default:
      return { state: 'VALIDATING', health: 'unknown', active: false };
  }
}

/** Normalize built-in plugin packages into extension entries with parent ownership intact. */
export function builtinExtensionEntries(): ExtensionCatalogEntry[] {
  const state = getBuiltinEnablementState();
  return getAllBuiltinPluginPackageViews(state, {
    version: 2,
    packages: BUILTIN_PACKAGES,
    standaloneSkills: [],
    skills: [],
    diagnostics: [],
  }).map((view) => {
    const { pkg } = view;
    const mapped = builtinStateToCatalogState(view.effectiveState, view.enabled);
    const capabilities: PluginCapabilityDescriptor[] = [];
    for (const skill of view.skills) {
      capabilities.push({
        id: `builtin:${pkg.id}:skill:${skill.skill.id}`,
        pluginId: `builtin:${pkg.id}`,
        pluginName: pkg.displayName,
        pluginVersion: pkg.version,
        capability: 'skill',
        name: skill.skill.name,
        description: skill.skill.description,
        generation: 0,
        health: skill.effectiveEnabled ? 'healthy' : 'unknown',
        available: skill.effectiveEnabled,
        permissions: [],
        hasSchema: false,
        tags: [...skill.skill.tags],
      });
    }
    for (const tool of pkg.owned.tools) {
      capabilities.push({
        id: `builtin:${pkg.id}:tool:${tool.id}`,
        pluginId: `builtin:${pkg.id}`,
        pluginName: pkg.displayName,
        pluginVersion: pkg.version,
        capability: 'tool',
        name: tool.id,
        description: tool.packageRelativePath,
        generation: 0,
        health: view.enabled ? 'healthy' : 'unknown',
        available: view.enabled,
        permissions: [],
        hasSchema: false,
        tags: [tool.kind],
      });
    }
    for (const workflow of pkg.owned.workflows) {
      capabilities.push({
        id: `builtin:${pkg.id}:workflow:${workflow.id}`,
        pluginId: `builtin:${pkg.id}`,
        pluginName: pkg.displayName,
        pluginVersion: pkg.version,
        capability: 'workflow',
        name: workflow.id,
        description: workflow.packageRelativePath,
        generation: 0,
        health: view.enabled ? 'healthy' : 'unknown',
        available: view.enabled,
        permissions: [],
        hasSchema: false,
      });
    }
    for (const integration of pkg.owned.integrations) {
      capabilities.push({
        id: `builtin:${pkg.id}:integration:${integration.id}`,
        pluginId: `builtin:${pkg.id}`,
        pluginName: pkg.displayName,
        pluginVersion: pkg.version,
        capability: integration.kind === 'apx-manifest' ? 'mcp' : 'resource',
        name: integration.id,
        description: integration.packageRelativePath,
        generation: 0,
        health: view.enabled ? 'healthy' : 'unknown',
        available: integration.exists && view.enabled,
        permissions: [],
        hasSchema: false,
      });
    }
    return {
      identity: {
        id: `builtin:${pkg.id}`,
        name: pkg.displayName,
        version: pkg.version,
        description: pkg.description,
        publisher: pkg.author?.name,
        license: pkg.license,
        runtime: 'builtin-package',
        trust: 'trusted-builtin',
        apiCompatibility: 'builtin-package/2',
        root: pkg.root,
        provenance: { ...pkg.provenance, ownerPluginId: pkg.id },
      },
      active: mapped.active,
      enabled: view.enabled,
      state: mapped.state,
      health: mapped.health,
      error:
        pkg.diagnostics.errors > 0
          ? `${pkg.diagnostics.errors} built-in package diagnostic error(s)`
          : undefined,
      capabilities,
      dependencies: [...pkg.owned.requirements],
      provenance: { ...pkg.provenance, ownerPluginId: pkg.id },
    };
  });
}

export function workspaceExtensionEntries(): ExtensionCatalogEntry[] {
  const roster = activePluginRoster();
  const capabilities = pluginCapabilityCatalog();
  const events = pluginPlatformEvents({});
  const views = snapshotWorkspacePlugins();
  return views.map((view) => {
    const pluginId = view.manifest.id;
    const rosterEntry = roster.find((entry) => entry.pluginId === pluginId);
    const identity: ExtensionIdentity = {
      id: pluginId,
      name: view.manifest.name,
      version: view.manifest.version,
      description: view.manifest.description,
      publisher: view.manifest.publisher ?? view.manifest.author,
      license: view.manifest.license,
      runtime: 'workspace-plugin',
      trust: 'declarative',
      apiCompatibility: `workspace-plugin/${view.manifest.manifestVersion ?? 2}`,
      provenance: {
        ...(view.manifest.provenance ?? { source: view.source }),
        manifestVersion: view.manifest.manifestVersion ?? 2,
      },
    };
    const lastError = [...events]
      .reverse()
      .find((event) => event.pluginId === pluginId && event.type === 'diagnostic' && event.detail?.severity === 'error');
    return {
      identity,
      active: view.active,
      enabled: view.enabled,
      state: view.state,
      health: view.health.status,
      error: view.error ?? lastError?.detail?.message as string | undefined,
      generation: view.generation,
      instanceId: view.instanceId,
      capabilities: capabilities.filter((capability) => capability.pluginId === pluginId),
      dependencies: (view.manifest.dependencies ?? []).map((dependency) =>
        dependency.optional ? `${dependency.id}@${dependency.version} (optional)` : `${dependency.id}@${dependency.version}`,
      ),
      provenance: { ...(view.manifest.provenance ?? {}), source: view.source },
    };
  });
}

/**
 * APX adapter. APX owns its lifecycle, immutable digests and generations; the
 * catalog reads them without re-implementing any authority.
 */
export function apxExtensionEntries(supervisor: ApxSupervisor): ExtensionCatalogEntry[] {
  const artifacts = supervisor.listArtifacts();
  const instances = supervisor.listInstances();
  const generation = supervisor.activeGeneration();
  const byArtifact = new Map<string, ArtifactRecord>();
  for (const artifact of artifacts) byArtifact.set(artifact.artifactId, artifact);
  return instances.map((instance: PluginInstance) => {
    const artifact = byArtifact.get(instance.artifactId);
    const trust: ExtensionTrust =
      artifact?.trust === 'host'
        ? 'trusted-builtin'
        : instance.runtime === 'native' || instance.runtime === 'developer'
          ? 'native-apx'
          : 'external-mcp';
    const capabilities: PluginCapabilityDescriptor[] = instance.capabilityIds.map((capabilityId) => ({
      id: capabilityId,
      pluginId: `apx:${instance.pluginId}`,
      pluginName: instance.pluginId,
      pluginVersion: instance.version,
      instanceId: instance.id,
      capability: 'tool',
      name: capabilityId,
      description: `APX capability ${capabilityId}`,
      capabilityVersion: instance.version,
      generation: generation?.sequence ?? 0,
      health: instance.status === 'ACTIVE' ? 'healthy' : instance.status === 'DRAINING' ? 'degraded' : 'unavailable',
      available: instance.enabled && instance.status === 'ACTIVE',
      permissions: [],
      hasSchema: false,
    }));
    return {
      identity: {
        id: `apx:${instance.pluginId}`,
        name: instance.pluginId,
        version: instance.version,
        description: artifact?.manifest.description ?? '',
        publisher: artifact?.manifest.publisher,
        runtime: instance.runtime === 'native' ? 'apx-native' : 'apx-external',
        trust,
        apiCompatibility: artifact?.manifest.apiVersion ?? 'apx/2',
        provenance: artifact ? { ...artifact.provenance, digest: artifact.digest } : { source: 'unknown' },
      },
      active: instance.enabled && instance.status === 'ACTIVE',
      enabled: instance.enabled,
      state: instance.status,
      health:
        instance.status === 'ACTIVE'
          ? 'healthy'
          : instance.status === 'DRAINING'
            ? 'degraded'
            : 'unavailable',
      ...(instance.error ? { error: instance.error } : {}),
      generation: generation?.sequence,
      instanceId: instance.id,
      capabilities,
      dependencies: (artifact?.manifest.requires.plugins ?? []).map((dependency) =>
        dependency.optional ? `${dependency.id}@${dependency.version} (optional)` : `${dependency.id}@${dependency.version}`,
      ),
      provenance: artifact ? { ...artifact.provenance, digest: artifact.digest } : undefined,
    };
  });
}

export interface UnifiedExtensionCatalog {
  generatedAt: number;
  pluginGenerationFingerprint: string;
  entries: ExtensionCatalogEntry[];
  counts: Record<ExtensionRuntimeKind, number>;
}

export function buildExtensionCatalog(options: { supervisor?: ApxSupervisor } = {}): UnifiedExtensionCatalog {
  const entries = [
    ...builtinExtensionEntries(),
    ...workspaceExtensionEntries(),
    ...(options.supervisor ? apxExtensionEntries(options.supervisor) : []),
  ];
  const counts: Record<ExtensionRuntimeKind, number> = {
    'builtin-package': 0,
    'workspace-plugin': 0,
    'apx-native': 0,
    'apx-external': 0,
    'mcp-external': 0,
  };
  for (const entry of entries) counts[entry.identity.runtime] += 1;
  return {
    generatedAt: Date.now(),
    pluginGenerationFingerprint: pluginGenerationFingerprint(),
    entries,
    counts,
  };
}
