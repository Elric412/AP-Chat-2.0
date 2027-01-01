/**
 * Unified Execution Envelope.
 *
 * Composes the existing ResolvedExecutionContract with context snapshot,
 * task-state, evidence, and parent/child execution references into one
 * immutable, versioned, secret-free runtime input.
 *
 * This is NOT a second contract system: it wraps the resolved contract and
 * adds the cross-cutting identity/context/evidence/relationship fields that
 * the contract alone does not carry.
 */

import type { HarnessContext } from '../harness/types';
import type { InteractionMode } from '../lib/interaction-modes';
import type { ExecutionMode } from '../context-intelligence/types';
import type { ResolvedExecutionContract } from './contract';
import {
  CONTRACT_SCHEMA_VERSION,
  resolveExecutionContract,
  attenuateContract,
  contractFingerprint,
  serializeContract,
  deserializeContract,
  deepFreeze,
  validateExecutionContract,
  type ExecutionSurface,
  type ApniAdaptationInput,
} from './contract';
import { hashString } from './contract';

export const ENVELOPE_SCHEMA_VERSION = 1;
export const ENVELOPE_VERSION = 'execution-envelope/1';

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

// ─── Identity ───────────────────────────────────────────────────────────

export interface EnvelopeIdentity {
  readonly logicalRunId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly parentRunId?: string;
  readonly rootRunId?: string;
  readonly tenantId?: string;
  readonly userId: string;
  readonly conversationId?: string;
  readonly missionId?: string;
  readonly objectiveId?: string;
  readonly jobId?: string;
  readonly agentId?: string;
  readonly correlationId?: string;
}

// ─── Context reference ──────────────────────────────────────────────────

export interface EnvelopeContextRef {
  readonly snapshotId?: string;
  readonly workingSetId?: string;
  readonly revision?: string;
  readonly compiledContextHash?: string;
}

// ─── Execution relationships ────────────────────────────────────────────

export interface EnvelopeRelationships {
  readonly rootRunId?: string;
  readonly parentRunId?: string;
  readonly childRunIds: readonly string[];
  readonly parentEnvelopeId?: string;
}

// ─── The envelope ───────────────────────────────────────────────────────

export interface ExecutionEnvelope {
  readonly schemaVersion: number;
  readonly envelopeVersion: string;
  readonly policyVersion: string;
  readonly fingerprint: string;
  readonly createdAt: number;

  readonly identity: EnvelopeIdentity;
  readonly mode: ExecutionMode;
  readonly contract: ResolvedExecutionContract;

  readonly context: EnvelopeContextRef;
  readonly evidenceRefs: readonly string[];
  readonly relationships: EnvelopeRelationships;
}

// ─── Input ──────────────────────────────────────────────────────────────

export interface ResolveExecutionEnvelopeInput {
  readonly identity: HarnessContext;
  readonly logicalRunId?: string;
  readonly turnId?: string;
  readonly parentRunId?: string;
  readonly rootRunId?: string;
  readonly missionId?: string;
  readonly objectiveId?: string;
  readonly jobId?: string;
  readonly mode: InteractionMode;
  readonly surface?: ExecutionSurface;
  readonly executionMode?: ExecutionMode;
  readonly target: import('../lib/mode-runtime').ExecutionTarget;
  readonly memoryBudgetChars?: number | null;
  readonly apni?: ApniAdaptationInput | null;
  readonly agentMode?: boolean;
  readonly webSearchEnabled?: boolean;
  readonly sandboxEnabled?: boolean;
  readonly memoryEnabled?: boolean;
  readonly memoryPreferences?: Partial<import('../memory/policy').MemoryPreferences>;
  readonly intelligence?: import('../lib/mode-runtime').TurnPolicyIntelligence;
  readonly offeredTools?: readonly import('../lib/mode-runtime').PolicyTool[];
  readonly ptcIsolation?: boolean;
  readonly compiledPersonalization?: import('../personalization/personalization').CompiledPersonalization;
  readonly personalizationInput?: import('../personalization/personalization').PersonalizationInput;
  readonly runKind?: import('../server/runtime/run-lifecycle').RunKind;
  readonly runBudget?: import('../server/runtime/run-lifecycle').RunBudgetPolicy;
  readonly hostCapabilities?: readonly string[];
  readonly modelCapabilities?: readonly string[];
  readonly maxParallelism?: number;
  readonly maxChildAgents?: number;
  readonly maxChildDepth?: number;
  readonly groupId?: string;
  readonly maxEffect?: import('../execution/types').EffectKind;
  readonly resources?: readonly string[];
  readonly requireApproval?: readonly string[];
  readonly createdAt?: number;
  readonly policyVersion?: string;
  readonly context?: EnvelopeContextRef;
  readonly evidenceRefs?: readonly string[];
  readonly contract?: ResolvedExecutionContract;
  readonly childRunIds?: readonly string[];
}

