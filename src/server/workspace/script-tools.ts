/**
 * Workspace-local script tools (Level 2 dynamic tools).
 *
 * A script tool is a versioned declaration around a script file that already
 * lives inside the workspace. It is executable only through the workspace
 * runtime, with the same process policy, confinement and limits as any other
 * command. Nothing is evaluated in the host process.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePathWithinRoot } from '../../harness/execution-policy';
import { WorkspaceError, type WorkspacePolicy, type WorkspaceRuntime } from '../../workspace/types';

export const SCRIPT_TOOL_CAPABILITIES = ['files.read', 'files.write', 'network', 'compute'] as const;
export type ScriptToolCapability = (typeof SCRIPT_TOOL_CAPABILITIES)[number];

export type ScriptToolRuntime = 'python' | 'node';

export interface ScriptToolJsonSchemaProperty {
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly items?: ScriptToolJsonSchemaProperty;
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface ScriptToolInputSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, ScriptToolJsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

export interface ScriptToolTestCase {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly expect?: {
    readonly exitCode?: number;
    readonly stdoutContains?: string;
    readonly jsonEquals?: unknown;
    readonly jsonContains?: Record<string, unknown>;
  };
}

export interface ScriptToolVersion {
  readonly version: number;
  readonly implementationPath: string;
  readonly sha256: string;
  readonly runtime: ScriptToolRuntime;
  readonly createdAt: number;
  readonly createdBy: 'agent' | 'user';
  readonly conversationId?: string;
  readonly toolCallId?: string;
}

export interface WorkspaceScriptToolRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly runtime: ScriptToolRuntime;
  readonly implementationPath: string;
  readonly inputSchema: ScriptToolInputSchema;
  readonly output: { readonly type: 'json' | 'text' };
  readonly capabilities: readonly ScriptToolCapability[];
  readonly executionPolicy: { readonly timeoutMs: number };
  readonly version: number;
  readonly versions: readonly ScriptToolVersion[];
  readonly tests: readonly ScriptToolTestCase[];
  readonly enabled: boolean;
  readonly provenance: {
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly createdBy: 'agent' | 'user';
    readonly conversationId?: string;
    readonly toolCallId?: string;
  };
}

export interface ScriptToolCreateInput {
  readonly id?: string;
  readonly name?: string;
  readonly description?: unknown;
  readonly runtime?: unknown;
  readonly implementationPath?: unknown;
  readonly inputSchema?: unknown;
  readonly output?: unknown;
  readonly capabilities?: unknown;
  readonly executionPolicy?: unknown;
  readonly tests?: unknown;
  readonly version?: unknown;
}

export interface ScriptToolTestResult {
  readonly name: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly detail: string;
}

export interface ScriptToolTestReport {
  readonly toolId: string;
  readonly version: number;
  readonly passed: boolean;
  readonly results: readonly ScriptToolTestResult[];
}

export interface ScriptToolRunResult {
  readonly toolId: string;
  readonly name: string;
  readonly version: number;
  readonly status: 'success' | 'error' | 'timeout' | 'cancelled';
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: unknown;
  readonly parseError: string | null;
  readonly durationMs: number;
  readonly isolation: 'os' | 'trusted-local' | 'refused';
  readonly errorKind?: string;
}

type EventEmit = (type: 'tool.created' | 'tool.tested' | 'tool.invoked' | 'tool.disabled' | 'permission.denied', data: Record<string, unknown>) => void;

const TOOL_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_-]{2,48}$/;
const MAX_TESTS = 20;
const MAX_SCHEMA_PROPERTIES = 32;

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePropertySchema(name: string, raw: unknown, depth = 0): string[] {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return [`property "${name}" must be an object schema`];
  const types = ['string', 'number', 'integer', 'boolean', 'array', 'object'];
  if (typeof raw.type !== 'string' || !types.includes(raw.type)) {
    errors.push(`property "${name}" type must be one of ${types.join(', ')}`);
  }
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 500)) {
    errors.push(`property "${name}" description must be a string under 500 chars`);
  }
  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0 || raw.enum.length > 50) {
      errors.push(`property "${name}" enum must be a non-empty array up to 50 values`);
    }
  }
  if (raw.minimum !== undefined && typeof raw.minimum !== 'number') errors.push(`property "${name}" minimum must be a number`);
  if (raw.maximum !== undefined && typeof raw.maximum !== 'number') errors.push(`property "${name}" maximum must be a number`);
  if (raw.items !== undefined && depth < 3) errors.push(...validatePropertySchema(`${name}[]`, raw.items, depth + 1));
  if (Object.keys(raw).some((key) => key === '$ref' || key === 'oneOf' || key === 'anyOf' || key === 'allOf')) {
    errors.push(`property "${name}" uses unsupported JSON-schema composition`);
  }
  return errors;
}

function validateInputSchema(raw: unknown): { ok: true; schema: ScriptToolInputSchema } | { ok: false; errors: string[] } {
  if (!isPlainObject(raw)) return { ok: false, errors: ['inputSchema must be an object'] };
  if (raw.type !== 'object') return { ok: false, errors: ['inputSchema.type must be "object"'] };
  if (!isPlainObject(raw.properties)) return { ok: false, errors: ['inputSchema.properties must be an object'] };
  const entries = Object.entries(raw.properties);
  if (entries.length > MAX_SCHEMA_PROPERTIES) {
    return { ok: false, errors: [`inputSchema allows at most ${MAX_SCHEMA_PROPERTIES} properties`] };
  }
  const errors: string[] = [];
  for (const [name, prop] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) errors.push(`property name "${name}" is invalid`);
    errors.push(...validatePropertySchema(name, prop));
  }
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required) || raw.required.some((key) => typeof key !== 'string')) {
      errors.push('inputSchema.required must be an array of property names');
    } else {
      for (const key of raw.required as string[]) {
        if (!Object.prototype.hasOwnProperty.call(raw.properties, key)) errors.push(`required property "${key}" is not declared`);
      }
    }
  }
  if (raw.additionalProperties !== undefined && typeof raw.additionalProperties !== 'boolean') {
    errors.push('inputSchema.additionalProperties must be a boolean');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    schema: {
      type: 'object',
      properties: raw.properties as ScriptToolInputSchema['properties'],
      ...(Array.isArray(raw.required) ? { required: raw.required as string[] } : {}),
      ...(typeof raw.additionalProperties === 'boolean' ? { additionalProperties: raw.additionalProperties } : {}),
    },
  };
}

function matchesPropertyType(value: unknown, property: ScriptToolJsonSchemaProperty): boolean {
  if (property.enum && !property.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(value))) return false;
  if (typeof value === 'number') {
    if (property.type !== 'number' && property.type !== 'integer') return false;
    if (property.type === 'integer' && !Number.isInteger(value)) return false;
    if (property.minimum !== undefined && value < property.minimum) return false;
    if (property.maximum !== undefined && value > property.maximum) return false;
    return true;
  }
  switch (property.type) {
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value) && (!property.items || value.every((item) => matchesPropertyValue(item, property.items!)));
    case 'object': return isPlainObject(value);
    case 'number':
    case 'integer':
      return false;
    default: return false;
  }
}

function matchesPropertyValue(value: unknown, property: ScriptToolJsonSchemaProperty): boolean {
  if (value === null) return false;
  return matchesPropertyType(value, property);
}

export function validateToolInput(schema: ScriptToolInputSchema, input: unknown): string[] {
  if (!isPlainObject(input)) return ['input must be a JSON object'];
  const errors: string[] = [];
  for (const key of schema.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) errors.push(`missing required property "${key}"`);
  }
  const entries = Object.entries(input);
  if ((schema.additionalProperties === false || schema.additionalProperties === undefined)) {
    for (const [key] of entries) {
      if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
        errors.push(`unexpected property "${key}"`);
      }
    }
  }
  for (const [key, value] of entries) {
    const property = schema.properties[key];
    if (!property) continue;
    if (!matchesPropertyValue(value, property)) {
      errors.push(`property "${key}" must be ${property.type}${property.enum ? ` (one of ${property.enum.map((entry) => JSON.stringify(entry)).join(', ')})` : ''}`);
    }
  }
  return errors;
}

function validateTests(raw: unknown): { ok: true; tests: ScriptToolTestCase[] } | { ok: false; errors: string[] } {
  if (raw === undefined) return { ok: true, tests: [] };
  if (!Array.isArray(raw)) return { ok: false, errors: ['tests must be an array'] };
  if (raw.length > MAX_TESTS) return { ok: false, errors: [`tests allows at most ${MAX_TESTS} cases`] };
  const tests: ScriptToolTestCase[] = [];
  const errors: string[] = [];
  raw.forEach((entry, index) => {
    if (!isPlainObject(entry)) { errors.push(`test ${index + 1} must be an object`); return; }
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 120) : `case ${index + 1}`;
    if (!isPlainObject(entry.input)) errors.push(`test "${name}" needs an input object`);
    if (entry.expect !== undefined && !isPlainObject(entry.expect)) {
      errors.push(`test "${name}" expect must be an object`);
    }
    if (entry.expect !== undefined && isPlainObject(entry.expect)) {
      if (entry.expect.exitCode !== undefined && typeof entry.expect.exitCode !== 'number') errors.push(`test "${name}" expect.exitCode must be a number`);
      if (entry.expect.stdoutContains !== undefined && typeof entry.expect.stdoutContains !== 'string') errors.push(`test "${name}" expect.stdoutContains must be a string`);
      if (entry.expect.jsonContains !== undefined && !isPlainObject(entry.expect.jsonContains)) errors.push(`test "${name}" expect.jsonContains must be an object`);
    }
    tests.push({
      name,
      input: isPlainObject(entry.input) ? entry.input : {},
      ...(entry.expect !== undefined && isPlainObject(entry.expect) ? {
        expect: {
          ...(typeof entry.expect.exitCode === 'number' ? { exitCode: entry.expect.exitCode } : {}),
          ...(typeof entry.expect.stdoutContains === 'string' ? { stdoutContains: entry.expect.stdoutContains } : {}),
          ...(entry.expect.jsonEquals !== undefined ? { jsonEquals: entry.expect.jsonEquals } : {}),
          ...(isPlainObject(entry.expect.jsonContains) ? { jsonContains: entry.expect.jsonContains } : {}),
        },
      } : {}),
    });
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, tests };
}

function acceptsJsonSubset(actual: unknown, expected: unknown): boolean {
  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) return false;
    return Object.entries(expected).every(([key, value]) => acceptsJsonSubset(actual[key], value));
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((value, index) => acceptsJsonSubset(actual[index], value));
  }
  return JSON.stringify(actual) === JSON.stringify(expected);
}

export class WorkspaceScriptToolStore {
  private readonly toolsDir: string;
  private readonly registryPath: string;

  constructor(
    private readonly runtime: WorkspaceRuntime,
    workspaceDir: string,
    private readonly policy: WorkspacePolicy,
    private readonly emit: EventEmit = () => {},
  ) {
    this.toolsDir = path.join(path.resolve(workspaceDir), 'tools');
    this.registryPath = path.join(this.toolsDir, 'registry.json');
    fs.mkdirSync(this.toolsDir, { recursive: true });
  }

  /** Read-only inventory for capability graph/indexing without starting a runtime. */
  static listInControlDir(workspaceDir: string): readonly WorkspaceScriptToolRecord[] {
    const registryPath = path.join(path.resolve(workspaceDir), 'tools', 'registry.json');
    try {
      if (!fs.existsSync(registryPath)) return [];
      const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf-8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is WorkspaceScriptToolRecord =>
          isPlainObject(item) && typeof item.id === 'string' && typeof item.name === 'string' && Array.isArray(item.versions),
        )
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }

  private readAll(): WorkspaceScriptToolRecord[] {
    return [...WorkspaceScriptToolStore.listInControlDir(path.dirname(this.toolsDir))];
  }

  private writeAll(records: readonly WorkspaceScriptToolRecord[]): void {
    fs.mkdirSync(this.toolsDir, { recursive: true });
    const temp = `${this.registryPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(temp, JSON.stringify(records, null, 2), 'utf-8');
    fs.renameSync(temp, this.registryPath);
  }

  list(): readonly WorkspaceScriptToolRecord[] {
    return this.readAll().sort((a, b) => a.name.localeCompare(b.name));
  }

  get(idOrName: string): WorkspaceScriptToolRecord | null {
    const key = idOrName.trim();
    if (!key) return null;
    return this.readAll().find((tool) => tool.id === key || tool.name === key) ?? null;
  }

  private resolveImplementation(implementationPath: string): { rel: string; full: string } {
    const raw = implementationPath.trim().replace(/\\/g, '/');
    if (!raw) throw new WorkspaceError('invalid_input', 'implementationPath is required.');
    if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw) || raw.split('/').some((part) => part === '..')) {
      throw new WorkspaceError('invalid_path', 'implementationPath must stay inside the workspace.');
    }
    const abs = path.resolve(this.runtime.rootDir, raw);
    const check = resolvePathWithinRoot(this.runtime.rootDir, abs);
    if (!check.ok) throw new WorkspaceError('invalid_path', `implementationPath is outside the workspace: ${check.reason}`);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(check.path);
    } catch {
      throw new WorkspaceError('not_found', `Implementation file "${raw}" was not found in the workspace. Write it first.`);
    }
    if (!stat.isFile()) throw new WorkspaceError('invalid_input', `Implementation path "${raw}" is not a regular file.`);
    return { rel: path.relative(this.runtime.rootDir, check.path).split(path.sep).join('/'), full: check.path };
  }

  private validateRuntime(runtime: unknown, implementationRel: string): ScriptToolRuntime {
    if (runtime !== 'python' && runtime !== 'node') {
      throw new WorkspaceError('invalid_input', 'runtime must be "python" or "node".');
    }
    const lower = implementationRel.toLowerCase();
    if (runtime === 'python' && !lower.endsWith('.py')) {
      throw new WorkspaceError('invalid_input', 'A python tool implementation must be a .py file.');
    }
    if (runtime === 'node' && !/\.(?:m?js|cjs)$/.test(lower)) {
      throw new WorkspaceError('invalid_input', 'A node tool implementation must be a .js, .mjs or .cjs file.');
    }
    return runtime;
  }

  create(input: ScriptToolCreateInput, provenance: { by: 'agent' | 'user'; conversationId?: string; toolCallId?: string }): WorkspaceScriptToolRecord {
    if (!this.policy.allowScriptTools) {
      this.emit('permission.denied', { action: 'tool.create' });
      throw new WorkspaceError('permission_denied', 'Script tool authoring is disabled for this workspace.');
    }
    const existing = input.id ? this.get(String(input.id)) : null;
    const name = (typeof input.name === 'string' && input.name.trim() ? input.name.trim() : existing?.name ?? '').toLowerCase();
    if (!TOOL_NAME_PATTERN.test(name)) {
      throw new WorkspaceError('invalid_input', 'name must be 3-48 characters: lowercase letters, digits, "_" or "-", starting with a letter.');
    }
    const description = typeof input.description === 'string' ? input.description.trim() : existing?.description ?? '';
    if (!description || description.length > 500) {
      throw new WorkspaceError('invalid_input', 'description is required (max 500 characters).');
    }
    const runtime = this.validateRuntime(
      input.runtime ?? existing?.runtime,
      this.resolveImplementation(typeof input.implementationPath === 'string' ? input.implementationPath : existing?.implementationPath ?? '').rel,
    );
    const implementation = this.resolveImplementation(
      typeof input.implementationPath === 'string' ? input.implementationPath : existing?.implementationPath ?? '',
    );
    const schemaValidation = validateInputSchema(input.inputSchema ?? existing?.inputSchema);
    if (!schemaValidation.ok) {
      throw new WorkspaceError('invalid_input', `Invalid inputSchema: ${schemaValidation.errors.join('; ')}`);
    }
    const schema = schemaValidation.schema;
    let output: { type: 'json' | 'text' } = existing?.output ?? { type: 'json' };
    if (input.output !== undefined) {
      if (!isPlainObject(input.output) || (input.output.type !== 'json' && input.output.type !== 'text')) {
        throw new WorkspaceError('invalid_input', 'output must be { type: "json" | "text" }.');
      }
      output = { type: input.output.type };
    }
    const rawCapabilities = input.capabilities ?? existing?.capabilities ?? ['compute'];
    if (!Array.isArray(rawCapabilities) || rawCapabilities.some((cap) => typeof cap !== 'string' || !(SCRIPT_TOOL_CAPABILITIES as readonly string[]).includes(cap))) {
      throw new WorkspaceError('invalid_input', `capabilities must be a subset of: ${SCRIPT_TOOL_CAPABILITIES.join(', ')}`);
    }
    const capabilities = [...new Set(rawCapabilities as ScriptToolCapability[])];
    const policyInput = input.executionPolicy ?? existing?.executionPolicy;
    let timeoutMs = existing?.executionPolicy.timeoutMs ?? 30_000;
    if (isPlainObject(policyInput) && policyInput.timeoutMs !== undefined) {
      if (typeof policyInput.timeoutMs !== 'number' || !Number.isFinite(policyInput.timeoutMs) || policyInput.timeoutMs < 1_000 || policyInput.timeoutMs > 300_000) {
        throw new WorkspaceError('invalid_input', 'executionPolicy.timeoutMs must be 1000-300000 ms.');
      }
      timeoutMs = Math.floor(policyInput.timeoutMs);
    }
    const testsValidation = validateTests(input.tests ?? existing?.tests);
    if (!testsValidation.ok) {
      throw new WorkspaceError('invalid_input', `Invalid tests: ${testsValidation.errors.join('; ')}`);
    }
    const tests = testsValidation.tests;
    for (const test of tests) {
      const inputErrors = validateToolInput(schema, test.input);
      if (inputErrors.length > 0) {
        throw new WorkspaceError('invalid_input', `Test "${test.name}" input violates the schema: ${inputErrors.join('; ')}`);
      }
    }
    const records = this.readAll();
    if (records.some((tool) => tool.name === name && tool.id !== existing?.id)) {
      throw new WorkspaceError('already_exists', `A script tool named "${name}" already exists.`);
    }
    const id = existing?.id ?? (typeof input.id === 'string' && input.id.trim() ? input.id.trim() : `wtool_${createHash('sha256').update(`${this.runtime.workspaceId}:${name}:${Date.now()}`).digest('hex').slice(0, 12)}`);
    if (!TOOL_ID_PATTERN.test(id)) throw new WorkspaceError('invalid_input', 'Tool id is invalid.');
    const nextVersion = existing ? existing.version + 1 : 1;
    if (input.version !== undefined) {
      if (typeof input.version !== 'number' || !Number.isInteger(input.version) || input.version < nextVersion) {
        throw new WorkspaceError('invalid_input', `version must be an integer of at least ${nextVersion}.`);
      }
    }
    const version = typeof input.version === 'number' ? input.version : nextVersion;
    const now = Date.now();
    const versionEntry: ScriptToolVersion = {
      version,
      implementationPath: implementation.rel,
      sha256: sha256File(implementation.full),
      runtime,
      createdAt: now,
      createdBy: provenance.by,
      ...(provenance.conversationId ? { conversationId: provenance.conversationId } : {}),
      ...(provenance.toolCallId ? { toolCallId: provenance.toolCallId } : {}),
    };
    const record: WorkspaceScriptToolRecord = {
      id,
      name,
      description,
      runtime,
      implementationPath: implementation.rel,
      inputSchema: schema,
      output,
      capabilities,
      executionPolicy: { timeoutMs },
      version,
      versions: [...(existing?.versions ?? []), versionEntry],
      tests,
      enabled: existing?.enabled ?? true,
      provenance: {
        createdAt: existing?.provenance.createdAt ?? now,
        updatedAt: now,
        createdBy: existing?.provenance.createdBy ?? provenance.by,
        ...(existing?.provenance.conversationId ?? provenance.conversationId
          ? { conversationId: existing?.provenance.conversationId ?? provenance.conversationId }
          : {}),
        ...(provenance.toolCallId ? { toolCallId: provenance.toolCallId } : {}),
      },
    };
    const next = [...records.filter((tool) => tool.id !== id), record].sort((a, b) => a.name.localeCompare(b.name));
    this.writeAll(next);
    this.emit('tool.created', { toolId: id, name, version, runtime, capabilities, tests: tests.length });
    return record;
  }

  setEnabled(idOrName: string, enabled: boolean): WorkspaceScriptToolRecord {
    const records = this.readAll();
    const existing = records.find((tool) => tool.id === idOrName || tool.name === idOrName);
    if (!existing) throw new WorkspaceError('not_found', `Script tool "${idOrName}" was not found.`);
    const updated: WorkspaceScriptToolRecord = {
      ...existing,
      enabled: enabled === true,
      provenance: { ...existing.provenance, updatedAt: Date.now() },
    };
    this.writeAll(records.map((tool) => (tool.id === existing.id ? updated : tool)));
    if (!enabled) this.emit('tool.disabled', { toolId: existing.id, name: existing.name });
    return updated;
  }

  /**
   * Switch back to a previously registered version after verifying the file
   * still matches that version's recorded content hash. Promotions are explicit;
   * rollback never rewrites files and never bypasses the hash check.
   */
  rollback(idOrName: string, version: number): WorkspaceScriptToolRecord {
    const records = this.readAll();
    const existing = records.find((tool) => tool.id === idOrName || tool.name === idOrName);
    if (!existing) throw new WorkspaceError('not_found', `Script tool "${idOrName}" was not found.`);
    if (!Number.isInteger(version) || version < 1) {
      throw new WorkspaceError('invalid_input', 'version must be a positive integer.');
    }
    const target = existing.versions.find((entry) => entry.version === version);
    if (!target) throw new WorkspaceError('not_found', `Version ${version} of "${existing.name}" was not found.`);
    const implementation = this.resolveImplementation(target.implementationPath);
    if (target.sha256 !== sha256File(implementation.full)) {
      throw new WorkspaceError(
        'policy_blocked',
        `Implementation for "${existing.name}" version ${version} changed after registration; cannot roll back to an unverified file.`,
      );
    }
    if (existing.version === version) return existing;
    const updated: WorkspaceScriptToolRecord = {
      ...existing,
      version,
      runtime: target.runtime,
      implementationPath: target.implementationPath,
      provenance: { ...existing.provenance, updatedAt: Date.now() },
    };
    this.writeAll(records.map((tool) => (tool.id === existing.id ? updated : tool)));
    this.emit('tool.created', { toolId: existing.id, name: existing.name, version, rolledBackFrom: existing.version });
    return updated;
  }

  remove(idOrName: string): boolean {
    const records = this.readAll();
    const existing = records.find((tool) => tool.id === idOrName || tool.name === idOrName);
    if (!existing) return false;
    this.writeAll(records.filter((tool) => tool.id !== existing.id));
    return true;
  }

  private assertRunnable(tool: WorkspaceScriptToolRecord): { rel: string; full: string } {
    if (!tool.enabled) throw new WorkspaceError('policy_blocked', `Script tool "${tool.name}" is disabled.`);
    const implementation = this.resolveImplementation(tool.implementationPath);
    const active = tool.versions.find((version) => version.version === tool.version);
    if (!active) throw new WorkspaceError('invalid_input', `Script tool "${tool.name}" has no active version record.`);
    if (active.sha256 !== sha256File(implementation.full)) {
      throw new WorkspaceError(
        'policy_blocked',
        `Implementation for "${tool.name}" changed after version ${tool.version} was registered. Register a new version instead of silently editing it.`,
      );
    }
    return implementation;
  }

  private async invoke(tool: WorkspaceScriptToolRecord, input: Record<string, unknown>): Promise<ScriptToolRunResult> {
    const implementation = this.assertRunnable(tool);
    const declaresNetwork = tool.capabilities.includes('network');
    if (declaresNetwork && this.policy.networkMode !== 'open') {
      this.emit('permission.denied', { action: 'tool.run', toolId: tool.id, reason: 'network_policy' });
      throw new WorkspaceError('permission_denied', `Script tool "${tool.name}" declares network access, but workspace networking is restricted.`);
    }
    const executable = tool.runtime === 'python' ? 'python3' : 'node';
    const result = await this.runtime.execute({
      executable,
      args: [implementation.rel],
      stdin: JSON.stringify(input ?? {}),
      timeoutMs: tool.executionPolicy.timeoutMs,
      networkAllowed: declaresNetwork && this.policy.networkMode === 'open',
      executionId: `tool:${tool.id}:${Date.now()}`,
      toolCallId: tool.provenance.toolCallId,
    });
    let output: unknown = result.stdout;
    let parseError: string | null = null;
    if (tool.output.type === 'json') {
      try {
        output = result.stdout.trim() ? JSON.parse(result.stdout) : null;
      } catch (error) {
        parseError = `Tool output was not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
        output = null;
      }
    }
    return {
      toolId: tool.id,
      name: tool.name,
      version: tool.version,
      status: result.status,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      output,
      parseError,
      durationMs: result.durationMs,
      isolation: result.isolation,
      ...(result.errorKind ? { errorKind: result.errorKind } : {}),
    };
  }

  async run(idOrName: string, input: unknown): Promise<ScriptToolRunResult> {
    const tool = this.get(idOrName);
    if (!tool) throw new WorkspaceError('not_found', `Script tool "${idOrName}" was not found.`);
    const errors = validateToolInput(tool.inputSchema, input);
    if (errors.length > 0) {
      throw new WorkspaceError('invalid_input', `Input rejected: ${errors.join('; ')}`);
    }
    const result = await this.invoke(tool, isPlainObject(input) ? input : {});
    this.emit('tool.invoked', {
      toolId: tool.id,
      name: tool.name,
      version: tool.version,
      status: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
    });
    return result;
  }

  async test(idOrName: string): Promise<ScriptToolTestReport> {
    const tool = this.get(idOrName);
    if (!tool) throw new WorkspaceError('not_found', `Script tool "${idOrName}" was not found.`);
    if (tool.tests.length === 0) {
      throw new WorkspaceError('invalid_input', `Script tool "${tool.name}" has no test cases. Register tests before running the test suite.`);
    }
    const results: ScriptToolTestResult[] = [];
    for (const testCase of tool.tests) {
      const run = await this.invoke(tool, testCase.input);
      const expect = testCase.expect ?? {};
      const details: string[] = [];
      const expectedExit = expect.exitCode ?? 0;
      if (run.exitCode !== expectedExit) details.push(`exit code ${run.exitCode}, expected ${expectedExit}`);
      if (run.status !== 'success' && run.exitCode === expectedExit) {
        details.push(run.errorKind ? `status ${run.status} (${run.errorKind})` : `status ${run.status}`);
      }
      if (expect.stdoutContains !== undefined && !run.stdout.includes(expect.stdoutContains)) {
        details.push(`stdout does not contain ${JSON.stringify(expect.stdoutContains)}`);
      }
      let parsed: unknown;
      let parsedOk = true;
      try { parsed = run.stdout.trim() ? JSON.parse(run.stdout) : null; } catch { parsedOk = false; }
      if (expect.jsonEquals !== undefined) {
        if (!parsedOk) details.push('stdout is not valid JSON');
        else if (JSON.stringify(parsed) !== JSON.stringify(expect.jsonEquals)) details.push(`JSON output does not equal expected value`);
      }
      if (expect.jsonContains !== undefined) {
        if (!parsedOk) details.push('stdout is not valid JSON');
        else if (!acceptsJsonSubset(parsed, expect.jsonContains)) details.push('JSON output does not contain expected subset');
      }
      results.push({
        name: testCase.name,
        passed: details.length === 0,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        detail: details.length === 0 ? 'passed' : details.join('; '),
      });
    }
    const report: ScriptToolTestReport = {
      toolId: tool.id,
      version: tool.version,
      passed: results.every((result) => result.passed),
      results,
    };
    this.emit('tool.tested', { toolId: tool.id, version: tool.version, passed: report.passed, cases: results.length });
    return report;
  }
}
