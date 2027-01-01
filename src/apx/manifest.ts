/**
 * Plugin manifests and artifacts.
 *
 * A manifest is untrusted input: it arrives from a user, a factory, or a remote
 * registry. It is parsed with a strict schema (unknown keys are rejected), its
 * semantics are checked, and it is sealed with a SHA-256 digest. An artifact is
 * immutable once sealed, so an installed version cannot be edited in place.
 *
 * Dependency resolution is deterministic: select the highest available version
 * that satisfies every range already committed to, and report a conflict rather
 * than silently choosing a different semantic version.
 */

import { z } from 'zod';
import { digestOf } from './digest';
import {
  parseSemver,
  satisfiesRange,
  validateCapabilityContract,
} from './contracts';
import { APX_API_VERSION } from './types';
import type {
  DeclarativeWorkflow,
  PluginArtifact,
  PluginManifest,
  PluginRuntimeType,
  ProfileId,
  TrustLevel,
} from './types';

const profileSchema = z.enum(['chat', 'research', 'agent', 'swarm', 'developer']);
const scopeKindSchema = z.enum(['application', 'workspace', 'conversation', 'agent', 'run', 'invocation']);
const permissionSchema = z.enum([
  'capability.invoke',
  'fs.read',
  'fs.write',
  'network.access',
  'workspace.access',
  'credential.reference',
  'storage.namespace',
  'process.exec',
  'external.integration',
  'ui.contribute',
  'resource.limits',
]);
const jsonSchema = z.record(z.unknown());

const capabilityContractSchema = z
  .object({
    id: z.string().min(1),
    version: z.string().min(1),
    description: z.string().min(1),
    input: jsonSchema,
    output: jsonSchema,
    sideEffect: z.enum(['pure', 'read_only', 'idempotent_write', 'non_idempotent_write', 'destructive']),
    requiredPermissions: z.array(permissionSchema),
    scopeKinds: z.array(scopeKindSchema).optional(),
    profiles: z.array(profileSchema).optional(),
    timeoutMs: z.number().positive(),
    maxConcurrency: z.number().int().positive(),
    maxOutputChars: z.number().int().positive().optional(),
    idempotent: z.boolean(),
    reconcilable: z.boolean().optional(),
    requiresApproval: z.boolean().optional(),
    contractVersion: z.string().optional(),
  })
  .strict();

const workflowStepSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    capability: z.object({ id: z.string().min(1), version: z.string().optional() }).strict(),
    input: z.record(z.unknown()).default({}),
    inputRefs: z
      .record(
        z
          .object({
            step: z.string().min(1),
            path: z.array(z.string()).optional(),
          })
          .strict(),
      )
      .optional(),
    dependsOn: z.array(z.string()).default([]),
    acceptance: z
      .object({
        description: z.string().min(1),
        evidence: z
          .enum(['execution_result', 'external_receipt', 'artifact_check', 'independent_recheck', 'model_judgment', 'user_confirmation'])
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const workflowSchema = z
  .object({
    id: z.string().min(1),
    version: z.string().min(1),
    description: z.string().min(1),
    inputs: z.array(
      z
        .object({
          name: z.string().min(1),
          schema: jsonSchema,
          required: z.boolean(),
          description: z.string().optional(),
        })
        .strict(),
    ),
    steps: z.array(workflowStepSchema).min(1),
    profiles: z.array(profileSchema).min(1),
    maxSideEffect: z.enum(['pure', 'read_only', 'idempotent_write', 'non_idempotent_write', 'destructive']),
    verification: z.enum(['execution_result', 'none']).default('execution_result'),
  })
  .strict();

const configFieldSchema = z
  .object({
    type: z.enum(['string', 'number', 'boolean']),
    description: z.string(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  })
  .strict();

const uiContributionSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum([
      'settings-page',
      'side-panel',
      'command',
      'context-menu',
      'capability-config',
      'artifact-renderer',
      'run-timeline',
      'diagnostics',
    ]),
    title: z.string().min(1),
    commandId: z.string().optional(),
    capabilityId: z.string().optional(),
    mimeTypes: z.array(z.string()).optional(),
    eventKinds: z.array(z.string()).optional(),
    fields: jsonSchema.optional(),
  })
  .strict();

export const PluginManifestSchema = z
  .object({
    id: z.string().min(1),
    version: z.string().min(1),
    publisher: z.string().min(1),
    apiVersion: z.string().min(1),
    runtime: z.enum(['native', 'declarative', 'external', 'developer']),
    description: z.string().min(1),
    requires: z
      .object({
        plugins: z
          .array(
            z
              .object({
                id: z.string().min(1),
                version: z.string().min(1),
                optional: z.boolean().optional(),
              })
              .strict(),
          )
          .default([]),
        services: z.array(z.string()).default([]),
        capabilities: z.array(z.string()).default([]),
      })
      .strict()
      .default({ plugins: [], services: [], capabilities: [] }),
    activation: z
      .object({
        profiles: z.array(profileSchema).min(1),
        scopes: z.array(scopeKindSchema).optional(),
        requiresCapabilities: z.array(z.string()).optional(),
        requiresServices: z.array(z.string()).optional(),
      })
      .strict(),
    provides: z
      .object({
        services: z
          .array(z.object({ name: z.string().min(1), version: z.string().min(1), description: z.string().optional() }).strict())
          .default([]),
        capabilities: z.array(capabilityContractSchema).default([]),
        ui: z.array(uiContributionSchema).default([]),
      })
      .strict()
      .default({ services: [], capabilities: [], ui: [] }),
    permissions: z
      .array(
        z
          .object({
            permission: permissionSchema,
            reason: z.string().min(1),
            required: z.boolean(),
          })
          .strict(),
      )
      .default([]),
    config: z.record(configFieldSchema).default({}),
    workflow: workflowSchema.optional(),
    external: z
      .object({
        protocol: z.enum(['mcp', 'http']),
        serverId: z.string().min(1),
        credentialRef: z.string().optional(),
      })
      .strict()
      .optional(),
    integrity: z
      .object({
        algorithm: z.literal('sha256'),
        digest: z.string().default(''),
      })
      .strict()
      .default({ algorithm: 'sha256', digest: '' }),
    provenance: z
      .object({
        source: z.enum(['builtin', 'authored', 'factory', 'remote']),
        sourceRef: z.string().optional(),
        createdBy: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const PROFILE_SET = new Set<string>(['chat', 'research', 'agent', 'swarm', 'developer']);
const SCOPE_KIND_SET = new Set<string>(['application', 'workspace', 'conversation', 'agent', 'run', 'invocation']);
const PERMISSION_SET = new Set<string>([
  'capability.invoke',
  'fs.read',
  'fs.write',
  'network.access',
  'workspace.access',
  'credential.reference',
  'storage.namespace',
  'process.exec',
  'external.integration',
  'ui.contribute',
  'resource.limits',
]);
const SIDE_EFFECT_SET = new Set<string>([
  'pure',
  'read_only',
  'idempotent_write',
  'non_idempotent_write',
  'destructive',
]);
const RUNTIME_SET = new Set<string>(['native', 'declarative', 'external', 'developer']);
const EVIDENCE_SET = new Set<string>([
  'execution_result',
  'external_receipt',
  'artifact_check',
  'independent_recheck',
  'model_judgment',
  'user_confirmation',
]);
const UI_KIND_SET = new Set<string>([
  'settings-page',
  'side-panel',
  'command',
  'context-menu',
  'capability-config',
  'artifact-renderer',
  'run-timeline',
  'diagnostics',
]);
const PROVENANCE_SOURCE_SET = new Set<string>(['builtin', 'authored', 'factory', 'remote']);

const MANIFEST_KEYS = new Set([
  'id',
  'version',
  'publisher',
  'apiVersion',
  'runtime',
  'description',
  'requires',
  'activation',
  'provides',
  'permissions',
  'config',
  'workflow',
  'external',
  'integrity',
  'provenance',
]);
const REQUIRES_KEYS = new Set(['plugins', 'services', 'capabilities']);
const REQUIRES_PLUGIN_KEYS = new Set(['id', 'version', 'optional']);
const ACTIVATION_KEYS = new Set(['profiles', 'scopes', 'requiresCapabilities', 'requiresServices']);
const PROVIDES_KEYS = new Set(['services', 'capabilities', 'ui']);
const SERVICE_KEYS = new Set(['name', 'version', 'description']);
const CAPABILITY_KEYS = new Set([
  'id',
  'version',
  'description',
  'input',
  'output',
  'sideEffect',
  'requiredPermissions',
  'scopeKinds',
  'profiles',
  'timeoutMs',
  'maxConcurrency',
  'maxOutputChars',
  'idempotent',
  'reconcilable',
  'requiresApproval',
  'contractVersion',
]);
const UI_KEYS = new Set(['id', 'kind', 'title', 'commandId', 'capabilityId', 'mimeTypes', 'eventKinds', 'fields']);
const PERMISSION_REQ_KEYS = new Set(['permission', 'reason', 'required']);
const CONFIG_FIELD_KEYS = new Set(['type', 'description', 'default', 'enum']);
const WORKFLOW_KEYS = new Set([
  'id',
  'version',
  'description',
  'inputs',
  'steps',
  'profiles',
  'maxSideEffect',
  'verification',
]);
const WORKFLOW_INPUT_KEYS = new Set(['name', 'schema', 'required', 'description']);
const WORKFLOW_STEP_KEYS = new Set(['id', 'title', 'capability', 'input', 'inputRefs', 'dependsOn', 'acceptance']);
const WORKFLOW_CAP_KEYS = new Set(['id', 'version']);
const WORKFLOW_REF_KEYS = new Set(['step', 'path']);
const WORKFLOW_ACC_KEYS = new Set(['description', 'evidence']);
const EXTERNAL_KEYS = new Set(['protocol', 'serverId', 'credentialRef']);
const INTEGRITY_KEYS = new Set(['algorithm', 'digest']);
const PROVENANCE_KEYS = new Set(['source', 'sourceRef', 'createdBy']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>, path: string, issues: string[]): void {
  const unknown: string[] = [];
  for (const key in obj) {
    if (!allowed.has(key)) unknown.push(key);
  }
  if (unknown.length > 0) {
    issues.push(`${path || 'manifest'}: Unrecognized key(s) in object: ${unknown.map((k) => `'${k}'`).join(', ')}`);
  }
}

function reqStr(obj: Record<string, unknown>, key: string, path: string, issues: string[], minLen = 1): string {
  const val = obj[key];
  if (typeof val !== 'string') {
    issues.push(`${path}.${key}: Expected string`);
    return '';
  }
  if (minLen > 0 && val.length < minLen) {
    issues.push(`${path}.${key}: String must contain at least ${minLen} character(s)`);
  }
  return val;
}

function reqEnum(
  obj: Record<string, unknown>,
  key: string,
  allowed: Set<string>,
  path: string,
  issues: string[],
): string {
  const val = obj[key];
  if (typeof val !== 'string' || !allowed.has(val)) {
    issues.push(`${path}.${key}: Invalid enum value`);
    return '';
  }
  return val;
}

function reqEnumArray(
  val: unknown,
  allowed: Set<string>,
  path: string,
  issues: string[],
  minLen = 0,
): string[] {
  if (!Array.isArray(val)) {
    issues.push(`${path}: Expected array`);
    return [];
  }
  if (minLen > 0 && val.length < minLen) {
    issues.push(`${path}: Array must contain at least ${minLen} element(s)`);
  }
  for (let i = 0; i < val.length; i++) {
    if (typeof val[i] !== 'string' || !allowed.has(val[i])) {
      issues.push(`${path}.${i}: Invalid enum value`);
    }
  }
  return val as string[];
}

function optStrArray(val: unknown, path: string, issues: string[]): string[] | undefined {
  if (val === undefined) return undefined;
  if (!Array.isArray(val)) {
    issues.push(`${path}: Expected array`);
    return undefined;
  }
  for (let i = 0; i < val.length; i++) {
    if (typeof val[i] !== 'string') issues.push(`${path}.${i}: Expected string`);
  }
  return val as string[];
}

function parseCapabilityContract(raw: unknown, path: string, issues: string[]): PluginManifest['provides']['capabilities'][number] | null {
  if (!isPlainRecord(raw)) {
    issues.push(`${path}: Expected object`);
    return null;
  }
  rejectUnknownKeys(raw, CAPABILITY_KEYS, path, issues);
  const id = reqStr(raw, 'id', path, issues, 1);
  const version = reqStr(raw, 'version', path, issues, 1);
  const description = reqStr(raw, 'description', path, issues, 1);
  if (!isPlainRecord(raw.input)) issues.push(`${path}.input: Expected object`);
  if (!isPlainRecord(raw.output)) issues.push(`${path}.output: Expected object`);
  const sideEffect = reqEnum(raw, 'sideEffect', SIDE_EFFECT_SET, path, issues);
  const requiredPermissions = reqEnumArray(raw.requiredPermissions, PERMISSION_SET, `${path}.requiredPermissions`, issues);
  if (raw.scopeKinds !== undefined) reqEnumArray(raw.scopeKinds, SCOPE_KIND_SET, `${path}.scopeKinds`, issues);
  if (raw.profiles !== undefined) reqEnumArray(raw.profiles, PROFILE_SET, `${path}.profiles`, issues);
  if (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
    issues.push(`${path}.timeoutMs: Number must be greater than 0`);
  }
  if (typeof raw.maxConcurrency !== 'number' || !Number.isInteger(raw.maxConcurrency) || raw.maxConcurrency <= 0) {
    issues.push(`${path}.maxConcurrency: Integer must be greater than 0`);
  }
  if (
    raw.maxOutputChars !== undefined &&
    (typeof raw.maxOutputChars !== 'number' || !Number.isInteger(raw.maxOutputChars) || raw.maxOutputChars <= 0)
  ) {
    issues.push(`${path}.maxOutputChars: Integer must be greater than 0`);
  }
  if (typeof raw.idempotent !== 'boolean') issues.push(`${path}.idempotent: Expected boolean`);
  if (raw.reconcilable !== undefined && typeof raw.reconcilable !== 'boolean') {
    issues.push(`${path}.reconcilable: Expected boolean`);
  }
  if (raw.requiresApproval !== undefined && typeof raw.requiresApproval !== 'boolean') {
    issues.push(`${path}.requiresApproval: Expected boolean`);
  }
  if (raw.contractVersion !== undefined && typeof raw.contractVersion !== 'string') {
    issues.push(`${path}.contractVersion: Expected string`);
  }
  if (issues.length > 0) return null;
  return {
    id,
    version,
    description,
    input: raw.input as Record<string, unknown>,
    output: raw.output as Record<string, unknown>,
    sideEffect: sideEffect as PluginManifest['provides']['capabilities'][number]['sideEffect'],
    requiredPermissions: requiredPermissions as PluginManifest['provides']['capabilities'][number]['requiredPermissions'],
    ...(raw.scopeKinds !== undefined ? { scopeKinds: raw.scopeKinds as PluginManifest['provides']['capabilities'][number]['scopeKinds'] } : {}),
    ...(raw.profiles !== undefined ? { profiles: raw.profiles as PluginManifest['provides']['capabilities'][number]['profiles'] } : {}),
    timeoutMs: raw.timeoutMs as number,
    maxConcurrency: raw.maxConcurrency as number,
    ...(raw.maxOutputChars !== undefined ? { maxOutputChars: raw.maxOutputChars as number } : {}),
    idempotent: raw.idempotent as boolean,
    ...(raw.reconcilable !== undefined ? { reconcilable: raw.reconcilable as boolean } : {}),
    ...(raw.requiresApproval !== undefined ? { requiresApproval: raw.requiresApproval as boolean } : {}),
    ...(raw.contractVersion !== undefined ? { contractVersion: raw.contractVersion as string } : {}),
  };
}

function fastParsePluginManifest(raw: unknown): { ok: true; data: PluginManifest } | { ok: false; errors: string[] } {
  const issues: string[] = [];
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: ['manifest: Expected object'] };
  }
  rejectUnknownKeys(raw, MANIFEST_KEYS, 'manifest', issues);

  const id = reqStr(raw, 'id', 'manifest', issues, 1);
  const version = reqStr(raw, 'version', 'manifest', issues, 1);
  const publisher = reqStr(raw, 'publisher', 'manifest', issues, 1);
  const apiVersion = reqStr(raw, 'apiVersion', 'manifest', issues, 1);
  const runtime = reqEnum(raw, 'runtime', RUNTIME_SET, 'manifest', issues) as PluginRuntimeType;
  const description = reqStr(raw, 'description', 'manifest', issues, 1);

  let requires: PluginManifest['requires'] = { plugins: [], services: [], capabilities: [] };
  if (raw.requires !== undefined) {
    if (!isPlainRecord(raw.requires)) {
      issues.push('requires: Expected object');
    } else {
      rejectUnknownKeys(raw.requires, REQUIRES_KEYS, 'requires', issues);
      const plugins: PluginManifest['requires']['plugins'] = [];
      if (raw.requires.plugins !== undefined) {
        if (!Array.isArray(raw.requires.plugins)) {
          issues.push('requires.plugins: Expected array');
        } else {
          for (let i = 0; i < raw.requires.plugins.length; i++) {
            const dep = raw.requires.plugins[i];
            if (!isPlainRecord(dep)) {
              issues.push(`requires.plugins.${i}: Expected object`);
              continue;
            }
            rejectUnknownKeys(dep, REQUIRES_PLUGIN_KEYS, `requires.plugins.${i}`, issues);
            const depId = reqStr(dep, 'id', `requires.plugins.${i}`, issues, 1);
            const depVersion = reqStr(dep, 'version', `requires.plugins.${i}`, issues, 1);
            if (dep.optional !== undefined && typeof dep.optional !== 'boolean') {
              issues.push(`requires.plugins.${i}.optional: Expected boolean`);
            }
            plugins.push({
              id: depId,
              version: depVersion,
              ...(dep.optional !== undefined ? { optional: dep.optional as boolean } : {}),
            });
          }
        }
      }
      const services = optStrArray(raw.requires.services, 'requires.services', issues) ?? [];
      const capabilities = optStrArray(raw.requires.capabilities, 'requires.capabilities', issues) ?? [];
      requires = { plugins, services, capabilities };
    }
  }

  let activation: PluginManifest['activation'] = { profiles: [] };
  if (!isPlainRecord(raw.activation)) {
    issues.push('activation: Expected object');
  } else {
    rejectUnknownKeys(raw.activation, ACTIVATION_KEYS, 'activation', issues);
    const profiles = reqEnumArray(raw.activation.profiles, PROFILE_SET, 'activation.profiles', issues, 1) as ProfileId[];
    if (raw.activation.scopes !== undefined) {
      reqEnumArray(raw.activation.scopes, SCOPE_KIND_SET, 'activation.scopes', issues);
    }
    const requiresCapabilities = optStrArray(raw.activation.requiresCapabilities, 'activation.requiresCapabilities', issues);
    const requiresServices = optStrArray(raw.activation.requiresServices, 'activation.requiresServices', issues);
    activation = {
      profiles,
      ...(raw.activation.scopes !== undefined ? { scopes: raw.activation.scopes as PluginManifest['activation']['scopes'] } : {}),
      ...(requiresCapabilities !== undefined ? { requiresCapabilities } : {}),
      ...(requiresServices !== undefined ? { requiresServices } : {}),
    };
  }

  let provides: PluginManifest['provides'] = { services: [], capabilities: [], ui: [] };
  if (raw.provides !== undefined) {
    if (!isPlainRecord(raw.provides)) {
      issues.push('provides: Expected object');
    } else {
      rejectUnknownKeys(raw.provides, PROVIDES_KEYS, 'provides', issues);
      const services: PluginManifest['provides']['services'] = [];
      if (raw.provides.services !== undefined) {
        if (!Array.isArray(raw.provides.services)) {
          issues.push('provides.services: Expected array');
        } else {
          for (let i = 0; i < raw.provides.services.length; i++) {
            const svc = raw.provides.services[i];
            if (!isPlainRecord(svc)) {
              issues.push(`provides.services.${i}: Expected object`);
              continue;
            }
            rejectUnknownKeys(svc, SERVICE_KEYS, `provides.services.${i}`, issues);
            const name = reqStr(svc, 'name', `provides.services.${i}`, issues, 1);
            const svcVersion = reqStr(svc, 'version', `provides.services.${i}`, issues, 1);
            if (svc.description !== undefined && typeof svc.description !== 'string') {
              issues.push(`provides.services.${i}.description: Expected string`);
            }
            services.push({
              name,
              version: svcVersion,
              ...(svc.description !== undefined ? { description: svc.description as string } : {}),
            });
          }
        }
      }
      const capabilities: PluginManifest['provides']['capabilities'] = [];
      if (raw.provides.capabilities !== undefined) {
        if (!Array.isArray(raw.provides.capabilities)) {
          issues.push('provides.capabilities: Expected array');
        } else {
          for (let i = 0; i < raw.provides.capabilities.length; i++) {
            const parsed = parseCapabilityContract(raw.provides.capabilities[i], `provides.capabilities.${i}`, issues);
            if (parsed) capabilities.push(parsed);
          }
        }
      }
      const ui: PluginManifest['provides']['ui'] = [];
      if (raw.provides.ui !== undefined) {
        if (!Array.isArray(raw.provides.ui)) {
          issues.push('provides.ui: Expected array');
        } else {
          for (let i = 0; i < raw.provides.ui.length; i++) {
            const item = raw.provides.ui[i];
            if (!isPlainRecord(item)) {
              issues.push(`provides.ui.${i}: Expected object`);
              continue;
            }
            rejectUnknownKeys(item, UI_KEYS, `provides.ui.${i}`, issues);
            const uiId = reqStr(item, 'id', `provides.ui.${i}`, issues, 1);
            const kind = reqEnum(item, 'kind', UI_KIND_SET, `provides.ui.${i}`, issues);
            const title = reqStr(item, 'title', `provides.ui.${i}`, issues, 1);
            if (item.commandId !== undefined && typeof item.commandId !== 'string') issues.push(`provides.ui.${i}.commandId: Expected string`);
            if (item.capabilityId !== undefined && typeof item.capabilityId !== 'string') issues.push(`provides.ui.${i}.capabilityId: Expected string`);
            optStrArray(item.mimeTypes, `provides.ui.${i}.mimeTypes`, issues);
            optStrArray(item.eventKinds, `provides.ui.${i}.eventKinds`, issues);
            if (item.fields !== undefined && !isPlainRecord(item.fields)) issues.push(`provides.ui.${i}.fields: Expected object`);
            ui.push({
              id: uiId,
              kind: kind as PluginManifest['provides']['ui'][number]['kind'],
              title,
              ...(item.commandId !== undefined ? { commandId: item.commandId as string } : {}),
              ...(item.capabilityId !== undefined ? { capabilityId: item.capabilityId as string } : {}),
              ...(item.mimeTypes !== undefined ? { mimeTypes: item.mimeTypes as string[] } : {}),
              ...(item.eventKinds !== undefined ? { eventKinds: item.eventKinds as string[] } : {}),
              ...(item.fields !== undefined ? { fields: item.fields as Record<string, unknown> } : {}),
            });
          }
        }
      }
      provides = { services, capabilities, ui };
    }
  }

  const permissions: PluginManifest['permissions'] = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      issues.push('permissions: Expected array');
    } else {
      for (let i = 0; i < raw.permissions.length; i++) {
        const perm = raw.permissions[i];
        if (!isPlainRecord(perm)) {
          issues.push(`permissions.${i}: Expected object`);
          continue;
        }
        rejectUnknownKeys(perm, PERMISSION_REQ_KEYS, `permissions.${i}`, issues);
        const permission = reqEnum(perm, 'permission', PERMISSION_SET, `permissions.${i}`, issues);
        const reason = reqStr(perm, 'reason', `permissions.${i}`, issues, 1);
        if (typeof perm.required !== 'boolean') issues.push(`permissions.${i}.required: Expected boolean`);
        permissions.push({
          permission: permission as PluginManifest['permissions'][number]['permission'],
          reason,
          required: Boolean(perm.required),
        });
      }
    }
  }

  const config: PluginManifest['config'] = {};
  if (raw.config !== undefined) {
    if (!isPlainRecord(raw.config)) {
      issues.push('config: Expected object');
    } else {
      for (const [key, field] of Object.entries(raw.config)) {
        if (!isPlainRecord(field)) {
          issues.push(`config.${key}: Expected object`);
          continue;
        }
        rejectUnknownKeys(field, CONFIG_FIELD_KEYS, `config.${key}`, issues);
        const type = field.type;
        if (type !== 'string' && type !== 'number' && type !== 'boolean') {
          issues.push(`config.${key}.type: Invalid enum value`);
        }
        if (typeof field.description !== 'string') {
          issues.push(`config.${key}.description: Expected string`);
        }
        if (
          field.default !== undefined &&
          typeof field.default !== 'string' &&
          typeof field.default !== 'number' &&
          typeof field.default !== 'boolean'
        ) {
          issues.push(`config.${key}.default: Invalid value`);
        }
        if (field.enum !== undefined) {
          if (!Array.isArray(field.enum)) {
            issues.push(`config.${key}.enum: Expected array`);
          } else {
            for (const entry of field.enum) {
              if (typeof entry !== 'string' && typeof entry !== 'number' && typeof entry !== 'boolean') {
                issues.push(`config.${key}.enum: Invalid enum element`);
                break;
              }
            }
          }
        }
        config[key] = field as unknown as PluginManifest['config'][string];
      }
    }
  }

  let workflow: DeclarativeWorkflow | undefined;
  if (raw.workflow !== undefined) {
    if (!isPlainRecord(raw.workflow)) {
      issues.push('workflow: Expected object');
    } else {
      rejectUnknownKeys(raw.workflow, WORKFLOW_KEYS, 'workflow', issues);
      const wfId = reqStr(raw.workflow, 'id', 'workflow', issues, 1);
      const wfVersion = reqStr(raw.workflow, 'version', 'workflow', issues, 1);
      const wfDesc = reqStr(raw.workflow, 'description', 'workflow', issues, 1);
      const wfInputs: DeclarativeWorkflow['inputs'] = [];
      if (!Array.isArray(raw.workflow.inputs)) {
        issues.push('workflow.inputs: Expected array');
      } else {
        for (let i = 0; i < raw.workflow.inputs.length; i++) {
          const inp = raw.workflow.inputs[i];
          if (!isPlainRecord(inp)) {
            issues.push(`workflow.inputs.${i}: Expected object`);
            continue;
          }
          rejectUnknownKeys(inp, WORKFLOW_INPUT_KEYS, `workflow.inputs.${i}`, issues);
          const name = reqStr(inp, 'name', `workflow.inputs.${i}`, issues, 1);
          if (!isPlainRecord(inp.schema)) issues.push(`workflow.inputs.${i}.schema: Expected object`);
          if (typeof inp.required !== 'boolean') issues.push(`workflow.inputs.${i}.required: Expected boolean`);
          if (inp.description !== undefined && typeof inp.description !== 'string') {
            issues.push(`workflow.inputs.${i}.description: Expected string`);
          }
          wfInputs.push({
            name,
            schema: inp.schema as Record<string, unknown>,
            required: Boolean(inp.required),
            ...(inp.description !== undefined ? { description: inp.description as string } : {}),
          });
        }
      }
      const wfSteps: DeclarativeWorkflow['steps'] = [];
      if (!Array.isArray(raw.workflow.steps)) {
        issues.push('workflow.steps: Expected array');
      } else {
        if (raw.workflow.steps.length < 1) issues.push('workflow.steps: Array must contain at least 1 element(s)');
        for (let i = 0; i < raw.workflow.steps.length; i++) {
          const step = raw.workflow.steps[i];
          if (!isPlainRecord(step)) {
            issues.push(`workflow.steps.${i}: Expected object`);
            continue;
          }
          rejectUnknownKeys(step, WORKFLOW_STEP_KEYS, `workflow.steps.${i}`, issues);
          const stepId = reqStr(step, 'id', `workflow.steps.${i}`, issues, 1);
          const stepTitle = reqStr(step, 'title', `workflow.steps.${i}`, issues, 1);
          let capability: { id: string; version?: string } = { id: '' };
          if (!isPlainRecord(step.capability)) {
            issues.push(`workflow.steps.${i}.capability: Expected object`);
          } else {
            rejectUnknownKeys(step.capability, WORKFLOW_CAP_KEYS, `workflow.steps.${i}.capability`, issues);
            const capId = reqStr(step.capability, 'id', `workflow.steps.${i}.capability`, issues, 1);
            if (step.capability.version !== undefined && typeof step.capability.version !== 'string') {
              issues.push(`workflow.steps.${i}.capability.version: Expected string`);
            }
            capability = {
              id: capId,
              ...(step.capability.version !== undefined ? { version: step.capability.version as string } : {}),
            };
          }
          let stepInput: Record<string, unknown> = {};
          if (step.input !== undefined) {
            if (!isPlainRecord(step.input)) issues.push(`workflow.steps.${i}.input: Expected object`);
            else stepInput = step.input;
          }
          let inputRefs: DeclarativeWorkflow['steps'][number]['inputRefs'];
          if (step.inputRefs !== undefined) {
            if (!isPlainRecord(step.inputRefs)) {
              issues.push(`workflow.steps.${i}.inputRefs: Expected object`);
            } else {
              inputRefs = {};
              for (const [refKey, refVal] of Object.entries(step.inputRefs)) {
                if (!isPlainRecord(refVal)) {
                  issues.push(`workflow.steps.${i}.inputRefs.${refKey}: Expected object`);
                  continue;
                }
                rejectUnknownKeys(refVal, WORKFLOW_REF_KEYS, `workflow.steps.${i}.inputRefs.${refKey}`, issues);
                const refStep = reqStr(refVal, 'step', `workflow.steps.${i}.inputRefs.${refKey}`, issues, 1);
                const refPath = optStrArray(refVal.path, `workflow.steps.${i}.inputRefs.${refKey}.path`, issues);
                inputRefs[refKey] = { step: refStep, ...(refPath !== undefined ? { path: refPath } : {}) };
              }
            }
          }
          const dependsOn = optStrArray(step.dependsOn, `workflow.steps.${i}.dependsOn`, issues) ?? [];
          let acceptance: DeclarativeWorkflow['steps'][number]['acceptance'];
          if (step.acceptance !== undefined) {
            if (!isPlainRecord(step.acceptance)) {
              issues.push(`workflow.steps.${i}.acceptance: Expected object`);
            } else {
              rejectUnknownKeys(step.acceptance, WORKFLOW_ACC_KEYS, `workflow.steps.${i}.acceptance`, issues);
              const accDesc = reqStr(step.acceptance, 'description', `workflow.steps.${i}.acceptance`, issues, 1);
              if (step.acceptance.evidence !== undefined) {
                reqEnum(step.acceptance, 'evidence', EVIDENCE_SET, `workflow.steps.${i}.acceptance`, issues);
              }
              acceptance = {
                description: accDesc,
                ...(step.acceptance.evidence !== undefined
                  ? { evidence: step.acceptance.evidence as NonNullable<typeof acceptance>['evidence'] }
                  : {}),
              };
            }
          }
          wfSteps.push({
            id: stepId,
            title: stepTitle,
            capability,
            input: stepInput,
            ...(inputRefs !== undefined ? { inputRefs } : {}),
            dependsOn,
            ...(acceptance !== undefined ? { acceptance } : {}),
          });
        }
      }
      const wfProfiles = reqEnumArray(raw.workflow.profiles, PROFILE_SET, 'workflow.profiles', issues, 1) as ProfileId[];
      const maxSideEffect = reqEnum(
        raw.workflow,
        'maxSideEffect',
        SIDE_EFFECT_SET,
        'workflow',
        issues,
      ) as DeclarativeWorkflow['maxSideEffect'];
      let verification: DeclarativeWorkflow['verification'] = 'execution_result';
      if (raw.workflow.verification !== undefined) {
        if (raw.workflow.verification !== 'execution_result' && raw.workflow.verification !== 'none') {
          issues.push('workflow.verification: Invalid enum value');
        } else {
          verification = raw.workflow.verification;
        }
      }
      workflow = {
        id: wfId,
        version: wfVersion,
        description: wfDesc,
        inputs: wfInputs,
        steps: wfSteps,
        profiles: wfProfiles,
        maxSideEffect,
        verification,
      };
    }
  }

  let external: PluginManifest['external'];
  if (raw.external !== undefined) {
    if (!isPlainRecord(raw.external)) {
      issues.push('external: Expected object');
    } else {
      rejectUnknownKeys(raw.external, EXTERNAL_KEYS, 'external', issues);
      if (raw.external.protocol !== 'mcp' && raw.external.protocol !== 'http') {
        issues.push('external.protocol: Invalid enum value');
      }
      const serverId = reqStr(raw.external, 'serverId', 'external', issues, 1);
      if (raw.external.credentialRef !== undefined && typeof raw.external.credentialRef !== 'string') {
        issues.push('external.credentialRef: Expected string');
      }
      external = {
        protocol: raw.external.protocol as 'mcp' | 'http',
        serverId,
        ...(raw.external.credentialRef !== undefined ? { credentialRef: raw.external.credentialRef as string } : {}),
      };
    }
  }

  let integrity: PluginManifest['integrity'] = { algorithm: 'sha256', digest: '' };
  if (raw.integrity !== undefined) {
    if (!isPlainRecord(raw.integrity)) {
      issues.push('integrity: Expected object');
    } else {
      rejectUnknownKeys(raw.integrity, INTEGRITY_KEYS, 'integrity', issues);
      if (raw.integrity.algorithm !== 'sha256') issues.push('integrity.algorithm: Invalid literal value');
      let digest = '';
      if (raw.integrity.digest !== undefined) {
        if (typeof raw.integrity.digest !== 'string') issues.push('integrity.digest: Expected string');
        else digest = raw.integrity.digest;
      }
      integrity = { algorithm: 'sha256', digest };
    }
  }

  let provenance: PluginManifest['provenance'];
  if (raw.provenance !== undefined) {
    if (!isPlainRecord(raw.provenance)) {
      issues.push('provenance: Expected object');
    } else {
      rejectUnknownKeys(raw.provenance, PROVENANCE_KEYS, 'provenance', issues);
      const source = reqEnum(raw.provenance, 'source', PROVENANCE_SOURCE_SET, 'provenance', issues);
      if (raw.provenance.sourceRef !== undefined && typeof raw.provenance.sourceRef !== 'string') {
        issues.push('provenance.sourceRef: Expected string');
      }
      if (raw.provenance.createdBy !== undefined && typeof raw.provenance.createdBy !== 'string') {
        issues.push('provenance.createdBy: Expected string');
      }
      provenance = {
        source: source as NonNullable<PluginManifest['provenance']>['source'],
        ...(raw.provenance.sourceRef !== undefined ? { sourceRef: raw.provenance.sourceRef as string } : {}),
        ...(raw.provenance.createdBy !== undefined ? { createdBy: raw.provenance.createdBy as string } : {}),
      };
    }
  }

  if (issues.length > 0) return { ok: false, errors: issues };
  return {
    ok: true,
    data: {
      id,
      version,
      publisher,
      apiVersion,
      runtime,
      description,
      requires,
      activation,
      provides,
      permissions,
      config,
      ...(workflow !== undefined ? { workflow } : {}),
      ...(external !== undefined ? { external } : {}),
      integrity,
      ...(provenance !== undefined ? { provenance } : {}),
    },
  };
}

export interface ManifestValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  manifest: PluginManifest | null;
}

