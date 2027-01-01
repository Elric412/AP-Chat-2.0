/**
 * Workspace extension contracts.
 *
 * Workspace plugins remain data, not code: they declare tools, skills,
 * resources, commands, panels and prompt fragments that the host compiles into
 * live contributions. APX keeps its own trust boundary for native, external
 * and developer extensions; these types are only the declarative package
 * contract shared by the workspace runtime.
 */

import type { PermissionId, SideEffectClass } from '../apx/types';
import type { SkillCategory } from '../types/skills';

export type PluginCategory = 'workflows' | 'research' | 'writing' | 'data' | 'developer' | 'general';

export const PLUGIN_MANIFEST_VERSION = 2 as const;
export type PluginManifestVersion = 1 | 2;

export interface PluginDependency {
  id: string;
  /** Version range: exact, ^, ~, >=, <, or `*`. */
  version: string;
  optional?: boolean;
}

export interface PluginHostRequirements {
  /** Host capabilities such as `tools`, `resources`, `mcp`, `ui`. */
  capabilities?: string[];
  /** Service names contributed by other plugins or the host. */
  services?: string[];
  /** Runtime features such as `http` or `composite`. */
  runtimeFeatures?: string[];
}

export interface PluginPermissionRequest {
  permission: PermissionId;
  reason: string;
  required: boolean;
}

export interface PluginRetryPolicy {
  maxAttempts: number;
  retryable: boolean;
  idempotent: boolean;
}

export interface PluginCredentialReference {
  /** Opaque reference resolved by the host credential service; never a raw secret. */
  ref: string;
  /** How the resolved value is attached to an outbound request. */
  placement: 'bearer' | 'header';
  header?: string;
}

export interface PluginToolContribution {
  /** `composite` chains existing tools; `http` performs one HTTPS request. */
  kind: 'composite' | 'http';
  name: string;
  description: string;
  /** JSON object schema. Must declare `type: "object"`. */
  inputSchema: Record<string, unknown>;
  version?: string;
  title?: string;
  tags?: string[];
  outputSchema?: Record<string, unknown>;
  steps?: Array<{ tool: string; arguments: Record<string, unknown> }>;
  output?: string;
  request?: {
    method?: 'GET' | 'POST';
    /** May contain `{{input.<name>}}` placeholders. */
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
    /** Host-mediated credential reference; resolved only at execution time. */
    credentialRef?: PluginCredentialReference;
  };
  sideEffect?: SideEffectClass;
  idempotent?: boolean;
  timeoutMs?: number;
  maxConcurrency?: number;
  retryPolicy?: PluginRetryPolicy;
  requiresApproval?: boolean;
  requiredPermissions?: PermissionId[];
}

export interface PluginSkillContribution {
  name: string;
  description: string;
  instructions: string;
  category?: SkillCategory;
  tags?: string[];
}

export type PluginCommandAction =
  | { type: 'navigate'; to: string }
  | { type: 'panel'; panelId: string }
  | { type: 'copy'; text: string }
  | { type: 'tool'; tool: string; arguments?: Record<string, unknown> }
  | { type: 'workflow'; workflowId: string; arguments?: Record<string, unknown> };

export interface PluginCommandContribution {
  id: string;
  label: string;
  description?: string;
  keywords?: string[];
  action: PluginCommandAction;
}

export interface PluginPanelSection {
  title?: string;
  /** Plain markdown subset: headings, lists, tables and paragraphs. */
  body?: string;
  stats?: Array<{ label: string; value: string }>;
  links?: Array<{ label: string; href: string }>;
}

export interface PluginPanelContribution {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  sections: PluginPanelSection[];
}

export interface PluginPromptContribution {
  id: string;
  text: string;
  /** `agent` fragments are only sent on agent-mode runs. */
  when?: 'always' | 'agent' | 'chat';
}

export type PluginResourceKind = 'document' | 'file' | 'data' | 'template' | 'searchable' | 'binary' | 'dynamic';

