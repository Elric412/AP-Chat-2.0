/**
 * Provider-request observation bus.
 *
 * The agent runner is shared by server executors and the browser. It emits one
 * observation per actual model invocation to registered observers; observers
 * persist privacy-safe manifests (Context Observatory) without the runner
 * depending on a server or browser storage implementation. Observer errors
 * never affect execution.
 */

import type { ContextSnapshot } from '../context-intelligence/types';
import type { ExecutionSurface } from '../execution/provenance';

export interface RequestObservationContext {
  readonly snapshot: ContextSnapshot;
  readonly executionSurface: ExecutionSurface;
  readonly objective: string;
  readonly userId: string;
  readonly conversationId?: string | null;
  readonly parentExecutionId?: string | null;
}

export interface ModelRequestBoundary {
  readonly messages: readonly { readonly role: string; readonly content?: unknown }[];
  readonly tools?: readonly unknown[];
}

export interface ModelRequestUsage {
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly finishReason?: string | null;
}

export interface ModelRequestFailure {
  readonly phase: 'pre_dispatch' | 'transport' | 'provider';
  readonly kind: string | null;
  readonly message: string | null;
  readonly uncertain: boolean;
}

export type ModelRequestObservation =
  | {
      readonly phase: 'compiled';
      readonly requestId: string;
      readonly turnIndex: number;
      readonly attempt: number;
      readonly context: RequestObservationContext;
      readonly providerId: string;
      readonly modelId: string;
    }
  | {
      readonly phase: 'dispatch';
      readonly requestId: string;
      readonly turnIndex: number;
      readonly attempt: number;
      readonly context: RequestObservationContext;
      readonly providerId: string;
      readonly modelId: string;
      readonly boundary: ModelRequestBoundary;
      readonly serializedBytes: number;
    }
  | {
      readonly phase: 'response';
      readonly requestId: string;
      readonly turnIndex: number;
      readonly context: RequestObservationContext;
      readonly providerId: string;
      readonly modelId: string;
      readonly usage: ModelRequestUsage | null;
    }
  | {
      readonly phase: 'failure' | 'not_dispatched';
      readonly requestId: string;
      readonly turnIndex: number;
      readonly context: RequestObservationContext;
      readonly providerId: string;
      readonly modelId: string;
      readonly failure: ModelRequestFailure;
    };

export type ModelRequestObserver = (observation: ModelRequestObservation) => void;

const observers = new Set<ModelRequestObserver>();
let requestSequence = 0;

export function addModelRequestObserver(observer: ModelRequestObserver): () => void {
  observers.add(observer);
  return () => {
    observers.delete(observer);
  };
}

export function emitModelRequestObservation(observation: ModelRequestObservation): void {
  for (const observer of observers) {
    try {
      observer(observation);
    } catch {
      // Observation is diagnostic metadata; it must never fail an execution.
    }
  }
}

export interface ModelRequestObservationHandle {
  readonly requestId: string;
  dispatch(input: { readonly messages: readonly { readonly role: string; readonly content?: unknown }[]; readonly tools?: readonly unknown[]; readonly attempt: number }): void;
  respond(input: { readonly usage: ModelRequestUsage | null }): void;
  fail(input: ModelRequestFailure): void;
}

/**
 * Start observing one provider invocation. Returns null when no observation
 * context was supplied or no observer is registered, so non-instrumented runs
 * pay almost nothing.
 */
export function beginModelRequestObservation(
  context: RequestObservationContext | undefined,
  input: { readonly providerId: string; readonly modelId: string; readonly turnIndex: number },
): ModelRequestObservationHandle | null {
  if (!context || observers.size === 0) return null;
  requestSequence += 1;
  const requestId = `ctxreq_${context.snapshot.id}_t${input.turnIndex}_${Date.now().toString(36)}_${requestSequence.toString(36)}`;
  const base = {
    requestId,
    turnIndex: input.turnIndex,
    context,
    providerId: input.providerId,
    modelId: input.modelId,
  } as const;
  emitModelRequestObservation({ ...base, phase: 'compiled', attempt: 0 } as ModelRequestObservation);
  let terminal = false;
  return {
    requestId,
    dispatch(dispatchInput) {
      if (terminal) return;
      let serializedBytes = 0;
      try {
        serializedBytes = JSON.stringify({
          messages: dispatchInput.messages,
          tools: dispatchInput.tools ?? [],
        }).length;
      } catch {
        serializedBytes = 0;
      }
      emitModelRequestObservation({
        ...base,
        phase: 'dispatch',
        attempt: dispatchInput.attempt,
        boundary: {
          messages: dispatchInput.messages,
          ...(dispatchInput.tools ? { tools: dispatchInput.tools } : {}),
        },
        serializedBytes,
      } as ModelRequestObservation);
    },
    respond(responseInput) {
      if (terminal) return;
      terminal = true;
      emitModelRequestObservation({ ...base, phase: 'response', usage: responseInput.usage } as ModelRequestObservation);
    },
    fail(failureInput) {
      if (terminal) return;
      terminal = true;
      emitModelRequestObservation({
        ...base,
        phase: failureInput.phase === 'pre_dispatch' ? 'not_dispatched' : 'failure',
        failure: failureInput,
      } as ModelRequestObservation);
    },
  };
}
