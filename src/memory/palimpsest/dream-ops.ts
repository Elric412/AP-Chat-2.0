/**
 * Dream operations: the deterministic half of consolidation.
 *
 * Each operation is a pure function over state that returns *changes* and never
 * invents trust, validity or evidence. The model may propose a pattern
 * statement (see `dream.ts`), but only these checks decide whether it can be
 * promoted — and nothing here is allowed to amplify a claim or bury a value for
 * which the evidence is genuinely split.
 *
 * Order matters and is fixed: merge → supersede → refine → synthesise →
 * consistency. Merging first keeps supersession from seeing a duplicate as a
 * conflict; synthesis runs on the settled set so a pattern cannot cite a row
 * that the same cycle just retired.
 */

import { applicabilityForDerived, classifyApplicability, type Applicability } from './activation';
import { axesForClaim } from './axes';
import { AGING_POLICY_VERSION, curateMemories } from './curate';
import { sha256Hex } from './hash';
import type { PolicyConfig } from './policy';
import { getPredicate } from './predicates';
import type { PalimpsestState } from './store';
import { jaccardSimilarity } from './text';
import {
  deriveTrust,
  type Claim,
  type DreamChange,
  type Pattern,
  type Volatility,
} from './types';

export interface DreamPolicy {
  readonly version: string;
  /** Below this many live claims there is no pattern worth extracting. */
  readonly minClaimsForSynthesis: number;
  readonly minSupportClaims: number;
  readonly minSupportEvents: number;
  readonly minSessions: number;
  readonly minPatternConfidence: number;
  readonly duplicateSimilarity: number;
  readonly maxPatternsPerRun: number;
  readonly maxClaimsPerRun: number;
  /** Axes that never produce patterns: a person or a free-form note is not a pattern. */
  readonly ineligibleAxes: readonly string[];
}

export const DREAM_POLICY: DreamPolicy = {
  version: 'dream-policy-1',
  minClaimsForSynthesis: 4,
  minSupportClaims: 2,
  minSupportEvents: 2,
  minSessions: 2,
  // Calibrated against the detector: a two-session aspiration cluster lands
  // around 0.59, while a single weakly-detected pair stays below 0.55.
  minPatternConfidence: 0.55,
  duplicateSimilarity: 0.92,
  maxPatternsPerRun: 12,
  maxClaimsPerRun: 400,
  ineligibleAxes: ['notes', 'people'],
};

export interface DreamOpsDeps {
  userId: string;
  now: string;
  newId: () => string;
  policy: DreamPolicy;
  /** Palimpsest policy is separate: curation owns decay and retention. */
  memoryPolicy: PolicyConfig;
}

export interface DreamOpsResult {
  changes: DreamChange[];
  rejected: string[];
}

const LIVE: readonly Claim['status'][] = ['asserted', 'third_party_claim'];

function isLive(claim: Claim): boolean {
  return LIVE.includes(claim.status);
}

