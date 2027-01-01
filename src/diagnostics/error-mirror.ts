import { registerDiagnosticErrorMirror, type ErrorLogEntry, type ErrorLogInput, type ErrorSource } from '../lib/error-log';
import type { DiagnosticCollector } from './collector';
import { newSpanId, newTraceId } from './ids';
import type { DiagnosticLevel, ErrorCategory } from './types';

function mapSourceToCategory(source: ErrorSource): ErrorCategory {
  switch (source) {
    case 'api':
      return 'network';
    case 'storage':
      return 'persistence';
    default:
      return 'runtime';
  }
}

function mapSeverityToLevel(severity: ErrorLogEntry['severity']): DiagnosticLevel {
  switch (severity) {
    case 'fatal':
      return 'fatal';
    case 'warning':
      return 'warn';
    default:
      return 'error';
  }
}

export function registerErrorListener(collector: DiagnosticCollector | null): void {
  if (!collector) {
    registerDiagnosticErrorMirror(null);
    return;
  }

  registerDiagnosticErrorMirror((entry: ErrorLogEntry, input: ErrorLogInput) => {
    const ctx = entry.context ?? {};
    const traceId = typeof ctx.traceId === 'string' && ctx.traceId ? ctx.traceId : newTraceId();
    const runId = typeof ctx.runId === 'string' && ctx.runId ? ctx.runId : null;
    const category = mapSourceToCategory(entry.source);
    const level = mapSeverityToLevel(entry.severity);

    collector.record({
      level,
      category,
      event: `browser.uncaught.${entry.source}`,
      message: entry.message,
      traceId,
      spanId: newSpanId(),
      parentSpanId: null,
      runId,
      source: 'browser',
      component: `error-log:${entry.source}`,
      operation: input.source,
      fingerprint: `errlog_${entry.fingerprint}`,
      error: {
        name: entry.name,
        message: entry.message,
        ...(entry.stack ? { stack: entry.stack } : {}),
      },
      metadata: {
        errorLogId: entry.id,
        count: entry.count,
        firstSeenAt: entry.firstSeenAt,
        lastSeenAt: entry.lastSeenAt,
        ...(entry.context ? { context: entry.context } : {}),
      },
    });
  });
}
