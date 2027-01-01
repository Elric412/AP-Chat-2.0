/**
 * Capability contracts: the typed boundary between the host and a provider.
 *
 * Contracts are serializable JSON Schema so they survive persistence, journal
 * replay and cross-runtime boundaries. Validation here is deliberately small
 * and deterministic — enough for the schema subset APX publishes, with unknown
 * constructs rejected instead of silently ignored.
 *
 * The kernel's `EffectSemantics` is derived from the declared side-effect class.
 * Side-effect classification is a *declaration*; `authorizeAction` still runs at
 * dispatch and remains the execution authority.
 */

import { hashContent } from '../execution/graph';
import type { EffectSemantics, EffectKind, RiskClass, ToolDescriptor } from '../execution/types';
import { PERMISSION_IDS, SIDE_EFFECT_ORDER } from './types';
import type {
  CapabilityContract,
  JsonSchema,
  PermissionId,
  ProfileId,
  ScopeKind,
  SideEffectClass,
} from './types';
import { sideEffectRank } from './scopes';

export const SUPPORTED_JSON_SCHEMA_TYPES = [
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
] as const;

const PROFILE_IDS: readonly ProfileId[] = ['chat', 'research', 'agent', 'swarm', 'developer'];
const SCOPE_KINDS: readonly ScopeKind[] = ['application', 'workspace', 'conversation', 'agent', 'run', 'invocation'];
const PERMISSION_SET = new Set<string>(PERMISSION_IDS);
const PROFILE_SET = new Set<string>(PROFILE_IDS);
const SCOPE_KIND_SET = new Set<string>(SCOPE_KINDS);
const SIDE_EFFECT_SET = new Set<string>(SIDE_EFFECT_ORDER);
const SCHEMA_TYPE_SET = new Set<string>(SUPPORTED_JSON_SCHEMA_TYPES);

export interface SchemaValidationResult {
  ok: boolean;
  errors: string[];
}

/**
 * Deterministic JSON Schema subset validator.
 *
 * Supported: type (including unions), properties, required,
 * additionalProperties (false only), enum, const, items, minItems, maxItems,
 * minLength, maxLength, minimum, maximum, pattern (RE2-safe subset is the
 * caller's responsibility), anyOf/oneOf, nullable types.
 */
export function validateJsonSchema(schema: JsonSchema, value: unknown, path = '$'): SchemaValidationResult {
  const errors: string[] = [];
  validate(schema, value, path, errors, 0);
  return { ok: errors.length === 0, errors };
}

function validate(schema: JsonSchema, value: unknown, path: string, errors: string[], depth: number): void {
  if (depth > 20) {
    errors.push(`${path}: schema nesting limit exceeded`);
    return;
  }
  if (!schema || typeof schema !== 'object') {
    errors.push(`${path}: schema is not an object`);
    return;
  }
  const type = schema.type;
  if (Array.isArray(type)) {
    const matches = type.some((candidate) => matchesType(String(candidate), value));
    if (!matches) errors.push(`${path}: expected one of ${type.join('|')}`);
    return;
  }
  if (typeof type === 'string' && !matchesType(type, value)) {
    errors.push(`${path}: expected ${type}`);
    return;
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => sameJson(candidate, value))) {
      errors.push(`${path}: value is not one of the declared enum values`);
    }
  }
  if (schema.const !== undefined && !sameJson(schema.const, value)) {
    errors.push(`${path}: value does not equal the declared const`);
  }
  if (Array.isArray(schema.anyOf)) {
    const anyOk = schema.anyOf.some((child) => validateJsonSchema(child as JsonSchema, value, path).ok);
    if (!anyOk) errors.push(`${path}: value matches no anyOf branch`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((child) => validateJsonSchema(child as JsonSchema, value, path).ok).length;
    if (matches !== 1) errors.push(`${path}: value matches ${matches} oneOf branches, expected exactly 1`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: shorter than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: longer than maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match pattern`);
      } catch {
        errors.push(`${path}: schema pattern is not a valid regular expression`);
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: below minimum`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: above maximum`);
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${path}: fewer than minItems`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path}: more than maxItems`);
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, index) => validate(schema.items as JsonSchema, item, `${path}[${index}]`, errors, depth + 1));
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === 'string') : [];
    for (const key of required) {
      if (!(key in value)) errors.push(`${path}: missing required property ${key}`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (key in properties) {
        validate(properties[key] as JsonSchema, child, `${path}.${key}`, errors, depth + 1);
        continue;
      }
      if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected property ${key}`);
      } else if (isPlainObject(schema.additionalProperties)) {
        validate(schema.additionalProperties as JsonSchema, child, `${path}.${key}`, errors, depth + 1);
      }
    }
  }
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  return hashContent(a) === hashContent(b);
}

