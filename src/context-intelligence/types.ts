/**
 * Typed contracts for the context intelligence pipeline.
 *
 * A candidate describes a piece of context well enough for the compiler to
 * make an admission decision without reading the content: identity, trust,
 * freshness, cost, compression support, cache stability and dependencies.
 *
 * The snapshot describes what was actually sent. It is the one object shared
 * by serialization, accounting, cache planning, compaction and Inspect.
 */

import type { AccountingMethod } from '../context/accounting';

export type ContextSourceType =
  | 'system-instruction'
  | 'user-instruction'
  | 'personalization'
  | 'execution-contract'
  | 'conversation-history'
  | 'working-set'
  | 'mission-state'
  | 'skill'
  | 'design-system'
  | 'tool-schema'
  | 'mcp-definition'
  | 'plugin'
  | 'memory'
  | 'project-brain'
  | 'environment-twin'
  | 'research-evidence'
  | 'tool-result'
  | 'file'
  | 'image'
  | 'audio'
  | 'video'
  | 'structured-data'
  | 'artifact'
  | 'summary';

export type TrustLevel =
  | 'trusted-system'
  | 'authorized-user'
  | 'runtime-state'
  | 'verified-evidence'
  | 'retrieved-source'
  | 'untrusted-external'
  | 'model-hypothesis';

export type Freshness = 'fresh' | 'aging' | 'stale' | 'unknown';

export type CacheStability = 'stable' | 'volatile' | 'never';

export type CompressionSupport =
  | 'none'
  | 'history-summary'
  | 'trajectory'
  | 'tool-output'
  | 'json'
  | 'code-range'
  | 'document'
  | 'skill-section'
  | 'multimodal';

export type ExecutionMode = 'chat' | 'agent' | 'research' | 'swarm' | 'mission' | 'background';

export type TaskStage = 'understand' | 'explore' | 'plan' | 'build' | 'debug' | 'verify' | 'deliver';

/** Everything the allocator needs to judge one piece of context. */
export interface ContextCandidate {
  readonly id: string;
  readonly sourceType: ContextSourceType;
  /** Exact content when it is small enough to carry; null for references. */
  readonly content: string | null;
  /** Stable reference used to re-fetch content that is not inlined. */
  readonly reference?: string;
  readonly contentHash: string;
  readonly revision: string;
  readonly owner: string;
  readonly scope: string;
  readonly provenance: string;
  readonly trust: TrustLevel;
  readonly freshness: Freshness;
  readonly mandatory: boolean;
  readonly tokens: number;
  /** Provider-reported cost after a turn, when known. */
  readonly actualTokens?: number;
  readonly compression: CompressionSupport;
  readonly cacheStability: CacheStability;
  readonly dependencies: readonly string[];
  /** Task relevance in [0,1], supplied by retrieval or the caller. */
  readonly relevance: number;
  /** Expected decision value in [0,1]. */
  readonly value: number;
  /** Evidence quality in [0,1] (authority, verification, recency). */
  readonly evidenceQuality: number;
  /** Cost of not including it, in [0,1]. */
  readonly omissionRisk: number;
  /** 0 = unique, 1 = fully redundant with something already admitted. */
  readonly redundancy: number;
  readonly selectionReason: string;
  readonly stage?: TaskStage;
  /** False when the candidate is sent as a separate request field, not prompt text. */
  readonly rendered?: boolean;
}

export interface OmittedCandidate {
  readonly id: string;
  readonly reason: string;
  readonly tokens: number;
}

export interface BudgetAllocation {
  readonly ok: boolean;
  readonly budgetTokens: number;
  readonly usedTokens: number;
  readonly mandatoryTokens: number;
  readonly included: readonly ContextCandidate[];
  readonly omitted: readonly OmittedCandidate[];
  /** Present when mandatory context alone cannot fit. */
  readonly conflict?: string;
  readonly bySource: Readonly<Record<string, number>>;
}

export interface RetrievalProvenance {
  readonly candidateId: string;
  readonly strategy: string;
  readonly query: string;
  readonly score: number;
  readonly signals: Readonly<Record<string, number>>;
}

export interface CompressionRecord {
  readonly candidateId: string;
  readonly strategy: CompressionSupport;
  readonly originalTokens: number;
  readonly compressedTokens: number;
  readonly preserved: readonly string[];
  readonly archiveRef?: string;
  readonly integrityOk: boolean;
  readonly failureClass?: 'F1' | 'F2' | 'F3';
}

export interface Measurement {
  readonly inputTokens: number;
  readonly method: AccountingMethod;
  readonly uncertaintyTokens: number;
  readonly bySource: Readonly<Record<string, number>>;
  readonly providerInputTokens?: number;
  readonly providerOutputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

export interface SnapshotBudget {
  readonly modelContextLimit: number;
  readonly usableInputTokens: number;
  readonly outputReserve: number;
  readonly reasoningReserve: number;
  readonly safetyMargin: number;
  readonly multimodalAllowance: number;
  readonly allocatedTokens: number;
  readonly remainingTokens: number;
  readonly pressure: number;
}

export interface SnapshotValidation {
  readonly structural: boolean;
  readonly budget: boolean;
  readonly policy: boolean;
  readonly compression: boolean;
  readonly issues: readonly string[];
}

export interface ProviderCachePlan {
  readonly provider: string;
  readonly modelId: string;
  readonly mode: 'explicit' | 'implicit' | 'none' | 'prefix';
  readonly stablePrefixHash: string;
  readonly reusablePrefixTokens: number;
  readonly breakpoints: readonly number[];
  readonly notes: readonly string[];
}

export interface ContextSnapshot {
  readonly id: string;
  readonly runId: string;
  readonly turnId: string;
  readonly parentExecutionId?: string;
  readonly executionMode: ExecutionMode;
  readonly providerId: string;
  readonly modelId: string;
  readonly createdAt: number;
  readonly components: readonly ContextCandidate[];
  readonly compiled: {
    readonly stablePrefixHash: string;
    readonly dynamicContextHash: string;
    readonly toolSchemaFingerprint: string;
    readonly manifestId: string;
  };
  readonly budget: SnapshotBudget;
  readonly retrieval: {
    readonly included: readonly string[];
    readonly omitted: readonly OmittedCandidate[];
    readonly provenance: readonly RetrievalProvenance[];
  };
  readonly compression: readonly CompressionRecord[];
  readonly measurement: Measurement;
  readonly validation: SnapshotValidation;
  readonly cache: ProviderCachePlan;
}

/** Privacy-safe observation used for policy evaluation. No content is kept. */
export interface ContextObservation {
  readonly runId: string;
  readonly turnId: string;
  readonly executionMode: ExecutionMode;
  readonly providerId: string;
  readonly modelId: string;
  readonly componentIds: readonly string[];
  readonly includedIds: readonly string[];
  readonly omittedIds: readonly string[];
  readonly inputTokens: number;
  readonly cacheReadTokens?: number;
  readonly compressedIds: readonly string[];
  readonly retrievalStrategies: readonly string[];
  readonly outcome: 'completed' | 'failed' | 'aborted' | 'verified' | 'unknown';
  readonly createdAt: number;
}
