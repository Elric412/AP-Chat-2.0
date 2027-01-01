import { clampString, redactMetadata, redactNormalizedError, redactText, redactValue } from './redact';
import type {
  DiagnosticRecord,
  IncidentRecord,
  LinkedRecoveryAttempt,
  RunSummary,
  SpanRecord,
} from './types';

export interface DiagnosticEvidenceBundle {
  fingerprint: string;
  incident: Pick<
    IncidentRecord,
    | 'fingerprint'
    | 'category'
    | 'level'
    | 'severityScore'
    | 'title'
    | 'component'
    | 'operation'
    | 'occurrenceCount'
    | 'firstSeenAt'
    | 'lastSeenAt'
    | 'status'
    | 'sampleMessage'
    | 'sampleError'
    | 'rootCauseTiers'
  >;
  timeline: Array<
    Pick<
      DiagnosticRecord,
      | 'id'
      | 'timestamp'
      | 'level'
      | 'category'
      | 'event'
      | 'message'
      | 'component'
      | 'operation'
      | 'provider'
      | 'model'
      | 'toolName'
      | 'toolStage'
      | 'durationMs'
      | 'error'
    >
  >;
  failingSpans: Array<
    Pick<SpanRecord, 'spanId' | 'parentSpanId' | 'kind' | 'name' | 'status' | 'durationMs' | 'attributes'>
  >;
  recoveryAttempts: LinkedRecoveryAttempt[];
  relatedRuns: Array<Pick<RunSummary, 'runId' | 'traceId' | 'status' | 'errorCount' | 'stalled' | 'provider' | 'model'>>;
}

export interface DiagnosticAssistResult {
  fingerprint: string;
  confirmedObservations: string[];
  stronglySupportedCauses: string[];
  plausibleHypotheses: string[];
  suggestedActions: string[];
  usedModel: boolean;
}

export interface BuildEvidenceBundleInput {
  incident: IncidentRecord;
  records: readonly DiagnosticRecord[];
  spans?: readonly SpanRecord[];
  relatedRuns?: readonly RunSummary[];
}

const MAX_TIMELINE_ITEMS = 30;
const MAX_SPAN_ITEMS = 30;
const MAX_RELATED_RUNS = 10;

export function buildEvidenceBundle(input: BuildEvidenceBundleInput): DiagnosticEvidenceBundle {
  const { incident } = input;
  const sortedRecords = [...input.records]
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_TIMELINE_ITEMS);

  const failingSpans = [...(input.spans ?? [])]
    .filter((s) => s.status === 'error' || s.status === 'timeout' || s.status === 'cancelled')
    .slice(-MAX_SPAN_ITEMS);

  const relatedRuns = [...(input.relatedRuns ?? [])].slice(0, MAX_RELATED_RUNS);

  const bundle: DiagnosticEvidenceBundle = {
    fingerprint: incident.fingerprint,
    incident: {
      fingerprint: incident.fingerprint,
      category: incident.category,
      level: incident.level,
      severityScore: incident.severityScore,
      title: clampString(redactText(incident.title), 240),
      component: incident.component,
      operation: incident.operation,
      occurrenceCount: incident.occurrenceCount,
      firstSeenAt: incident.firstSeenAt,
      lastSeenAt: incident.lastSeenAt,
      status: incident.status,
      sampleMessage: clampString(redactText(incident.sampleMessage), 600),
      ...(incident.sampleError ? { sampleError: redactNormalizedError(incident.sampleError) } : {}),
      ...(incident.rootCauseTiers
        ? { rootCauseTiers: redactValue(incident.rootCauseTiers) as IncidentRecord['rootCauseTiers'] }
        : {}),
    },
    timeline: sortedRecords.map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      level: r.level,
      category: r.category,
      event: r.event,
      message: clampString(redactText(r.message), 400),
      component: r.component,
      operation: r.operation,
      provider: r.provider ?? null,
      model: r.model ?? null,
      toolName: r.toolName ?? null,
      toolStage: r.toolStage ?? null,
      durationMs: r.durationMs ?? null,
      ...(r.error ? { error: redactNormalizedError(r.error) } : {}),
    })),
    failingSpans: failingSpans.map((s) => ({
      spanId: s.spanId,
      parentSpanId: s.parentSpanId ?? null,
      kind: s.kind,
      name: s.name,
      status: s.status,
      durationMs: s.durationMs ?? null,
      ...(s.attributes ? { attributes: redactMetadata(s.attributes) } : {}),
    })),
    recoveryAttempts: redactValue(incident.linkedRecoveryAttempts.slice(-15)) as LinkedRecoveryAttempt[],
    relatedRuns: relatedRuns.map((r) => ({
      runId: r.runId,
      traceId: r.traceId,
      status: r.status,
      errorCount: r.errorCount,
      stalled: r.stalled,
      provider: r.provider ?? null,
      model: r.model ?? null,
    })),
  };

  return redactValue(bundle) as DiagnosticEvidenceBundle;
}

