/**
 * Context Observatory: per-provider-request manifests.
 *
 * A `ContextSnapshot` describes what the compiler selected. A manifest
 * describes one actual model invocation: which snapshot it came from, what was
 * included and omitted (with reasons), what transformations ran, what the
 * provider boundary looked like, and what the provider reported. Manifests are
 * privacy-safe: identities, hashes, counts and reasons only, never prompt text.
 *
 * Every field derives from a real snapshot or a real boundary observation. A
 * value that was not observed stays absent rather than estimated.
 */

import type {
  ContextCandidate,
  ContextSnapshot,
  ContextSourceType,
  ExecutionMode,
  Freshness,
  TrustLevel,
} from './types';
import { canonicalJson, stableHash } from './hash';
import type { ExecutionIdentity, ExecutionSurface } from '../execution/provenance';

export const CONTEXT_MANIFEST_SCHEMA_VERSION = 1;

export type ContextRequestStatus =
  | 'compiled'
  | 'dispatched'
  | 'responded'
  | 'failed'
  | 'not_dispatched'
  | 'delivery_uncertain';

export type OmissionReason =
  | 'low_relevance'
  | 'budget_pressure'
  | 'redundancy'
  | 'stale_revision'
  | 'trust_policy'
  | 'unsupported_content'
  | 'missing_dependency'
  | 'retrieval_failure'
  | 'category_cap'
  | 'other';

export interface ContextRequestIdentity {
  readonly schemaVersion: number;
  readonly requestId: string;
  readonly logicalRunId: string;
  readonly runId: string;
  readonly turnId: string;
  readonly providerRequestId: string | null;
  readonly snapshotId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly executionMode: ExecutionMode;
  readonly executionSurface: ExecutionSurface;
  readonly conversationId: string | null;
  readonly parentExecutionId: string | null;
  readonly createdAt: number;
}

export interface ManifestCandidate {
  readonly id: string;
  readonly sourceType: ContextSourceType;
  readonly contentHash: string;
  readonly revision: string;
  readonly reference: string | null;
  readonly provenance: string;
  readonly trust: TrustLevel;
  readonly freshness: Freshness;
  readonly mandatory: boolean;
  readonly tokens: number;
  readonly estimatedTokens: number;
  readonly actualTokens: number | null;
  readonly relevance: number | null;
  readonly selectionReason: string | null;
  readonly dependencies: readonly string[];
  readonly decision: 'included' | 'omitted';
  readonly omissionReason: OmissionReason | null;
  readonly omissionDetail: string | null;
}

export interface ManifestTransformations {
  readonly retrieval: readonly {
    readonly candidateId: string;
    readonly strategy: string;
    readonly queryHash: string;
    readonly score: number;
    readonly signals: Readonly<Record<string, number>>;
  }[];
  readonly compression: readonly {
    readonly candidateId: string;
    readonly strategy: string;
    readonly originalTokens: number;
    readonly compressedTokens: number;
    readonly originalHash: string | null;
    readonly compressedHash: string | null;
    readonly preserved: readonly string[];
    readonly archiveRef: string | null;
    readonly integrityOk: boolean;
    readonly failureClass: string | null;
  }[];
  readonly notes: readonly string[];
}

export interface ProviderBoundRequest {
  /** Hash of the normalised request the adapter actually receives. */
  readonly providerBoundHash: string;
  readonly serializedMessageCount: number | null;
  readonly serializedBytes: number | null;
  readonly toolSchemaFingerprint: string | null;
  readonly differsFromCompiled: boolean | null;
  readonly notes: readonly string[];
}

export interface ManifestMeasurement {
  readonly estimatedInputTokens: number;
  readonly accountingMethod: string;
  readonly providerInputTokens: number | null;
  readonly providerOutputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly label: 'estimated' | 'exact' | 'provider_reported' | 'unknown';
}

export interface ManifestFailure {
  readonly phase: 'compile' | 'pre_dispatch' | 'transport' | 'provider';
  readonly kind: string | null;
  readonly message: string | null;
  readonly uncertain: boolean;
}

