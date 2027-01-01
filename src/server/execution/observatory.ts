/**
 * Context Observatory service.
 *
 * Persists per-request context manifests through the operational store and
 * advances their lifecycle: compiled → dispatched → responded (or failed /
 * not_dispatched / delivery_uncertain). Manifests hold metadata, hashes and
 * counts only; this service hashes the boundary request in memory and never
 * stores prompt text, tool arguments or credentials.
 */

import { createHash } from 'node:crypto';
import type { ContextSnapshot } from '../../context-intelligence/types';
import {
  buildContextManifest,
  compareManifests,
  withDeliveryUncertain,
  withDispatch,
  withFailure,
  withNotDispatched,
  withResponse,
  type ContextRequestManifest,
  type ManifestDifference,
  type ManifestFailure,
  type ProviderBoundRequest,
  type ProviderUsage,
} from '../../context-intelligence/observatory';
import type { ExecutionSurface } from '../../execution/provenance';
import { createIdentity, type ExecutionIdentity } from '../../execution/provenance';
import type { OperationalStore, StoredContextRequest } from '../../execution/operational-store';
import type { ContextCandidate } from '../../context-intelligence/types';

export interface RecordCompiledContextInput {
  readonly snapshot: ContextSnapshot;
  readonly executionSurface: ExecutionSurface;
  readonly objective: string;
  readonly userId: string;
  readonly conversationId?: string | null;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly parentExecutionId?: string | null;
  readonly candidates?: readonly ContextCandidate[];
  readonly transformationNotes?: readonly string[];
  readonly now?: number;
}

export interface RecordDispatchInput {
  readonly providerId: string;
  readonly modelId: string;
  /** Normalised messages the executor is about to hand to the adapter. */
  readonly messages: readonly { readonly role: string; readonly content?: unknown }[];
  readonly tools?: readonly unknown[];
  readonly toolSchemaFingerprint?: string;
  readonly serializedBytes?: number;
  readonly notes?: readonly string[];
  readonly now?: number;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function toolNameOf(tool: unknown): string {
  if (!tool || typeof tool !== 'object') return 'unnamed';
  const record = tool as Record<string, unknown>;
  if (typeof record.name === 'string') return record.name;
  const fn = record.function;
  if (fn && typeof fn === 'object') {
    const fnName = (fn as Record<string, unknown>).name;
    if (typeof fnName === 'string') return fnName;
  }
  return 'unnamed';
}

/**
 * Hash the normalised request shape with a content digest. Only the digest is
 * persisted; the payload stays in memory for the duration of the call.
 */
export function boundaryHashOf(input: RecordDispatchInput): { hash: string; bytes: number; messages: number } {
  const payload = JSON.stringify({
    providerId: input.providerId,
    modelId: input.modelId,
    messages: input.messages,
    tools: input.tools ?? [],
  });
  const toolNames = (input.tools ?? [])
    .map(toolNameOf)
    .sort();
  return {
    hash: `bound-${sha256(payload).slice(0, 32)}-${sha256(toolNames.join('\n')).slice(0, 8)}`,
    bytes: Buffer.byteLength(payload, 'utf8'),
    messages: input.messages.length,
  };
}

export class ContextObservatoryService {
  constructor(
    private readonly operational: OperationalStore,
    private readonly now: () => number = Date.now,
  ) {}

  public recordCompiled(input: RecordCompiledContextInput): StoredContextRequest {
    const snapshot = input.snapshot;
    const identity: ExecutionIdentity = createIdentity({
      runId: snapshot.runId,
      logicalRunId: `surface:${input.executionSurface}:${snapshot.runId}`,
      objective: input.objective,
      userId: input.userId,
      conversationId: input.conversationId ?? null,
      surface: input.executionSurface,
      mode: snapshot.executionMode,
      parentRunId: input.parentExecutionId ?? null,
    });
    const requestId = input.requestId ?? `ctxreq_${snapshot.id}_${snapshot.turnId}`;
    const manifest = buildContextManifest({
      requestId,
      identity,
      snapshot,
      executionSurface: input.executionSurface,
      conversationId: input.conversationId ?? null,
      turnId: input.turnId ?? snapshot.turnId,
      now: input.now ?? snapshot.createdAt,
      ...(input.candidates ? { candidates: input.candidates } : {}),
      ...(input.transformationNotes ? { transformationNotes: input.transformationNotes } : {}),
    });
    return this.operational.insertContextRequest(manifest, input.now ?? this.now());
  }

