/**
 * Plugin manifest validation (schema v2).
 *
 * Manifests arrive from the model, a marketplace entry, or a pasted file, so
 * validation is the security boundary: it caps contribution counts, refuses
 * names the registry already owns, and only admits composite steps that wrap
 * ordinary tools. HTTP tools are restricted to HTTPS because the request is
 * made from the user's own browser session.
 *
 * v1 manifests are migrated to v2 without inventing executable behavior.
 * Unknown optional metadata stays under `metadata` and is never interpreted.
 */

import { z } from 'zod';
import { PERMISSION_IDS, type PermissionId } from '../apx/types';
import type { PluginValidation, WorkspacePlugin } from './types';
import { PLUGIN_HOOK_EVENTS } from './types';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,48}$/;
const COMMAND_ID_RE = /^[a-z][a-z0-9-]{1,48}$/;
const SERVER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/;
const CREDENTIAL_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/;
const SERVICE_NAME_RE = /^[a-z][a-z0-9._-]{1,63}$/;

const RESERVED_TOOL_NAMES = new Set([
  'create_plugin',
  'manage_plugins',
  'create_tool',
  'update_plan',
]);

const FORBIDDEN_HTTP_HEADERS = [
  /^authorization$/i,
  /^proxy-authorization$/i,
  /^cookie$/i,
  /^x-api-key$/i,
  /^api-key$/i,
  /^x-auth-token$/i,
  /^x-access-token$/i,
];

/** Permissions a declarative workspace plugin may request. */
const DECLARATIVE_PERMISSION_IDS: readonly PermissionId[] = PERMISSION_IDS.filter(
  (permission) => permission !== 'process.exec',
);

export const DOCUMENTED_HOST_CAPABILITIES = [
  'tools',
  'composites',
  'skills',
  'resources',
  'mcp',
  'ui',
  'hooks',
  'workflows',
  'services',
  'config',
  'credentials',
  'network.https',
] as const;

export const DOCUMENTED_RUNTIME_FEATURES = ['http', 'composite', 'retry'] as const;

const LIMITS = {
  tools: 12,
  skills: 8,
  commands: 12,
  panels: 6,
  prompt: 8,
  resources: 12,
  hooks: 12,
  ui: 8,
  mcp: 4,
  workflows: 8,
  services: 8,
  dependencies: 12,
  permissions: 12,
  instructions: 20_000,
  promptText: 2_000,
  description: 400,
  resourceContent: 64_000,
} as const;

const skillCategories = z.enum([
  'frontend',
  'backend',
  'data',
  'devops',
  'design',
  'writing',
  'analysis',
  'security',
  'mobile',
  'general',
]);

const permissionIdSchema = z.enum(PERMISSION_IDS as [PermissionId, ...PermissionId[]]);
const sideEffectSchema = z.enum([
  'pure',
  'read_only',
  'idempotent_write',
  'non_idempotent_write',
  'destructive',
]);

const objectSchema = z
  .record(z.unknown())
  .refine((value) => value.type === 'object', 'inputSchema must declare type "object"');

const credentialRefSchema = z
  .object({
    ref: z.string().regex(CREDENTIAL_REF_RE, 'credentialRef.ref must be an opaque reference id'),
    placement: z.enum(['bearer', 'header']),
    header: z.string().min(1).max(64).optional(),
  })
  .strict();

const retryPolicySchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(5),
    retryable: z.boolean(),
    idempotent: z.boolean(),
  })
  .strict();

const toolBase = {
  name: z.string().regex(TOOL_NAME_RE, 'tool name must match ^[a-z][a-z0-9_]{2,48}$'),
  description: z.string().min(1).max(LIMITS.description),
  inputSchema: objectSchema,
  version: z.string().min(1).max(24).optional(),
  title: z.string().min(1).max(80).optional(),
  tags: z.array(z.string().min(1).max(24)).max(8).optional(),
  outputSchema: objectSchema.optional(),
  sideEffect: sideEffectSchema.optional(),
  idempotent: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  retryPolicy: retryPolicySchema.optional(),
  requiresApproval: z.boolean().optional(),
  requiredPermissions: z.array(permissionIdSchema).max(10).optional(),
};

const toolSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...toolBase,
      kind: z.literal('composite'),
      steps: z
        .array(
          z
            .object({
              tool: z.string().min(1),
              arguments: z.record(z.unknown()).default({}),
            })
            .strict(),
        )
        .min(1)
        .max(8),
      output: z.string().min(1).max(4_000),
    })
    .strict(),
  z
    .object({
      ...toolBase,
      kind: z.literal('http'),
      request: z
        .object({
          method: z.enum(['GET', 'POST']).default('GET'),
          url: z.string().min(1),
          headers: z.record(z.string()).optional(),
          body: z.unknown().optional(),
          credentialRef: credentialRefSchema.optional(),
        })
        .strict(),
    })
    .strict(),
]);

const skillSchema = z
  .object({
    name: z.string().min(1).max(60),
    description: z.string().min(1).max(240),
    instructions: z.string().min(1).max(LIMITS.instructions),
    category: skillCategories.optional(),
    tags: z.array(z.string().min(1).max(24)).max(8).optional(),
  })
  .strict();

const commandActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('navigate'), to: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal('panel'), panelId: z.string().min(1) }).strict(),
  z.object({ type: z.literal('copy'), text: z.string().min(1).max(10_000) }).strict(),
  z
    .object({
      type: z.literal('tool'),
      tool: z.string().min(1),
      arguments: z.record(z.unknown()).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('workflow'),
      workflowId: z.string().min(1),
      arguments: z.record(z.unknown()).optional(),
    })
    .strict(),
]);

const commandSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'command id must be kebab-case'),
    label: z.string().min(1).max(60),
    description: z.string().max(200).optional(),
    keywords: z.array(z.string().min(1).max(24)).max(8).optional(),
    action: commandActionSchema,
  })
  .strict();

const panelSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'panel id must be kebab-case'),
    title: z.string().min(1).max(80),
    description: z.string().max(300).optional(),
    icon: z.string().max(8).optional(),
    sections: z
      .array(
        z
          .object({
            title: z.string().max(80).optional(),
            body: z.string().max(8_000).optional(),
            stats: z.array(z.object({ label: z.string().min(1).max(40), value: z.string().max(80) }).strict()).max(12).optional(),
            links: z.array(z.object({ label: z.string().min(1).max(60), href: z.string().url() }).strict()).max(12).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

const promptSchema = z
  .object({
    id: z.string().min(1).max(48),
    text: z.string().min(1).max(LIMITS.promptText),
    when: z.enum(['always', 'agent', 'chat']).default('always'),
  })
  .strict();

const dependencySchema = z
  .object({
    id: z.string().regex(ID_RE, 'dependency id must be kebab-case'),
    version: z.string().min(1).max(32),
    optional: z.boolean().optional(),
  })
  .strict();

const permissionRequestSchema = z
  .object({
    permission: permissionIdSchema,
    reason: z.string().min(1).max(200),
    required: z.boolean().default(true),
  })
  .strict();

const resourceSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'resource id must be kebab-case'),
    title: z.string().min(1).max(100),
    description: z.string().max(300).optional(),
    kind: z.enum(['document', 'file', 'data', 'template', 'searchable', 'binary', 'dynamic']),
    content: z.string().max(LIMITS.resourceContent).optional(),
    mimeType: z.string().min(1).max(80).optional(),
    path: z.string().min(1).max(240).optional(),
    tags: z.array(z.string().min(1).max(24)).max(8).optional(),
    source: z.enum(['inline', 'package', 'external']).optional(),
    externalRef: z.string().min(1).max(120).optional(),
  })
  .strict();

const hookActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('record'), message: z.string().max(400).optional() }).strict(),
  z
    .object({
      type: z.literal('tool'),
      tool: z.string().min(1),
      arguments: z.record(z.unknown()).optional(),
    })
    .strict(),
]);

const hookSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'hook id must be kebab-case'),
    event: z.enum(PLUGIN_HOOK_EVENTS as unknown as [string, ...string[]]),
    action: hookActionSchema,
    timeoutMs: z.number().int().min(50).max(30_000).optional(),
    failurePolicy: z.enum(['continue', 'disable', 'fail']).optional(),
    priority: z.number().int().min(-100).max(100).optional(),
    requiredPermissions: z.array(permissionIdSchema).max(10).optional(),
  })
  .strict();

const uiSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'ui contribution id must be kebab-case'),
    kind: z.enum(['settings-section', 'tool-result-renderer', 'resource-viewer', 'contextual-action', 'status-item']),
    title: z.string().min(1).max(80),
    description: z.string().max(300).optional(),
    body: z.string().max(4_000).optional(),
    toolName: z.string().min(1).optional(),
    resourceId: z.string().min(1).optional(),
    panelId: z.string().min(1).optional(),
    tone: z.enum(['neutral', 'info', 'warning', 'success']).optional(),
  })
  .strict();

const mcpSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'mcp contribution id must be kebab-case'),
    description: z.string().max(300).optional(),
    serverId: z.string().regex(SERVER_ID_RE, 'mcp serverId is invalid'),
    transport: z.enum(['streamable-http', 'stdio']).default('streamable-http'),
    url: z.string().url().optional(),
    credentialRef: z.string().regex(CREDENTIAL_REF_RE).optional(),
    tags: z.array(z.string().min(1).max(24)).max(8).optional(),
  })
  .strict();

const workflowStepSchema = z
  .object({
    id: z.string().max(48).optional(),
    tool: z.string().min(1),
    arguments: z.record(z.unknown()).default({}),
  })
  .strict();

const workflowSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'workflow id must be kebab-case'),
    title: z.string().min(1).max(80),
    description: z.string().max(300).optional(),
    inputSchema: objectSchema.optional(),
    steps: z.array(workflowStepSchema).min(1).max(8),
    output: z.string().min(1).max(4_000).optional(),
  })
  .strict();

const serviceSchema = z
  .object({
    name: z.string().regex(SERVICE_NAME_RE, 'service name must match ^[a-z][a-z0-9._-]{1,63}$'),
    version: z.string().min(1).max(24),
    description: z.string().max(300).optional(),
    source: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('resource'), resourceId: z.string().min(1) }).strict(),
        z.object({ type: z.literal('tool'), tool: z.string().min(1) }).strict(),
      ])
      .optional(),
  })
  .strict();

const configFieldSchema = z
  .object({
    type: z.enum(['string', 'number', 'boolean', 'credential-ref']),
    description: z.string().min(1).max(200),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    enum: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).max(24).optional(),
    required: z.boolean().optional(),
    restartRequired: z.boolean().optional(),
  })
  .strict();

const configMigrationSchema = z
  .object({
    from: z.number().int().min(0).max(10_000),
    to: z.number().int().min(1).max(10_001),
    rename: z.record(z.string()).optional(),
    defaults: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  })
  .strict();

const configSchema = z
  .object({
    version: z.number().int().min(1).max(10_000).default(1),
    fields: z.record(configFieldSchema).default({}),
    migrations: z.array(configMigrationSchema).max(32).optional(),
  })
  .strict();

const hostRequirementsSchema = z
  .object({
    capabilities: z.array(z.string().min(1).max(48)).max(16).optional(),
    services: z.array(z.string().regex(SERVICE_NAME_RE)).max(16).optional(),
    runtimeFeatures: z.array(z.string().min(1).max(48)).max(16).optional(),
  })
  .strict();

