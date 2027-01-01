/**
 * Workspace plugin runtime.
 *
 * One lifecycle for declarative workspace plugins: validate, stage, resolve
 * dependencies, review permissions, mount through the existing PluginHost and
 * tool registry, then publish an immutable snapshot generation. Tools are
 * pinned to the generation that mounted them; disabling a plugin withdraws its
 * capabilities immediately and lets already-started invocations settle.
 */

import { uuidv7 } from '../lib/uuid';
import type { Skill, SkillCategory } from '../types/skills';
import type { ToolCall, ToolResult } from '../types/messages';
import type { ToolDefinition } from '../types/tools';
import {
  TOOLS_SERVICE_NAME,
  allToolDefinitions,
  getToolHost,
  type ToolRegistry,
  type ToolSpec,
} from '../tools/registry';
import { PLUGIN_CATALOG, findCatalogPlugin } from './catalog';
import { runPluginTool, runPluginWorkflow, type PluginToolRuntime } from './execute';
import { validatePluginManifest } from './schema';
import {
  exportInstalledPlugins,
  importInstalledPlugins,
  readInstalledPlugins,
  writeInstalledPlugins,
} from './store';
import type {
  InstalledPlugin,
  PluginCapabilityDescriptor,
  PluginCommandContribution,
  PluginConfigValue,
  PluginDiagnostic,
  PluginHealth,
  PluginHookContribution,
  PluginLifecycleState,
  PluginPanelContribution,
  PluginPermissionGrant,
  PluginPlatformEvent,
  PluginPlatformEventType,
  PluginPromptContribution,
  PluginResourceContribution,
  PluginServiceContribution,
  PluginToolContribution,
  PluginToolRef,
  PluginWorkflowContribution,
  WorkspacePlugin,
} from './types';
import type { PermissionId } from '../apx/types';
import type { PluginDefinition, PluginInspection } from './host';
import { TOOLS_SERVICE_NAME as HOST_TOOLS_SERVICE } from '../tools/registry';
import {
  detectContributionCollisions,
  resolvePluginDependencies,
} from './dependencies';
import {
  pluginPermissions,
  requiredPermissionsForHook,
  requiredPermissionsForTool,
  usesDeclaredPermissions,
} from './permissions';
import { configForManifest } from './config';
import { PluginHookError, pluginHookRuntime, type HookDispatchReport } from './hooks';
import {
  resolvePluginResource,
  type PluginResourceLookup,
  type ResourceReadOptions,
} from './resources';
import {
  canTransitionPluginLifecycle,
  pluginInstanceId,
  pluginPlatformLog,
} from './platform';

// ---------------------------------------------------------------------------
// Views and public result shapes (existing exports stay source-compatible)
// ---------------------------------------------------------------------------

export interface InstalledPluginView extends InstalledPlugin {
  active: boolean;
  error?: string;
  instanceId: string;
  state: PluginLifecycleState;
  generation?: number;
  health: PluginHealth;
  pendingPermissions: PermissionId[];
  restartRequired: boolean;
}

export interface PluginRuntimeSnapshot {
  version: number;
  generation: number;
  plugins: InstalledPluginView[];
}

export interface InstallResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  manifest?: WorkspacePlugin;
  toolNames?: string[];
  status?: PluginLifecycleState;
  generation?: number;
  instanceId?: string;
  pendingPermissions?: PermissionId[];
}

export type PluginCommandView = PluginCommandContribution & {
  pluginId: string;
  pluginName: string;
};

export type PluginPanelView = PluginPanelContribution & {
  pluginId: string;
  pluginName: string;
};

export interface PromptFragmentSource {
  pluginId: string;
  pluginName: string;
  fragmentId: string;
  text: string;
  when: PluginPromptContribution['when'];
}

export interface PluginResourceView {
  pluginId: string;
  pluginName: string;
  id: string;
  title: string;
  description?: string;
  kind: PluginResourceContribution['kind'];
  path?: string;
  mimeType?: string;
  capabilityId: string;
  generation: number;
}

export interface PluginPanelActionResult {
  ok: boolean;
  toast?: string;
  message?: string;
}

export interface PluginWorkflowView extends PluginWorkflowContribution {
  pluginId: string;
  pluginName: string;
}

export interface PluginConfigUpdateResult {
  ok: boolean;
  errors: string[];
  values: Record<string, PluginConfigValue>;
  restartRequiredKeys: string[];
  restartRequired: boolean;
}

// ---------------------------------------------------------------------------
// Persistent state and runtime state
// ---------------------------------------------------------------------------

interface StoredPluginConfig {
  version?: number;
  values: Record<string, PluginConfigValue>;
  restartRequired?: boolean;
}

const CONFIG_STORAGE_KEY = 'byok-workspace-plugin-config';

function readStoredConfigs(): Record<string, StoredPluginConfig> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, StoredPluginConfig>)
      : {};
  } catch {
    return {};
  }
}

function writeStoredConfigs(configs: Record<string, StoredPluginConfig>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(configs));
  } catch (error) {
    console.error('[plugin] could not persist plugin configuration', error);
  }
}

const installed = new Map<string, InstalledPlugin>();
const lifecycleStates = new Map<string, PluginLifecycleState>();
const pluginGenerations = new Map<string, number>();
const runtimeErrors = new Map<string, string>();
const activeTools = new Map<
  string,
  { pluginId: string; generation: number; tool: PluginToolContribution }
>();
const HOST_PREFIX = 'workspace';
const toolInFlight = new Map<string, number>();
const pluginInFlight = new Map<string, number>();
const drainTargets = new Map<string, 'DISABLED' | 'REMOVED'>();
const healthByPlugin = new Map<string, PluginHealth>();
const diagnosticsByPlugin = new Map<string, PluginDiagnostic[]>();
const restartRequiredPlugins = new Set<string>();
const hookUnsubscribers = new Map<string, Array<() => void>>();

let booted = false;
let version = 0;
let snapshot: PluginRuntimeSnapshot = { version: 0, generation: 0, plugins: [] };
const listeners = new Set<() => void>();

type CredentialResolver = (
  pluginId: string,
  reference: NonNullable<PluginToolContribution['request']>['credentialRef'],
) => Promise<string | null> | string | null;
let credentialResolver: CredentialResolver | null = null;

type ResourceResolver = (
  pluginId: string,
  resource: PluginResourceContribution,
) => Promise<string | null> | string | null;
let resourceResolver: ResourceResolver | null = null;

export function registerPluginCredentialResolver(resolver: CredentialResolver | null): void {
  credentialResolver = resolver;
}

export function registerPluginResourceResolver(resolver: ResourceResolver | null): void {
  resourceResolver = resolver;
}

// ---------------------------------------------------------------------------
// Diagnostics, events, health
// ---------------------------------------------------------------------------

const HOST_SERVICES = new Set([
  'workspace',
  'tools',
  'skills',
  'resources',
  'ui',
  'mcp',
  'hooks',
  'config',
  'credentials',
]);

const MAX_DIAGNOSTICS_PER_PLUGIN = 80;
let diagnosticSequence = 0;

function recordDiagnostic(
  pluginId: string,
  code: string,
  message: string,
  severity: PluginDiagnostic['severity'] = 'error',
  detail?: Record<string, unknown>,
): PluginDiagnostic {
  const diagnostic: PluginDiagnostic = {
    id: `pdiag_${uuidv7()}_${++diagnosticSequence}`,
    pluginId,
    code,
    message,
    severity,
    at: Date.now(),
    capabilityId: typeof detail?.capabilityId === 'string' ? detail.capabilityId : undefined,
    instanceId: pluginInstanceId(pluginId),
    generation: pluginGenerations.get(pluginId),
    ...(detail ? { detail } : {}),
  };
  const list = diagnosticsByPlugin.get(pluginId) ?? [];
  list.push(diagnostic);
  if (list.length > MAX_DIAGNOSTICS_PER_PLUGIN) list.splice(0, list.length - MAX_DIAGNOSTICS_PER_PLUGIN);
  diagnosticsByPlugin.set(pluginId, list);
  pluginPlatformLog.emit('diagnostic', {
    pluginId,
    instanceId: diagnostic.instanceId,
    generation: diagnostic.generation,
    capabilityId: diagnostic.capabilityId,
    detail: { code, severity, message },
  });
  return diagnostic;
}

function emitEvent(
  type: PluginPlatformEventType,
  fields: Omit<PluginPlatformEvent, 'id' | 'type' | 'at' | 'instanceId'> & {
    instanceId?: string;
  },
): PluginPlatformEvent {
  return pluginPlatformLog.emit(type, {
    ...fields,
    instanceId: fields.instanceId ?? (fields.pluginId ? pluginInstanceId(fields.pluginId) : undefined),
  });
}

function ensureHealth(pluginId: string): PluginHealth {
  let health = healthByPlugin.get(pluginId);
  if (!health) {
    health = {
      status: 'unknown',
      consecutiveFailures: 0,
      totalInvocations: 0,
      successfulInvocations: 0,
      failedInvocations: 0,
      updatedAt: Date.now(),
    };
    healthByPlugin.set(pluginId, health);
  }
  return health;
}

function updateHealth(
  pluginId: string,
  outcome: { ok: boolean; latencyMs?: number; error?: string },
): void {
  const health = ensureHealth(pluginId);
  const previous = health.status;
  health.totalInvocations += 1;
  health.lastInvocationAt = Date.now();
  health.updatedAt = health.lastInvocationAt;
  if (outcome.latencyMs !== undefined) health.lastLatencyMs = outcome.latencyMs;
  if (outcome.ok) {
    health.successfulInvocations += 1;
    health.consecutiveFailures = 0;
    health.lastError = undefined;
    health.status = 'healthy';
  } else {
    health.failedInvocations += 1;
    health.consecutiveFailures += 1;
    health.lastError = outcome.error?.slice(0, 240);
    if (health.consecutiveFailures >= 3) health.status = 'degraded';
    else if (previous === 'unknown') health.status = 'healthy';
  }
  if (previous !== health.status) {
    emitEvent('health.changed', {
      pluginId,
      detail: { from: previous, to: health.status, consecutiveFailures: health.consecutiveFailures },
    });
    const state = lifecycleStates.get(pluginId);
    if (health.status === 'degraded' && state === 'ACTIVE') {
      lifecycleStates.set(pluginId, 'DEGRADED');
      rebuildSnapshot();
    } else if (health.status === 'healthy' && state === 'DEGRADED') {
      lifecycleStates.set(pluginId, 'ACTIVE');
      rebuildSnapshot();
    }
  }
}

export function pluginHealth(pluginId?: string): PluginHealth | PluginHealth[] {
  if (pluginId) return { ...ensureHealth(pluginId) };
  return [...installed.keys()].map((id) => ({ ...ensureHealth(id) }));
}

export function pluginDiagnostics(pluginId?: string): PluginDiagnostic[] {
  if (pluginId) return [...(diagnosticsByPlugin.get(pluginId) ?? [])];
  return [...diagnosticsByPlugin.values()].flat().sort((a, b) => b.at - a.at);
}

export function clearPluginDiagnostics(pluginId?: string): void {
  if (pluginId) diagnosticsByPlugin.delete(pluginId);
  else diagnosticsByPlugin.clear();
}

