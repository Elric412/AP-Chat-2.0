import { computeFingerprint } from './fingerprint';
import { clampString, MAX_MESSAGE_CHARS, redactIncident } from './redact';
import type {
  DiagnosticLevel,
  DiagnosticRecord,
  ErrorCategory,
  IncidentRecord,
  LinkedRecoveryAttempt,
  RootCauseEvidenceItem,
} from './types';

const MAX_AFFECTED_ITEMS = 50;
const MAX_RECOVERY_LINKS = 25;

export function scoreIncidentSeverity(
  level: DiagnosticLevel,
  occurrenceCount: number,
  category: ErrorCategory,
): number {
  const base = level === 'fatal' ? 90 : level === 'error' ? 60 : level === 'warn' ? 30 : 10;
  const freqBoost = Math.min(20, Math.floor(Math.log2(Math.max(1, occurrenceCount)) * 5));
  const catBoost =
    category === 'persistence' || category === 'permission' || category === 'continuation' ? 8 : 0;
  return Math.min(100, base + freqBoost + catBoost);
}

export function deriveRootCauseTiers(
  incident: Pick<IncidentRecord, 'category' | 'component' | 'operation' | 'occurrenceCount' | 'affectedRuns' | 'linkedRecoveryAttempts' | 'sampleError' | 'sampleMessage'>,
  relatedRecords: readonly DiagnosticRecord[] = [],
): RootCauseEvidenceItem[] {
  const items: RootCauseEvidenceItem[] = [];
  const err = incident.sampleError;
  const relatedIds = relatedRecords.slice(0, 8).map((r) => r.id);

  // Confirmed tier: directly observed runtime facts from the error/stage records.
  if (err?.failureClass) {
    items.push({
      tier: 'confirmed',
      summary: `Deterministic runtime classification observed ${err.failureClass} in ${incident.component}.${incident.operation}.`,
      evidenceIds: relatedIds,
      category: incident.category,
      confidence: 1.0,
    });
  }
  if (err?.httpStatus !== undefined) {
    items.push({
      tier: 'confirmed',
      summary: `Upstream HTTP status ${err.httpStatus} recorded on ${incident.operation}.`,
      evidenceIds: relatedIds,
      category: incident.category,
      confidence: 1.0,
    });
  }
  const failedStages = [...new Set(relatedRecords.map((r) => r.toolStage).filter(Boolean))];
  if (failedStages.length > 0) {
    items.push({
      tier: 'confirmed',
      summary: `Tool pipeline failed at stage: ${failedStages.join(', ')}.`,
      evidenceIds: relatedIds,
      category: incident.category,
      confidence: 1.0,
    });
  }
  if (items.length === 0) {
    items.push({
      tier: 'confirmed',
      summary: `Observed ${incident.category} failure in ${incident.component}.${incident.operation}: ${clampString(incident.sampleMessage, 180)}`,
      evidenceIds: relatedIds,
      category: incident.category,
      confidence: 0.95,
    });
  }

  // Supported tier: cross-run correlation and recovery outcome patterns.
  if (incident.occurrenceCount >= 2) {
    items.push({
      tier: 'supported',
      summary: `Recurring defect observed ${incident.occurrenceCount} times across ${incident.affectedRuns.length} run(s).`,
      evidenceIds: relatedIds,
      category: incident.category,
      confidence: 0.8,
    });
  }
  if (incident.linkedRecoveryAttempts.length > 0) {
    const recovered = incident.linkedRecoveryAttempts.filter((a) => a.outcome === 'recovered').length;
    const total = incident.linkedRecoveryAttempts.length;
    items.push({
      tier: 'supported',
      summary: `Recovery was attempted ${total} time(s); ${recovered} succeeded.`,
      evidenceIds: relatedIds,
      category: 'recovery',
      confidence: 0.85,
    });
  }

  // Hypothesis tier: actionable engineering inference, never presented as proven fact.
  items.push({
    tier: 'hypothesis',
    summary: err?.failureClass === 'EXECUTION_FAILURE'
      // A failing script is not a defective tool. Saying so here stops the
      // incident from pointing the reader at the tool implementation.
      ? 'The executed code or command ran and failed; change the code or command rather than retrying it unchanged.'
      : err?.failureClass === 'PRECONDITION_MISSING'
        ? 'A file mutation precondition failed (stale revision, missing file read, or invalid expected_revision token). Read the file for its current revision or omit expected_revision for a new file.'
        : hypothesisForCategory(incident.category, incident.component, incident.sampleMessage),
    evidenceIds: relatedIds,
    category: incident.category,
    confidence: 0.55,
  });

  return items;
}

