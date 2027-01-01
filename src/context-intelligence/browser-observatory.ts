/**
 * Browser-local Context Observatory.
 *
 * The browser has no SQLite store. Manifests are persisted in localStorage per
 * conversation so they survive reloads and conversation reopening. Only
 * metadata, hashes and counts are stored — never prompt text. Storage failure
 * (quota, private mode) degrades to an in-memory list for the session.
 */

import {
  buildContextManifest,
  fingerprintProviderBoundRequest,
  withDeliveryUncertain,
  withDispatch,
  withFailure,
  withNotDispatched,
  withResponse,
  type ContextRequestManifest,
  type ManifestFailure,
} from './observatory';
import { createIdentity } from '../execution/provenance';
import type { ModelRequestObservation, ModelRequestObserver } from '../agent/model-observation';

const STORAGE_PREFIX = 'ap:context-observatory:v1:';
const MAX_REQUESTS_PER_CONVERSATION = 60;

const memoryFallback = new Map<string, ContextRequestManifest[]>();

function toolNameOf(tool: unknown): string {
  if (!tool || typeof tool !== 'object') return 'unnamed';
  const record = tool as Record<string, unknown>;
  if (typeof record.name === 'string') return record.name;
  const fn = record.function;
  if (fn && typeof fn === 'object') {
    const name = (fn as Record<string, unknown>).name;
    if (typeof name === 'string') return name;
  }
  return 'unnamed';
}

function storageKey(conversationId: string | null): string {
  return `${STORAGE_PREFIX}${conversationId ?? 'global'}`;
}

function load(conversationId: string | null): ContextRequestManifest[] {
  const key = storageKey(conversationId);
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter((item): item is ContextRequestManifest =>
            Boolean(item) &&
            typeof item === 'object' &&
            ('identity' in item || 'requestId' in item),
          );
        }
      }
    }
  } catch {
    // fall through to memory
  }
  return memoryFallback.get(key) ?? [];
}

function save(conversationId: string | null, requests: ContextRequestManifest[]): void {
  const key = storageKey(conversationId);
  const bounded = requests.slice(-MAX_REQUESTS_PER_CONVERSATION);
  memoryFallback.set(key, bounded);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(bounded));
    }
  } catch {
    // Local storage is best effort; the in-memory list stays available.
  }
}

export function listBrowserContextRequests(conversationId: string | null): ContextRequestManifest[] {
  return load(conversationId);
}

export function updateBrowserContextRequest(conversationId: string | null, manifest: ContextRequestManifest): void {
  const requests = load(conversationId);
  const index = requests.findIndex((item) => item.identity.requestId === manifest.identity.requestId);
  if (index >= 0) requests[index] = manifest;
  else requests.push(manifest);
  save(conversationId, requests);
}

export function clearBrowserContextRequests(conversationId: string | null): void {
  const key = storageKey(conversationId);
  memoryFallback.delete(key);
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/**
 * Browser observer for runner request observations. It persists compiled,
 * boundary, response and failure states to localStorage.
 */
export function createBrowserModelObserver(): ModelRequestObserver {
  return (observation: ModelRequestObservation) => {
    const conversationId = observation.context.conversationId ?? null;
    const findCurrent = (): ContextRequestManifest | null =>
      load(conversationId).find((item) => item.identity.requestId === observation.requestId) ?? null;
    const snapshot = observation.context.snapshot;
    if (observation.phase === 'compiled') {
      const identity = createIdentity({
        runId: snapshot.runId,
        logicalRunId: `surface:${observation.context.executionSurface}:${snapshot.runId}`,
        objective: observation.context.objective,
        userId: observation.context.userId,
        conversationId,
        surface: observation.context.executionSurface,
        mode: snapshot.executionMode,
        parentRunId: observation.context.parentExecutionId ?? null,
      });
      const manifest = buildContextManifest({
        requestId: observation.requestId,
        identity,
        snapshot,
        executionSurface: observation.context.executionSurface,
        conversationId,
        turnId: `${snapshot.turnId}#${observation.turnIndex}`,
        now: snapshot.createdAt,
      });
      updateBrowserContextRequest(conversationId, manifest);
      return;
    }
    const current = findCurrent();
    if (!current) return;
    if (observation.phase === 'dispatch') {
      const toolNames = (observation.boundary.tools ?? []).map(toolNameOf).sort();
      const boundaryHash = fingerprintProviderBoundRequest({
        providerId: observation.providerId,
        modelId: observation.modelId,
        messages: observation.boundary.messages,
        tools: toolNames.map((name) => ({ name })),
      });
      const next = withDispatch(current, {
        providerBoundHash: boundaryHash,
        serializedMessageCount: observation.boundary.messages.length,
        serializedBytes: observation.serializedBytes,
        toolSchemaFingerprint: null,
        differsFromCompiled: null,
        notes: [
          'captured in the browser before adapter wire formatting',
          ...(toolNames.length > 0 ? [`tools: ${toolNames.join(',')}`] : []),
          `provider invocation attempt ${observation.attempt + 1}`,
        ],
      }, Date.now());
      updateBrowserContextRequest(conversationId, next);
      return;
    }
    if (observation.phase === 'response') {
      const usage = observation.usage;
      updateBrowserContextRequest(conversationId, withResponse(current, {
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        cacheReadTokens: usage?.cacheReadTokens ?? null,
        cacheWriteTokens: usage?.cacheWriteTokens ?? null,
        reasoningTokens: usage?.reasoningTokens ?? null,
        finishReason: usage?.finishReason ?? null,
      }));
      return;
    }
    const failure: ManifestFailure = {
      phase: observation.failure.phase === 'pre_dispatch' ? 'pre_dispatch' : observation.failure.phase === 'transport' ? 'transport' : 'provider',
      kind: observation.failure.kind,
      message: observation.failure.message?.slice(0, 200) ?? null,
      uncertain: observation.failure.uncertain,
    };
    if (observation.phase === 'not_dispatched') {
      updateBrowserContextRequest(conversationId, withNotDispatched(current, failure));
    } else if (observation.failure.uncertain) {
      updateBrowserContextRequest(conversationId, withDeliveryUncertain(current, failure));
    } else {
      updateBrowserContextRequest(conversationId, withFailure(current, failure));
    }
  };
}