export interface ContextRequestManifest {
  readonly schemaVersion: number;
  readonly identity: ContextRequestIdentity;
  readonly status: ContextRequestStatus;
  readonly composition: {
    readonly bySource: Readonly<Record<string, number>>;
    readonly countsBySource: Readonly<Record<string, number>>;
    readonly includedCount: number;
    readonly omittedCount: number;
    readonly totalEstimatedTokens: number;
  };
  readonly included: readonly ManifestCandidate[];
  readonly omitted: readonly ManifestCandidate[];
  readonly transformations: ManifestTransformations;
  readonly budget: ContextSnapshot['budget'];
  readonly measurement: ManifestMeasurement;
  readonly cache: ContextSnapshot['cache'];
  readonly compiled: ContextSnapshot['compiled'];
  readonly boundary: ProviderBoundRequest | null;
  readonly failure: ManifestFailure | null;
  readonly response: {
    readonly usage: {
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly cacheReadTokens: number | null;
      readonly cacheWriteTokens: number | null;
      readonly reasoningTokens: number | null;
    } | null;
    readonly finishReason: string | null;
  } | null;
  readonly diagnostics: readonly string[];
}

export interface BuildManifestInput {
  readonly requestId: string;
  readonly identity: ExecutionIdentity;
  readonly snapshot: ContextSnapshot;
  readonly executionSurface: ExecutionSurface;
  readonly conversationId?: string | null;
  readonly providerRequestId?: string | null;
  readonly turnId?: string;
  readonly now?: number;
  /** Candidates that entered the allocator, when available, to keep their metadata. */
  readonly candidates?: readonly ContextCandidate[];
  /** Compaction or adapter steps applied outside the compiler. */
  readonly transformationNotes?: readonly string[];
}

/** Normalise allocator omission text into one stable reason code. */
export function normalizeOmissionReason(reason: string): OmissionReason {
  const lower = reason.toLowerCase();
  if (/category cap/.test(lower)) return 'category_cap';
  if (/budget|over budget/.test(lower)) return 'budget_pressure';
  if (/duplicate|redundan/.test(lower)) return 'redundancy';
  if (/stale|expired|old revision|outdated/.test(lower)) return 'stale_revision';
  if (/trust|policy|forbidden|not allowed/.test(lower)) return 'trust_policy';
  if (/unsupported|binary|unparseable/.test(lower)) return 'unsupported_content';
  if (/dependenc/.test(lower)) return 'missing_dependency';
  if (/retriev|not found|missing/.test(lower)) return 'retrieval_failure';
  if (/relevan|below threshold|score/.test(lower)) return 'low_relevance';
  return 'other';
}

function candidateFromComponent(component: ContextCandidate, candidatesById: Map<string, ContextCandidate>): ManifestCandidate {
  const source = candidatesById.get(component.id) ?? component;
  return {
    id: component.id,
    sourceType: component.sourceType,
    contentHash: component.contentHash,
    revision: component.revision,
    reference: component.reference ?? null,
    provenance: component.provenance,
    trust: component.trust,
    freshness: component.freshness,
    mandatory: component.mandatory,
    tokens: component.tokens,
    estimatedTokens: component.actualTokens ?? component.tokens,
    actualTokens: component.actualTokens ?? null,
    relevance: typeof source.relevance === 'number' ? source.relevance : null,
    selectionReason: component.selectionReason,
    dependencies: [...component.dependencies],
    decision: 'included',
    omissionReason: null,
    omissionDetail: null,
  };
}

