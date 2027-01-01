import type { AgentEvent } from '../agent/types';
import { getToolContract } from '../tools/tool-contract';
import type { DiagnosticCollector } from './collector';
import { classifyErrorCategory, normalizeError } from './classify';
import { childTraceContext, newSpanId } from './ids';
import { classifyToolStageKind, ProgressMonitor, stallRecordLevel } from './progress';
import { summarizePayload } from './redact';
import type {
  DiagnosticLevel,
  DiagnosticRecord,
  ErrorCategory,
  SpanKind,
  SpanRecord,
  SpanStatus,
  ToolStage,
  TraceContext,
} from './types';

export interface DiagnosticBridgeOptions {
  traceContext: TraceContext;
  collector: DiagnosticCollector;
  progressMonitor?: ProgressMonitor;
  executionRoute?: string;
  component?: string;
}

export interface DiagnosticBridge {
  readonly traceContext: TraceContext;
  readonly progressMonitor: ProgressMonitor;
  startRun(meta?: { provider?: string; model?: string; toolCount?: number }): void;
  finishRun(outcome: {
    status: 'ok' | 'error' | 'cancelled';
    stopReason?: string;
    error?: unknown;
    iterations?: number;
    durationMs?: number;
  }): void;
  handleEvent(event: AgentEvent): void;
}

const TOOL_STAGE_SPAN_KIND: Partial<Record<ToolStage, SpanKind>> = {
  detected: 'parse',
  parsed: 'parse',
  resolved: 'validate',
  validated: 'validate',
  authorized: 'authorize',
  dispatched: 'dispatch',
  started: 'tool',
  continuation_started: 'continuation',
};

