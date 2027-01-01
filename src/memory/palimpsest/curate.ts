/**
 * Incremental memory curation.
 *
 * Retrieval quality depends on the store being maintained, not only written.
 * This pass runs after learning, over the affected user's claims only, and
 * applies the lifecycle rules the product promises:
 *
 *  - ephemeral/transient information expires instead of lingering forever;
 *  - information confirmed in a second session is promoted to long-term memory;
 *  - repeatedly restated facts gain confidence, never trust;
 *  - long-unconfirmed facts lose importance without becoming false;
 *  - near-duplicate notes collapse to the newest copy;
 *  - genuinely contradictory values stay visible and flagged, never guessed.
 *
 * Everything is deterministic and model-free, so it is cheap enough to run on
 * every turn and reproducible during a rebuild.
 */

import { classifyApplicability } from './activation';
import type { PolicyConfig } from './policy';
import type { PalimpsestState } from './store';
import { tokenize } from './text';
import { isLiveAt } from './recall';
import type { Claim, ClaimAging, MemoryDimensions, MemoryLifecycleState, MemoryTier, Volatility } from './types';

export const AGING_POLICY_VERSION = 'aging-policy-2';

export interface CurationReport {
  expired: number;
  promoted: number;
  reinforced: number;
  decayed: number;
  contradictions: number;
  merged: number;
  /** Claims that became dormant (valid but not currently accessible). */
  dormant?: number;
  /** Claims that became archived (explicit request needed). */
  archived?: number;
  /** True when a consolidation build is worth running. */
  dueForConsolidation: boolean;
}

const DAY_MS = 86_400_000;

/** Days after which a value of each volatility stops being served without renewal. */
const EXPIRY_DAYS: Record<Volatility, number | null> = {
  ephemeral: 3,
  transient: 45,
  slow: 540,
  durable: null,
  permanent: null,
};

/** Half-life used to decay importance for a long-unconfirmed value. */
const IMPORTANCE_HALF_LIFE: Record<Volatility, number | null> = {
  ephemeral: 4,
  transient: 21,
  slow: 240,
  durable: 720,
  permanent: null,
};

const MIN_IMPORTANCE: Record<Volatility, number> = {
  ephemeral: 0.05,
  transient: 0.1,
  slow: 0.2,
  durable: 0.3,
  permanent: 0.6,
};

export interface CurationOptions {
  now?: string;
  activeSessionId?: string;
  policy: PolicyConfig;
}

