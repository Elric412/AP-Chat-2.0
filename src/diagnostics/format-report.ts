import type { ErrorLogEntry } from '../lib/error-log';
import type { DiagnosticAssistResult } from './assist';
import type {
  UnifiedIncidentDetail,
  UnifiedRunDetail,
  UnifiedTraceDetail,
} from './client';
import {
  redactExportBundle,
  redactIncident,
  redactRecord,
  redactSpan,
  redactText,
} from './redact';
import type { DiagnosticRecord, IncidentRecord, SpanRecord } from './types';

/**
 * Copy text using the Clipboard API with a textarea fallback for iframe or
 * non-secure contexts where navigator.clipboard may be unavailable or denied.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const copied = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    textarea.remove();
    return copied;
  } catch {
    return false;
  }
}

export function formatDiagnosticRecordReport(record: DiagnosticRecord): string {
  const safe = redactRecord(record);
  return JSON.stringify(
    {
      id: safe.id,
      seq: safe.seq,
      timestamp: new Date(safe.timestamp).toISOString(),
      level: safe.level,
      category: safe.category,
      event: safe.event,
      message: safe.message,
      source: safe.source,
      component: safe.component,
      operation: safe.operation,
      traceId: safe.traceId,
      spanId: safe.spanId ?? null,
      parentSpanId: safe.parentSpanId ?? null,
      runId: safe.runId ?? null,
      fingerprint: safe.fingerprint ?? null,
      provider: safe.provider ?? null,
      model: safe.model ?? null,
      toolName: safe.toolName ?? null,
      toolStage: safe.toolStage ?? null,
      durationMs: safe.durationMs ?? null,
      error: safe.error ?? null,
      metadata: safe.metadata ?? null,
    },
    null,
    2,
  );
}

export function formatVisibleLogsReport(records: readonly DiagnosticRecord[]): string {
  const payload = redactExportBundle({
    exportedAt: new Date().toISOString(),
    count: records.length,
    records: records.map((rec) => redactRecord(rec)),
  });
  return JSON.stringify(payload, null, 2);
}

export function formatIncidentStackReport(incident: IncidentRecord): string {
  const safe = redactIncident(incident);
  const lines = [
    `[${safe.level.toUpperCase()}] ${safe.title}`,
    `Fingerprint: ${safe.fingerprint} | Category: ${safe.category} | Occurrences: ${safe.occurrenceCount}`,
    `Message: ${safe.sampleError?.message || safe.sampleMessage}`,
  ];
  const stack = safe.sampleError?.stack || safe.sampleStack;
  if (stack) {
    lines.push('', 'Stack trace:', stack);
  }
  return lines.join('\n');
}

export function formatIncidentReport(
  detail: UnifiedIncidentDetail,
  assistResult?: DiagnosticAssistResult | null,
): string {
  const safeIncident = redactIncident(detail.incident);
  const payload = redactExportBundle({
    exportedAt: new Date().toISOString(),
    incident: {
      ...safeIncident,
      firstSeenAt: new Date(safeIncident.firstSeenAt).toISOString(),
      lastSeenAt: new Date(safeIncident.lastSeenAt).toISOString(),
      resolvedAt: safeIncident.resolvedAt ? new Date(safeIncident.resolvedAt).toISOString() : null,
    },
    ...(assistResult ? { diagnosticAssist: assistResult } : {}),
    records: detail.records.map((rec) => redactRecord(rec)),
    spans: detail.spans.map((span) => redactSpan(span)),
  });
  return JSON.stringify(payload, null, 2);
}

export function formatRunReport(detail: UnifiedRunDetail): string {
  const payload = redactExportBundle({
    exportedAt: new Date().toISOString(),
    runId: detail.runId,
    summary: detail.summary,
    records: detail.records.map((rec) => redactRecord(rec)),
    spans: detail.spans.map((span) => redactSpan(span)),
  });
  return JSON.stringify(payload, null, 2);
}

export function formatSpanReport(span: SpanRecord): string {
  const safe = redactSpan(span);
  return JSON.stringify(
    {
      ...safe,
      startTimeIso: new Date(safe.startTime).toISOString(),
      endTimeIso: safe.endTime ? new Date(safe.endTime).toISOString() : null,
    },
    null,
    2,
  );
}

export function formatTraceReport(detail: UnifiedTraceDetail): string {
  const payload = redactExportBundle({
    exportedAt: new Date().toISOString(),
    traceId: detail.traceId,
    spanCount: detail.spans.length,
    recordCount: detail.records.length,
    spans: detail.spans.map((span) => redactSpan(span)),
    records: detail.records.map((rec) => redactRecord(rec)),
  });
  return JSON.stringify(payload, null, 2);
}

export function formatErrorLogEntryReport(entry: ErrorLogEntry): string {
  const payload = redactExportBundle({
    exportedAt: new Date().toISOString(),
    id: entry.id,
    fingerprint: entry.fingerprint,
    severity: entry.severity,
    source: entry.source,
    name: entry.name,
    message: redactText(entry.message),
    count: entry.count,
    firstSeenAt: new Date(entry.firstSeenAt).toISOString(),
    lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
    ...(entry.stack ? { stack: redactText(entry.stack) } : {}),
    ...(entry.context ? { context: entry.context } : {}),
  });
  return JSON.stringify(payload, null, 2);
}

export function formatFullDiagnosticsReport(
  unifiedBundle: Record<string, unknown>,
  errorLogReportJson?: string,
): string {
  let browserErrorLog: unknown = null;
  if (errorLogReportJson) {
    try {
      browserErrorLog = JSON.parse(errorLogReportJson);
    } catch {
      browserErrorLog = null;
    }
  }

  const combined = redactExportBundle({
    ...unifiedBundle,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
    ...(browserErrorLog ? { browserErrorLog } : {}),
  });
  return JSON.stringify(combined, null, 2);
}