// ─── Helpers ────────────────────────────────────────────────────────────

function modeToExecutionMode(mode: InteractionMode, override?: ExecutionMode): ExecutionMode {
  if (override) return override;
  switch (mode) {
    case 'agent':
      return 'agent';
    case 'research':
      return 'research';
    case 'swarm':
      return 'swarm';
    default:
      return 'chat';
  }
}

function buildIdentity(input: ResolveExecutionEnvelopeInput): EnvelopeIdentity {
  const h = input.identity;
  const logicalRunId = input.logicalRunId ?? h.runId;
  const out: EnvelopeIdentity = {
    logicalRunId,
    runId: h.runId,
    ...(input.turnId ? { turnId: input.turnId } : h.runId ? {} : {}),
    ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
    ...(input.rootRunId ? { rootRunId: input.rootRunId } : {}),
    ...(h.tenantId ? { tenantId: h.tenantId } : {}),
    userId: h.userId,
    ...(h.conversationId ? { conversationId: h.conversationId } : {}),
    ...(input.missionId ? { missionId: input.missionId } : {}),
    ...(input.objectiveId ? { objectiveId: input.objectiveId } : {}),
    ...(input.jobId ? { jobId: input.jobId } : {}),
    ...(h.agentId ? { agentId: h.agentId } : {}),
    ...(h.correlationId ? { correlationId: h.correlationId } : {}),
  };
  // turnId default: use provided or undefined (not invented)
  if (input.turnId) (out as { turnId?: string }).turnId = input.turnId;
  return Object.freeze(out);
}

export function envelopeFingerprint(envelope: ExecutionEnvelope): string {
  const parts = [
    `schema=${envelope.schemaVersion}`,
    `policy=${envelope.policyVersion}`,
    `mode=${envelope.mode}`,
    `contract=${envelope.contract.fingerprint}`,
    `identity=${envelope.identity.logicalRunId}:${envelope.identity.runId}`,
    `parent=${envelope.identity.parentRunId ?? ''}`,
    `root=${envelope.identity.rootRunId ?? ''}`,
    `context=${envelope.context.snapshotId ?? ''}:${envelope.context.workingSetId ?? ''}:${envelope.context.revision ?? ''}:${envelope.context.compiledContextHash ?? ''}`,
    `evidence=${envelope.evidenceRefs.join(',')}`,
    `children=${envelope.relationships.childRunIds.join(',')}`,
    `ids=${envelope.identity.turnId ?? ''}:${envelope.identity.tenantId ?? ''}:${envelope.identity.conversationId ?? ''}:${envelope.identity.missionId ?? ''}:${envelope.identity.objectiveId ?? ''}:${envelope.identity.jobId ?? ''}:${envelope.identity.agentId ?? ''}:${envelope.identity.correlationId ?? ''}`,
  ];
  return hashString(parts.join('|'));
}

// ─── Validation ─────────────────────────────────────────────────────────