export interface ContractValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function validateCapabilityContract(contract: CapabilityContract): ContractValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!contract.id.trim()) errors.push('capability contract id is required');
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(contract.id)) errors.push(`capability id ${contract.id} is not a stable identifier`);
  if (!parseSemver(contract.version)) errors.push(`capability version ${contract.version} is not semver`);
  if (!contract.description.trim()) errors.push(`capability ${contract.id} has no description`);
  if (!SIDE_EFFECT_SET.has(contract.sideEffect)) {
    errors.push(`capability ${contract.id} has an unknown side effect ${contract.sideEffect}`);
  }
  if (!Number.isFinite(contract.timeoutMs) || contract.timeoutMs <= 0) {
    errors.push(`capability ${contract.id} needs a positive timeout`);
  }
  if (!Number.isInteger(contract.maxConcurrency) || contract.maxConcurrency < 1) {
    errors.push(`capability ${contract.id} needs maxConcurrency >= 1`);
  }
  let hasInvoke = false;
  for (const permission of contract.requiredPermissions) {
    if (permission === 'capability.invoke') hasInvoke = true;
    if (!PERMISSION_SET.has(permission)) errors.push(`capability ${contract.id} requires unknown permission ${permission}`);
  }
  if (!hasInvoke) {
    // The invocation permission is structural, not optional.
    warnings.push(`capability ${contract.id} did not list capability.invoke; the host adds it`);
  }
  for (const profile of contract.profiles ?? []) {
    if (!PROFILE_SET.has(profile)) errors.push(`capability ${contract.id} names unknown profile ${profile}`);
  }
  for (const scope of contract.scopeKinds ?? []) {
    if (!SCOPE_KIND_SET.has(scope)) errors.push(`capability ${contract.id} names unknown scope ${scope}`);
  }
  if (!schemaLooksValid(contract.input)) errors.push(`capability ${contract.id} input is not a JSON schema object`);
  if (!schemaLooksValid(contract.output)) errors.push(`capability ${contract.id} output is not a JSON schema object`);
  if (isPlainObject(contract.output) && contract.output.type !== undefined && contract.output.type !== 'object') {
    errors.push(`capability ${contract.id} output schema must describe an object`);
  }
  if (contract.sideEffect === 'destructive' && contract.idempotent) {
    warnings.push(`capability ${contract.id} claims destructive + idempotent; approval is still required`);
  }
  if (contract.sideEffect === 'non_idempotent_write' && contract.idempotent) {
    errors.push(`capability ${contract.id} cannot be non-idempotent and declare idempotency`);
  }
  return { ok: errors.length === 0, errors, warnings };
}

function schemaLooksValid(schema: JsonSchema): boolean {
  if (!isPlainObject(schema)) return false;
  const type = schema.type;
  if (type === undefined) return Boolean(schema.anyOf || schema.oneOf || schema.enum);
  if (typeof type === 'string') return SCHEMA_TYPE_SET.has(type);
  if (Array.isArray(type)) return type.every((entry) => SCHEMA_TYPE_SET.has(String(entry)));
  return false;
}

interface CachedContractDigest {
  id: string;
  version: string;
  contractVersion: string | undefined;
  sideEffect: SideEffectClass;
  timeoutMs: number;
  maxConcurrency: number;
  idempotent: boolean;
  input: JsonSchema;
  output: JsonSchema;
  requiredPermissionsLen: number;
  hash: string;
  schemaFingerprint?: string;
}

const contractDigestCache = new WeakMap<CapabilityContract, CachedContractDigest>();