/** Schema + semantic validation. Schema errors are reported, never thrown. */
export function validateManifest(input: unknown): ManifestValidationResult {
  const parsed = fastParsePluginManifest(input);
  if (!parsed.ok) {
    return {
      ok: false,
      errors: parsed.errors,
      warnings: [],
      manifest: null,
    };
  }
  const manifest = parsed.data;
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(manifest.id)) errors.push('plugin id must be a stable identifier');
  if (!parseSemver(manifest.version)) errors.push(`plugin version ${manifest.version} is not semver`);
  if (manifest.apiVersion !== APX_API_VERSION) {
    errors.push(`plugin apiVersion ${manifest.apiVersion} is not supported (expected ${APX_API_VERSION})`);
  }
  if (manifest.runtime === 'declarative' && !manifest.workflow) {
    errors.push('declarative plugins must declare a workflow');
  }
  if (manifest.runtime === 'external' && !manifest.external) {
    errors.push('external plugins must declare an external protocol block');
  }
  if (manifest.runtime === 'native' && manifest.workflow) {
    warnings.push('native plugin also declares a workflow; the workflow will be validated as declarative');
  }

  const requested = new Map(manifest.permissions.map((request) => [request.permission, request]));
  const requirePermission = (permission: string, why: string) => {
    const request = requested.get(permission as never);
    if (!request) errors.push(`${why} requires the ${permission} permission to be declared`);
    else if (!request.required) warnings.push(`${why} declares ${permission} as optional; activation will not enforce it`);
  };

  const capabilityIds = new Set<string>();
  for (const contract of manifest.provides.capabilities) {
    if (capabilityIds.has(contract.id)) errors.push(`duplicate capability ${contract.id} in one plugin`);
    capabilityIds.add(contract.id);
    const validation = validateCapabilityContract(contract);
    errors.push(...validation.errors);
    warnings.push(...validation.warnings);
    for (const permission of contract.requiredPermissions) {
      if (permission === 'capability.invoke') continue;
      requirePermission(permission, `capability ${contract.id}`);
    }
    if (contract.sideEffect === 'destructive') {
      requirePermission('capability.invoke', `destructive capability ${contract.id}`);
    }
  }

  if (manifest.provides.ui.length > 0) {
    requirePermission('ui.contribute', 'UI contributions');
    const ids = new Set<string>();
    for (const contribution of manifest.provides.ui) {
      if (ids.has(contribution.id)) errors.push(`duplicate UI contribution ${contribution.id}`);
      ids.add(contribution.id);
      if ((contribution.kind === 'command' || contribution.kind === 'context-menu') && !contribution.commandId) {
        errors.push(`UI contribution ${contribution.id} is a ${contribution.kind} without a commandId`);
      }
    }
  }
  if (manifest.external) {
    requirePermission('external.integration', 'external protocol integration');
    requirePermission('network.access', 'external protocol integration');
  }
  if (manifest.runtime === 'developer') {
    warnings.push('developer plugins execute trusted local code; APX does not sandbox them');
  }

  if (manifest.workflow) {
    const workflow = manifest.workflow;
    for (const profile of workflow.profiles) {
      if (!manifest.activation.profiles.includes(profile)) {
        errors.push(`workflow profile ${profile} is not enabled by activation.profiles`);
      }
    }
    const stepIds = new Set<string>();
    for (const step of workflow.steps) {
      if (stepIds.has(step.id)) errors.push(`duplicate workflow step ${step.id}`);
      stepIds.add(step.id);
    }
    for (const step of workflow.steps) {
      for (const dependency of step.dependsOn) {
        if (!stepIds.has(dependency)) errors.push(`workflow step ${step.id} depends on unknown step ${dependency}`);
        if (dependency === step.id) errors.push(`workflow step ${step.id} depends on itself`);
      }
      for (const reference of Object.values(step.inputRefs ?? {})) {
        if (!stepIds.has(reference.step)) errors.push(`workflow step ${step.id} references unknown step ${reference.step}`);
      }
      for (const [key, value] of Object.entries(step.input)) {
        if (isInputPlaceholder(value)) {
          const name = value.$input;
          if (!workflow.inputs.some((input) => input.name === name)) {
            errors.push(`workflow step ${step.id} input ${key} references unknown input ${name}`);
          }
        }
      }
    }
    const inputNames = new Set<string>();
    for (const input of workflow.inputs) {
      if (inputNames.has(input.name)) errors.push(`duplicate workflow input ${input.name}`);
      inputNames.add(input.name);
    }
  }

  for (const [key, field] of Object.entries(manifest.config)) {
    if (field.default !== undefined) {
      const actual = typeof field.default;
      const expected = field.type === 'number' ? 'number' : field.type;
      if (actual !== expected) errors.push(`config ${key} default is ${actual}, expected ${field.type}`);
      if (field.enum && !field.enum.some((candidate) => candidate === field.default)) {
        errors.push(`config ${key} default is not one of its enum values`);
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, manifest };
}

function isInputPlaceholder(value: unknown): value is { $input: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    typeof (value as Record<string, unknown>).$input === 'string'
  );
}