export function validateExecutionEnvelope(envelope: ExecutionEnvelope): void {
  if (envelope.schemaVersion !== ENVELOPE_SCHEMA_VERSION) {
    throw new EnvelopeError(`Unsupported envelope schema version: ${envelope.schemaVersion}`);
  }
  if (!envelope.identity || !envelope.identity.logicalRunId || !envelope.identity.runId || !envelope.identity.userId) {
    throw new EnvelopeError('Envelope identity is incomplete.');
  }
  if (!envelope.contract) {
    throw new EnvelopeError('Envelope contract is required.');
  }
  validateExecutionContract(envelope.contract);
  // parent cannot be self
  if (envelope.identity.parentRunId && envelope.identity.parentRunId === envelope.identity.runId) {
    throw new EnvelopeError('Envelope parentRunId cannot equal runId.');
  }
  // root consistency: a child execution always names its root
  if (envelope.identity.parentRunId && !envelope.identity.rootRunId) {
    throw new EnvelopeError('Envelope rootRunId required when parentRunId present.');
  }
  if (typeof envelope.fingerprint !== 'string' || envelope.fingerprint.length === 0) {
    throw new EnvelopeError('Envelope fingerprint is required.');
  }
  const recomputed = envelopeFingerprint({ ...envelope, fingerprint: 'x' } as ExecutionEnvelope);
  if (recomputed !== envelope.fingerprint) {
    throw new EnvelopeError('Envelope fingerprint mismatch.');
  }
  if (!Object.isFrozen(envelope)) {
    throw new EnvelopeError('Envelope must be frozen.');
  }
}

// ─── Resolver ───────────────────────────────────────────────────────────

