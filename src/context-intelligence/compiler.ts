/**
 * The context compiler.
 *
 * One ordered pipeline from execution request to immutable snapshot:
 *
 *   candidates → typed compression → adaptive allocation → prompt compilation
 *   → validation → snapshot → provider request
 *
 * No executor may append unbudgeted sections after this returns. The compiled
 * prompt and the snapshot describe the same request.
 */

import {
  compilePrompt,
  validateCompiled,
  type PromptCategory,
  type PromptComponent,
  type CompiledPrompt,
} from '../harness/prompt-compiler';
import { HarnessError } from '../harness/types';
import type {
  BudgetAllocation,
  CompressionRecord,
  ContextCandidate,
  ContextSnapshot,
  ContextSourceType,
  ExecutionMode,
  Measurement,
  ProviderCachePlan,
  RetrievalProvenance,
  SnapshotBudget,
  SnapshotValidation,
} from './types';
import { allocateContextBudget, defaultCategoryCaps, type UtilitySignals } from './budget';
import { compress, compressionRecord, validateCompression, type CompressionArchive, type CompressionOutput } from './compression';
import { buildContextSnapshot } from './snapshot';
import { planProviderCache } from './provider-cache';
import { fingerprint, stableHash } from './hash';

const CATEGORY_BY_SOURCE: Record<ContextSourceType, PromptCategory> = {
  'system-instruction': 'platform_policy',
  'user-instruction': 'instruction',
  personalization: 'user_preference',
  'execution-contract': 'harness_policy',
  'conversation-history': 'history',
  'working-set': 'runtime_fact',
  'mission-state': 'runtime_fact',
  skill: 'skill',
  'design-system': 'instruction',
  'tool-schema': 'tool_guidance',
  'mcp-definition': 'tool_guidance',
  plugin: 'instruction',
  memory: 'memory',
  'project-brain': 'environment',
  'environment-twin': 'environment',
  'research-evidence': 'untrusted_observation',
  'tool-result': 'untrusted_observation',
  file: 'untrusted_observation',
  image: 'attachment',
  audio: 'attachment',
  video: 'attachment',
  'structured-data': 'untrusted_observation',
  artifact: 'runtime_fact',
  summary: 'recovery',
};

function componentCategory(sourceType: ContextSourceType): PromptCategory {
  return CATEGORY_BY_SOURCE[sourceType];
}

/** Untrusted material never gains instruction authority by entering a prompt. */
function componentTrust(candidate: ContextCandidate): PromptComponent['trust'] {
  switch (candidate.trust) {
    case 'trusted-system':
      return 'trusted';
    case 'authorized-user':
    case 'runtime-state':
    case 'verified-evidence':
      return 'trusted';
    case 'retrieved-source':
    case 'model-hypothesis':
      return 'untrusted_project';
    case 'untrusted-external':
    default:
      return 'untrusted_external';
  }
}

function componentPriority(candidate: ContextCandidate): number {
  switch (candidate.trust) {
    case 'trusted-system':
      return 100;
    case 'authorized-user':
      return 90;
    case 'runtime-state':
      return 80;
    case 'verified-evidence':
      return 70;
    case 'retrieved-source':
      return 50;
    default:
      return 30;
  }
}

export interface CandidatePreparation {
  readonly candidates: readonly ContextCandidate[];
  readonly records: readonly CompressionRecord[];
}

/**
 * Compress oversized optional content before allocation. Mandatory content and
 * exact source code are never compressed. A failed integrity check restores
 * the original candidate: the compressed version is a candidate, not truth.
 */
export function prepareCandidates(input: {
  readonly candidates: readonly ContextCandidate[];
  readonly maxCandidateTokens: number;
  readonly query?: string;
  readonly archive?: CompressionArchive;
}): CandidatePreparation {
  const records: CompressionRecord[] = [];
  const candidates = input.candidates.map((candidate) => {
    if (candidate.mandatory) return candidate;
    if (candidate.compression === 'none' || candidate.compression === 'code-range' || candidate.compression === 'multimodal') return candidate;
    if (candidate.content === null) return candidate;
    if (candidate.tokens <= input.maxCandidateTokens) return candidate;
    const output = compress({
      id: candidate.id,
      kind: candidate.compression,
      content: candidate.content,
      ...(input.query ? { query: input.query } : {}),
      maxTokens: input.maxCandidateTokens,
      mustPreserve: [candidate.revision, ...(candidate.reference ? [candidate.reference] : [])].filter((value) => value.length > 0),
      ...(input.archive ? { archive: input.archive } : {}),
    });
    const validation = validateCompression(candidate.content, output, {
      mustPreserve: [candidate.revision, ...(candidate.reference ? [candidate.reference] : [])].filter((value) => value.length > 0),
      maxTokens: input.maxCandidateTokens,
    }, input.archive);
    records.push(compressionRecord(output, validation.ok, validation.failure));
    if (!validation.ok) return candidate;
    return {
      ...candidate,
      content: output.text,
      tokens: output.compressedTokens,
      selectionReason: `${candidate.selectionReason}; ${output.kind} compression ${Math.round(output.ratio * 100)}%`,
    };
  });
  return { candidates, records };
}