function getContractEntry(contract: CapabilityContract): CachedContractDigest {
  const cached = contractDigestCache.get(contract);
  if (
    cached &&
    cached.id === contract.id &&
    cached.version === contract.version &&
    cached.contractVersion === contract.contractVersion &&
    cached.sideEffect === contract.sideEffect &&
    cached.timeoutMs === contract.timeoutMs &&
    cached.maxConcurrency === contract.maxConcurrency &&
    cached.idempotent === contract.idempotent &&
    cached.input === contract.input &&
    cached.output === contract.output &&
    cached.requiredPermissionsLen === contract.requiredPermissions.length
  ) {
    return cached;
  }
  const hash = hashContent({
    id: contract.id,
    version: contract.version,
    input: contract.input,
    output: contract.output,
    sideEffect: contract.sideEffect,
    requiredPermissions: [...contract.requiredPermissions].sort(),
    scopeKinds: contract.scopeKinds ?? null,
    profiles: contract.profiles ?? null,
    timeoutMs: contract.timeoutMs,
    maxConcurrency: contract.maxConcurrency,
    idempotent: contract.idempotent,
    reconcilable: contract.reconcilable ?? false,
    requiresApproval: contract.requiresApproval ?? false,
    contractVersion: contract.contractVersion ?? contract.version,
  });
  const entry: CachedContractDigest = {
    id: contract.id,
    version: contract.version,
    contractVersion: contract.contractVersion,
    sideEffect: contract.sideEffect,
    timeoutMs: contract.timeoutMs,
    maxConcurrency: contract.maxConcurrency,
    idempotent: contract.idempotent,
    input: contract.input,
    output: contract.output,
    requiredPermissionsLen: contract.requiredPermissions.length,
    hash,
  };
  contractDigestCache.set(contract, entry);
  return entry;
}

export function contractHash(contract: CapabilityContract): string {
  return getContractEntry(contract).hash;
}

export function contractSchemaFingerprint(contract: CapabilityContract): string {
  const entry = getContractEntry(contract);
  if (entry.schemaFingerprint) return entry.schemaFingerprint;
  const fingerprint = hashContent({
    version: contract.version,
    input: contract.input,
    output: contract.output,
    contractHash: entry.hash,
  });
  entry.schemaFingerprint = fingerprint;
  return fingerprint;
}

/** Major-version compatibility: a consumer pins a major, not a patch. */
export function contractCompatible(contract: CapabilityContract, requestedVersion?: string): boolean {
  if (!requestedVersion) return true;
  const requested = parseSemver(requestedVersion);
  const actual = parseSemver(contract.contractVersion ?? contract.version);
  if (!requested || !actual) return false;
  return requested.major === actual.major;
}

// ─── Effect mapping ────────────────────────────────────────────────────

export function effectSemanticsFor(contract: CapabilityContract): EffectSemantics {
  switch (contract.sideEffect) {
    case 'pure':
    case 'read_only':
      return {
        kind: 'read_only',
        nativeIdempotencyKey: true,
        canQueryStatus: false,
        canPartiallySucceed: false,
        compensationAvailable: false,
        safeToRetry: 'always',
        timeoutMeaning: 'no_effect',
      };
    case 'idempotent_write':
      return {
        kind: 'idempotent_write',
        nativeIdempotencyKey: true,
        canQueryStatus: false,
        canPartiallySucceed: false,
        compensationAvailable: false,
        safeToRetry: 'with_same_key',
        timeoutMeaning: 'unknown',
      };
    case 'non_idempotent_write':
    case 'destructive': {
      const reconcilable = contract.reconcilable === true;
      return {
        kind: 'non_idempotent_write',
        nativeIdempotencyKey: false,
        canQueryStatus: reconcilable,
        canPartiallySucceed: false,
        compensationAvailable: false,
        safeToRetry: reconcilable ? 'after_reconcile' : 'never',
        timeoutMeaning: 'unknown',
      };
    }
  }
}

export function riskFor(contract: CapabilityContract): RiskClass {
  switch (contract.sideEffect) {
    case 'pure':
    case 'read_only':
      return 'low';
    case 'idempotent_write':
      return 'moderate';
    case 'non_idempotent_write':
      return contract.requiresApproval ? 'high' : 'moderate';
    case 'destructive':
      return 'critical';
  }
}