  public recordDispatch(requestId: string, input: RecordDispatchInput): StoredContextRequest | null {
    const stored = this.operational.getContextRequest(requestId);
    if (!stored) return null;
    const hash = boundaryHashOf(input);
    const toolNames = (input.tools ?? [])
      .map(toolNameOf)
      .sort();
    const boundary: ProviderBoundRequest = {
      providerBoundHash: hash.hash,
      serializedMessageCount: hash.messages,
      serializedBytes: input.serializedBytes ?? hash.bytes,
      toolSchemaFingerprint: input.toolSchemaFingerprint ?? null,
      differsFromCompiled:
        input.toolSchemaFingerprint !== undefined
          ? input.toolSchemaFingerprint !== stored.manifest.compiled.toolSchemaFingerprint
          : null,
      notes: [
        'captured at the executor-to-adapter boundary; adapter wire formatting is not re-serialized here',
        ...(toolNames.length > 0 ? [`tools: ${toolNames.join(',')}`] : []),
        ...(input.notes ?? []),
      ],
    };
    const next = withDispatch(stored.manifest, boundary, input.now ?? this.now());
    return this.operational.updateContextRequest(next, input.now ?? this.now());
  }

  public recordNotDispatched(requestId: string, failure: ManifestFailure, now = this.now()): StoredContextRequest | null {
    const stored = this.operational.getContextRequest(requestId);
    if (!stored) return null;
    return this.operational.updateContextRequest(withNotDispatched(stored.manifest, failure), now);
  }

  public recordDeliveryUncertain(requestId: string, failure: ManifestFailure, now = this.now()): StoredContextRequest | null {
    const stored = this.operational.getContextRequest(requestId);
    if (!stored) return null;
    return this.operational.updateContextRequest(withDeliveryUncertain(stored.manifest, failure), now);
  }

  public recordFailure(requestId: string, failure: ManifestFailure, now = this.now()): StoredContextRequest | null {
    const stored = this.operational.getContextRequest(requestId);
    if (!stored) return null;
    return this.operational.updateContextRequest(withFailure(stored.manifest, failure), now);
  }

  public recordResponse(requestId: string, usage: ProviderUsage, now = this.now()): StoredContextRequest | null {
    const stored = this.operational.getContextRequest(requestId);
    if (!stored) return null;
    const next = withResponse(stored.manifest, usage);
    return this.operational.updateContextRequest(next, now);
  }

  public get(requestId: string): StoredContextRequest | null {
    return this.operational.getContextRequest(requestId);
  }

  public list(runId: string): StoredContextRequest[] {
    return this.operational.listContextRequests(runId);
  }

  public listByConversation(conversationId: string): StoredContextRequest[] {
    return this.operational.listContextRequestsByConversation(conversationId);
  }

  /** Compare request N-1 against request N within a run. */
  public compareRequests(runId: string, requestId?: string): ManifestDifference | null {
    const requests = this.operational.listContextRequests(runId);
    if (requests.length < 2) return null;
    const index = requestId ? requests.findIndex((request) => request.requestId === requestId) : requests.length - 1;
    if (index <= 0) return null;
    const previous = requests[index - 1]!.manifest;
    const current = requests[index]!.manifest;
    return compareManifests(previous, current);
  }

  public findManifest(runId: string, requestId: string): ContextRequestManifest | null {
    return this.operational.getContextRequest(requestId)?.manifest ?? null;
  }
}

let activeObservatory: ContextObservatoryService | null = null;

export function setContextObservatory(service: ContextObservatoryService | null): void {
  activeObservatory = service;
}

/** Null in hosts that never built the execution runtime: recording is a no-op there. */
export function getContextObservatory(): ContextObservatoryService | null {
  return activeObservatory;
}