export function pluginPlatformEvents(filter: {
  pluginId?: string;
  type?: PluginPlatformEventType;
  limit?: number;
} = {}): PluginPlatformEvent[] {
  return pluginPlatformLog.list(filter);
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

function isPluginActiveState(id: string): boolean {
  const state = lifecycleStates.get(id);
  return state === 'ACTIVE' || state === 'DEGRADED';
}

function rebuildSnapshot(): void {
  version += 1;
  const plugins: InstalledPluginView[] = [...installed.values()].map((entry) => {
    const health = { ...ensureHealth(entry.manifest.id) };
    const pending = pluginPermissions.pending(entry.manifest);
    const generation = pluginGenerations.get(entry.manifest.id);
    return {
      ...entry,
      active: entry.enabled && isPluginActiveState(entry.manifest.id),
      error: runtimeErrors.get(entry.manifest.id),
      instanceId: pluginInstanceId(entry.manifest.id),
      state: lifecycleStates.get(entry.manifest.id) ?? (entry.enabled ? 'DISABLED' : 'DISCOVERED'),
      ...(generation !== undefined ? { generation } : {}),
      health,
      pendingPermissions: pending.all,
      restartRequired: restartRequiredPlugins.has(entry.manifest.id),
    };
  });
  snapshot = { version, generation: version, plugins };
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error('[plugin] snapshot listener failed', error);
    }
  }
}

