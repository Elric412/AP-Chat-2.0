import { uuidv7 } from '../lib/uuid';
import type { DiagnosticSource, TraceContext } from './types';

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** OTel-shaped 32-hex trace identifier (128-bit). */
export function newTraceId(): string {
  return randomHex(16);
}

/** OTel-shaped 16-hex span identifier (64-bit). */
export function newSpanId(): string {
  return randomHex(8);
}

export function newRecordId(): string {
  return `diag_${uuidv7()}`;
}

export interface CreateTraceContextInput {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  stepId?: string | null;
  conversationId?: string | null;
  parentTraceId?: string | null;
  kernelRunId?: string | null;
  userId?: string | null;
  source?: DiagnosticSource;
}

export function createTraceContext(input: CreateTraceContextInput = {}): TraceContext {
  return {
    traceId: input.traceId ?? newTraceId(),
    spanId: input.spanId ?? newSpanId(),
    parentSpanId: input.parentSpanId ?? null,
    runId: input.runId ?? null,
    taskId: input.taskId ?? null,
    stepId: input.stepId ?? null,
    conversationId: input.conversationId ?? null,
    parentTraceId: input.parentTraceId ?? null,
    kernelRunId: input.kernelRunId ?? null,
    userId: input.userId ?? null,
    source: input.source ?? (typeof window !== 'undefined' ? 'browser' : 'server'),
  };
}

/** Derive a child span context inside the same run without re-minting traceId. */
export function childTraceContext(
  parent: TraceContext,
  overrides: Partial<Omit<TraceContext, 'traceId'>> = {},
): TraceContext {
  return {
    ...parent,
    ...overrides,
    traceId: parent.traceId,
    parentSpanId: parent.spanId,
    spanId: overrides.spanId ?? newSpanId(),
  };
}

/** Derive an isolated worker trace linked back to the orchestrator's traceId. */
export function spawnWorkerTraceContext(
  orchestrator: TraceContext,
  overrides: Partial<Omit<TraceContext, 'parentTraceId'>> = {},
): TraceContext {
  return {
    ...orchestrator,
    ...overrides,
    traceId: overrides.traceId ?? newTraceId(),
    spanId: overrides.spanId ?? newSpanId(),
    parentSpanId: overrides.parentSpanId ?? orchestrator.spanId,
    parentTraceId: orchestrator.traceId,
    source: overrides.source ?? 'worker',
  };
}