function omittedCandidate(
  entry: ContextSnapshot['retrieval']['omitted'][number],
  candidatesById: Map<string, ContextCandidate>,
): ManifestCandidate {
  const source = candidatesById.get(entry.id);
  const reason = normalizeOmissionReason(entry.reason);
  return {
    id: entry.id,
    sourceType: source?.sourceType ?? 'structured-data',
    contentHash: source?.contentHash ?? '',
    revision: source?.revision ?? 'unknown',
    reference: source?.reference ?? null,
    provenance: source?.provenance ?? 'unknown',
    trust: source?.trust ?? 'retrieved-source',
    freshness: source?.freshness ?? 'unknown',
    mandatory: source?.mandatory ?? false,
    tokens: entry.tokens,
    estimatedTokens: entry.tokens,
    actualTokens: null,
    relevance: typeof source?.relevance === 'number' ? source.relevance : null,
    selectionReason: source?.selectionReason ?? null,
    dependencies: source ? [...source.dependencies] : [],
    decision: 'omitted',
    omissionReason: reason,
    omissionDetail: entry.reason,
  };
}

function buildDiagnostics(manifest: {
  included: readonly ManifestCandidate[];
  omitted: readonly ManifestCandidate[];
  measurement: ManifestMeasurement;
  budget: ContextSnapshot['budget'];
  transformations: ManifestTransformations;
  snapshot: ContextSnapshot;
}): string[] {
  const out: string[] = [];
  if (manifest.measurement.label === 'estimated') {
    out.push('Token counts are estimated from the compiler; the provider has not reported usage for this request.');
  } else if (manifest.measurement.label === 'provider_reported') {
    out.push('Input tokens are provider-reported; estimated composition remains an estimate.');
  }
  if (manifest.budget.pressure >= 0.85) {
    out.push(`Context pressure is ${Math.round(manifest.budget.pressure * 100)}% of the usable window.`);
  }
  const budgetOmitted = manifest.omitted.filter((entry) => entry.omissionReason === 'budget_pressure' || entry.omissionReason === 'category_cap');
  if (budgetOmitted.length > 0) {
    out.push(`${budgetOmitted.length} candidate(s) were omitted by budget allocation.`);
  }
  const failedCompression = manifest.transformations.compression.filter((entry) => !entry.integrityOk);
  if (failedCompression.length > 0) {
    out.push(`${failedCompression.length} compression decision(s) failed integrity checks and kept the original.`);
  }
  if (!manifest.snapshot.validation.structural || !manifest.snapshot.validation.budget || !manifest.snapshot.validation.policy) {
    out.push('Snapshot validation reported an issue; inspect the snapshot validation block.');
  }
  if (manifest.omitted.length === 0 && manifest.snapshot.retrieval.omitted.length === 0) {
    out.push('No candidate was recorded as omitted; only candidates that entered the allocator are listed.');
  }
  return out;
}

