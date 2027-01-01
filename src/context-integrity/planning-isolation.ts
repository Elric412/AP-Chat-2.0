/**
 * Control-plane / content-plane boundary.
 *
 * Orchestration metadata (partition decisions, planner summaries, acceptance
 * oracles, verification state) is control plane: it may steer execution but
 * must never enter a content prompt as domain knowledge or reach a user-facing
 * answer. This module sanitizes planning data before it goes downstream and
 * detects/removes internal metadata that leaked into generated text.
 */

import type { TaskIntent } from './types';

/** Terms that only make sense inside the orchestration control plane. */
const CONTROL_PLANE_PATTERNS: ReadonlyArray<{ id: string; regex: RegExp }> = [
  { id: 'width-one', regex: /\bwidth[- ]one\b/i },
  { id: 'oqr', regex: /\bOQR\b/ },
  { id: 'planning-context-summary', regex: /\bplanning\s+context\s+summary\b/i },
  { id: 'acceptance-oracle', regex: /\bacceptance\s+oracles?\b/i },
  { id: 'planning-oracle', regex: /\b(?:planning|execution)\s+oracle\b/i },
  { id: 'oracle-set', regex: /\boracle\s*set\b/i },
  { id: 'spec-digest', regex: /\bspec\s+digest\b/i },
  { id: 'partition-decision', regex: /\bpartition(?:ing)?\s+(?:decision|kind|reason)\b/i },
  { id: 'exploration-summary', regex: /\bexploration\s+summary\b/i },
  { id: 'fallback-roster', regex: /\b(?:fallback|specialist)\s+roster\b/i },
  { id: 'task-graph', regex: /\btask\s+graph\b/i },
  { id: 'subtask-status', regex: /\bsub-?task\s+(?:id|result|status|aggregate)\b/i },
  { id: 'verification-state', regex: /\bverification\s+(?:state|status|evaluation|verdict)\b/i },
  { id: 'finalization-state', regex: /\bfinalization\s+(?:state|status|summary)\b/i },
  { id: 'verification-evaluation-completed', regex: /\bverification\s+evaluation\s+completed\b/i },
  { id: 'conservative-fallback', regex: /\bconservative\s+(?:width[- ]one\s+)?fallback\b/i },
  { id: 'planner-internal', regex: /\b(?:planner|orchestrator)\s+(?:summary|decision|metadata|output)\b/i },
];

/** Diagnostics footer markers the runtime appends to a run's final answer. */
const DIAGNOSTIC_FOOTER_PATTERNS: ReadonlyArray<{ id: string; regex: RegExp }> = [
  { id: 'footer.finalization', regex: /^\s*(?:\*\*)?Finalization(?:\*\*)?\s*:/i },
  { id: 'footer.verification', regex: /^\s*(?:\*\*)?Verification(?:\*\*)?\s*:/i },
  { id: 'footer.incomplete', regex: /^\s*(?:\*\*)?Incomplete(?:\*\*)?\s*:/i },
  { id: 'footer.incomplete-work', regex: /^\s*(?:\*\*)?Incomplete work(?:\*\*)?\s*:/i },
  { id: 'footer.claim-integrity', regex: /^\s*(?:\*\*)?Claim integrity(?:\*\*)?\s*:/i },
  { id: 'footer.citations-checked', regex: /^\s*(?:\*\*)?Citations checked(?:\*\*)?\s*:/i },
  { id: 'footer.unverified-work', regex: /^\s*(?:\*\*)?Unverified or incomplete work/i },
  { id: 'footer.completed-work', regex: /^\s*(?:\*\*)?Completed work(?:\*\*)?\s*:/i },
  { id: 'footer.finalizer', regex: /^\s*(?:\*\*)?Finalizer(?:\*\*)?\s*:/i },
  { id: 'footer.bracket-written', regex: /^\s*\[(?:just\s+)?(?:written|drafted)[^\]\n]*\]\s*$/i },
  { id: 'footer.bracket-no-tool', regex: /^\s*\[no\s+tool\s+calls?[^\]\n]*\]\s*$/i },
];

/**
 * Bracketed control commentary that models sometimes append to an answer
 * (for example `[Just written; no tool calls required.]`). It is never part
 * of a deliverable, whether it lands on its own line or at the end of prose.
 */
const BRACKETED_META_COMMENTARY_PATTERNS: ReadonlyArray<{ id: string; regex: RegExp }> = [
  {
    id: 'meta.bracket-written-no-tool',
    regex: /\s*\[(?:just\s+)?(?:written|drafted)[^\]\n]{0,120}\]\s*/gi,
  },
  {
    id: 'meta.bracket-no-tool',
    regex: /\s*\[(?:no\s+tool\s+calls?|no\s+tools?|tool[\s_-]?calls?)\s*(?:were\s+)?(?:required|needed|used|made)?[^\]\n]{0,60}\]\s*/gi,
  },
  {
    id: 'meta.bracket-internal-ref',
    regex: /\s*\[(?:(?:run|task|agent|conversation)\s*(?:id)?|execution\s+budget|tokens?\s+used|internal\s+(?:trace|diagnostics?))\s*[:=][^\]\n]{1,120}\]\s*/gi,
  },
];

