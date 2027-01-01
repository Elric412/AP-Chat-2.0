/**
 * Immutable ContextSnapshot.
 *
 * One snapshot per provider invocation. It binds the components, the compiled
 * prompt fingerprints, the budget, measurement, retrieval provenance,
 * compression records, validation and cache plan into one deep-frozen object.
 *
 * The snapshot is built from what was actually compiled, not reconstructed
 * later from scattered metadata. Its fingerprints are safe to persist; raw
 * prompt and memory content is never part of it.
 */

import type {
  BudgetAllocation,
  ContextCandidate,
  ContextSnapshot,
  CompressionRecord,
  ExecutionMode,
  Measurement,
  ProviderCachePlan,
  RetrievalProvenance,
  SnapshotBudget,
  SnapshotValidation,
} from './types';
import { deepFreeze, stableHash } from './hash';

export interface SnapshotInput {
  readonly id: string;
  readonly runId: string;
  readonly turnId: string;
  readonly parentExecutionId?: string;
  readonly executionMode: ExecutionMode;
  readonly providerId: string;
  readonly modelId: string;
  readonly createdAt?: number;
  readonly components: readonly ContextCandidate[];
  readonly allocation: BudgetAllocation;
  readonly stablePrefix: string;
  readonly dynamicContext: string;
  readonly toolSchemaFingerprint: string;
  readonly manifestId: string;
  readonly budget: SnapshotBudget;
  readonly retrievalProvenance?: readonly RetrievalProvenance[];
  readonly compression?: readonly CompressionRecord[];
  readonly measurement: Measurement;
  readonly validation: SnapshotValidation;
  readonly cache: ProviderCachePlan;
}

export function buildContextSnapshot(input: SnapshotInput): ContextSnapshot {
  const snapshot: ContextSnapshot = {
    id: input.id,
    runId: input.runId,
    turnId: input.turnId,
    ...(input.parentExecutionId ? { parentExecutionId: input.parentExecutionId } : {}),
    executionMode: input.executionMode,
    providerId: input.providerId,
    modelId: input.modelId,
    createdAt: input.createdAt ?? Date.now(),
    components: input.allocation.included.map((candidate) => ({
      id: candidate.id,
      sourceType: candidate.sourceType,
      content: null,
      ...(candidate.reference ? { reference: candidate.reference } : {}),
      contentHash: candidate.contentHash,
      revision: candidate.revision,
      owner: candidate.owner,
      scope: candidate.scope,
      provenance: candidate.provenance,
      trust: candidate.trust,
      freshness: candidate.freshness,
      mandatory: candidate.mandatory,
      tokens: candidate.tokens,
      ...(candidate.actualTokens !== undefined ? { actualTokens: candidate.actualTokens } : {}),
      compression: candidate.compression,
      cacheStability: candidate.cacheStability,
      dependencies: candidate.dependencies,
      relevance: candidate.relevance,
      value: candidate.value,
      evidenceQuality: candidate.evidenceQuality,
      omissionRisk: candidate.omissionRisk,
      redundancy: candidate.redundancy,
      selectionReason: candidate.selectionReason,
      ...(candidate.stage ? { stage: candidate.stage } : {}),
      ...(candidate.rendered !== undefined ? { rendered: candidate.rendered } : {}),
    })),
    compiled: {
      stablePrefixHash: stableHash(input.stablePrefix),
      dynamicContextHash: stableHash(input.dynamicContext),
      toolSchemaFingerprint: input.toolSchemaFingerprint,
      manifestId: input.manifestId,
    },
    budget: input.budget,
    retrieval: {
      included: input.allocation.included.map((candidate) => candidate.id),
      omitted: input.allocation.omitted,
      provenance: input.retrievalProvenance ?? [],
    },
    compression: input.compression ?? [],
    measurement: input.measurement,
    validation: input.validation,
    cache: input.cache,
  };
  // Nested arrays and objects are frozen too: a shallow freeze would let a
  // caller mutate `components` after serialization started.
  return deepFreeze(snapshot);
}

export interface SnapshotIntegrity {
  readonly ok: boolean;
  readonly issues: readonly string[];
}

/**
 * Verify a snapshot against its own contract. This is a structural check, not
 * proof that the provider accepted the request.
 */
export function verifySnapshot(snapshot: ContextSnapshot): SnapshotIntegrity {
  const issues: string[] = [];
  const ids = new Set<string>();
  for (const component of snapshot.components) {
    if (ids.has(component.id)) issues.push(`duplicate component id ${component.id}`);
    ids.add(component.id);
    if (component.tokens === 0 && component.contentHash === '' ) issues.push(`${component.id} has no content identity`);
  }
  const tokens = snapshot.components.reduce((sum, component) => sum + component.tokens, 0);
  if (tokens > snapshot.budget.usableInputTokens) {
    issues.push(`components total ${tokens} tokens, over the usable input window of ${snapshot.budget.usableInputTokens}`);
  }
  if (snapshot.budget.allocatedTokens !== tokens) {
    issues.push(`allocated total ${snapshot.budget.allocatedTokens} does not match component total ${tokens}`);
  }
  if (!snapshot.validation.structural) issues.push('structural validation failed');
  if (!snapshot.validation.budget) issues.push('budget validation failed');
  if (!snapshot.validation.policy) issues.push('policy validation failed');
  if (!snapshot.validation.compression) issues.push('compression integrity failed');
  if (!Object.isFrozen(snapshot)) issues.push('snapshot is not frozen');
  return { ok: issues.length === 0, issues };
}
