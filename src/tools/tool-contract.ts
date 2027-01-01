/**
 * Canonical tool capability contracts.
 *
 * Today a tool is described three times: `ToolSpec`/`ToolDefinition` for the
 * model-facing registry (`src/tools/registry.ts`), `ToolDescriptor` for the
 * execution kernel (`src/execution/types.ts`), and `CapabilityContract` for
 * APX providers (`src/apx/types.ts`). This module does not add a fourth
 * registry — it *projects* one immutable contract out of the existing
 * `ToolSpec`, using the kernel's own effect vocabulary, so a capability has a
 * single stable identity plus a content hash that drift can be detected
 * against.
 *
 * Authority does not move here. `authorizeAction` (kernel) and the registry
 * gates remain the enforcement points; a contract is a description of what the
 * runtime already knows, derived from it rather than restated beside it.
 */

import type { EffectKind, RiskClass } from '../execution/types';
import { hashContent } from '../execution/graph';
import type { ToolCapability, ToolGate, ToolSpec } from './registry';
import { getToolSpec, getToolHost } from './registry';
import { inferToolConcurrency, type ExecutionConcurrency } from './concurrency';
export type { ExecutionConcurrency, ResourceLockSpec } from './concurrency';
export { contend, concurrencyToResourceKey, inferToolConcurrency, resolveToolLocks } from './concurrency';
import type { ToolDefinition } from '../types/tools';

/** Bump when the projection's *shape* changes, not when a tool changes. */
export const TOOL_CONTRACT_VERSION = 'tool-contract/1';

/**
 * Failure categories a caller must expect from this capability. These reuse the
 * validator's categories (`src/agent/validate.ts`) plus the runtime categories
 * the agent loop and kernel already emit.
 */
export type ToolErrorCategory =
  | 'PROTOCOL_ERROR'
  | 'FORMAT_ERROR'
  | 'SCHEMA_ERROR'
  | 'MISSING_ARGUMENT'
  | 'SEMANTIC_ARGUMENT_ERROR'
  | 'WRONG_TOOL'
  | 'PRECONDITION_MISSING'
  | 'CAPABILITY_MISSING'
  | 'PERMISSION_DENIED'
  | 'AUTHENTICATION_ERROR'
  | 'DEPENDENCY_ERROR'
  | 'NETWORK_TRANSIENT'
  | 'RATE_LIMIT'
  | 'EXECUTION_FAILURE'
  | 'TOOL_IMPLEMENTATION_DEFECT'
  | 'OUTPUT_SCHEMA_DRIFT'
  | 'TIMEOUT'
  | 'UNKNOWN_EXTERNAL_OUTCOME'
  | 'MODEL_LIMITATION'
  | 'VERIFICATION_FAILURE'
  | 'RESOURCE_LIMIT'
  | 'SECURITY_OR_INJECTION_SUSPECTED';

export interface ToolOutputContract {
  /**
   * `declared` means the tool publishes a machine-checkable output schema.
   * Nothing in the registry does yet, so a successful call is not proof that
   * its payload has the expected shape. Saying `unvalidated` out loud is the
   * point: dependent workflow steps must not assume an output contract that
   * was never written.
   */
  status: 'declared' | 'unvalidated';
  schema: Record<string, unknown> | null;
}

export interface ToolEffectContract {
  kind: EffectKind;
  /** A stable key is derived by the runtime when the tool is retried. */
  idempotencyKeyRequired: boolean;
  /** True only when the tool offers a status probe the kernel could use. */
  statusProbeAvailable: boolean;
  compensationAvailable: boolean;
  safeToRetry: boolean;
  retryable: boolean;
  idempotent: boolean;
  maxAttempts: number;
}

export interface ToolSecurityContract {
  gate: ToolGate;
  capability: ToolCapability;
  requiresApproval: boolean;
  approvalReason: string | null;
  riskLevel: RiskClass;
  /** Argument names whose values determine an identity or an effect target. */
  sensitiveArguments: readonly string[];
}

export interface ToolExecutionContract {
  surfaces: readonly ('browser' | 'server')[];
  timeoutMs: number;
  parallelSafe: boolean;
  concurrency?: ExecutionConcurrency;
  maxOutputChars: number;
}