export function curateMemories(
  state: PalimpsestState,
  userId: string,
  options: CurationOptions,
): CurationReport {
  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const policy = options.policy;
  const report: CurationReport = {
    expired: 0,
    promoted: 0,
    reinforced: 0,
    decayed: 0,
    contradictions: 0,
    merged: 0,
    dormant: 0,
    archived: 0,
    dueForConsolidation: false,
  };

  const claims = state.claims.filter((claim) => claim.userId === userId);
  const eventsById = new Map(
    state.events.filter((event) => event.userId === userId).map((event) => [event.id, event]),
  );

  for (const claim of claims) {
    if (claim.status === 'invalidated' || claim.status === 'retracted') continue;

    const supportEvents = claim.evidence
      .map((ref) => eventsById.get(ref.eventId))
      .filter((event): event is NonNullable<typeof event> => event !== undefined);
    const sessions = new Set(supportEvents.flatMap((event) => (event.sessionId ? [event.sessionId] : [])));
    const supportCount = supportEvents.length;
    const lastConfirmed = claim.lastConfirmed ?? claim.observedAt;
    const ageDays = Math.max(0, (nowMs - Date.parse(lastConfirmed)) / DAY_MS);
    const currentSession = options.activeSessionId !== undefined && supportEvents.some(
      (event) => event.sessionId === options.activeSessionId,
    );

    // 1. Retention layer.
    claim.tier = tierFor(claim, {
      sessions: sessions.size,
      supportCount,
      ageDays,
      currentSession,
      policy,
    });

    // 2. Expiry. Only short-lived classes expire automatically; a durable
    //    preference the user has not repeated stays available.
    const expiryDays = EXPIRY_DAYS[claim.volatility];
    const protectedByIntent =
      claim.flags.pinned ||
      claim.predicate === 'constraint:never' ||
      claim.predicate.startsWith('perm:') ||
      claim.volatility === 'permanent';
    if (
      expiryDays !== null &&
      !protectedByIntent &&
      ageDays > expiryDays &&
      (claim.importance ?? 0.5) < 0.85
    ) {
      claim.validTo = now;
      claim.expiredAt = now;
      applyAging(claim, {
        now,
        asOfMs: nowMs,
        ageDays,
        lifecycle: 'expired',
        reasons: [`Expired after ${Math.round(ageDays)}d without confirmation (${claim.volatility} policy)`],
        policy,
        currentSession,
        suppressed: Boolean(claim.suppression?.globally),
      });
      continue;
    }

    // 3. Reinforcement and promotion. Distinct sessions are stronger evidence
    //    than repeated statements in one conversation.
    if (sessions.size >= policy.consolidation.promoteSessions && !claim.flags.pinned) {
      const before = claim.confidence;
      claim.confidence = Math.min(0.99, claim.confidence + 0.03 * (sessions.size - 1));
      if (claim.confidence > before) report.reinforced += 1;
      if (claim.tier !== 'long_term' && (claim.importance ?? 0.5) >= 0.6) {
        claim.tier = 'long_term';
        report.promoted += 1;
      }
    }
    if (
      claim.tier === 'short_term' &&
      supportCount >= policy.consolidation.promoteSupport &&
      ageDays >= policy.consolidation.promoteDays
    ) {
      claim.tier = 'long_term';
      claim.importance = Math.min(1, (claim.importance ?? 0.5) + 0.05);
      claim.confidence = Math.min(0.99, claim.confidence + 0.02);
      report.promoted += 1;
    }

    // 4. Importance decay. Validity never decays (I8); only attention does.
    const halfLife = IMPORTANCE_HALF_LIFE[claim.volatility];
    if (halfLife !== null && !claim.flags.pinned && claim.tier !== 'working') {
      const floor = MIN_IMPORTANCE[claim.volatility];
      const decayed = Math.max(floor, (claim.importance ?? 0.5) * 0.5 ** (ageDays / halfLife));
      if (decayed < (claim.importance ?? 0.5) - 0.001) {
        claim.importance = Number(decayed.toFixed(3));
        report.decayed += 1;
      }
    }

    // 5. Repeated confirmation of a previously uncertain value.
    if (claim.confidence < 0.55 && sessions.size >= 2) {
      claim.confidence = Math.min(0.99, claim.confidence + 0.1);
      report.reinforced += 1;
    }

    // 6. Adaptive aging 2.0: separate lifecycle from truth. A valid project
    //    fact becomes dormant instead of false; explicit constraints and
    //    permanent preferences stay active.
    const scope = classifyApplicability(claim, state, userId).scope;
    const lifecycle = lifecycleFor(claim, { scope, ageDays, protectedByIntent, currentSession, sessions: sessions.size });
    if (lifecycle === 'dormant') report.dormant = (report.dormant ?? 0) + 1;
    if (lifecycle === 'archived') report.archived = (report.archived ?? 0) + 1;
    applyAging(claim, {
      now,
      asOfMs: nowMs,
      ageDays,
      lifecycle,
      reasons: agingReasons(claim, scope, ageDays, lifecycle, protectedByIntent),
      policy,
      currentSession,
      sessions: sessions.size,
      suppressed: Boolean(claim.suppression?.globally),
    });
  }

  // 6. Near-duplicate notes: keep the newest wording, retire the older copy.
  report.merged = mergeDuplicateNotes(state, userId, now);
  report.expired += report.merged;

  // 7. Contradictions. Two live user claims for the same slot with different
  //    values are ambiguous, not resolvable by a coin flip.
  report.contradictions = flagContradictions(claims, now, state, userId);

  const lastBeliefsBuild = state.builds
    .filter((build) => build.userId === userId && build.layer === 'beliefs' && build.status === 'active')
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
  report.dueForConsolidation =
    !lastBeliefsBuild ||
    nowMs - Date.parse(lastBeliefsBuild.createdAt) > 6 * 3_600_000 ||
    claims.some(
      (claim) =>
        claim.status !== 'superseded' &&
        Date.parse(claim.lastConfirmed ?? claim.observedAt) > Date.parse(lastBeliefsBuild.createdAt),
    );

  return report;
}

function tierFor(
  claim: Claim,
  context: {
    sessions: number;
    supportCount: number;
    ageDays: number;
    currentSession: boolean;
    policy: PolicyConfig;
  },
): MemoryTier {
  if (claim.flags.pinned) return 'long_term';
  if (claim.predicate === 'constraint:never' || claim.predicate.startsWith('perm:')) return 'long_term';
  if (claim.volatility === 'durable' || claim.volatility === 'permanent') {
    // A durable statement is long-term unless it was observed once, very
    // recently, in the current session — then it is still provisional.
    if (context.currentSession && context.sessions <= 1 && context.supportCount <= 1) return 'short_term';
    return 'long_term';
  }
  if (claim.volatility === 'slow') {
    return context.sessions >= 2 || context.ageDays >= 30 ? 'long_term' : 'short_term';
  }
  if (
    (claim.volatility === 'ephemeral' || claim.volatility === 'transient') &&
    context.sessions >= context.policy.consolidation.promoteSessions &&
    (claim.importance ?? 0.5) >= 0.7 &&
    context.ageDays >= context.policy.consolidation.promoteDays
  ) {
    return 'long_term';
  }
  return context.currentSession ? 'working' : 'short_term';
}