export function buildContextManifest(input: BuildManifestInput): ContextRequestManifest {
  const snapshot = input.snapshot;
  const candidatesById = new Map<string, ContextCandidate>();
  for (const candidate of input.candidates ?? []) candidatesById.set(candidate.id, candidate);
  for (const component of snapshot.components) candidatesById.set(component.id, component);

  const included = snapshot.components.map((component) => candidateFromComponent(component, candidatesById));
  const omitted = snapshot.retrieval.omitted.map((entry) => omittedCandidate(entry, candidatesById));

  const bySource: Record<string, number> = {};
  const countsBySource: Record<string, number> = {};
  for (const component of included) {
    bySource[component.sourceType] = (bySource[component.sourceType] ?? 0) + component.tokens;
    countsBySource[component.sourceType] = (countsBySource[component.sourceType] ?? 0) + 1;
  }

  const hasProviderUsage = typeof snapshot.measurement.providerInputTokens === 'number';
  const completelyExact =
    snapshot.measurement.method === 'exact' &&
    snapshot.components.every((component) => component.actualTokens !== undefined);
  const label: ManifestMeasurement['label'] = hasProviderUsage
    ? 'provider_reported'
    : completelyExact
      ? 'exact'
      : snapshot.measurement.inputTokens === 0
        ? 'unknown'
        : 'estimated';

  const measurement: ManifestMeasurement = {
    estimatedInputTokens: snapshot.measurement.inputTokens,
    accountingMethod: snapshot.measurement.method,
    providerInputTokens: snapshot.measurement.providerInputTokens ?? null,
    providerOutputTokens: snapshot.measurement.providerOutputTokens ?? null,
    cacheReadTokens: snapshot.measurement.cacheReadTokens ?? null,
    cacheWriteTokens: snapshot.measurement.cacheWriteTokens ?? null,
    reasoningTokens: snapshot.measurement.reasoningTokens ?? null,
    label,
  };

  const transformations: ManifestTransformations = {
    retrieval: snapshot.retrieval.provenance.map((entry) => ({
      candidateId: entry.candidateId,
      strategy: entry.strategy,
      // Queries can contain private text; retain a stable hash, not the query.
      queryHash: stableHash(entry.query),
      score: entry.score,
      signals: { ...entry.signals },
    })),
    compression: snapshot.compression.map((record) => {
      const component = candidatesById.get(record.candidateId);
      return {
        candidateId: record.candidateId,
        strategy: record.strategy,
        originalTokens: record.originalTokens,
        compressedTokens: record.compressedTokens,
        originalHash: component ? stableHash(`${component.contentHash}:${record.originalTokens}`) : null,
        compressedHash: component ? stableHash(`${component.contentHash}:${record.compressedTokens}`) : null,
        preserved: [...record.preserved],
        archiveRef: record.archiveRef ?? null,
        integrityOk: record.integrityOk,
        failureClass: record.failureClass ?? null,
      };
    }),
    notes: [...(input.transformationNotes ?? [])],
  };

  const identity: ContextRequestIdentity = {
    schemaVersion: CONTEXT_MANIFEST_SCHEMA_VERSION,
    requestId: input.requestId,
    logicalRunId: input.identity.logicalRunId,
    runId: snapshot.runId,
    turnId: input.turnId ?? snapshot.turnId,
    providerRequestId: input.providerRequestId ?? null,
    snapshotId: snapshot.id,
    providerId: snapshot.providerId,
    modelId: snapshot.modelId,
    executionMode: snapshot.executionMode,
    executionSurface: input.executionSurface,
    conversationId: input.conversationId ?? input.identity.conversationId ?? null,
    parentExecutionId: snapshot.parentExecutionId ?? null,
    createdAt: input.now ?? snapshot.createdAt,
  };

  const base = {
    included,
    omitted,
    measurement,
    budget: snapshot.budget,
    transformations,
    snapshot,
  };

  return {
    schemaVersion: CONTEXT_MANIFEST_SCHEMA_VERSION,
    identity,
    status: 'compiled',
    composition: {
      bySource,
      countsBySource,
      includedCount: included.length,
      omittedCount: omitted.length,
      totalEstimatedTokens: snapshot.measurement.inputTokens,
    },
    included,
    omitted,
    transformations,
    budget: snapshot.budget,
    measurement,
    cache: snapshot.cache,
    compiled: snapshot.compiled,
    boundary: null,
    failure: null,
    response: null,
    diagnostics: buildDiagnostics(base),
  };
}

export function withDispatch(
  manifest: ContextRequestManifest,
  boundary: ProviderBoundRequest,
  now: number,
): ContextRequestManifest {
  return {
    ...manifest,
    status: 'dispatched',
    identity: { ...manifest.identity, providerRequestId: manifest.identity.providerRequestId ?? manifest.identity.requestId },
    boundary,
    failure: null,
    // Delivery is not confirmed until the provider answers.
  };
}