export function manifestDigest(manifest: PluginManifest): string {
  return digestOf({ ...manifest, integrity: { algorithm: 'sha256', digest: '' } });
}

/** Seal a validated manifest: the digest covers everything except itself. */
export function sealManifest(manifest: PluginManifest): PluginManifest {
  const sealed: PluginManifest = {
    ...manifest,
    integrity: { algorithm: 'sha256', digest: '' },
  };
  sealed.integrity = { algorithm: 'sha256', digest: manifestDigest(sealed) };
  return sealed;
}

export function deriveTrust(manifest: PluginManifest): TrustLevel {
  if (manifest.runtime === 'developer') return 'developer';
  if (manifest.runtime === 'external') return 'external';
  if (manifest.runtime === 'native' && (manifest.publisher === 'ap-chat' || manifest.provenance?.source === 'builtin')) {
    return 'host';
  }
  return 'user';
}

export interface CreateArtifactOptions {
  sealedAt?: number;
  /**
   * When true (default) the manifest's declared digest must match its content.
   * Pass false only for built-in manifests authored in this repository.
   */
  requireSealedDigest?: boolean;
}

export function createArtifact(
  input: unknown,
  options: CreateArtifactOptions = {},
): { ok: true; artifact: PluginArtifact } | { ok: false; errors: string[] } {
  const validation = validateManifest(input);
  if (!validation.ok || !validation.manifest) return { ok: false, errors: validation.errors };
  const manifest = validation.manifest;
  const computed = manifestDigest(manifest);
  const declared = manifest.integrity.digest;
  if (options.requireSealedDigest !== false && declared && declared !== computed) {
    return { ok: false, errors: ['manifest integrity digest does not match its content'] };
  }
  const sealed = Object.freeze(declared === computed ? manifest : sealManifest(manifest));
  return {
    ok: true,
    artifact: {
      id: `${sealed.id}@${sealed.version}`,
      pluginId: sealed.id,
      version: sealed.version,
      publisher: sealed.publisher,
      runtime: sealed.runtime,
      apiVersion: sealed.apiVersion,
      manifest: sealed,
      digest: sealed.integrity.digest,
      trust: deriveTrust(sealed),
      sealedAt: options.sealedAt ?? Date.now(),
    },
  };
}