function mergeDuplicateNotes(
  state: PalimpsestState,
  userId: string,
  now: string,
): number {
  const notes = state.claims
    .filter(
      (claim) =>
        claim.userId === userId &&
        (claim.predicate === 'note' || claim.predicate === 'current_status') &&
        claim.status === 'asserted' &&
        claim.validTo === undefined &&
        isLiveAt(claim, now),
    )
    .sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt));

  let merged = 0;
  const kept: Claim[] = [];
  for (const note of notes) {
    const duplicate = kept.find(
      (candidate) =>
        candidate.predicate === note.predicate &&
        jaccard(tokensOf(candidate.objectText), tokensOf(note.objectText)) >= 0.85,
    );
    if (duplicate) {
      note.validTo = now;
      note.expiredAt = now;
      note.supersededBy = duplicate.id;
      merged += 1;
      continue;
    }
    // An exact repeat inside the same session is confirmation, not a second note.
    if (kept.some((candidate) => candidate.objectText.toLowerCase() === note.objectText.toLowerCase())) {
      note.validTo = now;
      note.expiredAt = now;
      merged += 1;
      continue;
    }
    kept.push(note);
  }
  return merged;
}

function flagContradictions(
  claims: readonly Claim[],
  now: string,
  state: PalimpsestState,
  userId: string,
): number {
  const groups = new Map<string, Claim[]>();
  for (const claim of claims) {
    if (!claim.slot) continue;
    if (claim.status !== 'asserted' && claim.status !== 'disputed') continue;
    if (!isLiveAt(claim, now)) continue;
    const applicability = classifyApplicability(claim, state, userId);
    const scopeKey =
      applicability.scope === 'project'
        ? `project:${(applicability.projects ?? []).slice().sort().join('|')}`
        : applicability.scope;
    const key = `${claim.subjectId}:${claim.predicate}:${claim.slot}:${scopeKey}`;
    const group = groups.get(key);
    if (group) group.push(claim);
    else groups.set(key, [claim]);
  }

  let conflicts = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const values = new Set(group.map((claim) => claim.objectText.toLowerCase().trim()));
    if (values.size < 2) continue;
    for (const claim of group) {
      if (claim.status !== 'disputed') claim.status = 'disputed';
    }
    conflicts += 1;
  }
  return conflicts;
}

