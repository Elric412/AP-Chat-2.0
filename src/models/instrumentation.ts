/**
 * Model invocation instrumentation — the only place an observation is created.
 *
 * Every provider call in the app should be wrapped once, at the boundary where
 * the request is actually sent. That single rule is what keeps token totals
 * honest: a nested agent → job → provider span records at the provider edge, and
 * the layers above pass usage *up* instead of each writing their own row.
 *
 * `observation_id` is unique in the store, so even a double-wrapped call cannot
 * double-count.
 *
 * What is never accepted here: prompts, completions, credentials, conversation
 * text. The context type has no field for them, which is the cheapest possible
 * guarantee that they are not stored.
 */

import type { ProviderId } from '../types/models';
import { modelProfileFor } from '../engine/model-profile';
import {
  estimateInvocationCostUsd,
  routeKeyFor,
  type ModelInvocationStatus,
  type ModelObservation,
  type ModelOperation,
  type ModelTaskCategory,
} from './observation';
import { usageOf, type ModelObservationStore } from './observation-store';
import { uuidv7 } from '../lib/uuid';

export interface ModelInvocationContext {
  userId: string;
  providerId: ProviderId;
  /** Registry id (or the caller's id when unknown). */
  modelId: string;
  operation: ModelOperation;
  taskCategory?: ModelTaskCategory;
  routeDecisionId?: string | null;
  /** Endpoint/gateway scope for the route key. */
  routeScope?: string;
  invocationId?: string;
  /** Deterministic outcome signals, when the caller can observe one. */
  toolCallOk?: boolean | null;
  structuredOutputValid?: boolean | null;
  verificationPassed?: boolean | null;
  now?: () => number;
}

export interface ModelInvocationOutcome {
  usage?: { inputTokens?: number; outputTokens?: number; thinkingTokens?: number; cachedTokens?: number } | null;
  ttftMs?: number | null;
  latencyMs?: number;
  status?: ModelInvocationStatus;
  error?: unknown;
  httpStatus?: number | null;
}

/** Anything that can accept an observation. `ModelObservationStore` satisfies it. */
export interface ObservationSink {
  record(observation: ModelObservation): boolean;
}

/**
 * Map a thrown provider error onto the status taxonomy.
 *
 * Deliberately not a retry policy: the provider governor and resilience layer
 * remain authoritative for backoff and circuit behaviour.
 */
export function statusFromError(error: unknown): {
  status: ModelInvocationStatus;
  errorCategory: string;
  httpStatus: number | null;
} {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const httpStatusRaw = Number((error as { status?: unknown })?.status);
  const httpStatus = Number.isFinite(httpStatusRaw) && httpStatusRaw > 0 ? httpStatusRaw : null;

  if (httpStatus === 429 || /rate.?limit|too many requests/.test(message)) {
    return { status: 'rate_limited', errorCategory: 'rate_limited', httpStatus };
  }
  if (/timeout|timed out|etimedout|stalled/.test(message)) {
    return { status: 'timeout', errorCategory: 'timeout', httpStatus };
  }
  if ((error as { name?: string })?.name === 'AbortError' || /abort|cancel/.test(message)) {
    return { status: 'aborted', errorCategory: 'cancelled', httpStatus };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return { status: 'error', errorCategory: 'credentials', httpStatus };
  }
  if (httpStatus !== null && httpStatus >= 500) {
    return { status: 'error', errorCategory: 'provider_unavailable', httpStatus };
  }
  return { status: 'error', errorCategory: 'provider_error', httpStatus };
}

/**
 * Build and store one observation.
 *
 * Returns false when the store declined (telemetry off) or the write failed.
 * Never throws: a Passport failure must not stop a manual request.
 */
export function recordModelInvocation(
  sink: ObservationSink | null | undefined,
  context: ModelInvocationContext,
  outcome: ModelInvocationOutcome,
): boolean {
  if (!sink) return false;
  try {
    const profile = modelProfileFor(context.providerId, context.modelId);
    const usage = usageOf(outcome.usage ?? null);
    const now = context.now?.() ?? Date.now();
    const latencyMs = Math.max(0, outcome.latencyMs ?? 0);
    const startedAt = Math.max(0, now - latencyMs);

    const observation: ModelObservation = {
      id: uuidv7(),
      userId: context.userId,
      providerId: context.providerId,
      modelId: profile.known ? profile.id : context.modelId,
      wireModelId: profile.wireId,
      routeKey: routeKeyFor(context.providerId, profile.wireId, context.routeScope ?? 'default'),
      taskCategory: context.taskCategory ?? 'unknown',
      operation: context.operation,
      status: outcome.status ?? 'ok',
      errorCategory: outcome.error ? statusFromError(outcome.error).errorCategory : null,
      startedAt,
      endedAt: now,
      latencyMs,
      ttftMs: outcome.ttftMs ?? null,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      thinkingTokens: usage.thinkingTokens,
      cachedTokens: usage.cachedTokens,
      estimatedCostUsd: estimateInvocationCostUsd(profile.pricing, usage),
      httpStatus: outcome.httpStatus ?? (outcome.error ? statusFromError(outcome.error).httpStatus : null),
      routeDecisionId: context.routeDecisionId ?? null,
      invocationId: context.invocationId ?? uuidv7(),
      toolCallOk: context.toolCallOk ?? null,
      structuredOutputValid: context.structuredOutputValid ?? null,
      verificationPassed: context.verificationPassed ?? null,
    };
    return sink.record(observation);
  } catch (error) {
    console.warn('[Passport] instrumentation failed:', error instanceof Error ? error.message : error);
    return false;
  }
}

/**
 * Wrap a provider call so it is measured exactly once.
 *
 * `mark` lets a streaming caller report time-to-first-token; callers that do not
 * stream simply never call it, and `ttftMs` stays null rather than being guessed.
 */
export async function withModelObservation<T>(
  sink: ObservationSink | null | undefined,
  context: ModelInvocationContext,
  run: (mark: { firstToken: (atMs?: number) => void }) => Promise<T>,
): Promise<T> {
  const now = context.now ?? (() => Date.now());
  const startedAt = now();
  let firstTokenAt: number | null = null;
  const mark = {
    firstToken(atMs?: number) {
      if (firstTokenAt !== null) return;
      firstTokenAt = atMs ?? now() - startedAt;
    },
  };

  try {
    const result = await run(mark);
    const elapsed = Math.max(0, now() - startedAt);
    recordModelInvocation(sink, context, {
      latencyMs: elapsed,
      ttftMs: firstTokenAt,
      status: 'ok',
    });
    return result;
  } catch (error) {
    const elapsed = Math.max(0, now() - startedAt);
    const classified = statusFromError(error);
    recordModelInvocation(sink, { ...context, now }, {
      latencyMs: elapsed,
      ttftMs: firstTokenAt,
      status: classified.status,
      error,
      httpStatus: classified.httpStatus,
    });
    throw error;
  }
}

/** Process-wide sink, installed by the server runtime (or a test). */
let installedSink: ObservationSink | null = null;

export function installObservationSink(sink: ObservationSink | null): void {
  installedSink = sink;
}

export function observationSink(): ObservationSink | null {
  return installedSink;
}

/** Convenience for callers that only have the process-wide sink. */
export function observeModelInvocation(context: ModelInvocationContext, outcome: ModelInvocationOutcome): boolean {
  return recordModelInvocation(installedSink, context, outcome);
}

export type { ModelObservationStore };