function hypothesisForCategory(category: ErrorCategory, component: string, message: string): string {
  switch (category) {
    case 'protocol':
      return `Model output likely violated tool-call framing or JSON schema expectations in ${component}.`;
    case 'validation':
      return 'Tool arguments did not match the declared tool schema or referenced an unavailable tool.';
    case 'permission':
      return 'Missing/invalid credentials, expired token, or denied user approval blocked execution.';
    case 'network':
      return 'Transient upstream rate limit, timeout, or connectivity drop interrupted the provider request.';
    case 'continuation':
      return 'A tool result was produced or persisted, but the follow-up model turn did not resume cleanly.';
    case 'persistence':
      return 'Local storage (IndexedDB/SQLite) write or quota check failed during state persistence.';
    case 'planning': {
      const lower = message.toLowerCase();
      if (lower.includes('stale_revision') || lower.includes('unobserved_file') || lower.includes('partial_observation')) {
        return 'A file mutation precondition failed (stale revision, missing file read, or invalid expected_revision token). Read the file for its current revision or omit expected_revision for a new file.';
      }
      const stopMatch = /\(run stopped:\s*([a-z_]+)\)/i.exec(message);
      if (stopMatch) {
        return `The run stopped early (${stopMatch[1]}) before all plan steps were completed and verified.`;
      }
      if (lower.includes('was never completed') || lower.includes('never ran')) {
        return 'Model delivered a final answer while plan steps remained active or pending without closing them via update_plan.';
      }
      if (lower.includes('no evidence')) {
        return 'Plan steps were marked done without verifiable tool execution evidence during those steps.';
      }
      if (lower.includes('dropped from the plan')) {
        return 'A re-plan removed an active, failed, or unevidenced step before completion.';
      }
      return 'Plan state transition or post-mutation verification failed against expected step preconditions.';
    }
    case 'context':
      return 'Prompt or transcript exceeded model context budget or compaction could not shrink within reserve.';
    case 'concurrency':
      return 'Concurrent execution or resource lease contention delayed or blocked progress.';
    case 'model':
      return `Provider model failed or stalled while streaming response (${clampString(message, 100)}).`;
    case 'tool':
      return 'Tool implementation threw an error or timed out inside its execution boundary.';
    default:
      return `Inspect the correlated trace spans around ${component} to isolate the failing branch.`;
  }
}

export function appendBoundedUnique(list: readonly string[], item: string | null | undefined, max: number): string[] {
  if (!item) return [...list];
  if (list.includes(item)) return [...list];
  const next = [...list, item];
  return next.length > max ? next.slice(next.length - max) : next;
}

export function createOrUpdateIncident(
  existing: IncidentRecord | null,
  record: DiagnosticRecord,
  recoveryAttempt?: LinkedRecoveryAttempt,
): IncidentRecord {
  const fingerprint =
    record.fingerprint ??
    computeFingerprint({
      category: record.category,
      component: record.component,
      operation: record.operation,
      errorName: record.error?.name,
      message: record.message,
      toolName: record.toolName,
      failureClass: record.error?.failureClass,
    });

  if (!existing) {
    const base: IncidentRecord = {
      fingerprint,
      category: record.category,
      level: record.level,
      severityScore: scoreIncidentSeverity(record.level, 1, record.category),
      title: clampString(`${record.component}.${record.operation}: ${record.message}`, 240),
      component: record.component,
      operation: record.operation,
      firstSeenAt: record.timestamp,
      lastSeenAt: record.timestamp,
      occurrenceCount: 1,
      affectedRuns: record.runId ? [record.runId] : [],
      affectedTraces: record.traceId ? [record.traceId] : [],
      affectedComponents: [record.component],
      status: 'open',
      sampleMessage: clampString(record.message, MAX_MESSAGE_CHARS),
      ...(record.error?.stack ? { sampleStack: record.error.stack } : {}),
      ...(record.error ? { sampleError: record.error } : {}),
      linkedRecoveryAttempts: recoveryAttempt ? [recoveryAttempt] : [],
      userId: record.userId ?? null,
      source: record.source,
      verifiedRecovery: recoveryAttempt?.outcome === 'recovered' ? true : undefined,
    };
    base.rootCauseTiers = deriveRootCauseTiers(base, [record]);
    return redactIncident(base);
  }

  const occurrenceCount = existing.occurrenceCount + 1;
  const level: DiagnosticLevel =
    record.level === 'fatal' || existing.level === 'fatal'
      ? 'fatal'
      : record.level === 'error' || existing.level === 'error'
        ? 'error'
        : record.level;

  const linkedRecoveryAttempts = recoveryAttempt
    ? [...existing.linkedRecoveryAttempts, recoveryAttempt].slice(-MAX_RECOVERY_LINKS)
    : existing.linkedRecoveryAttempts;

  const updated: IncidentRecord = {
    ...existing,
    level,
    severityScore: scoreIncidentSeverity(level, occurrenceCount, existing.category),
    lastSeenAt: Math.max(existing.lastSeenAt, record.timestamp),
    occurrenceCount,
    affectedRuns: appendBoundedUnique(existing.affectedRuns, record.runId, MAX_AFFECTED_ITEMS),
    affectedTraces: appendBoundedUnique(existing.affectedTraces, record.traceId, MAX_AFFECTED_ITEMS),
    affectedComponents: appendBoundedUnique(existing.affectedComponents, record.component, 20),
    // Re-open if a previously resolved defect recurs.
    status: existing.status === 'resolved' ? 'open' : existing.status,
    sampleMessage: clampString(record.message, MAX_MESSAGE_CHARS),
    ...(record.error?.stack ? { sampleStack: record.error.stack } : {}),
    ...(record.error ? { sampleError: record.error } : {}),
    linkedRecoveryAttempts,
    ...(recoveryAttempt?.outcome === 'recovered' ? { verifiedRecovery: true } : {}),
  };
  updated.rootCauseTiers = deriveRootCauseTiers(updated, [record]);
  return redactIncident(updated);
}
