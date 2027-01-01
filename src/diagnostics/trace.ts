import type { DiagnosticCollector } from './collector';
import { computeFingerprint } from './fingerprint';
import { childTraceContext, newSpanId } from './ids';
import { classifyErrorCategory, normalizeError } from './classify';
import type {
  DiagnosticRecord,
  ErrorCategory,
  NormalizedError,
  SpanKind,
  SpanRecord,
  SpanStatus,
  TraceContext,
} from './types';

export type SpanAttributes = Record<string, unknown>;

export interface SpanHandle {
  name: string;
  kind: SpanKind;
  startTime: number;
  trace: TraceContext;
  parentSpanId: string | null;
  attributes?: SpanAttributes;
  ended: boolean;
}

export interface TracerOptions {
  now?: () => number;
  component?: string;
  operation?: string;
  provider?: string | null;
  model?: string | null;
  executionRoute?: string | null;
}

export interface Tracer {
  readonly traceContext: TraceContext;
  readonly collector: DiagnosticCollector | null;
  readonly now: () => number;
  startSpan(
    name: string,
    kind: SpanKind,
    options?: {
      parent?: SpanHandle | TraceContext;
      attributes?: SpanAttributes;
      taskId?: string | null;
      stepId?: string | null;
      provider?: string | null;
      model?: string | null;
    },
  ): SpanHandle;
  endSpan(
    handle: SpanHandle | null | undefined,
    status: SpanStatus,
    attributes?: SpanAttributes,
    error?: unknown,
  ): number;
  record(input: {
    level: DiagnosticRecord['level'];
    category: ErrorCategory;
    event: string;
    message: string;
    component?: string;
    operation?: string;
    taskId?: string | null;
    stepId?: string | null;
    toolName?: string | null;
    toolCallId?: string | null;
    provider?: string | null;
    model?: string | null;
    durationMs?: number;
    error?: unknown;
    normalizedError?: NormalizedError | null;
    metadata?: Record<string, unknown>;
    span?: SpanHandle | null;
  }): void;
  childContext(parent: SpanHandle | TraceContext, overrides?: Partial<Omit<TraceContext, 'traceId'>>): TraceContext;
}

function buildSpanRecord(
  trace: TraceContext,
  handle: SpanHandle,
  status: SpanStatus,
  extra?: SpanAttributes,
  endTime?: number,
): SpanRecord {
  const merged = { ...(handle.attributes ?? {}), ...(extra ?? {}) };
  return {
    spanId: handle.trace.spanId,
    parentSpanId: handle.parentSpanId,
    traceId: handle.trace.traceId,
    runId: handle.trace.runId ?? null,
    taskId: handle.trace.taskId ?? null,
    stepId: handle.trace.stepId ?? null,
    conversationId: handle.trace.conversationId ?? null,
    parentTraceId: handle.trace.parentTraceId ?? null,
    kernelRunId: handle.trace.kernelRunId ?? null,
    userId: handle.trace.userId ?? null,
    source: handle.trace.source ?? trace.source ?? 'server',
    kind: handle.kind,
    name: handle.name,
    startTime: handle.startTime,
    endTime: endTime ?? null,
    durationMs: endTime !== undefined ? Math.max(0, endTime - handle.startTime) : null,
    status,
    ...(Object.keys(merged).length > 0 ? { attributes: merged } : {}),
  };
}

/**
 * Trace lifecycle helper built on the existing DiagnosticCollector.
 * Every collector call is guarded: diagnostics must never break execution.
 */