export function alwaysRequiresApproval(contract: CapabilityContract): boolean {
  // Non-idempotent writes cannot be safely repeated, so they always need an
  // exact-action approval; the graph validator enforces the node flag.
  return (
    contract.requiresApproval === true ||
    contract.sideEffect === 'destructive' ||
    contract.sideEffect === 'non_idempotent_write'
  );
}

export function toolDescriptorFor(
  contract: CapabilityContract,
  options: { pluginId: string; providerVersion: string; resources?: string[] },
): ToolDescriptor {
  const required = Array.isArray(contract.input.required)
    ? contract.input.required.filter((key): key is string => typeof key === 'string')
    : [];
  return {
    id: providerKernelToolId(options.pluginId, contract.id, options.providerVersion),
    version: options.providerVersion,
    description: contract.description,
    effect: effectSemanticsFor(contract),
    risk: riskFor(contract),
    resources: options.resources ?? ['.'],
    inputSchema: { requiredKeys: required },
    limits: {
      timeoutMs: contract.timeoutMs,
      maxArtifactBytes: 4 * 1024 * 1024,
      maxOutputChars: contract.maxOutputChars ?? 20_000,
    },
    alwaysRequiresApproval: alwaysRequiresApproval(contract),
  };
}

/**
 * Deterministic kernel tool id. The provider *version* is part of the id, which
 * is what makes an execution snapshot a real pin: a run that referenced
 * `…v1.0.0` cannot silently execute `…v1.1.0`.
 */
export function providerKernelToolId(pluginId: string, capabilityId: string, providerVersion: string): string {
  return `apx.${sanitize(pluginId)}.${sanitize(capabilityId)}.v${sanitize(providerVersion)}`;
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_');
}

export function providerFingerprint(contract: CapabilityContract): string {
  return hashContent({ id: contract.id, version: contract.version, contractHash: contractHash(contract) });
}

// ─── Semver ────────────────────────────────────────────────────────────

export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

const semverCache = new Map<string, Readonly<Semver> | null>();
const MAX_SEMVER_CACHE = 512;

export function parseSemver(input: string): Semver | null {
  const cached = semverCache.get(input);
  if (cached !== undefined) return cached;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(input.trim());
  const parsed = match
    ? Object.freeze({ major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) })
    : null;
  if (semverCache.size >= MAX_SEMVER_CACHE) {
    const oldest = semverCache.keys().next().value;
    if (oldest !== undefined) semverCache.delete(oldest);
  }
  semverCache.set(input, parsed);
  return parsed;
}

function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const trimmed = range.trim();
  if (trimmed === '' || trimmed === '*' || trimmed === 'latest') return true;
  const comparator = /^(>=|<=|>|<|=|\^|~)?\s*v?(.+)$/.exec(trimmed);
  if (!comparator) return false;
  const target = parseSemver(comparator[2]);
  if (!target) return false;
  const relation = comparator[1] ?? '=';
  switch (relation) {
    case '=':
      return compareSemver(parsed, target) === 0;
    case '>=':
      return compareSemver(parsed, target) >= 0;
    case '<=':
      return compareSemver(parsed, target) <= 0;
    case '>':
      return compareSemver(parsed, target) > 0;
    case '<':
      return compareSemver(parsed, target) < 0;
    case '^':
      return parsed.major === target.major && compareSemver(parsed, target) >= 0;
    case '~':
      return (
        parsed.major === target.major &&
        parsed.minor === target.minor &&
        compareSemver(parsed, target) >= 0
      );
    default:
      return false;
  }
}

export function isSideEffectClass(value: unknown): value is SideEffectClass {
  return typeof value === 'string' && (SIDE_EFFECT_ORDER as readonly string[]).includes(value);
}

export function effectKindRank(kind: EffectKind): number {
  return ['read_only', 'idempotent_write', 'deduplicated_write', 'compensatable', 'non_idempotent_write'].indexOf(kind);
}

export function contractCoversEffect(contract: CapabilityContract, effect: SideEffectClass): boolean {
  return sideEffectRank(contract.sideEffect) >= sideEffectRank(effect);
}
