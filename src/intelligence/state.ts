/**
 * A readable snapshot of the server-side intelligence state.
 *
 * The RSI engine, the continual-learning ledger and the harness all persist per
 * scope, but their records were only ever consumed internally. Settings showed
 * the browser store and nothing else, so a run served by the server looked like
 * it had never learned anything. This module is the one place that turns those
 * records into a bounded summary for display: counts, the entries that are
 * actually in force, and the recovery evidence behind them.
 *
 * It is pure and synchronous so the server route and the tests share it.
 */

import type { HarnessEntry } from './harness/types';
import { isCleanCompletion } from './outcome';
import type {
  ImprovementCandidate,
  IntelligenceMeta,
  Lesson,
  PolicyVersionRecord,
  Procedure,
  RunExperience,
  SemanticFact,
} from './types';

export interface IntelligenceIncidentSummary {
  fingerprint: string;
  title: string;
  level: string;
  status: string;
  component: string;
  operation: string;
  occurrenceCount: number;
  lastSeenAt: number;
}

export interface IntelligenceStateInput {
  scope: string;
  experiences?: readonly RunExperience[];
  lessons?: readonly Lesson[];
  procedures?: readonly Procedure[];
  facts?: readonly SemanticFact[];
  candidates?: readonly ImprovementCandidate[];
  versions?: readonly PolicyVersionRecord[];
  harness?: readonly HarnessEntry[];
  meta?: IntelligenceMeta | null;
  incidents?: readonly IntelligenceIncidentSummary[];
}

export interface CandidateSummary {
  id: string;
  problem: string;
  knob: string;
  risk: ImprovementCandidate['risk'];
  status: ImprovementCandidate['status'];
  updatedAt: number;
  /** Baseline the candidate was measured against, when it has one. */
  baseline: { label: string; value: number; samples: number } | null;
  /** Measured change after the canary, when it finished. */
  result: string | null;
}

export interface IntelligenceStateSummary {
  scope: string;
  learning: {
    experiences: number;
    cleanExperiences: number;
    cleanRate: number;
    lessons: number;
    adoptedLessons: number;
    procedures: number;
    adoptedProcedures: number;
    facts: number;
    activeFacts: number;
    topLessons: Array<{ rule: string; confidence: number; occurrences: number }>;
  };
  rsi: {
    candidates: CandidateSummary[];
    open: number;
    promoted: number;
    rolledBack: number;
    latestVersion: {
      version: string;
      action: PolicyVersionRecord['action'];
      at: number;
      note: string;
      patches: number;
    } | null;
    activePatches: number;
  };
  harness: {
    entries: number;
    active: Array<{ id: string; name: string; kind: HarnessEntry['kind']; confidence: number }>;
  };
  maintenance: {
    lastConsolidationAt: number | null;
    lastRsiAt: number | null;
    runsSinceConsolidation: number | null;
    runsSinceRsi: number | null;
  };
  recovery: {
    incidents: IntelligenceIncidentSummary[];
    open: number;
    errors: number;
  };
}

const MAX_CANDIDATES = 8;
const MAX_TOP_LESSONS = 4;
const MAX_ACTIVE_HARNESS = 6;
const MAX_INCIDENTS = 6;
const OPEN_STATUSES = new Set(['proposed', 'testing', 'passed', 'approved', 'canary']);

function inScope(record: { scope?: string | null }, scope: string): boolean {
  return (record.scope ?? 'local') === scope;
}

function newestFirst<T extends { updatedAt?: number; createdAt?: number; lastSeenAt?: number }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) => (b.updatedAt ?? b.createdAt ?? b.lastSeenAt ?? 0) - (a.updatedAt ?? a.createdAt ?? a.lastSeenAt ?? 0),
  );
}

function describeResult(candidate: ImprovementCandidate): string | null {
  const result = candidate.result;
  if (!result) return null;
  const lift = `${result.baseline} → ${result.candidate} on ${result.metric}`;
  const verdict = result.verdict ?? (result.passed ? 'passed' : 'failed');
  return `${lift} (${verdict}, ${result.samples} sample${result.samples === 1 ? '' : 's'})`;
}