export function utilitySignalsOf(candidate: ContextCandidate, redundancy = candidate.redundancy): UtilitySignals {
  return {
    relevance: candidate.relevance,
    value: candidate.value,
    evidenceQuality: candidate.evidenceQuality,
    omissionRisk: candidate.omissionRisk,
    redundancy,
    freshness: candidate.freshness,
    cacheBonus: candidate.cacheStability === 'stable' ? 0.08 : 0,
    tokens: candidate.tokens,
  };
}

function isMultimodal(candidate: ContextCandidate): boolean {
  return candidate.sourceType === 'image' || candidate.sourceType === 'audio' || candidate.sourceType === 'video' || candidate.sourceType === 'file';
}

function uncertaintyOf(candidate: ContextCandidate): number {
  if (candidate.actualTokens !== undefined) return 0;
  if (isMultimodal(candidate)) return candidate.tokens;
  return Math.ceil(candidate.tokens * 0.1);
}

export interface CompileContextInput {
  readonly snapshotId: string;
  readonly runId: string;
  readonly turnId: string;
  readonly parentExecutionId?: string;
  readonly executionMode: ExecutionMode;
  readonly providerId: string;
  readonly modelId: string;
  readonly contextLimit: number;
  readonly outputReserve: number;
  readonly reasoningReserve?: number;
  readonly safetyMargin: number;
  readonly candidates: readonly ContextCandidate[];
  readonly toolSchemaFingerprint: string;
  readonly toolNames: readonly string[];
  readonly retrievalProvenance?: readonly RetrievalProvenance[];
  readonly compressionRecords?: readonly CompressionRecord[];
  readonly expectedTurns?: number;
  readonly supportsCaching?: boolean;
  readonly categoryCaps?: Partial<Record<ContextSourceType, number>>;
  readonly now?: number;
}

export interface CompiledContext {
  readonly prompt: CompiledPrompt;
  readonly allocation: BudgetAllocation;
  readonly snapshot: ContextSnapshot;
  readonly stablePrefix: string;
  readonly dynamicContext: string;
}

/**
 * Compile one request. Throws a HarnessError when mandatory context cannot fit
 * or validation fails; the caller then sends nothing instead of a truncated
 * prompt that silently lost an instruction.
 */
