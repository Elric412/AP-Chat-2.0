import type { FailureMechanism, Lesson, Weakness, WeaknessKind } from '../intelligence/types';
import { clampString, redactText } from './redact';
import type { ErrorCategory, IncidentRecord } from './types';

function mapCategoryToWeaknessKind(category: ErrorCategory): WeaknessKind {
  switch (category) {
    case 'validation':
      return 'invalid_arguments';
    case 'concurrency':
    case 'model':
    case 'network':
      return 'slow_runs';
    case 'planning':
      return 'verification_skipped';
    case 'context':
      return 'budget_exhausted';
    case 'recovery':
      return 'repeated_identical_calls';
    default:
      return 'tool_failure_rate';
  }
}

function mapCategoryToMechanism(category: ErrorCategory): FailureMechanism {
  switch (category) {
    case 'validation':
      return 'invalid_arguments';
    case 'protocol':
    case 'tool':
      return 'tool_misuse';
    case 'planning':
      return 'verification_skipped';
    case 'context':
      return 'budget_exhausted';
    case 'recovery':
      return 'repeated_retry';
    case 'network':
    case 'model':
      return 'provider_fault';
    default:
      return 'unknown';
  }
}

/**
 * Convert recurring diagnostic incidents into candidate RSI weakness signals.
 * Single unverified occurrences are excluded and no harness policy is mutated here.
 */
export function exportRecurringIncidentsForRsi(
  incidents: readonly IncidentRecord[],
  minOccurrences = 2,
): Weakness[] {
  const threshold = Math.max(2, minOccurrences);
  return incidents
    .filter((inc) => inc.occurrenceCount >= threshold && inc.status !== 'resolved')
    .map((inc) => {
      const severity: Weakness['severity'] =
        inc.severityScore >= 80 ? 'high' : inc.severityScore >= 50 ? 'medium' : 'low';
      const opportunities = Math.max(inc.occurrenceCount, inc.affectedRuns.length, threshold);
      return {
        id: `diag_wk_${inc.fingerprint}`,
        kind: mapCategoryToWeaknessKind(inc.category),
        signature: `${inc.category}:${inc.component}.${inc.operation}`,
        description: clampString(
          redactText(`[Diagnostics] ${inc.component}.${inc.operation} (${inc.occurrenceCount}x): ${inc.sampleMessage}`),
          240,
        ),
        occurrences: inc.occurrenceCount,
        opportunities,
        rate: Math.min(1, inc.occurrenceCount / opportunities),
        severity,
        categories: ['ops'],
        evidence: [...inc.affectedRuns, ...inc.affectedTraces].slice(0, 10),
      };
    });
}

/**
 * Produce a candidate Lesson only when an incident is resolved AND backed by a
 * verified runtime recovery. Always emits status='pending' for human/RSI review.
 */
export function extractVerifiedRecoveryCandidate(
  incident: IncidentRecord,
  scope = 'local',
): Lesson | null {
  if (incident.status !== 'resolved' || incident.verifiedRecovery !== true) {
    return null;
  }

  const winningAttempt = incident.linkedRecoveryAttempts.find((a) => a.outcome === 'recovered');
  if (!winningAttempt) {
    return null;
  }

  const now = Date.now();
  return {
    id: `diag_lesson_${incident.fingerprint}`,
    scope,
    kind: 'failure',
    signature: `diag:${incident.category}:${incident.component}.${incident.operation}`,
    mechanism: mapCategoryToMechanism(incident.category),
    observation: clampString(
      redactText(`Incident ${incident.title} occurred ${incident.occurrenceCount} time(s).`),
      240,
    ),
    rule: clampString(
      redactText(
        `When encountering ${incident.category} failures in ${incident.component}.${incident.operation}, prefer recovery strategy "${winningAttempt.strategy}" (${winningAttempt.reason ?? 'verified runtime recovery'}).`,
      ),
      300,
    ),
    trigger: {
      categories: ['ops'],
      keywords: [incident.component, incident.operation, incident.category].filter(Boolean),
    },
    evidence: [...incident.affectedRuns, ...incident.affectedTraces].slice(0, 10),
    occurrences: incident.occurrenceCount,
    confidence: Math.min(0.95, 0.55 + Math.min(0.4, incident.occurrenceCount * 0.08)),
    status: 'pending',
    appliedCount: 0,
    helpedCount: 0,
    hurtCount: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}