/** Verify an artifact whose manifest arrived from persistence or a remote. */
export function verifyArtifactIntegrity(artifact: PluginArtifact): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const computed = manifestDigest(artifact.manifest);
  if (artifact.manifest.integrity.digest !== computed) errors.push('manifest digest does not match its content');
  if (artifact.digest !== computed) errors.push('artifact digest does not match its manifest');
  if (artifact.id !== `${artifact.manifest.id}@${artifact.manifest.version}`) errors.push('artifact id disagrees with its manifest');
  if (artifact.pluginId !== artifact.manifest.id) errors.push('artifact plugin id disagrees with its manifest');
  return { ok: errors.length === 0, errors };
}

// ─── Dependency resolution ─────────────────────────────────────────────

export interface DependencyPlan {
  ok: boolean;
  /** Dependencies first; each plugin id appears once. */
  order: PluginArtifact[];
  selected: Record<string, string>;
  missing: string[];
  conflicts: string[];
  cycles: string[][];
  errors: string[];
}

export function resolveDependencyPlan(
  artifacts: readonly PluginArtifact[],
  roots: readonly string[],
): DependencyPlan {
  const byId = new Map<string, PluginArtifact[]>();
  for (const artifact of artifacts) {
    const bucket = byId.get(artifact.pluginId) ?? [];
    bucket.push(artifact);
    byId.set(artifact.pluginId, bucket);
  }
  for (const bucket of byId.values()) bucket.sort((a, b) => compareVersions(b.version, a.version));

  const missing: string[] = [];
  const conflicts: string[] = [];
  const errors: string[] = [];
  const cycles: string[][] = [];
  const selected = new Map<string, PluginArtifact>();
  const visiting = new Set<string>();
  const ordered: PluginArtifact[] = [];

  const select = (id: string, range: string, requiredBy: string): PluginArtifact | null => {
    const existing = selected.get(id);
    if (existing) {
      if (satisfiesRange(existing.version, range)) return existing;
      conflicts.push(
        `${requiredBy} requires ${id}@${range} but ${id}@${existing.version} was already selected for this plan`,
      );
      return null;
    }
    const candidates = byId.get(id) ?? [];
    const match = candidates.find((candidate) => satisfiesRange(candidate.version, range));
    if (!match) {
      missing.push(`${id}@${range} (required by ${requiredBy})`);
      return null;
    }
    if (match.apiVersion !== APX_API_VERSION) {
      errors.push(`${id}@${match.version} targets unsupported API ${match.apiVersion}`);
    }
    selected.set(id, match);
    return match;
  };

  const visit = (artifact: PluginArtifact, chain: string[]): void => {
    if (visiting.has(artifact.pluginId)) {
      const start = chain.indexOf(artifact.pluginId);
      cycles.push([...(start >= 0 ? chain.slice(start) : chain), artifact.pluginId]);
      return;
    }
    if (ordered.some((candidate) => candidate.pluginId === artifact.pluginId)) return;
    visiting.add(artifact.pluginId);
    for (const dependency of artifact.manifest.requires.plugins) {
      const chosen = select(dependency.id, dependency.version, artifact.pluginId);
      if (!chosen) {
        if (dependency.optional) continue;
        continue;
      }
      visit(chosen, [...chain, artifact.pluginId]);
    }
    visiting.delete(artifact.pluginId);
    if (!ordered.some((candidate) => candidate.pluginId === artifact.pluginId)) ordered.push(artifact);
  };

  for (const root of roots) {
    const existing = selected.get(root);
    const artifact = existing ?? (byId.get(root) ?? [])[0];
    if (!artifact) {
      missing.push(`${root} (requested as a root)`);
      continue;
    }
    selected.set(root, artifact);
    visit(artifact, []);
  }

  if (cycles.length > 0) {
    const unique = new Map<string, string[]>();
    for (const cycle of cycles) unique.set([...cycle].sort().join('>'), cycle);
    cycles.splice(0, cycles.length, ...unique.values());
    for (const cycle of cycles) errors.push(`dependency cycle: ${cycle.join(' -> ')}`);
  }

  return {
    ok: missing.length === 0 && conflicts.length === 0 && cycles.length === 0 && errors.length === 0,
    order: ordered,
    selected: Object.fromEntries([...selected.entries()].map(([id, artifact]) => [id, artifact.version])),
    missing,
    conflicts,
    cycles,
    errors,
  };
}