export interface LeakMatch {
  readonly id: string;
  readonly match: string;
}

export function findControlPlaneTerms(text: string): LeakMatch[] {
  const matches: LeakMatch[] = [];
  for (const pattern of CONTROL_PLANE_PATTERNS) {
    const match = pattern.regex.exec(text);
    if (match) matches.push({ id: pattern.id, match: match[0] });
  }
  return matches;
}

export function findDiagnosticFooterMarkers(text: string): LeakMatch[] {
  const matches: LeakMatch[] = [];
  for (const line of text.split(/\r?\n/)) {
    for (const pattern of DIAGNOSTIC_FOOTER_PATTERNS) {
      const match = pattern.regex.exec(line);
      if (match) matches.push({ id: pattern.id, match: line.trim().slice(0, 120) });
    }
  }
  for (const pattern of BRACKETED_META_COMMENTARY_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text)) !== null) {
      matches.push({ id: pattern.id, match: match[0].trim().slice(0, 120) });
      if (match[0].length === 0) pattern.regex.lastIndex += 1;
    }
  }
  return matches;
}

export function containsInternalMetadata(text: string): boolean {
  return findControlPlaneTerms(text).length > 0 || findDiagnosticFooterMarkers(text).length > 0;
}

/**
 * Sanitize a planner summary before it could be shown anywhere downstream.
 * Returns an empty string when the summary is orchestration terminology only.
 */
export function sanitizePlanningSummary(summary: string | undefined | null): string {
  const trimmed = (summary ?? '').trim();
  if (!trimmed) return '';
  if (containsInternalMetadata(trimmed)) return '';
  // A planner summary is never a requirement; keep it short and declarative.
  return trimmed.length > 280 ? `${trimmed.slice(0, 277)}…` : trimmed;
}

/**
 * Acceptance criteria are for verification only. Drop entries that describe
 * orchestration mechanics rather than the user's outcome.
 */
export function sanitizeAcceptanceCriteria(criteria: readonly string[] | undefined): string[] {
  if (!criteria) return [];
  const out: string[] = [];
  for (const criterion of criteria) {
    const trimmed = criterion.trim();
    if (!trimmed) continue;
    if (containsInternalMetadata(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

/**
 * Remove control-plane sentences and diagnostic footers from generated text.
 *
 * Only sentences/lines that carry internal metadata are touched; ordinary
 * prose is preserved verbatim. Returns the cleaned text and what was removed
 * so tests and telemetry can assert the scrub actually ran.
 */
export function scrubInternalMetadata(
  input: string,
  options: { readonly intent?: TaskIntent; readonly stripDiagnosticFooters?: boolean } = {},
): { text: string; removed: string[] } {
  if (!input) return { text: input, removed: [] };
  const removed: string[] = [];
  const stripFooters = options.stripDiagnosticFooters ?? true;

  // Split into lines so markdown structure survives.
  const lines = input.split(/\r?\n/);
  const keptLines: string[] = [];

  for (const line of lines) {
    if (stripFooters && DIAGNOSTIC_FOOTER_PATTERNS.some((pattern) => pattern.regex.test(line))) {
      removed.push(line.trim());
      continue;
    }
    let workingLine = line;
    if (stripFooters) {
      for (const pattern of BRACKETED_META_COMMENTARY_PATTERNS) {
        pattern.regex.lastIndex = 0;
        workingLine = workingLine.replace(pattern.regex, (matched) => {
          removed.push(matched.trim());
          return '';
        });
      }
      if (workingLine.trim().length === 0 && line.trim().length > 0) continue;
    }
    if (!CONTROL_PLANE_PATTERNS.some((pattern) => pattern.regex.test(workingLine))) {
      keptLines.push(workingLine);
      continue;
    }
    // Remove only the offending sentences inside a mixed line.
    const sentences = workingLine.match(/[^.!?]+[.!?]*/g) ?? [workingLine];
    const keptSentences: string[] = [];
    for (const sentence of sentences) {
      if (CONTROL_PLANE_PATTERNS.some((pattern) => pattern.regex.test(sentence))) {
        removed.push(sentence.trim());
      } else {
        keptSentences.push(sentence);
      }
    }
    const rebuilt = keptSentences.join('').trimEnd();
    if (rebuilt.trim().length > 0) keptLines.push(rebuilt);
  }

  // Collapse the separator left behind by removed footer blocks.
  let text = keptLines.join('\n');
  text = text.replace(/\n{3,}/g, '\n\n').replace(/\n+---\s*$/g, '').trimEnd();
  if (removed.length > 0 && text.trim().length === 0) {
    // Everything was internal; return empty rather than a bare separator.
    text = '';
  }
  return { text, removed };
}

/**
 * Verify that a prompt/instruction handed to a content agent contains no
 * control-plane leakage. Used by tests and by the orchestrator before dispatch.
 */
export function findLeakageInPrompt(prompt: string): LeakMatch[] {
  return [...findControlPlaneTerms(prompt), ...findDiagnosticFooterMarkers(prompt)];
}