function tokensOf(text: string): Set<string> {
  return new Set(tokenize(text));
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// ─── Adaptive aging 2.0 ─────────────────────────────────────────

interface AgingContext {
  now: string;
  asOfMs: number;
  ageDays: number;
  policy: PolicyConfig;
  currentSession: boolean;
  sessions?: number;
  suppressed?: boolean;
}

function lifecycleFor(
  claim: Claim,
  ctx: { scope: string; ageDays: number; protectedByIntent: boolean; currentSession: boolean; sessions: number },
): MemoryLifecycleState {
  if (claim.status === 'retracted') return 'retracted';
  if (claim.status === 'superseded') return 'superseded';
  if (claim.status === 'disputed') return 'disputed';
  if (claim.status === 'invalidated') return 'retracted';
  if (ctx.protectedByIntent) return 'active';
  if (claim.predicate === 'current_status' || claim.volatility === 'ephemeral') {
    if (ctx.ageDays >= 60) return 'archived';
    if (ctx.ageDays >= 14) return 'dormant';
    return 'active';
  }
  if (ctx.scope === 'project') {
    if (ctx.ageDays >= 730) return 'archived';
    if (ctx.ageDays >= 180 && ctx.sessions < 2) return 'dormant';
    return 'active';
  }
  if (claim.volatility === 'transient' && ctx.ageDays >= 14) return 'dormant';
  if (claim.volatility === 'slow' && ctx.ageDays >= 365) return 'dormant';
  if (claim.trust < 3 && claim.confidence < 0.55 && ctx.ageDays >= 180) return 'dormant';
  if ((claim.importance ?? 0.5) <= 0.12 && ctx.ageDays >= 365) return 'archived';
  return 'active';
}

function agingReasons(
  claim: Claim,
  scope: string,
  ageDays: number,
  lifecycle: MemoryLifecycleState,
  protectedByIntent: boolean,
): string[] {
  const reasons: string[] = [];
  if (protectedByIntent) reasons.push('Protected: pinned, permanent, or explicit user constraint');
  if (scope === 'project') reasons.push('Project-scoped memory; dormant state stays searchable on explicit project return');
  if (claim.predicate === 'current_status') reasons.push('Temporary status ages faster than stable facts');
  if (ageDays > 0) reasons.push(`Last confirmed ${Math.round(ageDays)}d ago`);
  reasons.push(`Lifecycle: ${lifecycle}`);
  if (claim.recallCount && claim.recallCount > 0) {
    reasons.push(`Exposed ${claim.recallCount} time(s); exposure alone never raises retention`);
  }
  return reasons;
}

function applyAging(
  claim: Claim,
  ctx: AgingContext & { lifecycle: MemoryLifecycleState; reasons: string[] },
): void {
  const dimensions = computeDimensions(claim, ctx);
  const aging: ClaimAging = {
    policyVersion: AGING_POLICY_VERSION,
    evaluatedAt: ctx.now,
    lifecycle: ctx.lifecycle,
    reasons: ctx.reasons,
    dimensions,
    source: 'curation',
  };
  claim.lifecycle = ctx.lifecycle;
  claim.aging = aging;
  claim.dimensions = dimensions;
  claim.agingPolicyVersion = AGING_POLICY_VERSION;
}

function computeDimensions(
  claim: Claim,
  ctx: AgingContext & { lifecycle: MemoryLifecycleState },
): MemoryDimensions {
  const expiredOrClosed = claim.status === 'superseded' || claim.status === 'retracted' || claim.status === 'invalidated' || ctx.lifecycle === 'expired';
  const validity =
    expiredOrClosed ? 0 : claim.status === 'disputed' || ctx.lifecycle === 'disputed' ? 0.5 : 1;

  // Calibrated confidence: source reliability and independent corroboration
  // matter; a raw model-supplied confidence number is not ground truth.
  let confidence = claim.confidence;
  if (claim.claimant.kind !== 'user') confidence = Math.min(confidence, 0.75);
  if (claim.trust <= 1) confidence = Math.min(confidence, 0.6);
  if ((ctx.sessions ?? 1) >= 2) confidence = Math.min(0.99, confidence + 0.03);
  if (claim.status === 'disputed') confidence = Math.min(confidence, 0.45);
  if (expiredOrClosed) confidence = Math.min(confidence, 0.1);

  const utilityMean = claim.utility.alpha / Math.max(1, claim.utility.alpha + claim.utility.beta);

  const activationHalfLife =
    claim.predicate === 'current_status'
      ? 7
      : ctx.policy.retrieval.attentionHalfLifeDays[claim.volatility];
  let activation = activationHalfLife === null || activationHalfLife === undefined
    ? 1
    : Math.pow(0.5, Math.max(0, ctx.ageDays) / activationHalfLife);
  if (ctx.lifecycle === 'dormant') activation *= 0.2;
  if (ctx.lifecycle === 'archived') activation *= 0.05;
  if (ctx.suppressed) activation *= 0.3;

  const freshness = freshnessFor(claim, ctx.ageDays);
  const tierScore = claim.tier === 'long_term' ? 0.75 : claim.tier === 'short_term' ? 0.45 : 0.25;
  const protection =
    claim.flags.pinned || claim.predicate === 'constraint:never' || claim.predicate.startsWith('perm:') || claim.volatility === 'permanent'
      ? 0.3
      : 0;
  const retention = clamp(
    (claim.importance ?? 0.5) * 0.55 + tierScore * 0.3 + (claim.trust / 3) * 0.1 + protection,
    0,
    1,
  );

  return {
    validity,
    confidence: round3(clamp(confidence, 0, 1)),
    activation: round3(clamp(activation, 0, 1)),
    utility: round3(clamp(utilityMean, 0, 1)),
    retention: round3(retention),
    freshness: round3(freshness),
  };
}

function freshnessFor(claim: Claim, ageDays: number): number {
  if (claim.predicate === 'current_status') return round3(Math.pow(0.5, Math.max(0, ageDays) / 7));
  switch (claim.volatility) {
    case 'permanent':
      return 1;
    case 'ephemeral':
      return round3(Math.pow(0.5, Math.max(0, ageDays) / 2));
    case 'transient':
      return round3(Math.pow(0.5, Math.max(0, ageDays) / 14));
    case 'slow':
      return round3(Math.pow(0.5, Math.max(0, ageDays) / 240));
    case 'durable':
      return round3(Math.pow(0.5, Math.max(0, ageDays) / 720));
  }
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Number.isFinite(value) ? value : 0));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