export interface ToolContract {
  /** `tool:<name>` — the stable identity across surfaces and versions. */
  id: string;
  name: string;
  version: string;
  contractHash: string;
  description: string;
  inputSchema: Record<string, unknown>;
  output: ToolOutputContract;
  effects: ToolEffectContract;
  security: ToolSecurityContract;
  execution: ToolExecutionContract;
  errors: readonly ToolErrorCategory[];
  verification: { required: boolean; verifierIds: readonly string[] };
}

/**
 * Arguments that name a concrete target. For a write effect, a *lossy* repair
 * of one of these (numeric-string to number, fuzzy identity substitution) would
 * change which object the action hits, so it is refused rather than repaired.
 */
const SENSITIVE_ARGUMENT_NAMES: readonly string[] = [
  'id',
  'account',
  'accountId',
  'recipient',
  'to',
  'amount',
  'currency',
  'url',
  'uri',
  'path',
  'command',
  'cmd',
  'target',
  'repo',
  'owner',
  'branch',
  'token',
  'secret',
];

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;

function effectKindFor(definition: ToolDefinition): EffectKind {
  const retry = definition.retryPolicy;
  const idempotent = retry?.idempotent === true;
  switch (definition.sideEffect) {
    case 'external':
    case 'filesystem':
      // A filesystem write through the sandbox is not idempotent in general:
      // run twice, and the second run observes the first one's effect.
      return idempotent ? 'idempotent_write' : 'non_idempotent_write';
    case 'process':
      return 'non_idempotent_write';
    case 'none':
    default:
      return 'read_only';
  }
}

function riskFor(kind: EffectKind, requiresApproval: boolean): RiskClass {
  if (kind === 'read_only') return 'low';
  if (kind === 'non_idempotent_write') return requiresApproval ? 'critical' : 'high';
  return requiresApproval ? 'high' : 'moderate';
}

function sensitiveArgumentsFor(schema: Record<string, unknown>): string[] {
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object') return [];
  const present = new Set(Object.keys(properties as Record<string, unknown>).map((key) => key.toLowerCase()));
  return SENSITIVE_ARGUMENT_NAMES.filter((name) => present.has(name.toLowerCase()));
}

/**
 * The projection is immutable in practice — registry specs are frozen module
 * constants or validated plugin manifests, and nothing mutates them after
 * registration — but it used to be recomputed, hash included, on every call.
 * `toolContractFor` runs once per tool on every turn (candidate table) and once
 * per contract lookup on every tool call, so the sha256 over each full schema
 * was the single largest cost in tool dispatch. Keyed by the spec object, so a
 * re-registered tool gets its own entry.
 */
const contractCache = new WeakMap<ToolSpec, ToolContract>();

/** The canonical projection. Pure: same spec in, same contract out. */
export function toolContractFor(spec: ToolSpec): ToolContract {
  const cached = contractCache.get(spec);
  if (cached) return cached;
  const definition = spec.definition;
  const kind = effectKindFor(definition);
  const retry = definition.retryPolicy;
  const requiresApproval = definition.requiresApproval === true;
  const surface = spec.surface ?? 'browser';
  const verifierIds = kind === 'read_only' ? [] : ['execution.result_ok'];

  const contract: Omit<ToolContract, 'contractHash'> = {
    id: `tool:${definition.name}`,
    name: definition.name,
    version: TOOL_CONTRACT_VERSION,
    description: definition.description,
    inputSchema: definition.parameters ?? {},
    output: { status: 'unvalidated', schema: null },
    effects: {
      kind,
      idempotencyKeyRequired: kind === 'idempotent_write' || kind === 'non_idempotent_write',
      // No tool in the registry exposes a status probe to the runtime today.
      statusProbeAvailable: false,
      compensationAvailable: false,
      safeToRetry: retry?.retryable === true && retry?.idempotent === true,
      retryable: retry?.retryable === true,
      idempotent: retry?.idempotent === true,
      maxAttempts: retry?.maxAttempts ?? 1,
    },
    security: {
      gate: spec.gate,
      capability: spec.capability,
      requiresApproval,
      approvalReason: spec.approvalReason ?? null,
      riskLevel: riskFor(kind, requiresApproval),
      sensitiveArguments: sensitiveArgumentsFor(definition.parameters ?? {}),
    },
    execution: {
      surfaces: surface === 'server' ? ['server'] : ['browser', 'server'],
      timeoutMs: definition.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      parallelSafe: definition.parallelSafe === true,
      maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
      concurrency: inferToolConcurrency(definition.name, {
        parallelSafe: definition.parallelSafe,
        sideEffect: definition.sideEffect,
      }),
    },
    errors: errorsFor(kind),
    verification: { required: kind !== 'read_only', verifierIds },
  };

  const projected: ToolContract = { ...contract, contractHash: contractHashFor(contract) };
  contractCache.set(spec, projected);
  return projected;
}