export function resolveExecutionEnvelope(input: ResolveExecutionEnvelopeInput): ExecutionEnvelope {
  const contract = input.contract ?? resolveExecutionContract({
    identity: input.identity,
    mode: input.mode,
    surface: input.surface,
    target: input.target,
    agentMode: input.agentMode,
    webSearchEnabled: input.webSearchEnabled,
    sandboxEnabled: input.sandboxEnabled,
    memoryEnabled: input.memoryEnabled,
    memoryPreferences: input.memoryPreferences,
    intelligence: input.intelligence,
    offeredTools: input.offeredTools,
    ptcIsolation: input.ptcIsolation,
    compiledPersonalization: input.compiledPersonalization,
    personalizationInput: input.personalizationInput,
    runKind: input.runKind,
    runBudget: input.runBudget,
    hostCapabilities: input.hostCapabilities,
    modelCapabilities: input.modelCapabilities,
    maxParallelism: input.maxParallelism,
    maxChildAgents: input.maxChildAgents,
    maxChildDepth: input.maxChildDepth,
    parentRunId: input.parentRunId ?? null,
    groupId: input.groupId,
    maxEffect: input.maxEffect,
    resources: input.resources,
    requireApproval: input.requireApproval,
    memoryBudgetChars: input.memoryBudgetChars,
    apni: input.apni,
    createdAt: input.createdAt,
    policyVersion: input.policyVersion,
  });

  const identity = buildIdentity(input);
  const executionMode = modeToExecutionMode(input.mode, input.executionMode);
  const createdAt = input.createdAt ?? Date.now();
  const policyVersion = input.policyVersion ?? contract.policyVersion;

  const context: EnvelopeContextRef = Object.freeze({
    ...(input.context?.snapshotId ? { snapshotId: input.context.snapshotId } : {}),
    ...(input.context?.workingSetId ? { workingSetId: input.context.workingSetId } : {}),
    ...(input.context?.revision ? { revision: input.context.revision } : {}),
    ...(input.context?.compiledContextHash ? { compiledContextHash: input.context.compiledContextHash } : {}),
  });

  const parentRunId = input.parentRunId ?? identity.parentRunId;
  const rootRunId = input.rootRunId ?? identity.rootRunId ?? (parentRunId ? parentRunId : undefined);
  const relationships: EnvelopeRelationships = Object.freeze({
    ...(rootRunId ? { rootRunId } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    childRunIds: Object.freeze([...(input.childRunIds ?? [])]),
  });

  const envelope: ExecutionEnvelope = {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    envelopeVersion: ENVELOPE_VERSION,
    policyVersion,
    fingerprint: '',
    createdAt,
    identity,
    mode: executionMode,
    contract,
    context,
    evidenceRefs: Object.freeze([...(input.evidenceRefs ?? [])]),
    relationships,
  };

  const fp = envelopeFingerprint({ ...envelope, fingerprint: 'x' } as ExecutionEnvelope);
  const finalEnvelope = deepFreeze({
    ...envelope,
    fingerprint: fp,
  }) as ExecutionEnvelope;

  validateExecutionEnvelope(finalEnvelope);
  return finalEnvelope;
}

// ─── Attenuation (child ⊆ parent) ───────────────────────────────────────

export interface EnvelopeAttenuationRequest extends ResolveExecutionEnvelopeInput {
  readonly parent: ExecutionEnvelope;
}

export function attenuateEnvelope(
  parent: ExecutionEnvelope,
  childInput: ResolveExecutionEnvelopeInput,
): ExecutionEnvelope {
  // Narrow the contract via existing mechanism.
  const childContract = attenuateContract(parent.contract, {
    identity: childInput.identity,
    mode: childInput.mode,
    target: childInput.target,
    surface: childInput.surface,
    memoryBudgetChars: childInput.memoryBudgetChars,
    apni: childInput.apni,
    agentMode: childInput.agentMode,
    webSearchEnabled: childInput.webSearchEnabled,
    sandboxEnabled: childInput.sandboxEnabled,
    memoryEnabled: childInput.memoryEnabled,
    memoryPreferences: childInput.memoryPreferences,
    intelligence: childInput.intelligence,
    offeredTools: childInput.offeredTools,
    ptcIsolation: childInput.ptcIsolation,
    compiledPersonalization: childInput.compiledPersonalization,
    personalizationInput: childInput.personalizationInput,
    runKind: childInput.runKind,
    runBudget: childInput.runBudget,
    hostCapabilities: childInput.hostCapabilities,
    modelCapabilities: childInput.modelCapabilities,
    maxParallelism: childInput.maxParallelism,
    maxChildAgents: childInput.maxChildAgents,
    maxChildDepth: childInput.maxChildDepth,
    groupId: childInput.groupId,
    maxEffect: childInput.maxEffect,
    resources: childInput.resources,
    requireApproval: childInput.requireApproval,
    createdAt: childInput.createdAt,
    policyVersion: childInput.policyVersion,
  });

  return resolveExecutionEnvelope({
    ...childInput,
    contract: childContract,
    parentRunId: childInput.parentRunId ?? parent.identity.runId,
    rootRunId: childInput.rootRunId ?? parent.identity.rootRunId ?? parent.identity.runId,
    childRunIds: [],
    evidenceRefs: childInput.evidenceRefs ?? [],
  });
}

// ─── Serialization ──────────────────────────────────────────────────────

export interface SerializedEnvelope {
  readonly schemaVersion: number;
  readonly envelopeVersion: string;
  readonly policyVersion: string;
  readonly fingerprint: string;
  readonly createdAt: number;
  readonly identity: EnvelopeIdentity;
  readonly mode: ExecutionMode;
  readonly contract: ReturnType<typeof serializeContract>;
  readonly context: EnvelopeContextRef;
  readonly evidenceRefs: readonly string[];
  readonly relationships: EnvelopeRelationships;
}

export function serializeEnvelope(envelope: ExecutionEnvelope): SerializedEnvelope {
  return {
    schemaVersion: envelope.schemaVersion,
    envelopeVersion: envelope.envelopeVersion,
    policyVersion: envelope.policyVersion,
    fingerprint: envelope.fingerprint,
    createdAt: envelope.createdAt,
    identity: { ...envelope.identity },
    mode: envelope.mode,
    contract: serializeContract(envelope.contract),
    context: { ...envelope.context },
    evidenceRefs: [...envelope.evidenceRefs],
    relationships: {
      ...envelope.relationships,
      childRunIds: [...envelope.relationships.childRunIds],
    },
  };
}

export function deserializeEnvelope(raw: unknown): ExecutionEnvelope {
  if (!raw || typeof raw !== 'object') throw new EnvelopeError('Invalid envelope payload.');
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== ENVELOPE_SCHEMA_VERSION) {
    throw new EnvelopeError(`Incompatible envelope schema version: ${String(obj.schemaVersion)}`);
  }
  const rawContract = obj.contract as Record<string, unknown> | undefined;
  const contractMigrated = rawContract?.schemaVersion !== CONTRACT_SCHEMA_VERSION;
  const contract = deserializeContract(obj.contract);
  const env = resolveExecutionEnvelope({
    identity: contract.identity,
    mode: contract.mode as InteractionMode,
    executionMode: obj.mode as ExecutionMode,
    target: contract.target,
    createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : undefined,
    policyVersion: typeof obj.policyVersion === 'string' ? obj.policyVersion : undefined,
    context: (obj.context as EnvelopeContextRef) ?? {},
    evidenceRefs: Array.isArray(obj.evidenceRefs) ? (obj.evidenceRefs as string[]) : [],
    parentRunId: (obj.identity as EnvelopeIdentity)?.parentRunId,
    rootRunId: (obj.identity as EnvelopeIdentity)?.rootRunId,
    missionId: (obj.identity as EnvelopeIdentity)?.missionId,
    objectiveId: (obj.identity as EnvelopeIdentity)?.objectiveId,
    jobId: (obj.identity as EnvelopeIdentity)?.jobId,
    turnId: (obj.identity as EnvelopeIdentity)?.turnId,
    logicalRunId: (obj.identity as EnvelopeIdentity)?.logicalRunId,
    contract,
    childRunIds: (obj.relationships as EnvelopeRelationships)?.childRunIds,
  });
  // Restored envelopes compare their fingerprint against the rebuilt one; a
  // migrated legacy contract changes the envelope fingerprint by design.
  if (!contractMigrated && env.fingerprint !== obj.fingerprint) {
    throw new EnvelopeError('Envelope fingerprint mismatch; refusing to trust persisted snapshot.');
  }
  return env;
}