function defaultActionsForIncident(bundle: DiagnosticEvidenceBundle): string[] {
  const actions: string[] = [];
  switch (bundle.incident.category) {
    case 'protocol':
      actions.push('Inspect tool_stage:parsed records and adjust tool schema instructions or fallback parser.');
      break;
    case 'validation':
      actions.push('Compare model-supplied arguments against the registered tool JSON schema.');
      break;
    case 'permission':
      actions.push('Verify provider API keys/credentials and approval policy rules for the failing tool.');
      break;
    case 'network':
      actions.push('Check upstream provider status, rate limits, and retry backoff timings.');
      break;
    case 'continuation':
      actions.push('Inspect spans between tool.added_to_context and model.continuation_started.');
      break;
    case 'persistence':
      actions.push('Inspect local IndexedDB/SQLite storage availability and disk quota.');
      break;
    case 'planning': {
      const msg = bundle.incident.sampleMessage.toLowerCase();
      if (msg.includes('stale_revision') || msg.includes('unobserved_file') || msg.includes('partial_observation')) {
        actions.push('Read the file with read_file to obtain the exact current revision token, or omit expected_revision when creating a new file.');
      } else if (/\(run stopped:\s*(?:budget|wrap_up|iterations|tool_calls|stuck)\)/i.test(msg)) {
        actions.push('Resume from the remaining plan steps or increase the run budget/turn limit.');
      } else if (msg.includes('was never completed') || msg.includes('never ran')) {
        actions.push('Ensure update_plan marks every step "done" or "blocked" before ending the run, or skip update_plan for pure design/prose answers.');
      } else if (msg.includes('no evidence')) {
        actions.push('Execute verifiable tool work while the target step is active before marking it "done".');
      } else {
        actions.push('Review plan_stage transitions and verification failure reasons on the linked run.');
      }
      break;
    }
    default:
      actions.push(`Inspect trace ${bundle.relatedRuns[0]?.traceId ?? '(none)'} around ${bundle.incident.component}.${bundle.incident.operation}.`);
      break;
  }
  return actions;
}

export async function investigateIncident(
  bundle: DiagnosticEvidenceBundle,
  options?: { runner?: (prompt: string) => Promise<string> },
): Promise<DiagnosticAssistResult> {
  const confirmedObservations: string[] = [];
  const stronglySupportedCauses: string[] = [];
  const plausibleHypotheses: string[] = [];

  for (const item of bundle.incident.rootCauseTiers ?? []) {
    const clean = clampString(redactText(item.summary), 300);
    if (item.tier === 'confirmed') confirmedObservations.push(clean);
    else if (item.tier === 'supported') stronglySupportedCauses.push(clean);
    else plausibleHypotheses.push(clean);
  }

  if (confirmedObservations.length === 0) {
    confirmedObservations.push(
      `Observed ${bundle.incident.category} failure in ${bundle.incident.component}.${bundle.incident.operation}: ${bundle.incident.sampleMessage}`,
    );
  }

  for (const span of bundle.failingSpans.slice(0, 5)) {
    confirmedObservations.push(
      `Span "${span.name}" (${span.kind}) ended with status=${span.status}${span.durationMs !== null ? ` in ${span.durationMs}ms` : ''}.`,
    );
  }

  if (bundle.incident.occurrenceCount > 1 && stronglySupportedCauses.length === 0) {
    stronglySupportedCauses.push(
      `Pattern recurred ${bundle.incident.occurrenceCount} times across ${bundle.relatedRuns.length || 1} run(s).`,
    );
  }

  const suggestedActions = defaultActionsForIncident(bundle);
  let usedModel = false;

  if (options?.runner) {
    const prompt = [
      'You are an engineering diagnostics investigator analyzing a redacted evidence bundle.',
      'Rules: Do NOT invent facts outside the bundle. Provide concise plausible hypotheses and concrete inspection actions.',
      'Return JSON with keys: {"hypotheses": string[], "actions": string[]}.',
      JSON.stringify(bundle),
    ].join('\n\n');

    try {
      const raw = await options.runner(prompt);
      const safeRaw = redactText(raw).trim();
      usedModel = true;

      // Model output is strictly quarantined in hypotheses/actions and never promoted to confirmed/supported.
      const jsonMatch = safeRaw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as { hypotheses?: unknown; actions?: unknown };
          if (Array.isArray(parsed.hypotheses)) {
            for (const h of parsed.hypotheses.slice(0, 5)) {
              if (typeof h === 'string' && h.trim()) {
                plausibleHypotheses.push(clampString(redactText(h.trim()), 300));
              }
            }
          }
          if (Array.isArray(parsed.actions)) {
            for (const a of parsed.actions.slice(0, 5)) {
              if (typeof a === 'string' && a.trim()) {
                suggestedActions.unshift(clampString(redactText(a.trim()), 300));
              }
            }
          }
        } catch {
          if (safeRaw) plausibleHypotheses.push(clampString(safeRaw, 400));
        }
      } else if (safeRaw) {
        plausibleHypotheses.push(clampString(safeRaw, 400));
      }
    } catch {
      // Model assist is best-effort; deterministic evidence remains valid.
    }
  }

  return {
    fingerprint: bundle.fingerprint,
    confirmedObservations: [...new Set(confirmedObservations)],
    stronglySupportedCauses: [...new Set(stronglySupportedCauses)],
    plausibleHypotheses: [...new Set(plausibleHypotheses)],
    suggestedActions: [...new Set(suggestedActions)],
    usedModel,
  };
}