export function subscribePlugins(listener: () => void): () => void {
  ensureBooted();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPluginSnapshot(): PluginRuntimeSnapshot {
  ensureBooted();
  return snapshot;
}

export function getPluginRegistryGeneration(): number {
  return snapshot.generation;
}

export function installedPlugins(): InstalledPluginView[] {
  return snapshot.plugins;
}

export function isPluginInstalled(pluginId: string): boolean {
  return installed.has(pluginId);
}

function activeManifests(): WorkspacePlugin[] {
  return [...installed.values()]
    .filter((entry) => entry.enabled && isPluginActiveState(entry.manifest.id))
    .map((entry) => entry.manifest);
}

function transition(pluginId: string, to: PluginLifecycleState): void {
  const from = lifecycleStates.get(pluginId) ?? 'DISCOVERED';
  if (from === to) return;
  if (!canTransitionPluginLifecycle(from, to)) {
    recordDiagnostic(
      pluginId,
      'invalid-lifecycle-transition',
      `plugin "${pluginId}" moved ${from} -> ${to} outside the lifecycle graph`,
      'warning',
      { from, to },
    );
  }
  lifecycleStates.set(pluginId, to);
}

function failActivation(pluginId: string, errors: string[], warnings: string[]): InstallResult {
  const message = errors.join('; ') || 'plugin activation failed';
  runtimeErrors.set(pluginId, message);
  transition(pluginId, 'FAILED');
  withdrawPluginRuntime(pluginId);
  recordDiagnostic(pluginId, 'activation-failed', message, 'error', { errors });
  emitEvent('failed', { pluginId, detail: { errors, warnings } });
  return {
    ok: false,
    errors,
    warnings,
    manifest: installed.get(pluginId)?.manifest,
    status: lifecycleStates.get(pluginId),
    instanceId: pluginInstanceId(pluginId),
  };
}

// ---------------------------------------------------------------------------
// Activation checks
// ---------------------------------------------------------------------------

function ownToolNames(pluginId: string, manifest: WorkspacePlugin): Set<string> {
  const names = new Set(manifest.contributions.tools.map((tool) => tool.name));
  const previous = installed.get(pluginId)?.manifest;
  for (const tool of previous?.contributions.tools ?? []) names.add(tool.name);
  return names;
}

function checkManifestValid(
  manifest: WorkspacePlugin,
  pluginId: string,
): { ok: boolean; errors: string[] } {
  const exclude = ownToolNames(pluginId, manifest);
  const availableTools = allToolDefinitions()
    .filter((definition) => !exclude.has(definition.name))
    .map((definition) => definition.name);
  const installedIds = [...installed.keys()].filter((id) => id !== pluginId);
  const validation = validatePluginManifest(manifest, { availableTools, installedIds });
  return { ok: validation.ok, errors: validation.errors };
}

function checkHostRequirements(manifest: WorkspacePlugin): string[] {
  const errors: string[] = [];
  const others = activeManifests().filter((plugin) => plugin.id !== manifest.id);
  const providedServices = new Set<string>(HOST_SERVICES);
  for (const other of others) {
    for (const service of other.contributions.services ?? []) providedServices.add(service.name);
  }
  for (const capability of manifest.hostRequirements?.capabilities ?? []) {
    if (!providedServices.has(capability) && !['tools', 'skills', 'ui', 'http', 'composite', 'mcp', 'hooks'].includes(capability)) {
      errors.push(`plugin "${manifest.id}" requires host capability "${capability}" that this host does not provide`);
    }
  }
  for (const service of manifest.hostRequirements?.services ?? []) {
    if (!providedServices.has(service)) {
      errors.push(`plugin "${manifest.id}" requires host service "${service}" that is not available`);
    }
  }
  return errors;
}

function checkDependencies(manifest: WorkspacePlugin): {
  ok: boolean;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const manifests = new Map<string, WorkspacePlugin>();
  for (const entry of installed.values()) {
    if (entry.manifest.id === manifest.id) continue;
    if (!entry.enabled) continue;
    manifests.set(entry.manifest.id, entry.manifest);
  }
  manifests.set(manifest.id, manifest);
  const resolution = resolvePluginDependencies([manifest.id], manifests);
  errors.push(...resolution.errors);
  warnings.push(...resolution.warnings);
  if (resolution.ok) {
    for (const dependency of manifest.dependencies ?? []) {
      if (dependency.optional) continue;
      const state = lifecycleStates.get(dependency.id);
      // During boot, dependencies are activated in resolution order; any
      // required dependency not yet active blocks this activation.
      if (dependency.id !== manifest.id && !(state === 'ACTIVE' || state === 'DEGRADED')) {
        if (!errors.some((error) => error.includes(`"${dependency.id}"`))) {
          errors.push(`plugin "${manifest.id}" requires dependency "${dependency.id}" to be active (current state: ${state ?? 'not installed'})`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

function derivedPermissionsForManifest(manifest: WorkspacePlugin): PermissionId[] {
  const required = new Set<PermissionId>();
  for (const tool of manifest.contributions.tools) {
    for (const permission of requiredPermissionsForTool(tool)) required.add(permission);
  }
  for (const hook of manifest.contributions.hooks ?? []) {
    for (const permission of requiredPermissionsForHook(hook)) required.add(permission);
  }
  if ((manifest.contributions.ui ?? []).length > 0) required.add('ui.contribute');
  if ((manifest.contributions.mcp ?? []).length > 0) required.add('external.integration');
  if ((manifest.contributions.resources ?? []).some((resource) => resource.kind === 'dynamic' || resource.source === 'external')) {
    required.add('external.integration');
  }
  return [...required];
}

function checkPermissions(
  manifest: WorkspacePlugin,
  options: { emitEvent?: boolean } = {},
): {
  ok: boolean;
  errors: string[];
  warnings: string[];
  pendingRequired: PermissionId[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const pendingRequired: PermissionId[] = [];
  if (!usesDeclaredPermissions(manifest)) {
    return { ok: true, errors, warnings, pendingRequired };
  }
  const declared = new Set((manifest.permissions ?? []).map((request) => request.permission));
  const derived = derivedPermissionsForManifest(manifest);
  const required = new Set<PermissionId>();
  for (const request of manifest.permissions ?? []) {
    if (request.required) required.add(request.permission);
  }
  for (const permission of derived) {
    if (!declared.has(permission)) {
      errors.push(`plugin "${manifest.id}" uses "${permission}" without declaring it in permissions`);
      continue;
    }
    required.add(permission);
  }
  const granted = pluginPermissions.grantedSet(manifest.id);
  for (const permission of required) {
    if (!granted.has(permission)) {
      pendingRequired.push(permission);
      errors.push(`permission "${permission}" requested by plugin "${manifest.id}" has not been granted`);
    }
  }
  for (const request of manifest.permissions ?? []) {
    if (!request.required && !granted.has(request.permission)) {
      warnings.push(`optional permission "${request.permission}" is not granted`);
    }
  }
  if (pendingRequired.length > 0 && options.emitEvent !== false) {
    emitEvent('permission.requested', {
      pluginId: manifest.id,
      detail: { permissions: pendingRequired },
    });
  }
  return { ok: errors.length === 0, errors, warnings, pendingRequired };
}

function resolveActivationConfig(manifest: WorkspacePlugin): {
  ok: boolean;
  errors: string[];
  values: Record<string, PluginConfigValue>;
} {
  const stored = readStoredConfigs()[manifest.id];
  const result = configForManifest(manifest, stored?.values ?? {}, stored?.version);
  return { ok: result.ok, errors: result.errors, values: result.values };
}

function persistConfigValues(manifest: WorkspacePlugin, values: Record<string, PluginConfigValue>): void {
  const configs = readStoredConfigs();
  const existing = configs[manifest.id];
  configs[manifest.id] = {
    version: manifest.config?.version,
    values,
    restartRequired: existing?.restartRequired ?? false,
  };
  writeStoredConfigs(configs);
}

/** Dry-run of every activation gate, used before an update touches live tools. */
function reviewPluginBeforeActivation(
  manifest: WorkspacePlugin,
  options: { emitPermissionRequest?: boolean } = {},
): {
  ok: boolean;
  errors: string[];
  warnings: string[];
  configValues: Record<string, PluginConfigValue>;
  pendingPermissions: PermissionId[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const valid = checkManifestValid(manifest, manifest.id);
  errors.push(...valid.errors);

  const collisions = detectContributionCollisions(
    manifest,
    activeManifests().filter((plugin) => plugin.id !== manifest.id),
  );
  errors.push(...collisions);

  errors.push(...checkHostRequirements(manifest));

  const deps = checkDependencies(manifest);
  errors.push(...deps.errors);
  warnings.push(...deps.warnings);

  const permission = checkPermissions(manifest, {
    emitEvent: options.emitPermissionRequest !== false,
  });
  errors.push(...permission.errors);
  warnings.push(...permission.warnings);

  const config = resolveActivationConfig(manifest);
  errors.push(...config.errors);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    configValues: config.values,
    pendingPermissions: permission.pendingRequired,
  };
}

// ---------------------------------------------------------------------------
// Tool registration and host mounting
// ---------------------------------------------------------------------------

function pluginHostName(pluginId: string): string {
  return `${HOST_PREFIX}/${pluginId}`;
}

function mapToolSideEffect(tool: PluginToolContribution): ToolDefinition['sideEffect'] {
  if (tool.sideEffect === 'pure') return 'none';
  if (tool.sideEffect) return 'external';
  if (tool.kind === 'http' && (tool.request?.method ?? 'GET') === 'GET') return 'none';
  return 'external';
}

function toolDefinitionFor(tool: PluginToolContribution): ToolDefinition {
  const retry = tool.retryPolicy;
  const idempotent = tool.idempotent ?? (tool.kind === 'http' && (tool.request?.method ?? 'GET') === 'GET');
  const defaultTimeout = tool.kind === 'http' ? 25_000 : 120_000;
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    requiresApproval: tool.requiresApproval ?? false,
    sideEffect: mapToolSideEffect(tool),
    parallelSafe: idempotent,
    timeoutMs: tool.timeoutMs ?? defaultTimeout,
    retryPolicy: retry
      ? {
          maxAttempts: retry.maxAttempts,
          retryable: retry.retryable ?? retry.maxAttempts > 1,
          idempotent,
        }
      : idempotent
        ? { maxAttempts: 2, retryable: true, idempotent: true }
        : { maxAttempts: 1, retryable: false, idempotent: false },
  };
}

function toolSpecFor(tool: PluginToolContribution): ToolSpec {
  return {
    definition: toolDefinitionFor(tool),
    capability: 'system',
    gate: 'none',
    surface: 'browser',
  };
}

function registerOwnedTool(
  registry: ToolRegistry,
  _pluginId: string,
  ref: { generation: number; tool: PluginToolContribution },
): () => void {
  return registry.register(toolSpecFor(ref.tool));
}

function withdrawPluginRuntime(pluginId: string): void {
  const host = getToolHost();
  if (host.isMounted(pluginHostName(pluginId))) {
    try {
      host.unmount(pluginHostName(pluginId));
    } catch (error) {
      recordDiagnostic(
        pluginId,
        'unmount-failed',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  for (const [toolName, ref] of [...activeTools]) {
    if (ref.pluginId === pluginId) activeTools.delete(toolName);
  }
  for (const unsubscribe of hookUnsubscribers.get(pluginId) ?? []) {
    try {
      unsubscribe();
    } catch {
      // The registration is already gone; cleanup is best-effort.
    }
  }
  hookUnsubscribers.delete(pluginId);
  pluginHookRuntime.removePlugin(pluginId);
  pluginGenerations.delete(pluginId);
}

function registerDeclarativeHooks(manifest: WorkspacePlugin): void {
  const unsubscribers: Array<() => void> = [];
  for (const hook of manifest.contributions.hooks ?? []) {
    const unsubscribe = pluginHookRuntime.register({
      id: hook.id,
      pluginId: manifest.id,
      event: hook.event,
      priority: hook.priority ?? 0,
      timeoutMs: hook.timeoutMs ?? 5_000,
      failurePolicy: hook.failurePolicy ?? 'continue',
      handler: async (payload, signal, context) => {
        await runDeclarativeHook(manifest, hook, payload, signal, context);
      },
    });
    unsubscribers.push(unsubscribe);
  }
  hookUnsubscribers.set(manifest.id, unsubscribers);
}

async function runDeclarativeHook(
  manifest: WorkspacePlugin,
  hook: PluginHookContribution,
  payload: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  context: { executeTool?: (pluginId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown> },
): Promise<void> {
  if (hook.action.type === 'record') {
    emitEvent('hook.executed', {
      pluginId: manifest.id,
      detail: { hookId: hook.id, hookEvent: hook.event, payloadKeys: Object.keys(payload).sort() },
    });
    return;
  }
  if (!isPluginActiveState(manifest.id)) {
    throw new Error(`plugin "${manifest.id}" is not active`);
  }
  const permission = pluginPermissions.evaluate(manifest.id, requiredPermissionsForHook(hook));
  if (usesDeclaredPermissions(manifest) && !permission.allowed) {
    throw new Error(`missing hook permission(s): ${permission.missing.join(', ')}`);
  }
  const toolCall: ToolCall = {
    id: `hook_${uuidv7()}`,
    toolName: hook.action.tool,
    arguments: hook.action.arguments ?? {},
    status: 'executing',
  };
  const nestedDispatch: PluginToolRuntime['dispatch'] = async (nestedCall, nestedSignal) => {
    if (!context.executeTool) {
      return {
        toolCallId: nestedCall.id,
        output: 'No host tool dispatcher is available for a composite hook action.',
        isError: true,
      };
    }
    const raw = await context.executeTool(
      manifest.id,
      nestedCall.toolName,
      (nestedCall.arguments ?? {}) as Record<string, unknown>,
      nestedSignal ?? signal,
    );
    if (raw && typeof raw === 'object' && 'output' in raw) return raw as ToolResult;
    return {
      toolCallId: nestedCall.id,
      output: typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''),
      isError: false,
    };
  };
  const result = await executePluginTool(hook.action.tool, toolCall, {
    dispatch: nestedDispatch,
    signal,
    resolveCredential: resolveCredentialForPlugin(manifest.id),
    skipHooks: true,
  });
  if (result?.isError) {
    throw new Error(outputText(result.output).slice(0, 240));
  }
}

async function dispatchHooks(
  event: Parameters<typeof pluginHookRuntime.dispatch>[0],
  payload: Record<string, unknown>,
  options: {
    signal?: AbortSignal;
    executeTool?: (pluginId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  } = {},
): Promise<HookDispatchReport> {
  return pluginHookRuntime.dispatch(event, payload, {
    signal: options.signal,
    executeTool: options.executeTool,
    onFailure: async (failure) => {
      recordDiagnostic(failure.pluginId, 'hook-failed', `hook "${failure.hookId}" failed: ${failure.error}`, 'error', {
        hookId: failure.hookId,
        hookEvent: failure.event,
        policy: failure.policy,
        kind: failure.kind,
      });
      emitEvent('hook.failed', {
        pluginId: failure.pluginId,
        detail: { hookId: failure.hookId, hookEvent: failure.event, policy: failure.policy, kind: failure.kind },
      });
      if (failure.policy === 'disable') {
        // Awaited so the disable is committed before dispatch resolves and no
        // later hook or tool call races a half-disabled plugin.
        const disabled = setPluginEnabled(failure.pluginId, false);
        if (!disabled.ok) {
          recordDiagnostic(
            failure.pluginId,
            'hook-disable-failed',
            `could not disable plugin after hook "${failure.hookId}" failed: ${disabled.errors.join('; ')}`,
            'warning',
            { hookId: failure.hookId, hookEvent: failure.event },
          );
        }
      }
    },
  });
}

export async function emitPluginLifecycleEvent(
  event: Parameters<typeof pluginHookRuntime.dispatch>[0],
  payload: Record<string, unknown> = {},
  options: {
    signal?: AbortSignal;
    executeTool?: (pluginId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  } = {},
): Promise<HookDispatchReport> {
  return dispatchHooks(event, payload, options);
}

const announcedConversations = new Set<string>();

/** Fire conversation.started once per conversation id without retaining prompt content. */
export function emitPluginConversationStarted(
  conversationId: string,
  payload: Record<string, unknown> = {},
): void {
  if (!conversationId || announcedConversations.has(conversationId)) return;
  if (announcedConversations.size >= 500) {
    const oldest = announcedConversations.values().next().value;
    if (oldest !== undefined) announcedConversations.delete(oldest);
  }
  announcedConversations.add(conversationId);
  void emitPluginLifecycleEvent('conversation.started', { conversationId, ...payload }).catch(() => undefined);
}

function fireLifecycleHook(event: Parameters<typeof pluginHookRuntime.dispatch>[0], payload: Record<string, unknown>): void {
  void dispatchHooks(event, payload).catch((error) => {
    if (error instanceof PluginHookError) {
      emitEvent('hook.failed', {
        pluginId: error.failure.pluginId,
        detail: { hookId: error.failure.hookId, hookEvent: error.failure.event, policy: error.failure.policy },
      });
    } else {
      console.error('[plugin] lifecycle hook dispatch failed', error);
    }
  });
}

function activatePlugin(entry: InstalledPlugin): InstallResult {
  const { manifest } = entry;
  const pluginId = manifest.id;
  const warnings: string[] = [];

  transition(pluginId, 'VALIDATING');
  emitEvent('discovered', { pluginId, detail: { version: manifest.version, manifestVersion: manifest.manifestVersion } });
  const valid = checkManifestValid(manifest, pluginId);
  if (!valid.ok) return failActivation(pluginId, valid.errors, warnings);
  emitEvent('validated', { pluginId, detail: { version: manifest.version } });

  transition(pluginId, 'STAGING');
  const collisions = detectContributionCollisions(manifest, activeManifests().filter((plugin) => plugin.id !== pluginId));
  const hostErrors = checkHostRequirements(manifest);
  if (collisions.length > 0 || hostErrors.length > 0) {
    return failActivation(pluginId, [...collisions, ...hostErrors], warnings);
  }
  emitEvent('staged', { pluginId, detail: { toolCount: manifest.contributions.tools.length } });

  transition(pluginId, 'DEPENDENCY_RESOLUTION');
  const deps = checkDependencies(manifest);
  warnings.push(...deps.warnings);
  if (!deps.ok) return failActivation(pluginId, deps.errors, warnings);
  emitEvent('dependencies.resolved', { pluginId, detail: { dependencies: manifest.dependencies ?? [] } });

  transition(pluginId, 'PERMISSION_REVIEW');
  const permission = checkPermissions(manifest);
  warnings.push(...permission.warnings);
  if (!permission.ok) return failActivation(pluginId, permission.errors, warnings);

  transition(pluginId, 'PREPARING_ACTIVATION');
  const config = resolveActivationConfig(manifest);
  if (!config.ok) return failActivation(pluginId, config.errors, warnings);

  const nextGeneration = version + 1;
  try {
    const host = getToolHost();
    const definition: PluginDefinition = {
      name: pluginHostName(pluginId),
      inject: [HOST_TOOLS_SERVICE],
      apply(ctx) {
        const registry = ctx.get<ToolRegistry>(TOOLS_SERVICE_NAME);
        for (const tool of manifest.contributions.tools) {
          ctx.effect(() => registerOwnedTool(registry, pluginId, { generation: nextGeneration, tool }));
        }
      },
    };
    host.mount(definition);
    if (!host.isActive(pluginHostName(pluginId))) {
      const inspection = host.inspect().find((entry) => entry.name === pluginHostName(pluginId));
      withdrawPluginRuntime(pluginId);
      return failActivation(
        pluginId,
        [inspection?.error ?? `could not activate plugin "${pluginId}"`],
        warnings,
      );
    }
  } catch (error) {
    withdrawPluginRuntime(pluginId);
    return failActivation(
      pluginId,
      [error instanceof Error ? error.message : String(error)],
      warnings,
    );
  }

  for (const tool of manifest.contributions.tools) {
    activeTools.set(tool.name, {
      pluginId,
      generation: nextGeneration,
      tool,
    });
  }
  pluginGenerations.set(pluginId, nextGeneration);
  restartRequiredPlugins.delete(pluginId);
  persistConfigValues(manifest, config.values);
  registerDeclarativeHooks(manifest);

  const health = ensureHealth(pluginId);
  if (health.status === 'unknown' || health.status === 'unavailable') health.status = 'healthy';
  health.consecutiveFailures = 0;
  health.updatedAt = Date.now();

  runtimeErrors.delete(pluginId);
  transition(pluginId, 'ACTIVE');
  rebuildSnapshot();
  // Deactivation can happen synchronously in a snapshot listener; only publish
  // activation facts if this generation is still the live one.
  if (pluginGenerations.get(pluginId) === nextGeneration) {
    for (const tool of manifest.contributions.tools) {
      emitEvent('capability.registered', {
        pluginId,
        generation: nextGeneration,
        capabilityId: `${pluginId}:tool:${tool.name}`,
        detail: { kind: 'tool', name: tool.name },
      });
      recordDiagnostic(pluginId, 'capability-registered', `tool "${tool.name}" registered`, 'info', {
        capabilityId: `${pluginId}:tool:${tool.name}`,
      });
    }
    emitEvent('activated', {
      pluginId,
      generation: nextGeneration,
      detail: { version: manifest.version, toolNames: manifest.contributions.tools.map((tool) => tool.name) },
    });
    fireLifecycleHook('plugin.activated', {
      pluginId,
      version: manifest.version,
      generation: nextGeneration,
      tools: manifest.contributions.tools.map((tool) => tool.name),
    });
  }

  return {
    ok: true,
    errors: [],
    warnings,
    manifest,
    toolNames: manifest.contributions.tools.map((tool) => tool.name),
    status: lifecycleStates.get(pluginId),
    generation: nextGeneration,
    instanceId: pluginInstanceId(pluginId),
    pendingPermissions: permission.pendingRequired,
  };
}

// ---------------------------------------------------------------------------
// Boot, install, enable, disable, update, uninstall
// ---------------------------------------------------------------------------

function ensureBooted(): void {
  if (booted) return;
  booted = true;
  const entries = readInstalledPlugins();
  for (const entry of entries) installed.set(entry.manifest.id, entry);
  for (const entry of entries) {
    lifecycleStates.set(entry.manifest.id, 'DISCOVERED');
    if (!entry.enabled) {
      lifecycleStates.set(entry.manifest.id, 'DISABLED');
      continue;
    }
  }

  const enabledManifests = new Map<string, WorkspacePlugin>();
  for (const entry of entries) {
    if (entry.enabled) enabledManifests.set(entry.manifest.id, entry.manifest);
  }
  const resolution = resolvePluginDependencies([...enabledManifests.keys()], enabledManifests);
  const ordered: string[] = [];
  for (const id of resolution.order) {
    if (enabledManifests.has(id) && !ordered.includes(id)) ordered.push(id);
  }
  for (const id of enabledManifests.keys()) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  for (const id of ordered) {
    const entry = installed.get(id);
    if (!entry) continue;
    const result = activatePlugin(entry);
    if (!result.ok) {
      entry.enabled = false;
      writeInstalledPlugins([...installed.values()]);
    }
  }
  rebuildSnapshot();
}

export function initPluginRuntime(): PluginRuntimeSnapshot {
  ensureBooted();
  return snapshot;
}

export function installPlugin(input: unknown, source: InstalledPlugin['source'] = 'authoring'): InstallResult {
  ensureBooted();
  const availableTools = allToolDefinitions().map((definition) => definition.name);
  const validation = validatePluginManifest(input, {
    availableTools,
    installedIds: [...installed.keys()],
  });
  if (!validation.ok || !validation.manifest) {
    return {
      ok: false,
      errors: validation.errors,
      warnings: validation.warnings,
      ...(validation.manifest ? { manifest: validation.manifest } : {}),
    };
  }
  const manifest = validation.manifest;
  if (installed.has(manifest.id)) {
    return { ok: false, errors: [`Plugin "${manifest.id}" is already installed.`], warnings: [] };
  }

  const entry: InstalledPlugin = {
    manifest,
    enabled: true,
    installedAt: Date.now(),
    source,
  };
  installed.set(manifest.id, entry);
  lifecycleStates.set(manifest.id, 'DISCOVERED');
  emitEvent('discovered', { pluginId: manifest.id, detail: { source } });

  const pendingReview = checkPermissions(manifest, { emitEvent: true });
  const onlyPermissionsPending = pendingReview.pendingRequired.length > 0
    && pendingReview.errors.length > 0
    && pendingReview.errors.every((error) => error.includes('has not been granted'));
  if (onlyPermissionsPending) {
    entry.enabled = false;
    lifecycleStates.set(manifest.id, 'PERMISSION_REVIEW');
    writeInstalledPlugins([...installed.values()]);
    rebuildSnapshot();
    recordDiagnostic(
      manifest.id,
      'permission-review',
      `Waiting for permission approval: ${pendingReview.pendingRequired.join(', ')}`,
      'info',
      { permissions: pendingReview.pendingRequired },
    );
    return {
      ok: true,
      errors: [],
      warnings: [
        ...validation.warnings,
        ...pendingReview.warnings,
        `Permission review required before activation: ${pendingReview.pendingRequired.join(', ')}`,
      ],
      manifest,
      toolNames: [],
      status: 'PERMISSION_REVIEW',
      instanceId: pluginInstanceId(manifest.id),
    };
  }

  const result = activatePlugin(entry);
  if (!result.ok) {
    installed.delete(manifest.id);
    lifecycleStates.delete(manifest.id);
    runtimeErrors.delete(manifest.id);
    rebuildSnapshot();
    return { ...result, errors: [...validation.errors, ...result.errors], warnings: [...validation.warnings, ...result.warnings] };
  }
  writeInstalledPlugins([...installed.values()]);
  const current = installed.get(manifest.id);
  if (current) current.enabled = true;
  rebuildSnapshot();
  emitEvent('installed', {
    pluginId: manifest.id,
    generation: result.generation,
    detail: { source, version: manifest.version },
  });
  return {
    ...result,
    warnings: [...validation.warnings, ...result.warnings],
    manifest,
  };
}

export function installCatalogPlugin(pluginId: string): InstallResult {
  const entry = findCatalogPlugin(pluginId);
  if (!entry) {
    return {
      ok: false,
      errors: [`Unknown catalog plugin "${pluginId}".`],
      warnings: [],
    };
  }
  return installPlugin(entry, 'marketplace');
}

export function setPluginEnabled(pluginId: string, enabled: boolean): InstallResult {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry) {
    return { ok: false, errors: [`Plugin "${pluginId}" is not installed.`], warnings: [] };
  }
  if (enabled) {
    if (entry.enabled && isPluginActiveState(pluginId)) {
      return {
        ok: true,
        errors: [],
        warnings: [],
        manifest: entry.manifest,
        toolNames: entry.manifest.contributions.tools.map((tool) => tool.name),
        status: lifecycleStates.get(pluginId),
        generation: pluginGenerations.get(pluginId),
        instanceId: pluginInstanceId(pluginId),
      };
    }
    entry.enabled = true;
    lifecycleStates.set(pluginId, lifecycleStates.get(pluginId) ?? 'DISABLED');
    const result = activatePlugin(entry);
    if (!result.ok) {
      entry.enabled = false;
      rebuildSnapshot();
      return result;
    }
    writeInstalledPlugins([...installed.values()]);
    rebuildSnapshot();
    return result;
  }

  entry.enabled = false;
  const hadRuntime = getToolHost().isMounted(pluginHostName(pluginId)) || isPluginActiveState(pluginId);
  const inFlight = pluginInFlight.get(pluginId) ?? 0;
  if (hadRuntime || inFlight > 0) {
    transition(pluginId, 'DRAINING');
    drainTargets.set(pluginId, 'DISABLED');
  } else {
    transition(pluginId, 'DISABLED');
  }
  withdrawPluginRuntime(pluginId);
  writeInstalledPlugins([...installed.values()]);
  rebuildSnapshot();
  emitEvent('disabled', { pluginId, detail: { inFlight } });
  recordDiagnostic(pluginId, 'disabled', `plugin "${pluginId}" disabled`, 'info');
  if (inFlight === 0) {
    transition(pluginId, 'DISABLED');
    drainTargets.delete(pluginId);
    fireLifecycleHook('plugin.disabled', { pluginId, reason: 'disabled' });
  } else {
    fireLifecycleHook('plugin.disabled', { pluginId, reason: 'draining', inFlight });
  }
  return {
    ok: true,
    errors: [],
    warnings: [],
    manifest: entry.manifest,
    toolNames: [],
    status: lifecycleStates.get(pluginId),
    instanceId: pluginInstanceId(pluginId),
  };
}

function validateCandidateForUpdate(pluginId: string, input: unknown): InstallResult {
  const exclude = new Set<string>();
  const previous = installed.get(pluginId);
  for (const tool of previous?.manifest.contributions.tools ?? []) exclude.add(tool.name);
  if (input && typeof input === 'object') {
    const raw = input as { contributions?: { tools?: Array<{ name?: unknown }> } };
    for (const tool of raw.contributions?.tools ?? []) {
      if (typeof tool.name === 'string') exclude.add(tool.name);
    }
  }
  const availableTools = allToolDefinitions()
    .filter((definition) => !exclude.has(definition.name))
    .map((definition) => definition.name);
  const validation = validatePluginManifest(input, {
    availableTools,
    installedIds: [...installed.keys()].filter((id) => id !== pluginId),
  });
  return {
    ok: validation.ok,
    errors: validation.errors,
    warnings: validation.warnings,
    ...(validation.manifest ? { manifest: validation.manifest } : {}),
  };
}

export function updatePlugin(pluginId: string, input: unknown): InstallResult {
  ensureBooted();
  const existing = installed.get(pluginId);
  if (!existing) {
    return { ok: false, errors: [`Plugin "${pluginId}" is not installed.`], warnings: [] };
  }
  const validation = validateCandidateForUpdate(pluginId, input);
  if (!validation.ok || !validation.manifest) {
    return {
      ok: false,
      errors: validation.errors.length > 0 ? validation.errors : ['Invalid plugin manifest.'],
      warnings: validation.warnings,
    };
  }
  const manifest = validation.manifest;
  if (manifest.id !== pluginId) {
    return {
      ok: false,
      errors: [`Manifest id "${manifest.id}" does not match updated plugin "${pluginId}".`],
      warnings: validation.warnings,
    };
  }

  const candidate: InstalledPlugin = {
    ...existing,
    manifest,
    installedAt: existing.installedAt,
  };

  if (!existing.enabled) {
    // Keep a disabled package disabled, but validate its new contract and
    // dependencies so a later enable cannot fail silently.
    const previous = installed.get(pluginId);
    installed.set(pluginId, candidate);
    const review = reviewPluginBeforeActivation(manifest, { emitPermissionRequest: false });
    if (!review.ok) {
      if (previous) installed.set(pluginId, previous);
      return {
        ok: false,
        errors: review.errors,
        warnings: [...validation.warnings, ...review.warnings],
        manifest,
      };
    }
    lifecycleStates.set(pluginId, 'DISABLED');
    writeInstalledPlugins([...installed.values()]);
    rebuildSnapshot();
    emitEvent('updated', {
      pluginId,
      detail: { version: manifest.version, active: false },
    });
    return {
      ok: true,
      errors: [],
      warnings: [...validation.warnings, ...review.warnings],
      manifest,
      toolNames: [],
      status: 'DISABLED',
      instanceId: pluginInstanceId(pluginId),
    };
  }

  // Preflight before touching the live capability set.
  const preflight = reviewPluginBeforeActivation(manifest, { emitPermissionRequest: false });
  if (!preflight.ok) {
    return {
      ok: false,
      errors: preflight.errors,
      warnings: [...validation.warnings, ...preflight.warnings],
      manifest,
      status: lifecycleStates.get(pluginId),
    };
  }

  const previousToolNames = existing.manifest.contributions.tools.map((tool) => tool.name);
  withdrawPluginRuntime(pluginId);
  lifecycleStates.set(pluginId, 'VALIDATING');
  installed.set(pluginId, candidate);
  const activation = activatePlugin(candidate);
  if (activation.ok) {
    writeInstalledPlugins([...installed.values()]);
    rebuildSnapshot();
    emitEvent('updated', {
      pluginId,
      generation: activation.generation,
      detail: {
        fromVersion: existing.manifest.version,
        toVersion: manifest.version,
        previousToolNames,
        toolNames: activation.toolNames ?? [],
      },
    });
    recordDiagnostic(pluginId, 'updated', `plugin updated to ${manifest.version}`, 'info', {
      fromVersion: existing.manifest.version,
      toVersion: manifest.version,
    });
    return {
      ...activation,
      warnings: [...validation.warnings, ...activation.warnings],
      manifest,
    };
  }

  // Activation failed: restore the previous package and bring its generation
  // back up. New invocations never saw the failed candidate because its tools
  // were never published.
  installed.set(pluginId, existing);
  runtimeErrors.delete(pluginId);
  const rollback = activatePlugin(existing);
  if (rollback.ok) {
    emitEvent('rolled_back', {
      pluginId,
      generation: rollback.generation,
      detail: { failedVersion: manifest.version, restoredVersion: existing.manifest.version },
    });
    recordDiagnostic(
      pluginId,
      'update-rolled-back',
      `update to ${manifest.version} failed; restored ${existing.manifest.version}`,
      'warning',
      { errors: activation.errors },
    );
  } else {
    transition(pluginId, 'QUARANTINED');
    emitEvent('quarantined', {
      pluginId,
      detail: { failedVersion: manifest.version, rollbackErrors: rollback.errors },
    });
    recordDiagnostic(
      pluginId,
      'rollback-failed',
      `update to ${manifest.version} failed and rollback could not reactivate ${existing.manifest.version}`,
      'error',
      { errors: [...activation.errors, ...rollback.errors] },
    );
  }
  writeInstalledPlugins([...installed.values()]);
  rebuildSnapshot();
  return {
    ok: false,
    errors: activation.errors,
    warnings: [...validation.warnings, ...activation.warnings],
    manifest,
    status: lifecycleStates.get(pluginId),
    ...(rollback.ok ? { generation: rollback.generation } : {}),
    instanceId: pluginInstanceId(pluginId),
  };
}

export function reloadPlugin(pluginId: string): InstallResult {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry) return { ok: false, errors: [`Plugin "${pluginId}" is not installed.`], warnings: [] };
  if (!entry.enabled) return setPluginEnabled(pluginId, true);
  withdrawPluginRuntime(pluginId);
  runtimeErrors.delete(pluginId);
  const result = activatePlugin(entry);
  rebuildSnapshot();
  return result;
}

export function uninstallPlugin(pluginId: string): boolean {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry) return false;
  const inFlight = pluginInFlight.get(pluginId) ?? 0;
  if (isPluginActiveState(pluginId) || getToolHost().isMounted(pluginHostName(pluginId)) || inFlight > 0) {
    transition(pluginId, 'DRAINING');
  }
  drainTargets.set(pluginId, 'REMOVED');
  withdrawPluginRuntime(pluginId);
  installed.delete(pluginId);
  runtimeErrors.delete(pluginId);
  pluginPermissions.revokeAll(pluginId);
  const configs = readStoredConfigs();
  if (configs[pluginId]) {
    delete configs[pluginId];
    writeStoredConfigs(configs);
  }
  restartRequiredPlugins.delete(pluginId);
  lifecycleStates.set(pluginId, 'REMOVED');
  if (inFlight === 0) {
    drainTargets.delete(pluginId);
    hookUnsubscribers.delete(pluginId);
    emitEvent('disabled', { pluginId, detail: { reason: 'removed' } });
  }
  writeInstalledPlugins([...installed.values()]);
  rebuildSnapshot();
  emitEvent('removed', { pluginId, detail: { inFlight } });
  recordDiagnostic(pluginId, 'removed', `plugin "${pluginId}" removed`, 'info');
  fireLifecycleHook('plugin.disabled', { pluginId, reason: 'removed' });
  return true;
}

// ---------------------------------------------------------------------------
// Permissions and configuration API
// ---------------------------------------------------------------------------

export function listPluginPermissionGrants(pluginId?: string): PluginPermissionGrant[] {
  if (pluginId) return pluginPermissions.grantsFor(pluginId);
  return pluginPermissions.list();
}

export function grantPluginPermission(
  pluginId: string,
  permission: PermissionId,
  grantedBy = 'user',
  expiresAt: number | null = null,
): { ok: boolean; grant?: PluginPermissionGrant; errors: string[] } {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry) return { ok: false, errors: [`Plugin "${pluginId}" is not installed.`] };
  const declared = entry.manifest.permissions ?? [];
  if (!declared.some((request) => request.permission === permission)) {
    return {
      ok: false,
      errors: [`Plugin "${pluginId}" did not declare permission "${permission}".`],
    };
  }
  const grant = pluginPermissions.grant({ pluginId, permission, grantedBy, expiresAt });
  rebuildSnapshot();
  return { ok: true, grant, errors: [] };
}

export function revokePluginPermission(
  grantId: string,
): { ok: boolean; disabled: boolean; errors: string[] } {
  ensureBooted();
  const grant = pluginPermissions.list().find((entry) => entry.id === grantId);
  if (!grant) return { ok: false, disabled: false, errors: [`Permission grant "${grantId}" not found.`] };
  const revoked = pluginPermissions.revoke(grantId);
  if (!revoked) return { ok: false, disabled: false, errors: [`Permission grant "${grantId}" is not active.`] };
  const entry = installed.get(grant.pluginId);
  let disabled = false;
  if (entry?.enabled) {
    const stillGranted = pluginPermissions.grantedSet(grant.pluginId);
    const required = new Set<PermissionId>();
    for (const request of entry.manifest.permissions ?? []) {
      if (request.required) required.add(request.permission);
    }
    for (const permission of derivedPermissionsForManifest(entry.manifest)) required.add(permission);
    const missing = [...required].filter((permission) => !stillGranted.has(permission));
    if (missing.length > 0) {
      setPluginEnabled(grant.pluginId, false);
      disabled = true;
      emitEvent('permission.revoked', {
        pluginId: grant.pluginId,
        detail: { permission: grant.permission, disabled, missing },
      });
    } else {
      emitEvent('permission.revoked', {
        pluginId: grant.pluginId,
        detail: { permission: grant.permission, disabled },
      });
    }
  }
  rebuildSnapshot();
  return { ok: true, disabled, errors: [] };
}

export function revokePluginPermissionsFor(pluginId: string, permission?: PermissionId): number {
  ensureBooted();
  const count = pluginPermissions.revokeAll(pluginId, permission);
  if (count > 0) rebuildSnapshot();
  return count;
}

export function getPluginConfig(pluginId: string): PluginConfigUpdateResult {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry) {
    return {
      ok: false,
      errors: [`Plugin "${pluginId}" is not installed.`],
      values: {},
      restartRequiredKeys: [],
      restartRequired: false,
    };
  }
  const stored = readStoredConfigs()[pluginId];
  const result = configForManifest(entry.manifest, stored?.values ?? {}, stored?.version);
  return {
    ok: result.ok,
    errors: result.errors,
    values: result.values,
    restartRequiredKeys: [],
    restartRequired: restartRequiredPlugins.has(pluginId),
  };
}

export function setPluginConfig(
  pluginId: string,
  patch: Record<string, PluginConfigValue>,
): PluginConfigUpdateResult {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry) {
    return {
      ok: false,
      errors: [`Plugin "${pluginId}" is not installed.`],
      values: {},
      restartRequiredKeys: [],
      restartRequired: false,
    };
  }
  if (!entry.manifest.config) {
    return {
      ok: false,
      errors: [`Plugin "${pluginId}" does not declare configuration fields.`],
      values: {},
      restartRequiredKeys: [],
      restartRequired: false,
    };
  }
  const configs = readStoredConfigs();
  const stored = configs[pluginId];
  const merged = { ...(stored?.values ?? {}), ...patch };
  const result = configForManifest(entry.manifest, merged, stored?.version);
  if (!result.ok) {
    return {
      ok: false,
      errors: result.errors,
      values: result.values,
      restartRequiredKeys: [],
      restartRequired: restartRequiredPlugins.has(pluginId),
    };
  }
  const restartRequired = result.restartRequiredKeys.length > 0;
  if (restartRequired) restartRequiredPlugins.add(pluginId);
  configs[pluginId] = {
    version: entry.manifest.config.version,
    values: result.values,
    restartRequired: restartRequired || restartRequiredPlugins.has(pluginId),
  };
  writeStoredConfigs(configs);
  rebuildSnapshot();
  return {
    ok: true,
    errors: [],
    values: result.values,
    restartRequiredKeys: result.restartRequiredKeys,
    restartRequired: restartRequiredPlugins.has(pluginId),
  };
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

interface ExecuteRuntime extends PluginToolRuntime {
  skipHooks?: boolean;
}

function resolveCredentialForPlugin(
  pluginId: string,
): PluginToolRuntime['resolveCredential'] {
  return async (reference) => {
    if (!credentialResolver) return null;
    return credentialResolver(pluginId, reference);
  };
}

function beginPluginInvocation(pluginId: string): () => void {
  pluginInFlight.set(pluginId, (pluginInFlight.get(pluginId) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const remaining = Math.max(0, (pluginInFlight.get(pluginId) ?? 1) - 1);
    if (remaining === 0) pluginInFlight.delete(pluginId);
    else pluginInFlight.set(pluginId, remaining);
    if (remaining > 0) return;
    const target = drainTargets.get(pluginId);
    if (target) {
      drainTargets.delete(pluginId);
      if (!installed.has(pluginId)) {
        lifecycleStates.set(pluginId, 'REMOVED');
      } else {
        lifecycleStates.set(pluginId, target);
        rebuildSnapshot();
        if (target === 'DISABLED') {
          fireLifecycleHook('plugin.disabled', { pluginId, reason: 'drained' });
        }
      }
      emitEvent('drained', { pluginId, detail: { target } });
    }
  };
}

function outputText(output: ToolResult['output']): string {
  return typeof output === 'string' ? output : JSON.stringify(output);
}

function normalizeHookResult(raw: unknown, toolCallId: string): ToolResult {
  if (raw && typeof raw === 'object' && 'output' in raw) {
    const result = raw as ToolResult;
    return {
      ...result,
      output: typeof result.output === 'string' ? result.output : JSON.stringify(result.output ?? ''),
      isError: Boolean(result.isError),
    };
  }
  return {
    toolCallId,
    output: typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''),
    isError: false,
  };
}

export function pluginToolRefs(): PluginToolRef[] {
  return [...activeTools.values()].map((ref) => ({
    pluginId: ref.pluginId,
    tool: ref.tool,
    generation: ref.generation,
  }));
}

export function isPluginTool(toolName: string): boolean {
  return activeTools.has(toolName);
}

export async function executePluginTool(
  toolName: string,
  call: ToolCall,
  runtime: ExecuteRuntime = {
    dispatch: async (nested) => ({
      toolCallId: nested.id,
      output: 'Tool dispatch is not available in this context.',
      isError: true,
    }),
  },
): Promise<ToolResult> {
  ensureBooted();
  const ref = activeTools.get(toolName);
  const invocationId = `pinvk_${uuidv7()}`;
  if (!ref) {
    return {
      toolCallId: call.id,
      output: `Plugin tool "${toolName}" is not registered.`,
      isError: true,
    };
  }
  const entry = installed.get(ref.pluginId);
  const state = lifecycleStates.get(ref.pluginId);
  if (!entry || !entry.enabled || !(state === 'ACTIVE' || state === 'DEGRADED')) {
    return {
      toolCallId: call.id,
      output: `Plugin "${ref.pluginId}" is not active (state: ${state ?? 'disabled'}).`,
      isError: true,
    };
  }
  if (pluginGenerations.get(ref.pluginId) !== ref.generation) {
    recordDiagnostic(ref.pluginId, 'stale-capability', `stale capability "${toolName}" refused`, 'warning', {
      capabilityId: `${ref.pluginId}:tool:${toolName}`,
    });
    return {
      toolCallId: call.id,
      output: `Plugin tool "${toolName}" belongs to a stale generation and was not invoked.`,
      isError: true,
    };
  }

  const authorize = pluginPermissions.authorizeTool(entry.manifest, ref.tool);
  if (!authorize.allowed) {
    recordDiagnostic(
      ref.pluginId,
      'permission-denied',
      `tool "${toolName}" denied: missing ${authorize.missing.join(', ')}`,
      'warning',
      { capabilityId: `${ref.pluginId}:tool:${toolName}` },
    );
    emitEvent('capability.denied', {
      pluginId: ref.pluginId,
      generation: ref.generation,
      capabilityId: `${ref.pluginId}:tool:${toolName}`,
      detail: { toolName, missing: authorize.missing },
    });
    emitEvent('invocation.failed', {
      pluginId: ref.pluginId,
      generation: ref.generation,
      capabilityId: `${ref.pluginId}:tool:${toolName}`,
      detail: { invocationId, toolName, reason: 'permission_denied' },
    });
    return {
      toolCallId: call.id,
      output: `Plugin tool "${toolName}" was refused: missing permission ${authorize.missing.join(', ')}.`,
      isError: true,
    };
  }

  const maxConcurrency = Math.max(1, ref.tool.maxConcurrency ?? 8);
  const running = toolInFlight.get(toolName) ?? 0;
  if (running >= maxConcurrency) {
    emitEvent('invocation.failed', {
      pluginId: ref.pluginId,
      generation: ref.generation,
      capabilityId: `${ref.pluginId}:tool:${toolName}`,
      detail: { invocationId, toolName, reason: 'concurrency_limit' },
    });
    return {
      toolCallId: call.id,
      output: `Plugin tool "${toolName}" is at its concurrency limit (${maxConcurrency}). Try again shortly.`,
      isError: true,
    };
  }

  toolInFlight.set(toolName, running + 1);
  const endInvocation = beginPluginInvocation(ref.pluginId);
  const startedAt = Date.now();
  const signal = runtime.signal ?? new AbortController().signal;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  emitEvent('capability.resolved', {
    pluginId: ref.pluginId,
    generation: ref.generation,
    capabilityId: `${ref.pluginId}:tool:${toolName}`,
    detail: { toolName, invocationId },
  });
  emitEvent('invocation.started', {
    pluginId: ref.pluginId,
    generation: ref.generation,
    capabilityId: `${ref.pluginId}:tool:${toolName}`,
    detail: { invocationId, toolName },
  });

  try {
    if (!runtime.skipHooks) {
      let hookFailure: PluginHookError | null = null;
      try {
        await dispatchHooks(
          'tool.invocation.requested',
          {
            pluginId: ref.pluginId,
            toolName,
            invocationId,
            arguments: (call.arguments ?? {}) as Record<string, unknown>,
          },
          {
            signal,
            executeTool: async (targetPluginId, targetTool, args) => {
              const nestedCall: ToolCall = {
                id: `nested_${uuidv7()}`,
                toolName: targetTool,
                arguments: args,
                status: 'executing',
              };
              return executePluginTool(targetTool, nestedCall, {
                dispatch: runtime.dispatch,
                signal,
                resolveCredential: runtime.resolveCredential ?? resolveCredentialForPlugin(targetPluginId),
                skipHooks: true,
              });
            },
          },
        );
      } catch (error) {
        if (error instanceof PluginHookError) {
          hookFailure = error;
        } else {
          recordDiagnostic(
            ref.pluginId,
            'hook-dispatch-failed',
            `pre-invocation hook dispatch threw unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
            'error',
            { invocationId, toolName },
          );
        }
      }
      // A pre-invocation hook with `fail` policy blocks the side effect: the
      // tool must not run when its observer contract failed closed.
      if (hookFailure) {
        const message = `Plugin tool "${toolName}" was not executed because hook "${hookFailure.failure.hookId}" failed.`;
        recordDiagnostic(ref.pluginId, 'invocation-failed', message, 'error', {
          invocationId,
          toolName,
          hookId: hookFailure.failure.hookId,
          hookEvent: hookFailure.failure.event,
          hookKind: hookFailure.failure.kind,
        });
        emitEvent('invocation.failed', {
          pluginId: ref.pluginId,
          generation: ref.generation,
          capabilityId: `${ref.pluginId}:tool:${toolName}`,
          detail: { invocationId, toolName, reason: 'hook_failed' },
        });
        return { toolCallId: call.id, output: message, isError: true };
      }
    }

    const effectiveRuntime: PluginToolRuntime = {
      dispatch: runtime.dispatch,
      signal,
      resolveCredential: runtime.resolveCredential ?? resolveCredentialForPlugin(ref.pluginId),
    };

    const timeoutMs = ref.tool.timeoutMs;
    const execution = runPluginTool(ref.tool, call, effectiveRuntime);
    let result: ToolResult;
    if (timeoutMs && timeoutMs > 0) {
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort();
      signal.addEventListener('abort', onOuterAbort, { once: true });
      const timed = new Promise<ToolResult>((resolve) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          resolve({
            toolCallId: call.id,
            output: `Plugin tool "${toolName}" timed out after ${timeoutMs}ms.`,
            isError: true,
          });
        }, timeoutMs);
      });
      result = await Promise.race([
        execution.then((value) => value),
        timed,
      ]);
      signal.removeEventListener('abort', onOuterAbort);
    } else {
      result = await execution;
    }
    result = normalizeHookResult(result, call.id);

    const latencyMs = Date.now() - startedAt;
    updateHealth(ref.pluginId, { ok: !result.isError, latencyMs, error: result.isError ? outputText(result.output) : undefined });
    if (result.isError) {
      emitEvent('invocation.failed', {
        pluginId: ref.pluginId,
        generation: ref.generation,
        capabilityId: `${ref.pluginId}:tool:${toolName}`,
        detail: { invocationId, toolName, latencyMs },
      });
    } else {
      emitEvent('invocation.completed', {
        pluginId: ref.pluginId,
        generation: ref.generation,
        capabilityId: `${ref.pluginId}:tool:${toolName}`,
        detail: { invocationId, toolName, latencyMs },
      });
    }
    if (!runtime.skipHooks) {
      try {
        await dispatchHooks('tool.execution.completed', {
          pluginId: ref.pluginId,
          toolName,
          invocationId,
          ok: !result.isError,
          latencyMs,
        });
      } catch (error) {
        // The tool result already exists; a post-execution hook failure is
        // reported but cannot rewrite a completed side effect.
        if (!(error instanceof PluginHookError)) {
          recordDiagnostic(
            ref.pluginId,
            'hook-dispatch-failed',
            `post-execution hook dispatch threw unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
            'error',
            { invocationId, toolName },
          );
        }
      }
    }
    return result;
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const message = error instanceof Error ? error.message : String(error);
    updateHealth(ref.pluginId, { ok: false, latencyMs, error: message });
    emitEvent('invocation.failed', {
      pluginId: ref.pluginId,
      generation: ref.generation,
      capabilityId: `${ref.pluginId}:tool:${toolName}`,
      detail: { invocationId, toolName, latencyMs, reason: 'exception' },
    });
    recordDiagnostic(ref.pluginId, 'invocation-failed', `tool "${toolName}" threw: ${message.slice(0, 240)}`, 'error', {
      capabilityId: `${ref.pluginId}:tool:${toolName}`,
    });
    return {
      toolCallId: call.id,
      output: `Plugin tool "${toolName}" failed: ${message}`,
      isError: true,
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    const current = toolInFlight.get(toolName) ?? 1;
    if (current <= 1) toolInFlight.delete(toolName);
    else toolInFlight.set(toolName, current - 1);
    endInvocation();
  }
}

// ---------------------------------------------------------------------------
// Resources, services, workflows, capability catalog
// ---------------------------------------------------------------------------

function isPluginUsable(pluginId: string): boolean {
  const entry = installed.get(pluginId);
  return Boolean(entry?.enabled && isPluginActiveState(pluginId));
}

export async function readPluginResource(
  pluginId: string,
  idOrPath: string,
  options: Pick<ResourceReadOptions, 'maxBytes'> = {},
): Promise<PluginResourceLookup> {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry) {
    return { ok: false, code: 'unknown-plugin', error: `Plugin "${pluginId}" is not installed.` };
  }
  if (!entry.enabled || !isPluginActiveState(pluginId)) {
    return { ok: false, code: 'plugin-disabled', error: `Plugin "${pluginId}" is not enabled.` };
  }
  const result = await resolvePluginResource(entry.manifest, idOrPath, {
    enabled: true,
    maxBytes: options.maxBytes,
    resolveExternal: async (owner, resource) => {
      if (!resourceResolver) return null;
      return resourceResolver(owner, resource);
    },
  });
  if (result.ok) {
    emitEvent('resource.accessed', {
      pluginId,
      generation: pluginGenerations.get(pluginId),
      capabilityId: `${pluginId}:resource:${result.resource.id}`,
      detail: { resourceId: result.resource.id, bytes: result.bytes, kind: result.resource.kind },
    });
    try {
      await dispatchHooks('resource.accessed', {
        pluginId,
        resourceId: result.resource.id,
        kind: result.resource.kind,
        bytes: result.bytes,
      });
    } catch {
      // Access already succeeded; hook failure policy handles its own plugin.
    }
  }
  return result;
}

export function pluginWorkflows(): PluginWorkflowView[] {
  return activeManifests().flatMap((manifest) =>
    (manifest.contributions.workflows ?? []).map((workflow) => ({
      ...workflow,
      pluginId: manifest.id,
      pluginName: manifest.name,
    })),
  );
}

export function resolvePluginService(
  pluginId: string,
  serviceName: string,
): { service: PluginServiceContribution; pluginId: string; kind: 'resource' | 'tool' | 'declarative'; target?: string } | null {
  for (const manifest of activeManifests()) {
    if (pluginId && manifest.id !== pluginId) continue;
    const service = (manifest.contributions.services ?? []).find((entry) => entry.name === serviceName);
    if (!service) continue;
    const source = service.source;
    return {
      service,
      pluginId: manifest.id,
      kind: source?.type === 'tool' ? 'tool' : source?.type === 'resource' ? 'resource' : 'declarative',
      ...(source?.type === 'tool' ? { target: source.tool } : source?.type === 'resource' ? { target: source.resourceId } : {}),
    };
  }
  return null;
}

export function pluginResources(): PluginResourceView[] {
  return activeManifests().flatMap((manifest) =>
    (manifest.contributions.resources ?? []).map((resource) => ({
      pluginId: manifest.id,
      pluginName: manifest.name,
      id: resource.id,
      title: resource.title,
      description: resource.description,
      kind: resource.kind,
      path: resource.path,
      mimeType: resource.mimeType,
      capabilityId: `${manifest.id}:resource:${resource.id}`,
      generation: pluginGenerations.get(manifest.id) ?? 0,
    })),
  );
}

export function pluginCapabilityCatalog(): PluginCapabilityDescriptor[] {
  const catalog: PluginCapabilityDescriptor[] = [];
  for (const manifest of activeManifests()) {
    const pluginId = manifest.id;
    const generation = pluginGenerations.get(pluginId) ?? 0;
    const health = ensureHealth(pluginId);
    const permissionsDeclared = usesDeclaredPermissions(manifest);
    for (const tool of manifest.contributions.tools) {
      catalog.push({
        id: `${pluginId}:tool:${tool.name}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'tool',
        name: tool.name,
        description: tool.description,
        capabilityVersion: tool.version ?? '1.0.0',
        generation,
        health: health.status,
        available: true,
        permissions: permissionsDeclared ? requiredPermissionsForTool(tool) : [],
        sideEffect: tool.sideEffect ?? (tool.kind === 'http' ? 'network' : 'composite'),
        hasSchema: true,
        tags: tool.tags,
      });
    }
    for (const skill of manifest.contributions.skills) {
      catalog.push({
        id: `${pluginId}:skill:${skill.name}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'skill',
        name: skill.name,
        description: skill.description,
        generation,
        health: health.status,
        available: true,
        permissions: [],
        hasSchema: false,
        tags: skill.tags,
      });
    }
    for (const resource of manifest.contributions.resources ?? []) {
      catalog.push({
        id: `${pluginId}:resource:${resource.id}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'resource',
        name: resource.id,
        description: resource.description ?? resource.title,
        generation,
        health: health.status,
        available: true,
        permissions: permissionsDeclared ? ['capability.invoke'] : [],
        hasSchema: false,
        tags: resource.tags,
      });
    }
    for (const command of manifest.contributions.commands) {
      catalog.push({
        id: `${pluginId}:command:${command.id}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'command',
        name: command.label,
        description: command.description,
        generation,
        health: health.status,
        available: true,
        permissions: [],
        hasSchema: false,
      });
    }
    for (const workflow of manifest.contributions.workflows ?? []) {
      catalog.push({
        id: `${pluginId}:workflow:${workflow.id}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'workflow',
        name: workflow.title,
        description: workflow.description,
        generation,
        health: health.status,
        available: true,
        permissions: permissionsDeclared ? ['capability.invoke'] : [],
        sideEffect: 'workflow',
        hasSchema: Boolean(workflow.inputSchema),
      });
    }
    for (const service of manifest.contributions.services ?? []) {
      catalog.push({
        id: `${pluginId}:service:${service.name}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'service',
        name: service.name,
        description: service.description,
        generation,
        health: health.status,
        available: true,
        permissions: [],
        hasSchema: false,
      });
    }
    for (const mcp of manifest.contributions.mcp ?? []) {
      catalog.push({
        id: `${pluginId}:mcp:${mcp.serverId}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'mcp',
        name: mcp.serverId,
        description: mcp.description ?? `MCP server ${mcp.serverId}`,
        generation,
        health: health.status,
        available: true,
        permissions: permissionsDeclared ? ['external.integration'] : [],
        hasSchema: false,
        tags: mcp.tags,
      });
    }
    for (const ui of manifest.contributions.ui ?? []) {
      catalog.push({
        id: `${pluginId}:ui:${ui.kind}:${ui.id}`,
        pluginId,
        pluginName: manifest.name,
        pluginVersion: manifest.version,
        capability: 'ui',
        name: ui.title,
        description: ui.description,
        generation,
        health: health.status,
        available: true,
        permissions: permissionsDeclared ? ['ui.contribute'] : [],
        hasSchema: false,
      });
    }
  }
  return catalog.sort(
    (a, b) => a.capability.localeCompare(b.capability) || a.id.localeCompare(b.id),
  );
}

export interface CapabilityDiscoveryQuery {
  query?: string;
  capability?: PluginCapabilityDescriptor['capability'] | PluginCapabilityDescriptor['capability'][];
  pluginId?: string;
  limit?: number;
}

/**
 * Deterministic host-side discovery. Returns metadata and never full tool
 * schemas; callers disclose schemas only for selected capability ids.
 */
export function discoverPluginCapabilities(
  options: CapabilityDiscoveryQuery = {},
): PluginCapabilityDescriptor[] {
  const kinds = options.capability
    ? new Set(Array.isArray(options.capability) ? options.capability : [options.capability])
    : null;
  const text = (options.query ?? '').trim().toLowerCase();
  const tokens = text.split(/\s+/).filter(Boolean);
  const scored = pluginCapabilityCatalog()
    .filter((entry) => entry.available)
    .filter((entry) => !kinds || kinds.has(entry.capability))
    .filter((entry) => !options.pluginId || entry.pluginId === options.pluginId)
    .map((entry) => {
      if (tokens.length === 0) return { entry, score: 0 };
      const haystack = `${entry.name} ${entry.description ?? ''} ${entry.pluginName} ${(entry.tags ?? []).join(' ')}`.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (entry.name.toLowerCase() === token) score += 6;
        else if (entry.name.toLowerCase().includes(token)) score += 4;
        else if (haystack.includes(token)) score += 1;
      }
      return { entry, score };
    })
    .filter(({ score }) => tokens.length === 0 || score > 0)
    .sort((a, b) => b.score - a.score || a.entry.capability.localeCompare(b.entry.capability) || a.entry.id.localeCompare(b.entry.id));
  const limit = options.limit ?? 20;
  const selected = scored.slice(0, limit).map(({ entry }) => entry);
  if (selected.length > 0) {
    pluginPlatformLog.emit('capability.resolved', {
      detail: { query: text, kinds: kinds ? [...kinds] : 'all', capabilityIds: selected.map((entry) => entry.id) },
    });
  }
  return selected;
}

export interface PluginCapabilitySchemaView {
  capabilityId: string;
  pluginId: string;
  pluginName: string;
  pluginVersion: string;
  generation: number;
  toolName?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  permissions: readonly PermissionId[];
  sideEffect?: string;
  idempotent?: boolean;
  timeoutMs?: number;
  maxConcurrency?: number;
  requiresApproval?: boolean;
  workflow?: PluginWorkflowContribution;
  resource?: { id: string; kind: PluginResourceContribution['kind']; title: string };
  skill?: { name: string; description: string; body: string };
}

/** Disclose the full contract for one selected capability. */
export function getPluginCapabilitySchema(
  capabilityIdOrToolName: string,
): PluginCapabilitySchemaView | null {
  ensureBooted();
  const toolRef = activeTools.get(capabilityIdOrToolName);
  let manifest: WorkspacePlugin | undefined;
  let pluginId: string;
  if (toolRef) {
    pluginId = toolRef.pluginId;
    manifest = installed.get(pluginId)?.manifest;
  } else {
    const descriptor = pluginCapabilityCatalog().find((entry) => entry.id === capabilityIdOrToolName);
    if (!descriptor) return null;
    pluginId = descriptor.pluginId;
    manifest = installed.get(pluginId)?.manifest;
  }
  if (!manifest || !isPluginUsable(pluginId)) return null;
  const generation = pluginGenerations.get(pluginId) ?? 0;
  const id = toolRef
    ? `${pluginId}:tool:${toolRef.tool.name}`
    : capabilityIdOrToolName;

  const tool = toolRef?.tool;
  if (tool) {
    const descriptor = pluginCapabilityCatalog().find((entry) => entry.id === id);
    pluginPlatformLog.emit('capability.resolved', {
      pluginId,
      generation,
      capabilityId: id,
      detail: { operation: 'schema', toolName: tool.name },
    });
    return {
      capabilityId: id,
      pluginId,
      pluginName: manifest.name,
      pluginVersion: manifest.version,
      generation,
      toolName: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      permissions: usesDeclaredPermissions(manifest) ? requiredPermissionsForTool(tool) : [],
      sideEffect: descriptor?.sideEffect,
      idempotent: tool.idempotent,
      timeoutMs: tool.timeoutMs,
      maxConcurrency: tool.maxConcurrency,
      requiresApproval: tool.requiresApproval,
    };
  }

  const descriptor = pluginCapabilityCatalog().find((entry) => entry.id === id);
  if (!descriptor) return null;
  if (descriptor.capability === 'workflow') {
    const workflow = (manifest.contributions.workflows ?? []).find((entry) => `:workflow:${entry.id}` === id.slice(pluginId.length));
    if (!workflow) return null;
    return {
      capabilityId: id,
      pluginId,
      pluginName: manifest.name,
      pluginVersion: manifest.version,
      generation,
      description: workflow.description ?? workflow.title,
      inputSchema: workflow.inputSchema,
      permissions: usesDeclaredPermissions(manifest) ? ['capability.invoke'] : [],
      sideEffect: 'workflow',
      workflow,
    };
  }
  if (descriptor.capability === 'resource') {
    const resource = (manifest.contributions.resources ?? []).find((entry) => `:resource:${entry.id}` === id.slice(pluginId.length));
    if (!resource) return null;
    return {
      capabilityId: id,
      pluginId,
      pluginName: manifest.name,
      pluginVersion: manifest.version,
      generation,
      description: resource.description ?? resource.title,
      permissions: usesDeclaredPermissions(manifest) ? ['capability.invoke'] : [],
      resource: { id: resource.id, kind: resource.kind, title: resource.title },
    };
  }
  if (descriptor.capability === 'skill') {
    const skill = manifest.contributions.skills.find((entry) => `:skill:${entry.name}` === id.slice(pluginId.length));
    if (!skill) return null;
    return {
      capabilityId: id,
      pluginId,
      pluginName: manifest.name,
      pluginVersion: manifest.version,
      generation,
      description: skill.description,
      permissions: [],
      skill: { name: skill.name, description: skill.description, body: skill.instructions },
    };
  }
  pluginPlatformLog.emit('capability.resolved', {
    pluginId,
    generation,
    capabilityId: id,
    detail: { operation: 'schema', capability: descriptor.capability },
  });
  return {
    capabilityId: id,
    pluginId,
    pluginName: manifest.name,
    pluginVersion: manifest.version,
    generation,
    description: descriptor.description ?? descriptor.name,
    permissions: descriptor.permissions,
  };
}

/** Stable fingerprint of the active extension capability set for context binding. */
export function pluginGenerationFingerprint(): string {
  const pluginRefs = activeManifests()
    .map((manifest) => {
      const generation = pluginGenerations.get(manifest.id) ?? 0;
      const skills = manifest.contributions.skills.map((skill) => skill.name).sort().join(',');
      const tools = manifest.contributions.tools.map((tool) => tool.name).sort().join(',');
      return `${manifest.id}@${manifest.version}#${generation}[${tools}][${skills}]`;
    })
    .sort()
    .join('|');
  return pluginRefs;
}

export function activePluginRoster(): Array<{
  pluginId: string;
  name: string;
  version: string;
  generation: number;
  instanceId: string;
  skills: string[];
  tools: string[];
}> {
  return activeManifests()
    .map((manifest) => ({
      pluginId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      generation: pluginGenerations.get(manifest.id) ?? 0,
      instanceId: pluginInstanceId(manifest.id),
      skills: manifest.contributions.skills.map((skill) => skill.name),
      tools: manifest.contributions.tools.map((tool) => tool.name),
    }))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

// ---------------------------------------------------------------------------
// Derived views consumed by the rest of AP-Chat (existing exports)
// ---------------------------------------------------------------------------

export function catalogWithInstallState(): Array<WorkspacePlugin & { installed: boolean; active: boolean; state?: PluginLifecycleState }> {
  ensureBooted();
  return PLUGIN_CATALOG.map((plugin) => {
    const view = snapshot.plugins.find((entry) => entry.manifest.id === plugin.id);
    return {
      ...plugin,
      installed: Boolean(view),
      active: Boolean(view?.active),
      ...(view ? { state: view.state } : {}),
    };
  });
}

export function exportPlugins(): string {
  return exportInstalledPlugins([...installed.values()]);
}

export function importPlugins(raw: string): InstallResult[] {
  ensureBooted();
  const entries = importInstalledPlugins(raw);
  const results: InstallResult[] = [];
  const pendingNew = new Map<string, InstalledPlugin>();
  const pendingUpdate = new Map<string, InstalledPlugin>();

  for (const entry of entries) {
    const existing = installed.get(entry.manifest.id);
    if (!existing) {
      pendingNew.set(entry.manifest.id, entry);
    } else if (JSON.stringify(existing.manifest) !== JSON.stringify(entry.manifest)) {
      pendingUpdate.set(entry.manifest.id, entry);
    }
  }

  const manifests = new Map<string, WorkspacePlugin>();
  for (const entry of [...installed.values(), ...entries]) {
    manifests.set(entry.manifest.id, entry.manifest);
  }
  const resolution = resolvePluginDependencies([...pendingNew.keys()], manifests);
  const orderedNew: string[] = [];
  for (const id of resolution.order) {
    if (pendingNew.has(id) && !orderedNew.includes(id)) orderedNew.push(id);
  }
  for (const id of pendingNew.keys()) {
    if (!orderedNew.includes(id)) orderedNew.push(id);
  }

  const installOrder = [...orderedNew, ...pendingUpdate.keys()];
  for (const id of installOrder) {
    const entry = pendingNew.get(id);
    if (entry) {
      const result = installPlugin(entry.manifest, entry.source);
      // Preserve an imported disabled state only after a successful install;
      // active packages are imported enabled because their capabilities are
      // what the export describes.
      if (result.ok && entry.enabled === false) setPluginEnabled(id, false);
      results.push(result);
      continue;
    }
    const update = pendingUpdate.get(id);
    if (update) {
      results.push(updatePlugin(id, update.manifest));
    }
  }
  return results;
}

const PLUGIN_CATEGORY_TO_SKILL_CATEGORY: Record<string, SkillCategory> = {
  workflows: 'general',
  research: 'analysis',
  writing: 'writing',
  data: 'data',
  developer: 'devops',
  general: 'general',
};

/** Plugin skills presented in the shape the skill library consumes. Ownership stays with the package. */
export function pluginSkills(): Skill[] {
  ensureBooted();
  return snapshot.plugins.flatMap((entry) => {
    if (!entry.enabled || !entry.active) return [];
    return entry.manifest.contributions.skills.map((contribution) => {
      const slug = contribution.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const category = contribution.category ?? PLUGIN_CATEGORY_TO_SKILL_CATEGORY[entry.manifest.category] ?? 'general';
      const tags = [...new Set([
        'plugin',
        entry.manifest.id,
        ...(contribution.tags ?? []).map((tag) => tag.trim()).filter(Boolean),
      ])];
      // Activation cues let the router find a plugin's skills from the plugin
      // name, its curated tags, or the skill's own tags — not just a bare
      // keyword collision with the description. The skill name stays separate
      // so it is not double-counted as both name and activation cue.
      const activation = [...new Set([
        ...(contribution.tags ?? []).map((tag) => tag.trim().toLowerCase()),
        ...(entry.manifest.tags ?? []).map((tag) => tag.trim().toLowerCase()),
        entry.manifest.id,
        entry.manifest.name,
      ])].filter((cue) => cue.length >= 3).slice(0, 10);
      return {
        id: `plugin:${entry.manifest.id}:${slug || 'skill'}`,
        name: contribution.name,
        description: contribution.description,
        instructions: contribution.instructions,
        category,
        tags,
        icon: entry.manifest.icon ?? '🧩',
        isBuiltin: false,
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
        ownerPluginId: entry.manifest.id,
        provenance: { kind: 'workspace-plugin', source: entry.manifest.id },
        composition: {
          taskCategories: [category],
          ...(activation.length > 0 ? { activation } : {}),
          phase: 'implementation',
        },
      } satisfies Skill;
    });
  });
}

export function pluginCommands(): PluginCommandView[] {
  ensureBooted();
  return snapshot.plugins.flatMap((entry) => {
    if (!entry.enabled || !entry.active) return [];
    return entry.manifest.contributions.commands.map((command) => ({
      ...command,
      pluginId: entry.manifest.id,
      pluginName: entry.manifest.name,
    }));
  });
}

export function pluginPanels(): PluginPanelView[] {
  ensureBooted();
  return snapshot.plugins.flatMap((entry) => {
    if (!entry.enabled || !entry.active) return [];
    return entry.manifest.contributions.panels.map((panel) => ({
      ...panel,
      pluginId: entry.manifest.id,
      pluginName: entry.manifest.name,
    }));
  });
}

/** Accepts either `<pluginId>:<panelId>` or separate arguments. */
export function findPluginPanel(panelKey: string): PluginPanelView | undefined;
export function findPluginPanel(pluginId: string, panelId: string): PluginPanelView | undefined;
export function findPluginPanel(pluginIdOrKey: string, panelId?: string): PluginPanelView | undefined {
  const separator = panelId === undefined ? pluginIdOrKey.indexOf(':') : -1;
  const pluginId = panelId === undefined ? (separator >= 0 ? pluginIdOrKey.slice(0, separator) : '') : pluginIdOrKey;
  const targetPanelId = panelId === undefined ? (separator >= 0 ? pluginIdOrKey.slice(separator + 1) : pluginIdOrKey) : panelId;
  return pluginPanels().find((panel) => panel.pluginId === pluginId && panel.id === targetPanelId);
}

/** Host-rendered surfaces contributed through the v2 UI contract. */
export function pluginUiSurfaces(
  kind: NonNullable<WorkspacePlugin['contributions']['ui']>[number]['kind'],
): Array<{
  id: string;
  pluginId: string;
  pluginName: string;
  title: string;
  description?: string;
  definition: NonNullable<WorkspacePlugin['contributions']['ui']>[number];
}> {
  ensureBooted();
  return snapshot.plugins.flatMap((entry) => {
    if (!entry.enabled || !entry.active) return [];
    return (entry.manifest.contributions.ui ?? [])
      .filter((ui) => ui.kind === kind)
      .map((ui) => ({
        id: `plugin-${entry.manifest.id}-${ui.id}`,
        pluginId: entry.manifest.id,
        pluginName: entry.manifest.name,
        title: ui.title,
        description: ui.description,
        definition: ui,
      }));
  });
}

export async function runPluginPanelAction(
  pluginId: string,
  panelId: string,
  action: { type: 'navigate' | 'panel' | 'copy' | 'tool' | 'workflow'; target: string; label?: string },
  input?: Record<string, unknown>,
): Promise<PluginPanelActionResult> {
  ensureBooted();
  const panel = findPluginPanel(pluginId, panelId);
  if (!panel) {
    return { ok: false, message: `Plugin "${pluginId}" has no panel "${panelId}".` };
  }
  if (!isPluginUsable(pluginId)) {
    return { ok: false, message: `Plugin "${pluginId}" is not enabled.` };
  }
  if (action.type === 'copy') {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(action.target);
    }
    return { ok: true, toast: action.label ?? 'Copied' };
  }
  if (action.type === 'tool') {
    return {
      ok: true,
      message: JSON.stringify({ type: 'tool', target: action.target, input: input ?? {} }),
    };
  }
  if (action.type === 'workflow') {
    return {
      ok: true,
      message: JSON.stringify({ type: 'workflow', target: action.target, input: input ?? {} }),
    };
  }
  return { ok: true, toast: action.label ?? `Ran ${panel.title}` };
}

export function pluginPromptSources(mode: 'chat' | 'agent'): PromptFragmentSource[] {
  ensureBooted();
  return snapshot.plugins.flatMap((entry) => {
    if (!entry.enabled || !entry.active) return [];
    return entry.manifest.contributions.prompt
      .filter((fragment) => {
        const when = fragment.when ?? 'always';
        return when === 'always' || when === mode;
      })
      .map((fragment) => ({
        pluginId: entry.manifest.id,
        pluginName: entry.manifest.name,
        fragmentId: fragment.id,
        text: fragment.text,
        when: fragment.when ?? 'always',
      }));
  });
}

export function pluginPromptFragments(mode: 'chat' | 'agent' = 'chat'): string[] {
  return pluginPromptSources(mode).map((source) => source.text);
}

export function pluginNavItems(): Array<{ key: string; label: string; pluginId: string; icon: string }> {
  return pluginPanels().map((panel) => ({
    key: `${panel.pluginId}:${panel.id}`,
    label: panel.title,
    pluginId: panel.pluginId,
    icon: panel.icon ?? '🧩',
  }));
}

export function pluginKernelInspection(): PluginInspection[] {
  return getToolHost().inspect().filter((entry) => entry.name.startsWith(`${HOST_PREFIX}/`));
}

/** Detailed lifecycle diagnostics for the Plugin Center; no secrets or prompt bodies. */
export function pluginInspectionDetails(): Array<Record<string, unknown>> {
  return snapshot.plugins.map((entry) => ({
    id: entry.manifest.id,
    instanceId: entry.instanceId,
    name: entry.manifest.name,
    version: entry.manifest.version,
    manifestVersion: entry.manifest.manifestVersion,
    enabled: entry.enabled,
    active: entry.active,
    state: entry.state,
    error: entry.error,
    source: entry.source,
    generation: entry.generation,
    health: entry.health.status,
    dependencies: entry.manifest.dependencies ?? [],
    permissions: {
      requested: entry.manifest.permissions ?? [],
      pending: entry.pendingPermissions,
    },
    contributions: {
      tools: entry.manifest.contributions.tools.map((tool) => tool.name),
      skills: entry.manifest.contributions.skills.map((skill) => skill.name),
      resources: (entry.manifest.contributions.resources ?? []).map((resource) => resource.id),
      hooks: (entry.manifest.contributions.hooks ?? []).map((hook) => `${hook.event}:${hook.id}`),
      commands: entry.manifest.contributions.commands.map((command) => command.id),
      workflows: (entry.manifest.contributions.workflows ?? []).map((workflow) => workflow.id),
      mcp: (entry.manifest.contributions.mcp ?? []).map((item) => item.serverId),
      services: (entry.manifest.contributions.services ?? []).map((service) => service.name),
    },
  }));
}

/** Execute a contributed workflow through the same permission and timeout path as a tool. */
export async function executePluginWorkflow(
  pluginId: string,
  workflowId: string,
  input: Record<string, unknown>,
  runtime?: PluginToolRuntime,
): Promise<ToolResult> {
  ensureBooted();
  const entry = installed.get(pluginId);
  if (!entry || !isPluginUsable(pluginId)) {
    return {
      toolCallId: `workflow_${workflowId}`,
      output: `Plugin "${pluginId}" is not active.`,
      isError: true,
    };
  }
  const workflow = (entry.manifest.contributions.workflows ?? []).find((item) => item.id === workflowId);
  if (!workflow) {
    return {
      toolCallId: `workflow_${workflowId}`,
      output: `Plugin "${pluginId}" has no workflow "${workflowId}".`,
      isError: true,
    };
  }
  if (usesDeclaredPermissions(entry.manifest)) {
    const permission = pluginPermissions.evaluate(pluginId, ['capability.invoke']);
    if (!permission.allowed) {
      return {
        toolCallId: `workflow_${workflowId}`,
        output: `Workflow "${workflowId}" refused: missing permission ${permission.missing.join(', ')}.`,
        isError: true,
      };
    }
  }
  const call: ToolCall = {
    id: `workflow_${workflowId}_${uuidv7()}`,
    toolName: `workflow_${workflow.id}`,
    arguments: input,
    status: 'executing',
  };
  const effectiveRuntime: PluginToolRuntime = {
    dispatch:
      runtime?.dispatch ??
      (async (nested) => {
        const toolName = nested.toolName;
        if (!activeTools.has(toolName)) {
          return {
            toolCallId: nested.id,
            output: `Workflow step tool "${toolName}" is not registered.`,
            isError: true,
          };
        }
        return executePluginTool(toolName, nested, {
          dispatch: runtime?.dispatch ?? (async () => ({
            toolCallId: nested.id,
            output: 'No nested tool dispatcher is available.',
            isError: true,
          })),
          signal: runtime?.signal,
          resolveCredential: runtime?.resolveCredential,
          skipHooks: true,
        });
      }),
    signal: runtime?.signal,
    resolveCredential: runtime?.resolveCredential,
  };
  return runPluginWorkflow(workflow, call, effectiveRuntime);
}

export const PLUGIN_CATALOGUE = PLUGIN_CATALOG;

/** Test-only reset; production callers never need this. */
export function resetPluginRuntimeForTests(): void {
  installed.clear();
  lifecycleStates.clear();
  pluginGenerations.clear();
  runtimeErrors.clear();
  activeTools.clear();
  toolInFlight.clear();
  pluginInFlight.clear();
  drainTargets.clear();
  healthByPlugin.clear();
  diagnosticsByPlugin.clear();
  restartRequiredPlugins.clear();
  hookUnsubscribers.clear();
  booted = false;
  version = 0;
  snapshot = { version: 0, generation: 0, plugins: [] };
  listeners.clear();
  credentialResolver = null;
  resourceResolver = null;
  pluginHookRuntime.clear();
  pluginPlatformLog.clear();
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(CONFIG_STORAGE_KEY);
  }
}