/**
 * Hash covers the projection including the description: a silently reworded
 * tool is drift, and drift must be visible to a parity check or a snapshot.
 */
export function contractHashFor(contract: Omit<ToolContract, 'contractHash'>): string {
  return hashContent({
    id: contract.id,
    version: contract.version,
    description: contract.description,
    inputSchema: contract.inputSchema,
    output: contract.output.status,
    effects: contract.effects,
    security: contract.security,
    execution: contract.execution,
    errors: contract.errors,
    verification: contract.verification,
  });
}

function errorsFor(kind: EffectKind): ToolErrorCategory[] {
  const base: ToolErrorCategory[] = [
    'PROTOCOL_ERROR',
    'SCHEMA_ERROR',
    'MISSING_ARGUMENT',
    'SEMANTIC_ARGUMENT_ERROR',
    'PERMISSION_DENIED',
    'TIMEOUT',
    'TOOL_IMPLEMENTATION_DEFECT',
  ];
  if (kind === 'read_only') return [...base, 'NETWORK_TRANSIENT', 'RATE_LIMIT'];
  // A write can fail after its effect landed, which is the case the caller must
  // not treat as "nothing happened".
  return [...base, 'UNKNOWN_EXTERNAL_OUTCOME', 'VERIFICATION_FAILURE', 'OUTPUT_SCHEMA_DRIFT'];
}

/** Every currently mounted tool, projected. Derived — never a parallel list. */
export function listToolContracts(): ToolContract[] {
  return getToolHost()
    .root
    .get<{ all(): readonly ToolSpec[] }>('tools')
    .all()
    .map(toolContractFor);
}

export function getToolContract(name: string): ToolContract | null {
  const spec = getToolSpec(name);
  return spec ? toolContractFor(spec) : null;
}

export interface ToolContractValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Contract integrity. Errors make a capability non-dispatchable; warnings are
 * honest gaps (an unvalidated output contract) that a caller must not mistake
 * for a guarantee.
 */
export function validateToolContract(contract: ToolContract): ToolContractValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!contract.name.trim()) errors.push('tool contract has no name');
  if (!contract.id.startsWith('tool:')) errors.push(`tool contract ${contract.id} has a non-tool id`);
  if (!contract.description.trim()) errors.push(`tool ${contract.name} has no description`);
  if (!contract.inputSchema || typeof contract.inputSchema !== 'object') {
    errors.push(`tool ${contract.name} has no input schema`);
  } else if (contract.inputSchema.type !== 'object') {
    // Providers reject a function whose parameters are not an object schema.
    errors.push(`tool ${contract.name} input schema is not an object schema`);
  }
  if (contractHashFor(contract) !== contract.contractHash) {
    errors.push(`tool ${contract.name} content does not match its contract hash`);
  }
  if (contract.security.requiresApproval && !contract.security.approvalReason) {
    errors.push(`tool ${contract.name} requires approval without a reason`);
  }
  if (contract.effects.kind === 'non_idempotent_write' && contract.effects.idempotent) {
    errors.push(`tool ${contract.name} is non-idempotent but declares idempotency`);
  }
  if (contract.effects.retryable && !contract.effects.safeToRetry && contract.effects.kind !== 'read_only') {
    warnings.push(`tool ${contract.name} may retry a write without a safe-retry guarantee`);
  }
  if (contract.output.status === 'unvalidated' && contract.effects.kind !== 'read_only') {
    warnings.push(`tool ${contract.name} has a side effect but no output contract`);
  }
  if (contract.verification.required && contract.verification.verifierIds.length === 0) {
    errors.push(`tool ${contract.name} requires verification without a verifier`);
  }
  return { ok: errors.length === 0, errors, warnings };
}
