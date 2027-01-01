/**
 * Outcome learning for design systems.
 *
 * Records how each selected design system performed in real implementations
 * (verified UI artifacts), aggregates it, and offers a conservative learned
 * default. Outcomes live beside the library, never inside it: no DESIGN.md is
 * ever rewritten. Explicit user choices always outrank learned evidence.
 */

import type {
  DesignConstraintSet,
  DesignIntent,
  DesignOutcomeAggregate,
  DesignOutcomeRecord,
  DesignSurface,
  DesignSystemSummary,
  DesignVerificationCheckId,
  DesignVerificationReport,
} from '../types/design-systems';

const BROWSER_KEY = 'ap-chat-design-outcomes-v1';
const MAX_RECORDS = 200;
const MIN_LEARNED_SAMPLES = 3;
const MIN_LEARNED_RATE = 0.7;

function sanitizeRecord(value: unknown): DesignOutcomeRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.designSystemIds) || !Array.isArray(raw.contentHashes)) return null;
  const ids = raw.designSystemIds.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  const hashes = raw.contentHashes.filter((entry): entry is string => typeof entry === 'string');
  if (ids.length === 0 || ids.length !== hashes.length) return null;
  if (raw.verdict !== 'pass' && raw.verdict !== 'needs_changes') return null;
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
  const findingsByCheck: DesignOutcomeRecord['findingsByCheck'] = {};
  if (raw.findingsByCheck && typeof raw.findingsByCheck === 'object') {
    for (const [key, count] of Object.entries(raw.findingsByCheck as Record<string, unknown>)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        findingsByCheck[key as keyof typeof findingsByCheck] = count;
      }
    }
  }
  return {
    at: raw.at,
    designSystemIds: ids.slice(0, 2),
    contentHashes: hashes.slice(0, 2),
    intent: typeof raw.intent === 'string' ? raw.intent as DesignIntent : 'generic_design_task',
    surface: typeof raw.surface === 'string' ? raw.surface as DesignSurface : null,
    verdict: raw.verdict,
    totalFindings: typeof raw.totalFindings === 'number' && raw.totalFindings >= 0 ? raw.totalFindings : 0,
    findingsByCheck,
  };
}

export function createDesignOutcomeRecord(input: {
  constraints: DesignConstraintSet;
  intent: DesignIntent;
  surface: DesignSurface | null;
  report: DesignVerificationReport;
  now?: number;
}): DesignOutcomeRecord | null {
  if (input.report.verdict === 'skipped' || input.constraints.systems.length === 0) return null;
  const findingsByCheck: DesignOutcomeRecord['findingsByCheck'] = {};
  for (const finding of input.report.findings) {
    findingsByCheck[finding.check] = (findingsByCheck[finding.check] ?? 0) + 1;
  }
  return {
    at: input.now ?? Date.now(),
    designSystemIds: input.constraints.systems.map((system) => system.id),
    contentHashes: input.constraints.systems.map((system) => system.contentHash),
    intent: input.intent,
    surface: input.surface,
    verdict: input.report.verdict === 'pass' ? 'pass' : 'needs_changes',
    totalFindings: input.report.findings.length,
    findingsByCheck,
  };
}

export function summarizeDesignOutcomes(records: readonly DesignOutcomeRecord[]): DesignOutcomeAggregate[] {
  const buckets = new Map<string, {
    runs: number;
    passed: number;
    totalFindings: number;
    findingsByCheck: Partial<Record<DesignVerificationCheckId, number>>;
    lastAt: number;
    latestContentHash: string;
    latestAt: number;
  }>();
  for (const record of records) {
    record.designSystemIds.forEach((id, index) => {
      const hash = record.contentHashes[index] ?? '';
      const bucket = buckets.get(id) ?? {
        runs: 0,
        passed: 0,
        totalFindings: 0,
        findingsByCheck: {},
        lastAt: 0,
        latestContentHash: '',
        latestAt: -1,
      };
      bucket.runs += 1;
      if (record.verdict === 'pass') bucket.passed += 1;
      bucket.totalFindings += record.totalFindings;
      for (const [check, count] of Object.entries(record.findingsByCheck)) {
        if (typeof count !== 'number' || count <= 0) continue;
        const key = check as DesignVerificationCheckId;
        bucket.findingsByCheck[key] = (bucket.findingsByCheck[key] ?? 0) + count;
      }
      bucket.lastAt = Math.max(bucket.lastAt, record.at);
      if (record.at >= bucket.latestAt) {
        bucket.latestAt = record.at;
        bucket.latestContentHash = hash;
      }
      buckets.set(id, bucket);
    });
  }
  return [...buckets.entries()]
    .map(([designSystemId, bucket]) => {
      // Beta(1,1) smoothing keeps small samples from dominating.
      const smoothedRate = (bucket.passed + 1) / (bucket.runs + 2);
      return {
        designSystemId,
        latestContentHash: bucket.latestContentHash,
        runs: bucket.runs,
        passed: bucket.passed,
        successRate: bucket.runs === 0 ? 0 : Number((bucket.passed / bucket.runs).toFixed(3)),
        smoothedRate: Number(smoothedRate.toFixed(3)),
        totalFindings: bucket.totalFindings,
        findingsByCheck: bucket.findingsByCheck,
        lastAt: bucket.lastAt,
      };
    })
    .sort((a, b) => b.smoothedRate - a.smoothedRate || b.runs - a.runs || a.totalFindings - b.totalFindings || a.designSystemId.localeCompare(b.designSystemId));
}

/**
 * Conservative learned default for a generic design task. Requires repeated
 * verified success on the current document hash; stale evidence is ignored.
 */
export function pickLearnedDefault(
  outcomes: readonly DesignOutcomeAggregate[] | undefined,
  catalog: readonly DesignSystemSummary[],
  isEnabled: (id: string) => boolean,
): DesignSystemSummary | null {
  if (!outcomes || outcomes.length === 0) return null;
  const byId = new Map(catalog.map((ds) => [ds.id, ds]));
  for (const outcome of outcomes) {
    if (outcome.runs < MIN_LEARNED_SAMPLES) continue;
    if (outcome.successRate < MIN_LEARNED_RATE) continue;
    const ds = byId.get(outcome.designSystemId);
    if (!ds || !isEnabled(ds.id)) continue;
    if (outcome.latestContentHash && outcome.latestContentHash !== ds.contentHash) continue;
    return ds;
  }
  return null;
}

export function loadDesignOutcomes(): DesignOutcomeRecord[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(BROWSER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const records: DesignOutcomeRecord[] = [];
    for (const entry of parsed) {
      const record = sanitizeRecord(entry);
      if (record) records.push(record);
    }
    return records.slice(-MAX_RECORDS);
  } catch {
    return [];
  }
}

export function recordDesignOutcome(record: DesignOutcomeRecord): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    const records = [...loadDesignOutcomes(), record].slice(-MAX_RECORDS);
    localStorage.setItem(BROWSER_KEY, JSON.stringify(records));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ap-chat:design-outcomes-changed'));
    }
    return true;
  } catch {
    return false;
  }
}

export function clearDesignOutcomes(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(BROWSER_KEY);
  } catch {
    // Best-effort browser persistence.
  }
}

export { sanitizeRecord as sanitizeDesignOutcomeRecord, MAX_RECORDS as MAX_DESIGN_OUTCOME_RECORDS };