export function createTracer(
  collector: DiagnosticCollector | null | undefined,
  traceContext: TraceContext,
  options: TracerOptions = {},
): Tracer {
  const now = options.now ?? Date.now;
  const component = options.component ?? 'runtime';
  const defaultOperation = options.operation ?? 'runtime';
  const defaultProvider = options.provider ?? null;
  const defaultModel = options.model ?? null;
  const executionRoute = options.executionRoute ?? (traceContext.source ?? 'server');

  const safeRecordSpan = (span: SpanRecord): void => {
    if (!collector) return;
    try {
      collector.recordSpan(span);
    } catch {
      // Diagnostics failure must never replace the runtime failure.
    }
  };

  const startSpan: Tracer['startSpan'] = (name, kind, spanOptions = {}) => {
    const parentContext: TraceContext = spanOptions.parent
      ? 'trace' in spanOptions.parent
        ? spanOptions.parent.trace
        : spanOptions.parent
      : traceContext;
    const child = childTraceContext(parentContext, {
      ...(spanOptions.taskId !== undefined ? { taskId: spanOptions.taskId } : {}),
      ...(spanOptions.stepId !== undefined ? { stepId: spanOptions.stepId } : {}),
      ...(spanOptions.provider !== undefined ? { provider: spanOptions.provider } : {}),
      ...(spanOptions.model !== undefined ? { model: spanOptions.model } : {}),
    } as Partial<Omit<TraceContext, 'traceId'>>);
    const handle: SpanHandle = {
      name,
      kind,
      startTime: now(),
      trace: child,
      parentSpanId: parentContext.spanId,
      ...(spanOptions.attributes ? { attributes: spanOptions.attributes } : {}),
      ended: false,
    };
    safeRecordSpan(buildSpanRecord(traceContext, handle, 'running'));
    return handle;
  };

  const endSpan: Tracer['endSpan'] = (handle, status, attributes, error) => {
    if (!handle || handle.ended) return 0;
    handle.ended = true;
    const endTime = now();
    const normalized = error !== undefined && error !== null ? normalizeError(error) : undefined;
    const extra: SpanAttributes = {
      ...(attributes ?? {}),
      ...(normalized ? { error: normalized.message, errorCategory: classifyErrorCategory({ error, httpStatus: normalized.httpStatus }) } : {}),
    };
    safeRecordSpan(buildSpanRecord(traceContext, handle, status, extra, endTime));
    return Math.max(0, endTime - handle.startTime);
  };

  const record: Tracer['record'] = (input) => {
    if (!collector) return;
    try {
      const spanTrace = input.span?.trace ?? traceContext;
      const normalized = input.normalizedError
        ?? (input.error !== undefined && input.error !== null ? normalizeError(input.error) : null);
      const category = input.category ?? (input.error !== undefined ? classifyErrorCategory({ error: input.error }) : 'runtime');
      const operation = input.operation ?? defaultOperation;
      const normalizedForRecord = normalized
        ? {
            ...normalized,
            ...(normalized.httpStatus !== undefined ? { httpStatus: normalized.httpStatus } : {}),
          }
        : null;
      const errorName = normalizedForRecord?.name;
      collector.record({
        level: input.level,
        category,
        event: input.event,
        message: input.message,
        traceId: spanTrace.traceId,
        spanId: spanTrace.spanId,
        parentSpanId: input.span?.parentSpanId ?? spanTrace.parentSpanId ?? null,
        runId: spanTrace.runId ?? null,
        taskId: input.taskId ?? spanTrace.taskId ?? null,
        stepId: input.stepId ?? spanTrace.stepId ?? null,
        conversationId: spanTrace.conversationId ?? null,
        parentTraceId: spanTrace.parentTraceId ?? null,
        kernelRunId: spanTrace.kernelRunId ?? null,
        userId: spanTrace.userId ?? null,
        source: spanTrace.source ?? traceContext.source ?? 'server',
        component: input.component ?? component,
        operation,
        provider: input.provider ?? defaultProvider,
        model: input.model ?? defaultModel,
        executionRoute,
        ...(input.toolName ? { toolName: input.toolName } : {}),
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        ...(normalizedForRecord
          ? {
              error: normalizedForRecord,
              fingerprint: computeFingerprint({
                category,
                component: input.component ?? component,
                operation,
                errorName,
                message: normalizedForRecord.message,
                toolName: input.toolName ?? null,
                failureClass: normalizedForRecord.failureClass,
              }),
            }
          : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      });
    } catch {
      // Never let telemetry failure replace an execution error.
    }
  };

  const childContext: Tracer['childContext'] = (parent, overrides = {}) => {
    const parentContext = 'trace' in parent ? parent.trace : parent;
    return childTraceContext(parentContext, overrides);
  };

  return {
    traceContext: { ...traceContext, spanId: traceContext.spanId || newSpanId() },
    collector: collector ?? null,
    now,
    startSpan,
    endSpan,
    record,
    childContext,
  };
}