export function compileContext(input: CompileContextInput): CompiledContext {
  const reasoningReserve = Math.max(0, input.reasoningReserve ?? 0);
  const usableInputTokens = Math.max(
    0,
    input.contextLimit - input.outputReserve - reasoningReserve - input.safetyMargin,
  );
  const allocation = allocateContextBudget({
    candidates: input.candidates,
    budgetTokens: usableInputTokens,
    categoryCaps: input.categoryCaps ?? defaultCategoryCaps(usableInputTokens),
    preferCacheStable: true,
  });

  if (!allocation.ok) {
    throw new HarnessError(
      'budget_exceeded',
      allocation.conflict ?? 'Mandatory context does not fit the model window.',
      'Reduce optional disclosure, raise the window, or remove a mandatory source.',
    );
  }

  const components: PromptComponent[] = allocation.included
    .filter((candidate) => candidate.content !== null && candidate.rendered !== false)
    .map((candidate) => ({
      id: candidate.id,
      category: componentCategory(candidate.sourceType),
      content: candidate.content ?? '',
      provenance: candidate.provenance,
      trust: componentTrust(candidate),
      stability: candidate.cacheStability === 'stable' ? 'stable' : 'volatile',
      priority: componentPriority(candidate),
      tokens: candidate.tokens,
      mandatory: true,
    }));

  const prompt = compilePrompt({
    components,
    modelId: input.modelId,
    reservedOutputTokens: input.outputReserve + reasoningReserve,
  });

  try {
    validateCompiled({
      compiled: prompt,
      toolNames: input.toolNames,
      mandatoryIds: components.map((component) => component.id),
    });
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    throw new HarnessError('budget_exceeded', 'Compiled prompt failed validation.', 'Inspect the component budget and tool references.');
  }

  const inputTokens = allocation.usedTokens;
  const measurement: Measurement = {
    inputTokens,
    method: input.candidates.some((candidate) => candidate.actualTokens === undefined) ? 'estimated' : 'exact',
    uncertaintyTokens: allocation.included.reduce((sum, candidate) => sum + uncertaintyOf(candidate), 0),
    bySource: { ...allocation.bySource },
  };

  const issues: string[] = [];
  const seen = new Set<string>();
  for (const candidate of allocation.included) {
    if (seen.has(candidate.id)) issues.push(`duplicate component ${candidate.id}`);
    seen.add(candidate.id);
    const carriedElsewhere = candidate.rendered === false;
    if (candidate.content === null && !isMultimodal(candidate) && !carriedElsewhere) issues.push(`${candidate.id} has no content and is not multimodal`);
    if (candidate.trust === 'untrusted-external' && candidate.mandatory && candidate.sourceType === 'system-instruction') {
      issues.push(`${candidate.id} is untrusted but claims system instruction authority`);
    }
  }

  const validation: SnapshotValidation = {
    structural: !allocation.included.some((candidate) => candidate.content === null && !isMultimodal(candidate) && candidate.rendered !== false),
    budget: inputTokens <= usableInputTokens,
    policy: !issues.some((issue) => issue.includes('instruction authority') || issue.includes('duplicate')),
    compression: (input.compressionRecords ?? []).every((record) => record.integrityOk),
    issues,
  };

  const budget: SnapshotBudget = {
    modelContextLimit: input.contextLimit,
    usableInputTokens,
    outputReserve: input.outputReserve,
    reasoningReserve,
    safetyMargin: input.safetyMargin,
    multimodalAllowance: allocation.included.filter(isMultimodal).reduce((sum, candidate) => sum + candidate.tokens, 0),
    allocatedTokens: inputTokens,
    remainingTokens: Math.max(0, usableInputTokens - inputTokens),
    pressure: usableInputTokens === 0 ? 1 : inputTokens / usableInputTokens,
  };

  const cache: ProviderCachePlan = planProviderCache({
    providerId: input.providerId,
    modelId: input.modelId,
    supportsCaching: input.supportsCaching === true,
    stablePrefix: prompt.stablePrefix,
    stablePrefixTokens: Math.ceil(prompt.stablePrefix.length / 4),
    ...(input.expectedTurns !== undefined ? { expectedTurns: input.expectedTurns } : {}),
  });

  const snapshot = buildContextSnapshot({
    id: input.snapshotId,
    runId: input.runId,
    turnId: input.turnId,
    ...(input.parentExecutionId ? { parentExecutionId: input.parentExecutionId } : {}),
    executionMode: input.executionMode,
    providerId: input.providerId,
    modelId: input.modelId,
    ...(input.now !== undefined ? { createdAt: input.now } : {}),
    components: input.candidates,
    allocation,
    stablePrefix: prompt.stablePrefix,
    dynamicContext: prompt.volatileBlock,
    toolSchemaFingerprint: input.toolSchemaFingerprint,
    manifestId: prompt.manifestId,
    budget,
    ...(input.retrievalProvenance ? { retrievalProvenance: input.retrievalProvenance } : {}),
    ...(input.compressionRecords ? { compression: input.compressionRecords } : {}),
    measurement,
    validation,
    cache,
  });

  return {
    prompt,
    allocation,
    snapshot,
    stablePrefix: prompt.stablePrefix,
    dynamicContext: prompt.volatileBlock,
  };
}

/** Combine stable and dynamic blocks in the one order a provider request uses. */
export function renderCompiledContext(compiled: CompiledContext): string {
  return [compiled.stablePrefix, compiled.dynamicContext].filter((section) => section.length > 0).join('\n\n');
}

/** Snapshot id that is stable for the same request shape. */
export function snapshotIdFor(input: {
  readonly runId: string;
  readonly turnId: string;
  readonly candidates: readonly ContextCandidate[];
}): string {
  return `ctx-${stableHash(fingerprint({
    run: input.runId,
    turn: input.turnId,
    components: input.candidates.map((candidate) => `${candidate.id}@${candidate.revision}`),
  }))}`;
}