export function createDiagnosticBridge(options: DiagnosticBridgeOptions): DiagnosticBridge {
  const { traceContext, collector } = options;
  const progressMonitor =
    options.progressMonitor ??
    new ProgressMonitor({
      traceContext,
      collector,
    });
  const component = options.component ?? (traceContext.source === 'server' ? 'chat-executor' : 'local-chat-runner');
  const executionRoute = options.executionRoute ?? (traceContext.source ?? 'browser');

  const runSpanId = traceContext.spanId;
  const runStartTime = Date.now();
  let runStarted = false;
  let runFinished = false;
  let activeProvider: string | null = null;
  let activeModel: string | null = null;

  const modelSpanByTurn = new Map<number, { spanId: string; startTime: number; firstTokenEmitted: boolean; hadActionableOutput: boolean }>();
  const toolSpanByCallId = new Map<string, { spanId: string; startTime: number; toolName: string }>();
  const closedToolCalls = new Set<string>();
  const earlierStageErroredCalls = new Set<string>();
  const awaitingContinuationCalls = new Set<string>();
  const completedCalls = new Set<string>();
  const persistedCalls = new Set<string>();

  const emitRecord = (
    input: Omit<DiagnosticRecord, 'id' | 'seq' | 'timestamp' | 'traceId' | 'source' | 'executionRoute'> & {
      spanId?: string | null;
      parentSpanId?: string | null;
      recoveryAttempt?: Parameters<DiagnosticCollector['record']>[0]['recoveryAttempt'];
    },
  ): void => {
    try {
      collector.record({
        ...input,
        traceId: traceContext.traceId,
        spanId: input.spanId ?? traceContext.spanId,
        parentSpanId: input.parentSpanId ?? traceContext.parentSpanId ?? null,
        runId: traceContext.runId ?? null,
        taskId: traceContext.taskId ?? null,
        stepId: traceContext.stepId ?? null,
        conversationId: traceContext.conversationId ?? null,
        parentTraceId: traceContext.parentTraceId ?? null,
        kernelRunId: traceContext.kernelRunId ?? null,
        userId: traceContext.userId ?? null,
        source: traceContext.source ?? 'browser',
        provider: input.provider ?? activeProvider,
        model: input.model ?? activeModel,
        executionRoute,
      });
    } catch {
      // Logging failure must never break a run.
    }
  };

  const upsertSpan = (
    spanId: string,
    kind: SpanKind,
    name: string,
    startTime: number,
    status: SpanStatus,
    extra: {
      parentSpanId?: string | null;
      endTime?: number | null;
      attributes?: Record<string, unknown>;
    } = {},
  ): void => {
    try {
      const endTime = extra.endTime ?? null;
      const span: SpanRecord = {
        spanId,
        parentSpanId: extra.parentSpanId !== undefined ? extra.parentSpanId : runSpanId,
        traceId: traceContext.traceId,
        runId: traceContext.runId ?? null,
        taskId: traceContext.taskId ?? null,
        stepId: traceContext.stepId ?? null,
        conversationId: traceContext.conversationId ?? null,
        parentTraceId: traceContext.parentTraceId ?? null,
        kernelRunId: traceContext.kernelRunId ?? null,
        userId: traceContext.userId ?? null,
        source: traceContext.source ?? 'browser',
        kind,
        name,
        startTime,
        endTime,
        durationMs: endTime !== null ? Math.max(0, endTime - startTime) : null,
        status,
        ...(extra.attributes ? { attributes: extra.attributes } : {}),
      };
      collector.recordSpan(span);
    } catch {
      // ignore
    }
  };

  const startRun = (meta: { provider?: string; model?: string; toolCount?: number } = {}): void => {
    if (runStarted) return;
    runStarted = true;
    activeProvider = meta.provider ?? activeProvider;
    activeModel = meta.model ?? activeModel;

    upsertSpan(runSpanId, traceContext.parentTraceId ? 'worker' : 'run', 'agent.run', runStartTime, 'running', {
      parentSpanId: traceContext.parentSpanId ?? null,
      attributes: {
        provider: activeProvider,
        model: activeModel,
        toolCount: meta.toolCount ?? 0,
        executionRoute,
      },
    });
    progressMonitor.recordTransition('run.started', 'context_assembly', {
      operation: 'agent.run',
      at: runStartTime,
    });
    emitRecord({
      level: 'info',
      category: 'runtime',
      event: 'run.started',
      message: `Agent run started (${activeProvider ?? 'unknown'}/${activeModel ?? 'unknown'}).`,
      component,
      operation: 'run.start',
      metadata: {
        toolCount: meta.toolCount ?? 0,
        parentTraceId: traceContext.parentTraceId ?? null,
        kernelRunId: traceContext.kernelRunId ?? null,
      },
    });
  };

  const finishRun = (outcome: {
    status: 'ok' | 'error' | 'cancelled';
    stopReason?: string;
    error?: unknown;
    iterations?: number;
    durationMs?: number;
  }): void => {
    if (runFinished) return;
    runFinished = true;
    const endTime = Date.now();
    const durationMs = outcome.durationMs ?? Math.max(0, endTime - runStartTime);

    // Detect lost results or missing continuation at run boundary.
    for (const callId of completedCalls) {
      if (!persistedCalls.has(callId)) {
        emitRecord({
          level: 'warn',
          category: 'persistence',
          event: 'tool.result_not_persisted',
          message: `Tool call "${callId}" completed but was never marked persisted/observed.`,
          component,
          operation: 'tool.persistence_check',
          toolCallId: callId,
        });
      }
    }
    if (awaitingContinuationCalls.size > 0 && outcome.status === 'ok') {
      emitRecord({
        level: 'warn',
        category: 'continuation',
        event: 'continuation.missing',
        message: `Run finished with ${awaitingContinuationCalls.size} tool result(s) added to context without follow-up model continuation.`,
        component,
        operation: 'continuation.check',
        metadata: { callIds: [...awaitingContinuationCalls].slice(0, 10) },
      });
    }

    const openSpanStatus: SpanStatus = outcome.status === 'cancelled' ? 'cancelled' : 'error';
    for (const [turnIdx, entry] of modelSpanByTurn) {
      upsertSpan(entry.spanId, 'model', `model.turn.${turnIdx}`, entry.startTime, outcome.status === 'ok' ? 'ok' : openSpanStatus, {
        endTime,
      });
    }
    modelSpanByTurn.clear();
    for (const [callId, entry] of toolSpanByCallId) {
      if (closedToolCalls.has(callId)) continue;
      upsertSpan(entry.spanId, 'tool', `tool.${entry.toolName}`, entry.startTime, openSpanStatus, {
        endTime,
      });
      closedToolCalls.add(callId);
    }

    progressMonitor.recordTransition(`run.${outcome.status}`, 'completed', {
      operation: 'agent.run',
      at: endTime,
    });

    const spanStatus: SpanStatus = outcome.status === 'ok' ? 'ok' : outcome.status === 'cancelled' ? 'cancelled' : 'error';
    upsertSpan(runSpanId, traceContext.parentTraceId ? 'worker' : 'run', 'agent.run', runStartTime, spanStatus, {
      parentSpanId: traceContext.parentSpanId ?? null,
      endTime,
      attributes: {
        stopReason: outcome.stopReason ?? outcome.status,
        iterations: outcome.iterations ?? 0,
      },
    });

    if (outcome.status === 'error') {
      const normalized = normalizeError(outcome.error);
      const category = classifyErrorCategory({
        error: outcome.error,
        httpStatus: normalized.httpStatus,
        branch: 'runtime',
      });
      emitRecord({
        level: 'error',
        category,
        event: 'run.failed',
        message: `Agent run failed: ${normalized.message}`,
        component,
        operation: 'run.finish',
        durationMs,
        error: normalized,
        metadata: { stopReason: outcome.stopReason, iterations: outcome.iterations },
      });
    } else {
      emitRecord({
        level: 'info',
        category: 'runtime',
        event: outcome.status === 'cancelled' ? 'run.aborted' : 'run.completed',
        message: `Agent run ${outcome.status} (${outcome.stopReason ?? 'done'}) in ${durationMs}ms.`,
        component,
        operation: 'run.finish',
        durationMs,
        metadata: { stopReason: outcome.stopReason, iterations: outcome.iterations },
      });
    }
  };

  const handleEvent = (event: AgentEvent): void => {
    try {
      if (!runStarted) startRun();
      const now = Date.now();

      switch (event.type) {
        case 'turn_started': {
          activeProvider = event.provider;
          activeModel = event.model;
          const spanId = newSpanId();
          modelSpanByTurn.set(event.turnIndex, {
            spanId,
            startTime: now,
            firstTokenEmitted: false,
            hadActionableOutput: false,
          });
          upsertSpan(spanId, 'model', `model.turn.${event.turnIndex}`, now, 'running', {
            attributes: { provider: event.provider, model: event.model, toolCount: event.toolCount },
          });
          progressMonitor.recordTransition('model.turn_started', 'model_stream', {
            operation: `turn.${event.turnIndex}`,
            at: now,
          });
          emitRecord({
            level: 'debug',
            category: 'model',
            event: 'model.turn_started',
            message: `Turn ${event.turnIndex} started (${event.provider}/${event.model}, ${event.toolCount} tools).`,
            spanId,
            parentSpanId: runSpanId,
            component: 'agent-runner',
            operation: 'model.turn_start',
            provider: event.provider,
            model: event.model,
            metadata: { turnIndex: event.turnIndex, toolCount: event.toolCount },
          });
          break;
        }

        case 'text_delta': {
          for (const [turnIdx, entry] of modelSpanByTurn) {
            if (event.text.trim().length > 0) entry.hadActionableOutput = true;
            if (!entry.firstTokenEmitted) {
              entry.firstTokenEmitted = true;
              emitRecord({
                level: 'debug',
                category: 'model',
                event: 'model.first_token',
                message: `First text delta received on turn ${turnIdx} in ${now - entry.startTime}ms.`,
                spanId: entry.spanId,
                parentSpanId: runSpanId,
                component: 'agent-runner',
                operation: 'model.first_token',
                durationMs: now - entry.startTime,
                metadata: { turnIndex: turnIdx, kind: event.type },
              });
            }
          }
          break;
        }

        case 'thinking_delta': {
          // Never flood records or heartbeats on raw token deltas; only mark first_token once per turn.
          for (const [turnIdx, entry] of modelSpanByTurn) {
            if (!entry.firstTokenEmitted) {
              entry.firstTokenEmitted = true;
              emitRecord({
                level: 'debug',
                category: 'model',
                event: 'model.first_token',
                message: `First thinking delta received on turn ${turnIdx} in ${now - entry.startTime}ms.`,
                spanId: entry.spanId,
                parentSpanId: runSpanId,
                component: 'agent-runner',
                operation: 'model.first_token',
                durationMs: now - entry.startTime,
                metadata: { turnIndex: turnIdx, kind: event.type },
              });
            }
          }
          break;
        }

        case 'turn_end': {
          const entry = modelSpanByTurn.get(event.turnIndex);
          if (entry) {
            progressMonitor.recordModelTurnOutcome(entry.hadActionableOutput, now);
            upsertSpan(entry.spanId, 'model', `model.turn.${event.turnIndex}`, entry.startTime, 'ok', {
              endTime: now,
            });
            modelSpanByTurn.delete(event.turnIndex);
          }
          emitRecord({
            level: 'debug',
            category: 'model',
            event: 'model.turn_end',
            message: `Turn ${event.turnIndex} completed.`,
            spanId: entry?.spanId ?? runSpanId,
            parentSpanId: runSpanId,
            component: 'agent-runner',
            operation: 'model.turn_end',
            durationMs: entry ? now - entry.startTime : undefined,
            metadata: { turnIndex: event.turnIndex },
          });
          break;
        }

        case 'turn_stalled': {
          progressMonitor.recordTransition('model.turn_stalled', 'model_stream', {
            operation: `stream.attempt.${event.attempt}`,
            at: now,
          });
          emitRecord({
            level: 'warn',
            category: 'network',
            event: 'model.turn_stalled',
            message: `Provider stream stalled on attempt ${event.attempt} after ${event.stallMs}ms (partial=${String(event.partial)}).`,
            component: 'agent-runner',
            operation: 'model.stream',
            durationMs: event.stallMs,
            metadata: { attempt: event.attempt, stallMs: event.stallMs, partial: event.partial },
          });
          break;
        }

        case 'provider_retry': {
          progressMonitor.recordTransition('model.provider_retry', 'model_stream', {
            operation: `retry.attempt.${event.attempt}`,
            at: now,
          });
          emitRecord({
            level: 'warn',
            category: 'network',
            event: 'model.provider_retry',
            message: `Provider fault (${event.kind}); retrying attempt ${event.attempt} after ${event.waitMs}ms.`,
            component: 'agent-runner',
            operation: 'model.retry',
            durationMs: event.waitMs,
            metadata: { attempt: event.attempt, waitMs: event.waitMs, kind: event.kind },
          });
          break;
        }

        case 'watchdog_handoff': {
          activeProvider = event.handoff.to.provider;
          activeModel = event.handoff.to.model;
          progressMonitor.recordTransition('model.watchdog_handoff', 'model_stream', {
            operation: `failover:${event.handoff.to.provider}/${event.handoff.to.model}`,
            at: now,
          });
          emitRecord({
            level: 'warn',
            category: 'model',
            event: 'model.failover',
            message: `Watchdog failover from ${event.handoff.from.provider}/${event.handoff.from.model} to ${event.handoff.to.provider}/${event.handoff.to.model}: ${event.handoff.reason}`,
            component: 'watchdog',
            operation: 'model.failover',
            provider: event.handoff.to.provider,
            model: event.handoff.to.model,
            metadata: {
              from: event.handoff.from,
              to: event.handoff.to,
              changedFilesCount: event.handoff.changedFiles.length,
            },
          });
          break;
        }

        case 'model_stage': {
          activeProvider = event.provider;
          activeModel = event.model;
          const turnEntry = modelSpanByTurn.get(event.turnIndex);
          const spanId = turnEntry?.spanId ?? newSpanId();

          if (event.stage === 'request_start' || event.stage === 'stream_start') {
            awaitingContinuationCalls.clear();
            progressMonitor.recordTransition(`model.${event.stage}`, 'model_stream', {
              operation: `${event.provider}/${event.model}`,
              at: now,
            });
            if (!turnEntry) {
              modelSpanByTurn.set(event.turnIndex, {
                spanId,
                startTime: now,
                firstTokenEmitted: false,
                hadActionableOutput: false,
              });
              upsertSpan(spanId, 'stream', `model.${event.stage}`, now, 'running', {
                attributes: { provider: event.provider, model: event.model, turnIndex: event.turnIndex },
              });
            }
            emitRecord({
              level: 'debug',
              category: 'model',
              event: `model.${event.stage}`,
              message: `Model ${event.stage} (turn ${event.turnIndex}, ${event.provider}/${event.model}).`,
              spanId,
              parentSpanId: runSpanId,
              component: 'agent-runner',
              operation: `model.${event.stage}`,
              provider: event.provider,
              model: event.model,
              metadata: {
                turnIndex: event.turnIndex,
                attempt: event.attempt,
                messageCount: event.messageCount,
                toolCount: event.toolCount,
              },
            });
          } else if (event.stage === 'stream_end') {
            if (turnEntry) {
              upsertSpan(turnEntry.spanId, 'stream', `model.turn.${event.turnIndex}`, turnEntry.startTime, 'ok', {
                endTime: now,
                attributes: {
                  finishReason: event.finishReason ?? null,
                  usage: event.usage ?? null,
                },
              });
            }
            emitRecord({
              level: 'info',
              category: 'model',
              event: 'model.stream_end',
              message: `Model stream ended on turn ${event.turnIndex} (finishReason=${event.finishReason ?? 'none'}).`,
              spanId,
              parentSpanId: runSpanId,
              component: 'agent-runner',
              operation: 'model.stream_end',
              provider: event.provider,
              model: event.model,
              durationMs: event.durationMs ?? (turnEntry ? now - turnEntry.startTime : undefined),
              metadata: {
                turnIndex: event.turnIndex,
                finishReason: event.finishReason ?? null,
                usage: event.usage ?? null,
              },
            });
          } else if (event.stage === 'request_failed') {
            const category = classifyErrorCategory({
              httpStatus: event.httpStatus,
              branch: 'model',
              message: event.error,
            });
            const err = normalizeError(event.error ?? 'Model request failed', {
              httpStatus: event.httpStatus,
            });
            if (turnEntry) {
              upsertSpan(turnEntry.spanId, 'model', `model.turn.${event.turnIndex}`, turnEntry.startTime, 'error', {
                endTime: now,
                attributes: { error: err.message, httpStatus: event.httpStatus },
              });
            }
            emitRecord({
              level: 'error',
              category,
              event: 'model.request_failed',
              message: `Model request failed on turn ${event.turnIndex}: ${err.message}`,
              spanId,
              parentSpanId: runSpanId,
              component: 'agent-runner',
              operation: 'model.request',
              provider: event.provider,
              model: event.model,
              durationMs: event.durationMs,
              error: err,
              metadata: { turnIndex: event.turnIndex, attempt: event.attempt, httpStatus: event.httpStatus },
            });
          } else {
            emitRecord({
              level: event.stage === 'failover' || event.stage === 'retry_scheduled' ? 'warn' : 'debug',
              category: 'model',
              event: `model.${event.stage}`,
              message: `Model stage ${event.stage} on turn ${event.turnIndex}.`,
              spanId,
              parentSpanId: runSpanId,
              component: 'agent-runner',
              operation: `model.${event.stage}`,
              provider: event.provider,
              model: event.model,
              durationMs: event.durationMs,
              metadata: { turnIndex: event.turnIndex, attempt: event.attempt },
            });
          }
          break;
        }

        case 'tool_stage': {
          const contract = getToolContract(event.toolName);
          const effect = contract?.effects.kind ?? 'unknown';
          const stageKind = TOOL_STAGE_SPAN_KIND[event.stage] ?? 'tool';
          let toolEntry = toolSpanByCallId.get(event.callId);
          if (!toolEntry) {
            toolEntry = { spanId: newSpanId(), startTime: now, toolName: event.toolName };
            toolSpanByCallId.set(event.callId, toolEntry);
          }

          if (event.stage === 'parsed' && !event.isError && event.argsSummary?.hash) {
            progressMonitor.recordToolCallSignature(event.toolName, event.argsSummary.hash);
          }

          if (event.stage === 'detected' || event.stage === 'started') {
            if (!event.isError && event.toolName !== 'unknown') {
              const turnEntry = modelSpanByTurn.get(event.turnIndex);
              if (turnEntry) turnEntry.hadActionableOutput = true;
            }
            progressMonitor.recordTransition(
              `tool.${event.stage}`,
              event.stage === 'started' ? classifyToolStageKind(event.toolName) : 'model_stream',
              {
                operation: event.toolName,
                toolName: event.toolName,
                toolEffect: effect,
                argsHash: event.argsSummary?.hash ?? null,
                at: now,
              },
            );
            if (event.stage === 'started') {
              upsertSpan(toolEntry.spanId, 'tool', `tool.${event.toolName}`, now, 'running', {
                attributes: {
                  callId: event.callId,
                  protocol: event.protocol,
                  argsChars: event.argsSummary?.chars,
                },
              });
            }
          }

          if (event.stage === 'completed') {
            completedCalls.add(event.callId);
            closedToolCalls.add(event.callId);
            progressMonitor.recordTransition('tool.completed', classifyToolStageKind(event.toolName), {
              operation: event.toolName,
              toolName: event.toolName,
              toolEffect: effect,
              success: true,
              at: now,
            });
            upsertSpan(toolEntry.spanId, 'tool', `tool.${event.toolName}`, toolEntry.startTime, 'ok', {
              endTime: now,
              attributes: { attempts: event.attempts ?? 1 },
            });
          } else if (event.stage === 'failed') {
            closedToolCalls.add(event.callId);
            progressMonitor.recordToolFailure(event.toolName, event.error ?? 'tool failed', effect);
            upsertSpan(
              toolEntry.spanId,
              stageKind,
              `tool.${event.toolName}.${event.stage}`,
              toolEntry.startTime,
              event.failureClass === 'TIMEOUT' ? 'timeout' : 'error',
              {
                endTime: now,
                attributes: {
                  error: event.error,
                  validationStatus: event.validationStatus,
                  failureClass: event.failureClass,
                  ...(event.errorDetails ? {
                    errorCategory: event.errorDetails.category,
                    errorName: event.errorDetails.name,
                    errorCode: event.errorDetails.code ?? null,
                    retryable: event.errorDetails.retryable ?? null,
                    recoveryAction: event.errorDetails.recovery?.action ?? null,
                  } : {}),
                },
              },
            );
          } else if (event.stage === 'persisted') {
            persistedCalls.add(event.callId);
          } else if (event.stage === 'added_to_context') {
            persistedCalls.add(event.callId);
            awaitingContinuationCalls.add(event.callId);
            progressMonitor.markResultAddedToContext(now);
          } else if (event.stage === 'continuation_started') {
            awaitingContinuationCalls.clear();
            progressMonitor.markContinuationStarted(now);
          } else {
            // Sub-stage span for parse, resolve, validate, authorize, dispatch.
            const subSpanId = newSpanId();
            const subStatus: SpanStatus = event.isError ? 'error' : 'ok';
            upsertSpan(subSpanId, stageKind, `tool.${event.toolName}.${event.stage}`, now, subStatus, {
              parentSpanId: toolEntry.spanId,
              endTime: now,
              attributes: {
                callId: event.callId,
                validationStatus: event.validationStatus,
                protocol: event.protocol,
              },
            });
          }

          if (event.isError === true && event.stage !== 'failed') {
            earlierStageErroredCalls.add(event.callId);
          }
          // Avoid double-counting validation/auth failures as a second error incident at the terminal failed stage.
          const duplicateStageFailure = event.stage === 'failed' && earlierStageErroredCalls.has(event.callId);
          const isStageFailure = (event.isError === true || event.stage === 'failed') && !duplicateStageFailure;
          const level: DiagnosticLevel = isStageFailure
            ? 'error'
            : event.stage === 'completed' || event.stage === 'continuation_started' || duplicateStageFailure
              ? 'info'
              : 'debug';
          const normalizedErr = isStageFailure
            ? event.errorDetails ?? normalizeError(event.error ?? event.reason ?? `Tool failed at stage ${event.stage}`, {
                component: 'agent-runner',
                operation: `tool.${event.toolName}`,
                stage: event.stage,
                branch: 'tool',
                failureClass: event.failureClass,
                details: { toolName: event.toolName, toolCallId: event.callId, attempts: event.attempts },
              })
            : null;
          const classified = isStageFailure
            ? classifyErrorCategory({
                failureClass: event.failureClass,
                toolStage: event.stage,
                error: event.error,
                message: event.error,
              })
            : 'tool';
          const category: ErrorCategory = isStageFailure
            ? (classified === 'unknown' && normalizedErr?.category ? normalizedErr.category : classified)
            : 'tool';

          emitRecord({
            level,
            category,
            event: `tool.stage.${event.stage}`,
            message: isStageFailure || duplicateStageFailure
              ? `Tool "${event.toolName}" failed at stage ${event.stage}: ${normalizedErr?.message ?? event.error ?? 'error'}`
              : `Tool "${event.toolName}" stage: ${event.stage}.`,
            spanId: toolEntry.spanId,
            parentSpanId: runSpanId,
            component: 'tool-pipeline',
            operation: `tool.${event.stage}`,
            toolName: event.toolName,
            toolCallId: event.callId,
            toolStage: event.stage,
            durationMs: event.durationMs ?? (isStageFailure || duplicateStageFailure || event.stage === 'completed' ? now - toolEntry.startTime : undefined),
            error: normalizedErr,
            metadata: {
              turnIndex: event.turnIndex,
              rawToolName: event.rawToolName,
              protocol: event.protocol,
              validationStatus: event.validationStatus,
              attempts: event.attempts,
              argsSummary: event.argsSummary,
              reason: event.reason,
            },
          });
          break;
        }

        case 'tool_approval_required': {
          progressMonitor.recordTransition('tool.approval_required', 'approval_wait', {
            operation: event.call.toolName,
            toolName: event.call.toolName,
            at: now,
          });
          emitRecord({
            level: 'info',
            category: 'permission',
            event: 'tool.approval_required',
            message: `Approval requested for tool "${event.call.toolName}": ${event.reason}`,
            component: 'tool-pipeline',
            operation: 'tool.authorize',
            toolName: event.call.toolName,
            toolCallId: event.call.id,
            toolStage: 'authorized',
            metadata: { reason: event.reason },
          });
          break;
        }

        case 'plan_stage': {
          const isBudgetStop = event.stage === 'verification_failed'
            && (event.stopReason === 'budget'
              || event.stopReason === 'wrap_up'
              || event.stopReason === 'iterations'
              || event.stopReason === 'tool_calls');
          const isErr = event.stage === 'plan_update_failed' || (event.stage === 'verification_failed' && !isBudgetStop);
          const spanKind: SpanKind = event.stage.startsWith('verification_') ? 'verify' : 'plan';
          const spanStatus: SpanStatus = isErr
            ? 'error'
            : isBudgetStop
              ? (event.stopReason === 'wrap_up' ? 'cancelled' : 'timeout')
              : 'ok';
          const spanId = newSpanId();
          upsertSpan(spanId, spanKind, `plan.${event.stage}`, now, spanStatus, {
            endTime: now,
            attributes: {
              taskId: event.taskId,
              stepId: event.stepId,
              revision: event.revision,
              ...(event.stopReason ? { stopReason: event.stopReason } : {}),
            },
          });
          progressMonitor.recordTransition(`plan.${event.stage}`, spanKind === 'verify' ? 'verification' : 'plan_update', {
            operation: event.stepTitle ?? event.stage,
            at: now,
          });
          const detail = event.error ?? event.issues?.join('; ') ?? 'unknown';
          const stopSuffix = event.stopReason && event.stopReason !== 'done'
            ? ` (run stopped: ${event.stopReason})`
            : '';
          const stageMessage = event.stage === 'verification_failed'
            ? `Plan verification failed${stopSuffix}: ${detail}`
            : event.stage === 'plan_update_failed'
              ? `Plan update failed: ${detail}`
              : `Plan stage ${event.stage}${event.stepTitle ? ` (${event.stepTitle})` : ''}.`;
          emitRecord({
            level: isErr ? 'error' : isBudgetStop ? 'warn' : 'info',
            category: 'planning',
            event: `plan.${event.stage}`,
            message: stageMessage,
            spanId,
            parentSpanId: runSpanId,
            component: 'task-runtime',
            operation: `plan.${event.stage}`,
            error: isErr ? normalizeError(detail) : null,
            metadata: {
              taskId: event.taskId,
              stepId: event.stepId,
              stepTitle: event.stepTitle,
              revision: event.revision,
              issues: event.issues,
              ...(event.stopReason ? { stopReason: event.stopReason } : {}),
            },
          });
          break;
        }

        case 'context_compacted':
        case 'context_stage': {
          const stageName = event.type === 'context_compacted' ? 'compacted' : event.stage;
          const savedTokens = event.type === 'context_compacted' ? event.savedTokens : event.savedTokens;
          const tier = event.type === 'context_compacted' ? event.tier : event.tier;
          const spanId = newSpanId();
          upsertSpan(spanId, 'context', `context.${stageName}`, now, 'ok', {
            endTime: now,
            attributes: { tier, savedTokens },
          });
          emitRecord({
            level: stageName === 'budget_warning' ? 'warn' : stageName === 'budget_expanded' ? 'info' : 'debug',
            category: 'context',
            event: `context.${stageName}`,
            message:
              event.type === 'context_compacted'
                ? `Context compacted (tier ${event.tier}, saved ${event.savedTokens} tokens).`
                : `Context stage ${event.stage}${event.detail ? `: ${event.detail}` : ''}.`,
            spanId,
            parentSpanId: runSpanId,
            component: 'context-engine',
            operation: `context.${stageName}`,
            durationMs: event.type === 'context_stage' ? event.durationMs : undefined,
            metadata:
              event.type === 'context_stage'
                ? {
                    tokensBefore: event.tokensBefore,
                    tokensAfter: event.tokensAfter,
                    savedTokens: event.savedTokens,
                    tier: event.tier,
                    detail: event.detail,
                    ...(event.promptVersion ? { promptVersion: event.promptVersion } : {}),
                  }
                : { tier: event.tier, savedTokens: event.savedTokens },
          });
          break;
        }

        case 'run_stalled': {
          emitRecord({
            level: stallRecordLevel(event.classification),
            category: classifyErrorCategory({
              branch: event.classification === 'missing_continuation' ? 'continuation' : 'runtime',
              timedOut: event.classification === 'heartbeat_lost',
              message: event.evidence.join(' '),
            }),
            event: 'run.stalled',
            message: `Run stalled (${event.classification}): ${event.evidence.join(' ')}`,
            component: 'progress-monitor',
            operation: event.classification,
            durationMs: event.stalledMs,
            metadata: {
              classification: event.classification,
              stage: event.stage,
              evidence: event.evidence,
              action: event.action,
            },
          });
          break;
        }

        case 'run_telemetry': {
          const { telemetry } = event;
          const { budget, cancellation } = telemetry;
          emitRecord({
            level: event.status === 'cancelled' ? 'info' : 'warn',
            category: 'runtime',
            event: 'run.telemetry',
            message: event.status === 'cancelled'
              ? `Run stopped after ${budget.spent.iterations} iteration(s) and ${budget.spent.toolCalls} tool call(s); Stop reached execution in ${cancellation.latencyMs ?? 0}ms.`
              : `Run failed after ${budget.spent.iterations} iteration(s) and ${budget.spent.toolCalls} tool call(s).`,
            component: 'agent-runner',
            operation: `run.${event.status}`,
            durationMs: cancellation.latencyMs ?? undefined,
            metadata: {
              status: event.status,
              budget,
              loop: telemetry.loop,
              cancellation,
            },
          });
          break;
        }

        case 'recovery_attempt': {
          const spanId = newSpanId();
          const spanStatus: SpanStatus =
            event.outcome === 'recovered' ? 'ok' : event.outcome === 'selected' ? 'running' : 'error';
          upsertSpan(spanId, 'recovery', `recovery.${event.strategy}`, now, spanStatus, {
            endTime: event.outcome === 'selected' ? null : now,
            attributes: {
              failureClass: event.failureClass,
              strategy: event.strategy,
              outcome: event.outcome,
              nonIdempotentBlocked: event.nonIdempotentBlocked,
            },
          });
          emitRecord({
            level: event.outcome === 'failed' || event.outcome === 'stopped' ? 'warn' : 'info',
            category: 'recovery',
            event: 'recovery.attempt',
            message: `Recovery ${event.outcome} (${event.strategy} for ${event.failureClass}): ${event.reason}`,
            spanId,
            parentSpanId: runSpanId,
            component: 'recovery-controller',
            operation: event.strategy,
            toolName: event.toolName ?? null,
            recoveryAttempt: {
              at: now,
              failureClass: event.failureClass,
              strategy: event.strategy,
              fingerprint: event.fingerprint,
              outcome:
                event.outcome === 'selected'
                  ? 'skipped'
                  : event.outcome,
              reason: event.reason,
            },
            metadata: {
              failureClass: event.failureClass,
              strategy: event.strategy,
              fingerprint: event.fingerprint,
              outcome: event.outcome,
              nonIdempotentBlocked: event.nonIdempotentBlocked,
            },
          });
          break;
        }

        case 'task_progress': {
          progressMonitor.recordTransition(`task.${event.status}`, 'plan_update', {
            operation: event.title,
            at: now,
          });
          break;
        }

        case 'plan_updated': {
          progressMonitor.recordTransition('plan.updated', 'plan_update', {
            operation: `steps:${event.steps.length}`,
            at: now,
          });
          break;
        }

        default:
          break;
      }
    } catch {
      // Diagnostic bridge must never throw into the agent loop.
    }
  };

  return {
    traceContext,
    progressMonitor,
    startRun,
    finishRun,
    handleEvent,
  };
}

export function safeSummarizeArgs(args: unknown): ReturnType<typeof summarizePayload> {
  try {
    return summarizePayload(JSON.stringify(args ?? {}));
  } catch {
    return summarizePayload(String(args ?? ''));
  }
}

export function safeChildContext(parent: TraceContext, overrides?: Partial<Omit<TraceContext, 'traceId'>>): TraceContext {
  return childTraceContext(parent, overrides);
}