export function compareVersions(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return 0;
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

/** Everything a plugin asked for, with the reason a reviewer can read. */
export interface PermissionReview {
  pluginId: string;
  version: string;
  requests: Array<{ permission: string; reason: string; required: boolean }>;
  requiredPermissions: string[];
  escalated: string[];
}

export function reviewPermissions(
  artifact: PluginArtifact,
  previous?: PluginArtifact | null,
): PermissionReview {
  const previousPermissions = new Set(
    (previous?.manifest.permissions ?? []).filter((request) => request.required).map((request) => request.permission),
  );
  const requests = artifact.manifest.permissions.map((request) => ({
    permission: request.permission,
    reason: request.reason,
    required: request.required,
  }));
  const requiredPermissions = requests.filter((request) => request.required).map((request) => request.permission);
  return {
    pluginId: artifact.pluginId,
    version: artifact.version,
    requests,
    requiredPermissions,
    escalated: requiredPermissions.filter((permission) => previous && !previousPermissions.has(permission as never)),
  };
}

export function workflowOf(artifact: PluginArtifact): DeclarativeWorkflow | null {
  return artifact.manifest.workflow ?? null;
}

export function isRuntimeType(value: unknown): value is PluginRuntimeType {
  return value === 'native' || value === 'declarative' || value === 'external' || value === 'developer';
}

export function profileList(value: readonly ProfileId[]): string {
  return value.join(', ');
}