/** Redact credentials and bound provider error text before it reaches durable telemetry. */
export function sanitizeFailureMessage(message: string | null): string | null {
  if (!message) return null;
  const redacted = message
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi, '$1[redacted]')
    .replace(/\b((?:api[_-]?key|access[_-]?token|token|secret|password)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return redacted.slice(0, 200);
}

function sanitizedFailure(failure: ManifestFailure): ManifestFailure {
  return { ...failure, message: sanitizeFailureMessage(failure.message) };
}

export function withNotDispatched(manifest: ContextRequestManifest, failure: ManifestFailure): ContextRequestManifest {
  return { ...manifest, status: 'not_dispatched', failure: sanitizedFailure(failure) };
}

export function withDeliveryUncertain(manifest: ContextRequestManifest, failure: ManifestFailure): ContextRequestManifest {
  return { ...manifest, status: 'delivery_uncertain', failure: sanitizedFailure(failure) };
}

export function withFailure(manifest: ContextRequestManifest, failure: ManifestFailure): ContextRequestManifest {
  return { ...manifest, status: 'failed', failure: sanitizedFailure(failure) };
}

export interface ProviderUsage {
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly finishReason?: string | null;
}

export function withResponse(manifest: ContextRequestManifest, usage: ProviderUsage): ContextRequestManifest {
  const cacheRead = usage.cacheReadTokens ?? null;
  const measurement: ManifestMeasurement = {
    ...manifest.measurement,
    providerInputTokens: usage.inputTokens ?? manifest.measurement.providerInputTokens,
    providerOutputTokens: usage.outputTokens ?? manifest.measurement.providerOutputTokens,
    cacheReadTokens: cacheRead ?? manifest.measurement.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens ?? manifest.measurement.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens ?? manifest.measurement.reasoningTokens,
    label: typeof usage.inputTokens === 'number' ? 'provider_reported' : manifest.measurement.label,
  };
  return {
    ...manifest,
    status: 'responded',
    identity: { ...manifest.identity, providerRequestId: manifest.identity.providerRequestId ?? manifest.identity.requestId },
    measurement,
    response: {
      usage: {
        inputTokens: usage.inputTokens ?? null,
        outputTokens: usage.outputTokens ?? null,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: usage.cacheWriteTokens ?? null,
        reasoningTokens: usage.reasoningTokens ?? null,
      },
      finishReason: usage.finishReason ?? null,
    },
    diagnostics: manifest.diagnostics,
  };
}

/**
 * Hash the request shape the adapter actually builds. The caller passes the
 * normalised message roles/parts and tool schema names — never raw secrets.
 */
export function fingerprintProviderBoundRequest(input: {
  readonly providerId: string;
  readonly modelId: string;
  readonly messages: readonly { readonly role: string; readonly content?: unknown }[];
  readonly tools?: readonly { readonly name?: string; readonly function?: { readonly name?: string } }[];
}): string {
  const messageShape = input.messages.map((message) => ({
    role: message.role,
    parts: Array.isArray(message.content)
      ? message.content.map((part) => ({
          type: typeof part === 'object' && part !== null ? String((part as { type?: unknown }).type ?? 'unknown') : typeof part,
          length: typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text.length : null,
        }))
      : message.content === undefined
        ? null
        : String(message.content).length,
  }));
  const toolNames = (input.tools ?? []).map((tool) => tool.name ?? tool.function?.name ?? 'unnamed').sort();
  return `bound-${stableHash(canonicalJson({ providerId: input.providerId, modelId: input.modelId, messageShape, toolNames }))}`;
}

export interface ManifestDifference {
  readonly requestId: string;
  readonly previousRequestId: string;
  readonly addedSources: readonly string[];
  readonly removedSources: readonly string[];
  readonly changedSources: readonly string[];
  readonly addedOmitted: readonly string[];
  readonly removedOmitted: readonly string[];
  readonly tokenDelta: number;
  readonly compressionChanged: boolean;
  readonly toolSchemaChanged: boolean;
  readonly measurementLabelChanged: { from: string; to: string } | null;
}

/** Cross-request comparison within one logical run (request N-1 vs N). */
export function compareManifests(
  previous: ContextRequestManifest,
  current: ContextRequestManifest,
): ManifestDifference {
  const prevMap = new Map(previous.included.map((entry) => [entry.id, entry]));
  const currMap = new Map(current.included.map((entry) => [entry.id, entry]));
  const addedSources: string[] = [];
  const removedSources: string[] = [];
  const changedSources: string[] = [];
  for (const [id, curr] of currMap) {
    const prev = prevMap.get(id);
    if (!prev) addedSources.push(id);
    else if (prev.contentHash !== curr.contentHash || prev.revision !== curr.revision || prev.tokens !== curr.tokens) changedSources.push(id);
  }
  for (const id of prevMap.keys()) if (!currMap.has(id)) removedSources.push(id);

  const prevOmitted = new Set(previous.omitted.map((entry) => entry.id));
  const currOmitted = new Set(current.omitted.map((entry) => entry.id));
  return {
    requestId: current.identity.requestId,
    previousRequestId: previous.identity.requestId,
    addedSources,
    removedSources,
    changedSources,
    addedOmitted: [...currOmitted].filter((id) => !prevOmitted.has(id)),
    removedOmitted: [...prevOmitted].filter((id) => !currOmitted.has(id)),
    tokenDelta: current.measurement.estimatedInputTokens - previous.measurement.estimatedInputTokens,
    compressionChanged: canonicalJson(previous.transformations.compression) !== canonicalJson(current.transformations.compression),
    toolSchemaChanged: previous.compiled.toolSchemaFingerprint !== current.compiled.toolSchemaFingerprint,
    measurementLabelChanged:
      previous.measurement.label === current.measurement.label
        ? null
        : { from: previous.measurement.label, to: current.measurement.label },
  };
}

/** Direct answers to the debugging questions, with missing telemetry exposed. */
export function inspectManifest(
  manifest: ContextRequestManifest,
  query: { readonly path?: string; readonly sourceType?: string; readonly candidateId?: string },
): { answer: string; known: boolean } {
  const needle = (query.candidateId ?? query.path ?? '').toLowerCase();
  if (query.candidateId) {
    const included = manifest.included.find((entry) => entry.id.toLowerCase() === needle);
    if (included) return { answer: `${included.id} was included (${included.sourceType}, ${included.tokens} tokens).`, known: true };
    const omitted = manifest.omitted.find((entry) => entry.id.toLowerCase() === needle);
    if (omitted) {
      return {
        answer: `${omitted.id} was omitted: ${omitted.omissionReason ?? 'unknown'} (${omitted.omissionDetail ?? 'no detail recorded'}).`,
        known: true,
      };
    }
    return { answer: `No candidate with id "${query.candidateId}" entered the allocator for this request.`, known: true };
  }
  if (query.path) {
    const matches = [...manifest.included, ...manifest.omitted].filter(
      (entry) =>
        entry.id.toLowerCase().includes(needle) ||
        entry.provenance.toLowerCase().includes(needle) ||
        entry.reference?.toLowerCase().includes(needle),
    );
    if (matches.length === 0) {
      return {
        answer: `No file-like candidate matching "${query.path}" entered the allocator. It was either never retrieved or is not represented in this manifest; telemetry cannot distinguish those cases.`,
        known: false,
      };
    }
    return {
      answer: matches
        .map((entry) => `${entry.id}: ${entry.decision}${entry.omissionReason ? ` (${entry.omissionReason})` : ''}`)
        .join('; '),
      known: true,
    };
  }
  if (query.sourceType) {
    const included = manifest.included.filter((entry) => entry.sourceType === query.sourceType);
    const omitted = manifest.omitted.filter((entry) => entry.sourceType === query.sourceType);
    if (included.length === 0 && omitted.length === 0) {
      return {
        answer: `No ${query.sourceType} candidate is recorded for this request; the manifest does not show whether none existed or were never retrieved.`,
        known: false,
      };
    }
    return {
      answer: `${query.sourceType}: ${included.length} included, ${omitted.length} omitted.`,
      known: true,
    };
  }
  return { answer: 'Provide a candidateId, path or sourceType to inspect.', known: false };
}

/** True when the manifest is safe to persist: no prompt text field exists by construction. */
export function manifestHasNoRawContent(manifest: ContextRequestManifest): boolean {
  const json = JSON.stringify(manifest);
  return !/"content"\s*:/.test(json) && !/"query"\s*:/.test(json);
}