export interface PluginResourceContribution {
  id: string;
  title: string;
  description?: string;
  kind: PluginResourceKind;
  /** Inline text content, bounded by the schema. Never executable. */
  content?: string;
  mimeType?: string;
  /** Package-relative path for hosted resources. */
  path?: string;
  tags?: string[];
  source?: 'inline' | 'package' | 'external';
  /** Opaque reference for dynamic resources supplied by an external integration. */
  externalRef?: string;
}

export const PLUGIN_HOOK_EVENTS = [
  'plugin.activated',
  'plugin.disabled',
  'conversation.started',
  'agent.execution.started',
  'tool.invocation.requested',
  'tool.execution.completed',
  'resource.accessed',
  'artifact.generated',
  'execution.finalized',
] as const;

export type PluginHookEvent = (typeof PLUGIN_HOOK_EVENTS)[number];
export type PluginHookFailurePolicy = 'continue' | 'disable' | 'fail';

export type PluginHookAction =
  | { type: 'record'; message?: string }
  | { type: 'tool'; tool: string; arguments?: Record<string, unknown> };

export interface PluginHookContribution {
  id: string;
  event: PluginHookEvent;
  action: PluginHookAction;
  timeoutMs?: number;
  failurePolicy?: PluginHookFailurePolicy;
  /** Higher runs first; ties break on plugin id and hook id. */
  priority?: number;
  requiredPermissions?: PermissionId[];
}

export type PluginUiSurfaceKind =
  | 'settings-section'
  | 'tool-result-renderer'
  | 'resource-viewer'
  | 'contextual-action'
  | 'status-item';

export interface PluginUiContribution {
  id: string;
  kind: PluginUiSurfaceKind;
  title: string;
  description?: string;
  /** Plain text body. HTML and executable content are not part of the contract. */
  body?: string;
  toolName?: string;
  resourceId?: string;
  panelId?: string;
  tone?: 'neutral' | 'info' | 'warning' | 'success';
}

export interface PluginMcpContribution {
  id: string;
  description?: string;
  /** Existing MCP hub id the host resolves; the plugin never launches processes. */
  serverId: string;
  transport?: 'streamable-http' | 'stdio';
  /** Remote endpoints must use HTTPS. */
  url?: string;
  credentialRef?: string;
  tags?: string[];
}

export interface PluginWorkflowStep {
  id?: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface PluginWorkflowContribution {
  id: string;
  title: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  steps: PluginWorkflowStep[];
  output?: string;
}

export interface PluginServiceContribution {
  name: string;
  version: string;
  description?: string;
  /** How the host resolves a declarative service. */
  source?:
    | { type: 'resource'; resourceId: string }
    | { type: 'tool'; tool: string };
}

export type PluginConfigValue = string | number | boolean;

export interface PluginConfigField {
  type: 'string' | 'number' | 'boolean' | 'credential-ref';
  description: string;
  default?: PluginConfigValue;
  enum?: PluginConfigValue[];
  required?: boolean;
  restartRequired?: boolean;
}

export interface PluginConfigMigration {
  from: number;
  to: number;
  rename?: Record<string, string>;
  defaults?: Record<string, PluginConfigValue>;
}

export interface PluginConfigSchema {
  version: number;
  fields: Record<string, PluginConfigField>;
  migrations?: PluginConfigMigration[];
}

export interface PluginProvenance {
  source: PluginSource | 'builtin';
  sourceRef?: string;
  createdBy?: string;
}

export interface WorkspacePlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  homepage?: string;
  /** Short glyph shown in the plugin center, e.g. an emoji. */
  icon?: string;
  category: PluginCategory;
  tags?: string[];
  manifestVersion?: PluginManifestVersion;
  publisher?: string;
  license?: string;
  repository?: string;
  provenance?: PluginProvenance;
  dependencies?: PluginDependency[];
  hostRequirements?: PluginHostRequirements;
  permissions?: PluginPermissionRequest[];
  config?: PluginConfigSchema;
  /** Unknown optional metadata is preserved here, never interpreted as behavior. */
  metadata?: Record<string, unknown>;
  contributions: {
    tools: PluginToolContribution[];
    skills: PluginSkillContribution[];
    commands: PluginCommandContribution[];
    panels: PluginPanelContribution[];
    prompt: PluginPromptContribution[];
    resources?: PluginResourceContribution[];
    hooks?: PluginHookContribution[];
    ui?: PluginUiContribution[];
    mcp?: PluginMcpContribution[];
    workflows?: PluginWorkflowContribution[];
    services?: PluginServiceContribution[];
  };
}