const contributionsSchema = z
  .object({
    tools: z.array(toolSchema).max(LIMITS.tools).default([]),
    skills: z.array(skillSchema).max(LIMITS.skills).default([]),
    commands: z.array(commandSchema).max(LIMITS.commands).default([]),
    panels: z.array(panelSchema).max(LIMITS.panels).default([]),
    prompt: z.array(promptSchema).max(LIMITS.prompt).default([]),
    resources: z.array(resourceSchema).max(LIMITS.resources).default([]),
    hooks: z.array(hookSchema).max(LIMITS.hooks).default([]),
    ui: z.array(uiSchema).max(LIMITS.ui).default([]),
    mcp: z.array(mcpSchema).max(LIMITS.mcp).default([]),
    workflows: z.array(workflowSchema).max(LIMITS.workflows).default([]),
    services: z.array(serviceSchema).max(LIMITS.services).default([]),
  })
  .strict();

const manifestSchema = z
  .object({
    manifestVersion: z.union([z.literal(1), z.literal(2)]).default(2),
    id: z.string().regex(ID_RE, 'plugin id must be kebab-case: ^[a-z0-9][a-z0-9-]{1,63}$'),
    name: z.string().min(1).max(60),
    version: z.string().min(1).max(24).default('1.0.0'),
    description: z.string().min(1).max(LIMITS.description),
    author: z.string().max(60).optional(),
    publisher: z.string().max(80).optional(),
    homepage: z.string().url().optional(),
    repository: z.string().url().optional(),
    license: z.string().max(60).optional(),
    icon: z.string().max(8).optional(),
    category: z.enum(['workflows', 'research', 'writing', 'data', 'developer', 'general']).default('general'),
    tags: z.array(z.string().min(1).max(24)).max(8).optional(),
    provenance: z
      .object({
        source: z.enum(['marketplace', 'authoring', 'import', 'builtin']),
        sourceRef: z.string().max(240).optional(),
        createdBy: z.string().max(120).optional(),
      })
      .strict()
      .optional(),
    dependencies: z.array(dependencySchema).max(LIMITS.dependencies).default([]),
    hostRequirements: hostRequirementsSchema.optional(),
    permissions: z.array(permissionRequestSchema).max(LIMITS.permissions).default([]),
    config: configSchema.optional(),
    metadata: z.record(z.unknown()).optional(),
    contributions: contributionsSchema.default({
      tools: [],
      skills: [],
      commands: [],
      panels: [],
      prompt: [],
      resources: [],
      hooks: [],
      ui: [],
      mcp: [],
      workflows: [],
      services: [],
    }),
  })
  .strict();

export interface ValidationOptions {
  /** Tools the registry already owns, used to reject collisions up front. */
  availableTools?: ReadonlyArray<{ name: string; requiresApproval: boolean } | string>;
  /** Plugin ids already installed, excluding the one being updated. */
  installedIds?: readonly string[];
  /** Other installed manifests, used for dependency-aware validation. */
  installedManifests?: ReadonlyArray<WorkspacePlugin>;
}

