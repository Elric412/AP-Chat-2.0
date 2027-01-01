/**
 * Context diagnostics for Inspect.
 *
 * Reports real decisions and measurements. It never includes raw prompt,
 * memory or retrieved content: identity, hashes, counts, reasons and cache
 * facts are enough to explain a request. Precision is reported as precision:
 * an estimate is labelled, and unknown modality cost is shown as unknown.
 */

import type { ContextSnapshot } from './types';

export interface SnapshotDiagnostics {
  readonly snapshotId: string;
  readonly model: { readonly providerId: string; readonly modelId: string };
  readonly overview: {
    readonly inputTokens: number;
    readonly method: string;
    readonly contextLimit: number;
    readonly usableInputTokens: number;
    readonly outputReserve: number;
    readonly pressure: number;
    readonly uncertaintyTokens: number;
  };
  readonly composition: readonly { readonly sourceType: string; readonly tokens: number; readonly count: number }[];
  readonly selection: {
    readonly included: readonly { readonly id: string; readonly reason: string }[];
    readonly omitted: readonly { readonly id: string; readonly reason: string; readonly tokens: number }[];
    readonly mandatory: readonly string[];
  };
  readonly caching: {
    readonly mode: string;
    readonly stablePrefixHash: string;
    readonly reusablePrefixTokens: number;
    readonly breakpoints: readonly number[];
    readonly notes: readonly string[];
    readonly actualCacheReadTokens: number | null;
  };
  readonly compression: {
    readonly decisions: number;
    readonly originalTokens: number;
    readonly compressedTokens: number;
    readonly failures: number;
  };
  readonly diagnostics: readonly string[];
}

export function describeSnapshot(snapshot: ContextSnapshot): SnapshotDiagnostics {
  const composition = new Map<string, { tokens: number; count: number }>();
  for (const component of snapshot.components) {
    const current = composition.get(component.sourceType) ?? { tokens: 0, count: 0 };
    composition.set(component.sourceType, { tokens: current.tokens + component.tokens, count: current.count + 1 });
  }
  const diagnostics: string[] = [];
  if (snapshot.measurement.method !== 'exact') diagnostics.push(`Token counts are ${snapshot.measurement.method}; ${snapshot.measurement.uncertaintyTokens} tokens are uncertain.`);
  if (snapshot.budget.pressure >= 0.85) diagnostics.push('Context pressure is high; compaction may be needed on the next turn.');
  if (!snapshot.validation.structural) diagnostics.push('Structural validation failed.');
  if (!snapshot.validation.budget) diagnostics.push('Budget validation failed.');
  if (!snapshot.validation.policy) diagnostics.push('Policy validation failed.');
  for (const issue of snapshot.validation.issues) diagnostics.push(issue);
  for (const record of snapshot.compression) {
    if (!record.integrityOk) diagnostics.push(`Compression of ${record.candidateId} failed integrity check (${record.failureClass ?? 'unknown'}).`);
  }
  const compressedOriginal = snapshot.compression.reduce((sum, record) => sum + record.originalTokens, 0);
  const compressedAfter = snapshot.compression.reduce((sum, record) => sum + record.compressedTokens, 0);
  return {
    snapshotId: snapshot.id,
    model: { providerId: snapshot.providerId, modelId: snapshot.modelId },
    overview: {
      inputTokens: snapshot.measurement.inputTokens,
      method: snapshot.measurement.method,
      contextLimit: snapshot.budget.modelContextLimit,
      usableInputTokens: snapshot.budget.usableInputTokens,
      outputReserve: snapshot.budget.outputReserve,
      pressure: snapshot.budget.pressure,
      uncertaintyTokens: snapshot.measurement.uncertaintyTokens,
    },
    composition: [...composition.entries()]
      .map(([sourceType, value]) => ({ sourceType, tokens: value.tokens, count: value.count }))
      .sort((a, b) => b.tokens - a.tokens || a.sourceType.localeCompare(b.sourceType)),
    selection: {
      included: snapshot.components.map((component) => ({ id: component.id, reason: component.selectionReason })),
      omitted: snapshot.retrieval.omitted.map((entry) => ({ id: entry.id, reason: entry.reason, tokens: entry.tokens })),
      mandatory: snapshot.components.filter((component) => component.mandatory).map((component) => component.id),
    },
    caching: {
      mode: snapshot.cache.mode,
      stablePrefixHash: snapshot.cache.stablePrefixHash,
      reusablePrefixTokens: snapshot.cache.reusablePrefixTokens,
      breakpoints: snapshot.cache.breakpoints,
      notes: snapshot.cache.notes,
      actualCacheReadTokens: snapshot.measurement.cacheReadTokens ?? null,
    },
    compression: {
      decisions: snapshot.compression.length,
      originalTokens: compressedOriginal,
      compressedTokens: compressedAfter,
      failures: snapshot.compression.filter((record) => !record.integrityOk).length,
    },
    diagnostics,
  };
}