// ─── Child linking helpers ──────────────────────────────────────────────

export function linkChildEnvelope(
  parent: ExecutionEnvelope,
  child: ExecutionEnvelope,
): ExecutionEnvelope {
  const newChildIds = parent.relationships.childRunIds.includes(child.identity.runId)
    ? parent.relationships.childRunIds
    : [...parent.relationships.childRunIds, child.identity.runId];
  // Rebuild parent with updated child list (immutable).
  return resolveExecutionEnvelope({
    identity: parent.contract.identity,
    mode: parent.contract.mode,
    executionMode: parent.mode,
    target: parent.contract.target,
    createdAt: parent.createdAt,
    policyVersion: parent.policyVersion,
    context: parent.context,
    evidenceRefs: parent.evidenceRefs,
    contract: parent.contract,
    parentRunId: parent.identity.parentRunId,
    rootRunId: parent.identity.rootRunId,
    missionId: parent.identity.missionId,
    objectiveId: parent.identity.objectiveId,
    jobId: parent.identity.jobId,
    turnId: parent.identity.turnId,
    logicalRunId: parent.identity.logicalRunId,
    childRunIds: newChildIds,
  });
}

// ─── Aliases ────────────────────────────────────────────────────────────

export type Envelope = ExecutionEnvelope;
export const createExecutionEnvelope = resolveExecutionEnvelope;
export const createEnvelope = resolveExecutionEnvelope;
export const validateEnvelope = validateExecutionEnvelope;
export const serializeEnvelopeAlias = serializeEnvelope;
export const deserializeEnvelopeAlias = deserializeEnvelope;
export const fingerprintEnvelope = envelopeFingerprint;
export const narrowEnvelope = attenuateEnvelope;
export const attachChild = linkChildEnvelope;

// InteractionMode type re-export for convenience
export type { InteractionMode } from '../lib/interaction-modes';