export function summarizeIntelligenceState(input: IntelligenceStateInput): IntelligenceStateSummary {
  const experiences = (input.experiences ?? []).filter((row) => inScope(row, input.scope));
  const lessons = (input.lessons ?? []).filter((row) => inScope(row, input.scope));
  const procedures = (input.procedures ?? []).filter((row) => inScope(row, input.scope));
  const facts = (input.facts ?? []).filter((row) => inScope(row, input.scope));
  const candidates = (input.candidates ?? []).filter((row) => inScope(row, input.scope));
  const versions = (input.versions ?? []).filter((row) => inScope(row, input.scope));
  const harnessEntries = (input.harness ?? []).filter((row) => inScope(row, input.scope));
  const meta = input.meta && inScope(input.meta, input.scope) ? input.meta : null;
  const incidents = [...(input.incidents ?? [])];

  // One shared classifier: verified/unverified clean completions count, while
  // aborted, interrupted, partial, unknown and failed runs do not. Legacy
  // records carrying a verified flag are classified by evidence, not label.
  const cleanExperiences = experiences.filter((experience) => isCleanCompletion(experience)).length;

  const adoptedLessons = lessons.filter((lesson) => lesson.status === 'adopted');
  const adoptedProcedures = procedures.filter((procedure) => procedure.status === 'adopted');
  const latestVersion = newestFirst(versions)[0] ?? null;
  const activeHarness = harnessEntries.filter((entry) => entry.status === 'active');

  return {
    scope: input.scope,
    learning: {
      experiences: experiences.length,
      cleanExperiences,
      cleanRate: experiences.length > 0 ? cleanExperiences / experiences.length : 0,
      lessons: lessons.length,
      adoptedLessons: adoptedLessons.length,
      procedures: procedures.length,
      adoptedProcedures: adoptedProcedures.length,
      facts: facts.length,
      activeFacts: facts.filter((fact) => fact.status === 'active').length,
      topLessons: [...adoptedLessons]
        .sort((a, b) => b.confidence - a.confidence || b.occurrences - a.occurrences)
        .slice(0, MAX_TOP_LESSONS)
        .map((lesson) => ({
          rule: lesson.rule,
          confidence: lesson.confidence,
          occurrences: lesson.occurrences,
        })),
    },
    rsi: {
      candidates: newestFirst(candidates)
        .slice(0, MAX_CANDIDATES)
        .map((candidate) => ({
          id: candidate.id,
          problem: candidate.problem,
          knob: candidate.knob,
          risk: candidate.risk,
          status: candidate.status,
          updatedAt: candidate.updatedAt,
          baseline: candidate.baseline,
          result: describeResult(candidate),
        })),
      open: candidates.filter((candidate) => OPEN_STATUSES.has(candidate.status)).length,
      promoted: candidates.filter((candidate) => candidate.status === 'promoted').length,
      rolledBack: candidates.filter((candidate) => candidate.status === 'rolled_back').length,
      latestVersion: latestVersion
        ? {
            version: latestVersion.version,
            action: latestVersion.action,
            at: latestVersion.createdAt,
            note: latestVersion.note,
            patches: latestVersion.patches.length,
          }
        : null,
      activePatches: latestVersion?.patches.length ?? 0,
    },
    harness: {
      entries: harnessEntries.length,
      active: [...activeHarness]
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, MAX_ACTIVE_HARNESS)
        .map((entry) => ({
          id: entry.id,
          name: entry.name,
          kind: entry.kind,
          confidence: entry.confidence,
        })),
    },
    maintenance: {
      lastConsolidationAt: meta?.lastConsolidationAt ?? null,
      lastRsiAt: meta?.lastRsiAt ?? null,
      runsSinceConsolidation: meta?.runsSinceConsolidation ?? null,
      runsSinceRsi: meta?.runsSinceRsi ?? null,
    },
    recovery: {
      incidents: [...incidents]
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .slice(0, MAX_INCIDENTS)
        .map((incident) => ({ ...incident })),
      open: incidents.filter((incident) => incident.status === 'open').length,
      errors: incidents.filter((incident) => incident.level === 'error').length,
    },
  };
}