export type PluginSource = 'marketplace' | 'authoring' | 'import';

export type PluginLifecycleState =
  | 'DISCOVERED'
  | 'VALIDATING'
  | 'STAGING'
  | 'DEPENDENCY_RESOLUTION'
  | 'PERMISSION_REVIEW'
  | 'PREPARING_ACTIVATION'
  | 'ACTIVE'
  | 'DEGRADED'
  | 'DRAINING'
  | 'DISABLED'
  | 'REMOVED'
  | 'FAILED'
  | 'QUARANTINED';

export interface PluginDiagnostic {
  id: string;
  pluginId: string;
  instanceId?: string;
  generation?: number;
  capabilityId?: string;
  severity: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  at: number;
  detail?: Record<string, unknown>;
}

export interface PluginHealth {
  status: 'healthy' | 'degraded' | 'unavailable' | 'unknown';
  consecutiveFailures: number;
  totalInvocations: number;
  successfulInvocations: number;
  failedInvocations: number;
  lastLatencyMs?: number;
  lastInvocationAt?: number;
  updatedAt: number;
  lastError?: string;
}

export interface PluginPermissionGrant {
  id: string;
  pluginId: string;
  permission: PermissionId;
  grantedBy: string;
  grantedAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface InstalledPlugin {
  manifest: WorkspacePlugin;
  enabled: boolean;
  installedAt: number;
  source: PluginSource;
  /** Stable instance identity for this install in the workspace scope. */
  instanceId?: string;
  /** Last activation generation for this plugin. */
  generation?: number;
}

export interface PluginValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  manifest: WorkspacePlugin | null;
}

/** A tool the agent can call that belongs to an installed plugin. */
export interface PluginToolRef {
  pluginId: string;
  tool: PluginToolContribution;
  pluginVersion?: string;
  instanceId?: string;
  generation?: number;
}

export type PluginPlatformEventType =
  | 'discovered'
  | 'validated'
  | 'staged'
  | 'dependencies.resolved'
  | 'permission.requested'
  | 'permission.revoked'
  | 'installed'
  | 'activated'
  | 'failed'
  | 'health.changed'
  | 'capability.registered'
  | 'capability.resolved'
  | 'capability.denied'
  | 'invocation.started'
  | 'invocation.completed'
  | 'invocation.failed'
  | 'disabled'
  | 'drained'
  | 'updated'
  | 'rolled_back'
  | 'quarantined'
  | 'removed'
  | 'hook.executed'
  | 'hook.failed'
  | 'resource.accessed'
  | 'diagnostic';

export interface PluginPlatformEvent {
  id: string;
  type: PluginPlatformEventType;
  at: number;
  pluginId?: string;
  instanceId?: string;
  capabilityId?: string;
  generation?: number;
  invocationId?: string;
  code?: string;
  message?: string;
  detail?: Record<string, unknown>;
}

export interface PluginCapabilityDescriptor {
  /** Stable capability id: `<pluginId>:tool:<toolName>` style namespace. */
  id: string;
  pluginId: string;
  pluginName: string;
  pluginVersion: string;
  instanceId?: string;
  capability: 'tool' | 'skill' | 'resource' | 'command' | 'workflow' | 'service' | 'mcp' | 'ui';
  name: string;
  description?: string;
  capabilityVersion?: string;
  generation: number;
  health: PluginHealth['status'];
  available: boolean;
  permissions: readonly PermissionId[];
  sideEffect?: string;
  idempotent?: boolean;
  /** Tool schemas are disclosed on demand, not in every catalog listing. */
  hasSchema: boolean;
  tags?: string[];
}