function isSafeRelativePath(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  return !value.split('/').some((segment) => !segment || segment === '.' || segment === '..');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Migration is intentionally limited to structural defaults. It never converts
 * an unknown field into executable behavior.
 */
export function migratePluginManifest(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const record = { ...input };
  const declaredVersion = record.manifestVersion ?? record.schemaVersion;
  if (declaredVersion === 1) {
    record.manifestVersion = 2;
    if ('schemaVersion' in record) delete record.schemaVersion;
  }
  return record;
}

export function validatePluginManifest(input: unknown, options: ValidationOptions = {}): PluginValidation {
  const migrated = migratePluginManifest(input);
  const parsed = manifestSchema.safeParse(migrated);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`),
      warnings: [],
      manifest: null,
    };
  }

  const manifest = parsed.data as WorkspacePlugin;
  const errors: string[] = [];
  const warnings: string[] = [];
  const contributions = manifest.contributions;
  const resources = contributions.resources ?? [];
  const hooks = contributions.hooks ?? [];
  const ui = contributions.ui ?? [];
  const mcp = contributions.mcp ?? [];
  const workflows = contributions.workflows ?? [];
  const services = contributions.services ?? [];
  const dependencies = manifest.dependencies ?? [];
  const permissions = manifest.permissions ?? [];

  const total =
    contributions.tools.length +
    contributions.skills.length +
    contributions.commands.length +
    contributions.panels.length +
    contributions.prompt.length +
    resources.length +
    hooks.length +
    ui.length +
    mcp.length +
    workflows.length +
    services.length;
  if (total === 0) errors.push('a plugin must contribute at least one tool, skill, command, panel, prompt, resource, hook, UI contract, MCP integration, workflow or service');

  if (options.installedIds?.includes(manifest.id)) {
    errors.push(`plugin "${manifest.id}" is already installed`);
  }

  const declaredPermissionSet = new Set(permissions.map((entry) => entry.permission));
  const seenPermissions = new Set<string>();
  for (const request of permissions) {
    if (seenPermissions.has(request.permission)) {
      errors.push(`permission "${request.permission}" is requested more than once`);
    }
    seenPermissions.add(request.permission);
    if (!DECLARATIVE_PERMISSION_IDS.includes(request.permission)) {
      errors.push(`permission "${request.permission}" is not available to declarative workspace plugins`);
    }
  }

  const dependencyIds = new Set<string>();
  for (const dependency of dependencies) {
    if (dependency.id === manifest.id) errors.push('a plugin may not depend on itself');
    if (dependencyIds.has(dependency.id)) errors.push(`duplicate dependency "${dependency.id}"`);
    dependencyIds.add(dependency.id);
    if (!/^[0-9a-zA-Z^~<>=.*\s|-]+$/.test(dependency.version)) {
      errors.push(`dependency "${dependency.id}" has an invalid version constraint "${dependency.version}"`);
    }
  }

  const hostRequirements = manifest.hostRequirements;
  if (hostRequirements) {
    for (const capability of hostRequirements.capabilities ?? []) {
      if (!(DOCUMENTED_HOST_CAPABILITIES as readonly string[]).includes(capability)) {
        errors.push(`unknown required host capability "${capability}"`);
      }
    }
    for (const feature of hostRequirements.runtimeFeatures ?? []) {
      if (!(DOCUMENTED_RUNTIME_FEATURES as readonly string[]).includes(feature)) {
        errors.push(`unknown required runtime feature "${feature}"`);
      }
    }
  }

  const existingTools = new Map(
    (options.availableTools ?? []).map((tool) => {
      const entry = typeof tool === 'string' ? { name: tool, requiresApproval: false } : tool;
      return [entry.name, entry] as const;
    }),
  );
  const toolNames = new Set<string>();
  for (const tool of contributions.tools) {
    if (toolNames.has(tool.name)) errors.push(`duplicate tool "${tool.name}" in one plugin`);
    toolNames.add(tool.name);
    if (RESERVED_TOOL_NAMES.has(tool.name)) errors.push(`tool name "${tool.name}" is reserved by the host`);
    if (existingTools.has(tool.name)) errors.push(`tool "${tool.name}" already exists in the workspace registry`);

    if (declaredPermissionSet.size > 0) {
      const derived: PermissionId[] = ['capability.invoke'];
      if (tool.kind === 'http') derived.push('network.access');
      if (tool.kind === 'http' && tool.request?.credentialRef) derived.push('credential.reference');
      for (const permission of derived) {
        if (!declaredPermissionSet.has(permission)) {
          errors.push(`tool "${tool.name}" requires permission "${permission}" that the manifest does not declare`);
        }
      }
    }

    if (tool.requiredPermissions) {
      for (const permission of tool.requiredPermissions) {
        if (!DECLARATIVE_PERMISSION_IDS.includes(permission)) {
          errors.push(`tool "${tool.name}" requests unavailable permission "${permission}"`);
        } else if (declaredPermissionSet.size > 0 && !declaredPermissionSet.has(permission)) {
          errors.push(`tool "${tool.name}" requires permission "${permission}" that the manifest does not declare`);
        }
      }
    }

    if (tool.kind === 'composite') {
      if (!tool.steps || tool.steps.length === 0) errors.push(`composite tool "${tool.name}" needs at least one step`);
      for (const [index, step] of (tool.steps ?? []).entries()) {
        if (step.tool === tool.name) errors.push(`composite tool "${tool.name}" may not call itself`);
        if (RESERVED_TOOL_NAMES.has(step.tool)) {
          errors.push(`composite tool "${tool.name}" step ${index + 1} may not call host control tool "${step.tool}"`);
          continue;
        }
        const target = existingTools.get(step.tool);
        if (!target) errors.push(`composite tool "${tool.name}" step ${index + 1} uses unknown tool "${step.tool}"`);
        else if (target.requiresApproval) {
          errors.push(`composite tool "${tool.name}" step ${index + 1} wraps approval-gated tool "${step.tool}"`);
        }
      }
    } else {
      if (!tool.request) errors.push(`http tool "${tool.name}" needs a request block`);
      else {
        // A templated URL is completed by the model at call time, where the
        // executor enforces HTTPS; a literal URL is checked here.
        const templated = /\{\{/.test(tool.request.url);
        if (!templated && !/^https:\/\//i.test(tool.request.url)) {
          errors.push(`http tool "${tool.name}" must use an https:// URL`);
        }
        if (tool.request.method === 'GET' && tool.request.body !== undefined) {
          warnings.push(`http tool "${tool.name}" declares a body on a GET request; most servers ignore it`);
        }
        for (const header of Object.keys(tool.request.headers ?? {})) {
          if (FORBIDDEN_HTTP_HEADERS.some((pattern) => pattern.test(header.trim()))) {
            errors.push(`http tool "${tool.name}" must not embed secret header "${header}"; use credentialRef instead`);
          }
        }
        if (tool.request.credentialRef) {
          if (tool.request.credentialRef.placement === 'header' && !tool.request.credentialRef.header) {
            errors.push(`http tool "${tool.name}" credentialRef with header placement needs a header name`);
          }
          if (declaredPermissionSet.size > 0 && !declaredPermissionSet.has('credential.reference')) {
            errors.push(`http tool "${tool.name}" uses credentialRef but the manifest does not request "credential.reference"`);
          }
        }
      }
    }
    if (tool.kind === 'composite' && (tool.sideEffect === 'non_idempotent_write' || tool.sideEffect === 'destructive') && !tool.requiresApproval) {
      warnings.push(`composite tool "${tool.name}" is classified ${tool.sideEffect} without requiresApproval`);
    }
  }

  const skillNames = new Set<string>();
  for (const skill of contributions.skills) {
    const key = skill.name.trim().toLowerCase();
    if (skillNames.has(key)) errors.push(`duplicate skill "${skill.name}"`);
    skillNames.add(key);
  }

  const panelIds = new Set<string>();
  for (const panel of contributions.panels) {
    if (panelIds.has(panel.id)) errors.push(`duplicate panel "${panel.id}"`);
    panelIds.add(panel.id);
  }

  const resourceIds = new Set<string>();
  const resourcePaths = new Set<string>();
  for (const resource of resources) {
    if (resourceIds.has(resource.id)) errors.push(`duplicate resource "${resource.id}"`);
    resourceIds.add(resource.id);
    if (resource.path) {
      if (!isSafeRelativePath(resource.path)) errors.push(`resource "${resource.id}" path must stay inside the package`);
      if (resourcePaths.has(resource.path)) errors.push(`duplicate resource path "${resource.path}"`);
      resourcePaths.add(resource.path);
      if (resourceIds.has(resource.path)) errors.push(`resource path "${resource.path}" collides with a resource id`);
    }
    if (resource.kind === 'dynamic' && !resource.externalRef) {
      errors.push(`dynamic resource "${resource.id}" needs an externalRef`);
    }
    if (resource.kind === 'dynamic' && resource.content !== undefined) {
      errors.push(`dynamic resource "${resource.id}" must not embed content`);
    }
    if (resource.source === 'external' && !resource.externalRef) {
      errors.push(`external resource "${resource.id}" needs an externalRef`);
    }
    if (resource.source === 'inline' && resource.content === undefined) {
      errors.push(`inline resource "${resource.id}" needs content`);
    }
    if (!resource.content && !resource.path && !resource.externalRef) {
      errors.push(`resource "${resource.id}" needs content, a path or an externalRef`);
    }
  }

  const workflowIds = new Set<string>();
  for (const workflow of workflows) {
    if (workflowIds.has(workflow.id)) errors.push(`duplicate workflow "${workflow.id}"`);
    workflowIds.add(workflow.id);
    for (const [index, step] of workflow.steps.entries()) {
      if (RESERVED_TOOL_NAMES.has(step.tool)) {
        errors.push(`workflow "${workflow.id}" step ${index + 1} may not call host control tool "${step.tool}"`);
        continue;
      }
      const target = existingTools.get(step.tool);
      if (!toolNames.has(step.tool) && !target) {
        errors.push(`workflow "${workflow.id}" step ${index + 1} uses unknown tool "${step.tool}"`);
      } else if (target?.requiresApproval) {
        errors.push(`workflow "${workflow.id}" step ${index + 1} wraps approval-gated tool "${step.tool}"`);
      }
    }
  }

  const serviceNames = new Set<string>();
  for (const service of services) {
    if (serviceNames.has(service.name)) errors.push(`duplicate service "${service.name}"`);
    serviceNames.add(service.name);
    if (service.source?.type === 'resource' && !resourceIds.has(service.source.resourceId)) {
      errors.push(`service "${service.name}" resolves unknown resource "${service.source.resourceId}"`);
    }
    if (service.source?.type === 'tool' && !toolNames.has(service.source.tool)) {
      errors.push(`service "${service.name}" resolves unknown plugin tool "${service.source.tool}"`);
    }
  }

  const commandIds = new Set<string>();
  for (const command of contributions.commands) {
    if (commandIds.has(command.id)) errors.push(`duplicate command "${command.id}"`);
    commandIds.add(command.id);
    if (command.action.type === 'panel' && !panelIds.has(command.action.panelId)) {
      errors.push(`command "${command.id}" opens unknown panel "${command.action.panelId}"`);
    }
    if (command.action.type === 'tool' && !toolNames.has(command.action.tool)) {
      errors.push(`command "${command.id}" runs unknown plugin tool "${command.action.tool}"`);
    }
    if (command.action.type === 'workflow' && !workflowIds.has(command.action.workflowId)) {
      errors.push(`command "${command.id}" runs unknown workflow "${command.action.workflowId}"`);
    }
  }

  const promptIds = new Set<string>();
  for (const fragment of contributions.prompt) {
    if (promptIds.has(fragment.id)) errors.push(`duplicate prompt fragment "${fragment.id}"`);
    promptIds.add(fragment.id);
  }

  const hookIds = new Set<string>();
  for (const hook of hooks) {
    if (hookIds.has(hook.id)) errors.push(`duplicate hook "${hook.id}"`);
    hookIds.add(hook.id);
    if (hook.action.type === 'tool') {
      if (!toolNames.has(hook.action.tool)) {
        errors.push(`hook "${hook.id}" may only call a tool owned by its own plugin`);
      }
      if (declaredPermissionSet.size > 0 && !declaredPermissionSet.has('capability.invoke')) {
        errors.push(`hook "${hook.id}" runs a tool but the manifest does not request "capability.invoke"`);
      }
    }
    for (const permission of hook.requiredPermissions ?? []) {
      if (!declaredPermissionSet.has(permission)) {
        errors.push(`hook "${hook.id}" requires permission "${permission}" that the manifest does not declare`);
      }
    }
  }

  const uiIds = new Set<string>();
  for (const contribution of ui) {
    if (uiIds.has(contribution.id)) errors.push(`duplicate UI contribution "${contribution.id}"`);
    uiIds.add(contribution.id);
    if (contribution.toolName && !toolNames.has(contribution.toolName)) {
      errors.push(`UI contribution "${contribution.id}" references unknown plugin tool "${contribution.toolName}"`);
    }
    if (contribution.resourceId && !resourceIds.has(contribution.resourceId)) {
      errors.push(`UI contribution "${contribution.id}" references unknown resource "${contribution.resourceId}"`);
    }
    if (contribution.panelId && !panelIds.has(contribution.panelId)) {
      errors.push(`UI contribution "${contribution.id}" references unknown panel "${contribution.panelId}"`);
    }
    if (declaredPermissionSet.size > 0 && !declaredPermissionSet.has('ui.contribute')) {
      errors.push(`UI contribution "${contribution.id}" requires the manifest to request "ui.contribute"`);
    }
  }

  const mcpIds = new Set<string>();
  const mcpServerIds = new Set<string>();
  for (const entry of mcp) {
    if (mcpIds.has(entry.id)) errors.push(`duplicate MCP contribution "${entry.id}"`);
    mcpIds.add(entry.id);
    if (mcpServerIds.has(entry.serverId)) errors.push(`duplicate MCP server id "${entry.serverId}"`);
    mcpServerIds.add(entry.serverId);
    if (entry.url && !/^https:\/\//i.test(entry.url)) {
      errors.push(`MCP contribution "${entry.id}" must use an https:// URL`);
    }
    if (entry.transport === 'streamable-http' && !entry.url) {
      errors.push(`MCP contribution "${entry.id}" needs a url for streamable-http transport`);
    }
    if (declaredPermissionSet.size > 0 && !declaredPermissionSet.has('external.integration')) {
      errors.push(`MCP contribution "${entry.id}" requires the manifest to request "external.integration"`);
    }
    if (entry.credentialRef && declaredPermissionSet.size > 0 && !declaredPermissionSet.has('credential.reference')) {
      errors.push(`MCP contribution "${entry.id}" uses credentialRef but the manifest does not request "credential.reference"`);
    }
  }

  if (manifest.config) {
    const fields = manifest.config.fields;
    if (Object.keys(fields).length > 32) errors.push('config may declare at most 32 fields');
    for (const [name, field] of Object.entries(fields)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(name)) errors.push(`config field "${name}" has an invalid name`);
      if (field.default !== undefined) {
        const expected = field.type === 'number' ? 'number' : field.type === 'boolean' ? 'boolean' : 'string';
        if (typeof field.default !== expected) {
          errors.push(`config field "${name}" default must be a ${expected}`);
        }
        if (field.type === 'credential-ref' && typeof field.default === 'string' && !CREDENTIAL_REF_RE.test(field.default)) {
          errors.push(`config field "${name}" default must be a credential reference id`);
        }
        if (field.enum && !field.enum.includes(field.default)) {
          errors.push(`config field "${name}" default is not one of its enum values`);
        }
      }
      if (field.enum) {
        const expected = field.type === 'number' ? 'number' : field.type === 'boolean' ? 'boolean' : 'string';
        if (field.enum.some((entry) => typeof entry !== expected)) {
          errors.push(`config field "${name}" enum values must match its ${expected} type`);
        }
      }
      if (field.required && field.default === undefined && field.type === 'credential-ref') {
        warnings.push(`config field "${name}" is a required credential reference; the host supplies it at activation`);
      }
    }
    for (const migration of manifest.config.migrations ?? []) {
      if (migration.to !== migration.from + 1) {
        errors.push(`config migration ${migration.from}->${migration.to} must advance the version by one`);
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, manifest: errors.length === 0 ? manifest : null };
}

/** Parse a pasted manifest that may be wrapped in a code fence. */
export function parsePluginManifestJson(raw: string): unknown {
  const trimmed = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  return JSON.parse(trimmed);
}