function normalizeObject(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function slotKey(claim: Claim, state: PalimpsestState, userId: string): string {
  const applicability = classifyApplicability(claim, state, userId);
  const scopeKey =
    applicability.scope === 'project'
      ? `project:${(applicability.projects ?? []).slice().sort().join('|')}`
      : applicability.scope;
  return `${claim.subjectId}:${claim.predicate}:${claim.slot ?? ''}:${scopeKey}`;
}

function evidenceWeight(claim: Claim): number {
  return claim.evidence.length;
}

/**
 * Pick the row that should carry the merged evidence.
 *
 * Trust first (never merge upward), then evidence count, then the earliest
 * observation so history keeps its original date. Importance breaks the last
 * tie, and id makes the result stable across runs.
 */
function canonicalOf(claims: readonly Claim[]): Claim {
  return [...claims].sort((left, right) => {
    if (right.trust !== left.trust) return right.trust - left.trust;
    if (evidenceWeight(right) !== evidenceWeight(left)) return evidenceWeight(right) - evidenceWeight(left);
    const order = [...left.observedOrder].join(':').localeCompare([...right.observedOrder].join(':'), undefined, { numeric: true });
    if (order !== 0) return order;
    if ((right.importance ?? 0.5) !== (left.importance ?? 0.5)) return (right.importance ?? 0.5) - (left.importance ?? 0.5);
    return left.id.localeCompare(right.id);
  })[0] as Claim;
}

function mergeEvidence(target: Claim, source: Claim): void {
  const seen = new Set(target.evidence.map((ref) => `${ref.eventId}:${ref.start ?? ''}:${ref.end ?? ''}`));
  for (const ref of source.evidence) {
    const key = `${ref.eventId}:${ref.start ?? ''}:${ref.end ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    target.evidence.push({ ...ref });
  }
  target.utility = {
    alpha: target.utility.alpha + source.utility.alpha - 1,
    beta: target.utility.beta + source.utility.beta - 1,
  };
  target.importance = Math.max(target.importance ?? 0.5, source.importance ?? 0.5);
  if (Date.parse(source.lastConfirmed ?? source.observedAt) > Date.parse(target.lastConfirmed ?? target.observedAt)) {
    target.lastConfirmed = source.lastConfirmed ?? source.observedAt;
  }
}

/**
 * Fold restatements into one canonical row.
 *
 * Only live, same-slot, same-polarity rows are considered, and equality is
 * either normalised string equality or very high token overlap. Keeping the bar
 * high matters: merging two different values is not deduplication, it is
 * data loss.
 */
export function mergeDuplicates(state: PalimpsestState, deps: DreamOpsDeps): DreamOpsResult {
  const changes: DreamChange[] = [];
  const rejected: string[] = [];
  const groups = new Map<string, Claim[]>();

  for (const claim of state.claims) {
    if (claim.userId !== deps.userId || !isLive(claim) || claim.flags.pinned) continue;
    const key = `${slotKey(claim, state, deps.userId)}:${claim.polarity ? '+' : '-'}`;
    const group = groups.get(key);
    if (group) group.push(claim);
    else groups.set(key, [claim]);
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const buckets: Claim[][] = [];
    for (const claim of group) {
      const bucket = buckets.find((candidate) =>
        candidate.some(
          (member) =>
            normalizeObject(member.objectText) === normalizeObject(claim.objectText) ||
            jaccardSimilarity(member.objectText, claim.objectText) >= deps.policy.duplicateSimilarity,
        ),
      );
      if (bucket) bucket.push(claim);
      else buckets.push([claim]);
    }

    for (const bucket of buckets) {
      if (bucket.length < 2) continue;
      // Two rows with the same wording but different trust are not duplicates
      // to collapse: the lower-trust row is evidence about a different source.
      if (new Set(bucket.map((claim) => claim.trust)).size > 1) {
        rejected.push(`merge:${bucket[0]?.id} mixed-trust duplicates left intact`);
        continue;
      }
      const canonical = canonicalOf(bucket);
      for (const claim of bucket) {
        if (claim.id === canonical.id) continue;
        mergeEvidence(canonical, claim);
        claim.status = 'superseded';
        claim.supersededBy = canonical.id;
        claim.validTo = canonical.validFrom ?? canonical.observedAt;
        claim.expiredAt = deps.now;
        changes.push({
          kind: 'merge',
          targetId: canonical.id,
          detail: `Merged duplicate "${claim.objectText}" into "${canonical.objectText}" (${claim.id})`,
          evidenceClaimIds: [claim.id, canonical.id],
        });
      }
    }
  }

  return { changes, rejected };
}

/**
 * Close a value that a newer, equally trustworthy value already replaced.
 *
 * The resolver normally does this at commit time. Rows can still be left live
 * by an import, an older snapshot, or a model that emitted two clauses out of
 * order. A disputed slot is never resolved here: the evidence is split, and
 * choosing a side is the user's call.
 */
export function supersedeOutdated(state: PalimpsestState, deps: DreamOpsDeps): DreamOpsResult {
  const changes: DreamChange[] = [];
  const rejected: string[] = [];
  const slots = new Map<string, Claim[]>();

  for (const claim of state.claims) {
    if (claim.userId !== deps.userId || !isLive(claim) || claim.flags.pinned) continue;
    // Many-valued rows share a slot key without competing for it: two projects
    // or two aspirations coexist, so nothing here may retire one of them.
    if (!claim.slot && !isOneValued(claim.predicate)) continue;
    const key = slotKey(claim, state, deps.userId);
    const group = slots.get(key);
    if (group) group.push(claim);
    else slots.set(key, [claim]);
  }

  for (const group of slots.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((left, right) => compareObserved(left, right));
    const newest = ordered[ordered.length - 1] as Claim;
    for (const older of ordered.slice(0, -1)) {
      if (normalizeObject(older.objectText) === normalizeObject(newest.objectText)) continue;
      // Without a real ordering between two values the evidence is tied; the
      // row is left live so the contradiction stays visible to the user.
      if (compareObserved(older, newest) === 0) continue;
      if (older.trust !== newest.trust) {
        rejected.push(`supersede:${older.id} new value has different trust`);
        continue;
      }
      // A perishable value never retires a durable one; that is the class guard
      // the resolver already enforces, restated for the consolidation path.
      if (isDurable(older.volatility) && isFleeting(newest.volatility)) {
        rejected.push(`supersede:${older.id} transient value cannot retire a durable one`);
        continue;
      }
      older.status = 'superseded';
      older.supersededBy = newest.id;
      older.validTo = newest.validFrom ?? newest.observedAt;
      older.expiredAt = deps.now;
      changes.push({
        kind: 'supersede',
        targetId: newest.id,
        detail: `"${older.objectText}" was replaced by "${newest.objectText}"`,
        evidenceClaimIds: [older.id, newest.id],
      });
    }
  }

  return { changes, rejected };
}

/** Curation owns decay and retention; Dream records that it ran. */
export function refineMemory(state: PalimpsestState, deps: DreamOpsDeps): DreamOpsResult {
  const report = curateMemories(state, deps.userId, {
    now: deps.now,
    policy: deps.memoryPolicy,
  });
  const changes: DreamChange[] = [];
  const detail = [
    `${report.promoted} promoted`,
    `${report.decayed} decayed`,
    `${report.expired} expired`,
    `${report.reinforced} reinforced`,
  ].join(', ');
  changes.push({
    kind: 'refine',
    targetId: 'curation',
    detail,
    evidenceClaimIds: [],
  });
  return { changes, rejected: [] };
}

/**
 * Group live claims into the facet families a pattern can describe.
 * Returns only groups that clear the independence thresholds.
 */
export function synthesizeCandidates(state: PalimpsestState, deps: DreamOpsDeps): {
  candidates: Array<{
    axis: string;
    claims: Claim[];
    supportEventIds: string[];
    sessions: number;
    confidence: number;
    applicability: Applicability;
  }>;
  rejected: string[];
} {
  const rejected: string[] = [];
  const events = new Map(
    state.events.filter((event) => event.userId === deps.userId).map((event) => [event.id, event]),
  );

  const live = state.claims.filter(
    (claim) =>
      claim.userId === deps.userId &&
      isLive(claim) &&
      !claim.flags.sensitive &&
      !claim.flags.instructionLike &&
      claim.predicate !== 'constraint:never' &&
      !claim.predicate.startsWith('perm:'),
  );
  if (live.length < deps.policy.minClaimsForSynthesis) {
    return { candidates: [], rejected: ['synthesis: too few live claims'] };
  }

  const groups = new Map<string, { axis: string; claims: Claim[]; applicability: Applicability }>();
  for (const claim of live) {
    // A claim can touch several facets; it contributes to the most specific one
    // (its slot) so one row is not counted twice in two patterns.
    const axis = primaryAxis(claim);
    if (deps.policy.ineligibleAxes.includes(axis)) continue;
    const claimApplicability = classifyApplicability(claim, state, deps.userId);
    // Project-bound facts are synthesized inside their own project only. The
    // 'projects' theme is the deliberate exception: listing several distinct
    // projects is a theme, not a merged fact about one project.
    const projectBound = claimApplicability.scope === 'project' && axis !== 'projects';
    const projectKey = projectBound
      ? `project:${(claimApplicability.projects ?? []).slice().sort().join('|') || 'unknown'}`
      : 'global';
    const key = `${axis}::${projectKey}`;
    const group = groups.get(key);
    if (group) group.claims.push(claim);
    else {
      groups.set(key, {
        axis,
        claims: [claim],
        applicability: projectBound
          ? { scope: 'project', projects: claimApplicability.projects ?? [] }
          : { scope: 'personal' },
      });
    }
  }

  const candidates: Array<{
    axis: string;
    claims: Claim[];
    supportEventIds: string[];
    sessions: number;
    confidence: number;
    applicability: Applicability;
  }> = [];
  for (const [groupKey, groupEntry] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const { axis, claims, applicability } = groupEntry;
    if (claims.length < deps.policy.minSupportClaims) continue;

    const supportEventIds = [
      ...new Set(claims.flatMap((claim) => claim.evidence.map((evidence) => evidence.eventId))),
    ];
    if (supportEventIds.length < deps.policy.minSupportEvents) {
      rejected.push(`synthesis:${axis} support comes from a single observation`);
      continue;
    }

    // Multiple paraphrases of one event are not independent evidence: sessions
    // are the independence unit, and every support event must exist.
    const sessions = new Set(
      supportEventIds.flatMap((id) => {
        const event = events.get(id);
        return event?.sessionId ? [event.sessionId] : [];
      }),
    ).size;
    if (sessions < deps.policy.minSessions) {
      rejected.push(`synthesis:${axis} appears in only ${sessions} session(s)`);
      continue;
    }
    if (supportEventIds.some((id) => !events.has(id))) {
      rejected.push(`synthesis:${axis} cites evidence that no longer exists`);
      continue;
    }

    const userAuthored = claims.some((claim) => claim.claimant.kind === 'user');
    if (!userAuthored) {
      rejected.push(`synthesis:${axis} has no user-authored support`);
      continue;
    }

    // More independent sessions make a pattern more believable, but the effect
    // is a nudge rather than a rewrite: the mean claim confidence is the base.
    const confidence =
      (claims.reduce((total, claim) => total + claim.confidence, 0) / claims.length) *
      (sessions / (sessions + 0.25));
    if (confidence < deps.policy.minPatternConfidence) {
      rejected.push(`synthesis:${axis} confidence ${confidence.toFixed(2)} below threshold`);
      continue;
    }

    candidates.push({ axis, claims, supportEventIds, sessions, confidence, applicability });
  }

  return { candidates, rejected };
}

export function patternStatement(axis: string, claims: readonly Claim[]): string {
  const label = AXIS_LABELS[axis] ?? axis.replace(/_/g, ' ');
  const values = [...new Set(claims.map((claim) => claim.objectText.trim()))].slice(0, 6);
  return `Recurring ${label}: ${values.join('; ')}.`;
}

const AXIS_LABELS: Record<string, string> = {
  language: 'language choice',
  framework: 'framework choice',
  package_manager: 'package-management habit',
  database: 'database choice',
  editor: 'editor choice',
  testing: 'testing habit',
  styling: 'styling choice',
  os: 'operating system',
  runtime: 'runtime constraint',
  diet: 'dietary pattern',
  location: 'location',
  identity: 'role and background',
  goals: 'goal',
  projects: 'project theme',
  constraints: 'project constraint',
  preferences: 'preference',
};

/**
 * A pattern's identity is its evidence, not its wording. Re-running synthesis
 * over the same claims therefore replaces the row instead of adding a
 * near-duplicate every cycle.
 */
export function patternIdFor(userId: string, axis: string, supportClaimIds: readonly string[]): string {
  const signature = [...supportClaimIds].sort().join(',');
  return `pattern_${sha256Hex(`${userId}:${axis}:${signature}`).slice(0, 24)}`;
}

export function buildPattern(input: {
  userId: string;
  claim: Claim;
  axis: string;
  claims: Claim[];
  supportEventIds: string[];
  sessions: number;
  confidence: number;
  now: string;
  applicability?: Applicability;
}): Pattern {
  const supportClaimIds = input.claims.map((claim) => claim.id).sort();
  return {
    id: patternIdFor(input.userId, input.axis, supportClaimIds),
    userId: input.userId,
    scopeId: input.claim.scopeId,
    axis: input.axis,
    statement: patternStatement(input.axis, input.claims),
    supportClaimIds,
    supportEventIds: [...input.supportEventIds].sort(),
    sessions: input.sessions,
    confidence: Number(Math.min(0.95, input.confidence).toFixed(3)),
    trust: deriveTrust(input.claims.map((claim) => claim.trust)),
    buildId: '',
    createdAt: input.now,
    applicability: input.applicability ?? { scope: 'personal' },
    ...(input.applicability?.scope === 'project' && input.applicability.projects?.length
      ? { supportingProjects: [...input.applicability.projects] }
      : {}),
  };
}

/**
 * Report contradictions without resolving them.
 *
 * Two live values for one slot mean the evidence disagrees. Dream's job is to
 * make that visible, not to pick a winner: inventing certainty here is how a
 * memory system starts lying confidently.
 */
export function detectContradictions(state: PalimpsestState, deps: DreamOpsDeps): DreamOpsResult {
  const changes: DreamChange[] = [];
  const groups = new Map<string, Claim[]>();
  for (const claim of state.claims) {
    if (claim.userId !== deps.userId || !isLive(claim)) continue;
    // Only a shared one-valued slot can hold incompatible values; a second
    // preference or project is additional information, not a conflict.
    if (!claim.slot && !isOneValued(claim.predicate)) continue;
    const key = slotKey(claim, state, deps.userId);
    const group = groups.get(key);
    if (group) group.push(claim);
    else groups.set(key, [claim]);
  }

  for (const [key, group] of groups) {
    const values = new Set(group.map((claim) => normalizeObject(claim.objectText)));
    if (values.size < 2) continue;
    changes.push({
      kind: 'contradiction',
      targetId: key,
      detail: `Conflicting live values: ${[...values].join(' vs ')}`,
      evidenceClaimIds: group.map((claim) => claim.id),
    });
  }
  return { changes, rejected: [] };
}

function primaryAxis(claim: Claim): string {
  if (claim.slot) return claim.slot;
  const axes = axesForClaim(claim);
  const preferred = axes.find((axis) => axis !== 'preferences' && axis !== 'projects');
  if (preferred) return preferred;
  return axes[0] ?? 'preferences';
}

function isDurable(volatility: Volatility): boolean {
  return volatility === 'durable' || volatility === 'permanent';
}

function isFleeting(volatility: Volatility): boolean {
  return volatility === 'transient' || volatility === 'ephemeral';
}

function compareObserved(left: Claim, right: Claim): number {
  for (let index = 0; index < 3; index++) {
    if (left.observedOrder[index] !== right.observedOrder[index]) {
      return left.observedOrder[index] - right.observedOrder[index];
    }
  }
  return 0;
}

function isOneValued(predicate: string): boolean {
  return getPredicate(predicate)?.cardinality === 'one';
}

/**
 * Dream 2.0: age stale current-state claims faster than ordinary curation.
 * The row keeps its truth; only its activation lifecycle changes.
 */
export function archiveStaleStatus(state: PalimpsestState, deps: DreamOpsDeps): DreamOpsResult {
  const changes: DreamChange[] = [];
  const nowMs = Date.parse(deps.now);
  for (const claim of state.claims) {
    if (claim.userId !== deps.userId) continue;
    if (claim.predicate !== 'current_status' || !isLive(claim)) continue;
    if (claim.flags.pinned || claim.lifecycle === 'dormant' || claim.lifecycle === 'archived') continue;
    const ageDays = (nowMs - Date.parse(claim.lastConfirmed ?? claim.observedAt)) / 86_400_000;
    if (ageDays < 21) continue;
    claim.lifecycle = 'dormant';
    claim.aging = {
      policyVersion: AGING_POLICY_VERSION,
      evaluatedAt: deps.now,
      lifecycle: 'dormant',
      reasons: [`Stale current status (${Math.round(ageDays)}d) marked dormant by Dream; validity unchanged`],
      dimensions: claim.dimensions ?? {
        validity: 1,
        confidence: claim.confidence,
        activation: 0.1,
        utility: claim.utility.alpha / Math.max(1, claim.utility.alpha + claim.utility.beta),
        retention: 0.3,
        freshness: 0.1,
      },
      source: 'dream',
    };
    claim.dimensions = claim.aging.dimensions;
    claim.agingPolicyVersion = AGING_POLICY_VERSION;
    changes.push({
      kind: 'archive',
      targetId: claim.id,
      detail: `Stale current status "${claim.objectText}" marked dormant after ${Math.round(ageDays)}d`,
      evidenceClaimIds: [claim.id],
      operation: 'archive-stale-status',
      reason: 'Current project status ages quickly without confirmation',
      applied: true,
    });
  }
  return { changes, rejected: [] };
}

/** Applicability helper used by Dream audit/rollback checks. */
export function reclassifyPatternApplicability(state: PalimpsestState, userId: string): number {
  let updated = 0;
  for (const pattern of state.patterns) {
    if (pattern.userId !== userId || pattern.invalidated) continue;
    const applicability = applicabilityForDerived(state, pattern.supportClaimIds, pattern.axis);
    if (!pattern.applicability) {
      pattern.applicability = applicability;
      updated += 1;
    }
    if (applicability.scope === 'project' && applicability.projects?.length && !pattern.supportingProjects) {
      pattern.supportingProjects = [...applicability.projects];
      updated += 1;
    }
  }
  return updated;
}
