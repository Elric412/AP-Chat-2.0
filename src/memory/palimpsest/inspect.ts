/**
 * Read-only inspection queries for the memory UI and tools.
 *
 * These are projections, not a second source of truth: every field comes from
 * the same rows recall reads, and every view carries the ids needed to inspect,
 * edit or forget the exact claim. Kept out of `engine.ts` so the facade stays a
 * list of transactions rather than a place where query logic accumulates.
 */

import { axesForClaim } from './axes';
import { renderClaim } from './recall';
import type { PalimpsestState } from './store';
import type { Belief, Claim, Episode, LedgerEvent, MemoryTier, Pattern } from './types';

export interface ClaimView {
  claim: Claim;
  /** Facets the claim can answer, for filtering and "why" explanations. */
  axis: string[];
  subjectName: string;
  /** Same line the pack and profile render, so the UI cannot disagree with chat. */
  rendered: string;
  /** Source conversations, newest last. */
  sources: { eventId: string; sessionId?: string; occurredAt: string; text: string | null }[];
  /** Superseded value this claim replaced, when there is one. */
  supersedes?: { id: string; objectText: string; validTo?: string };
  /** Newer claim that replaced this one. */
  supersededBy?: { id: string; objectText: string };
}

export interface ClaimFilter {
  tier?: MemoryTier;
  status?: Claim['status'];
  predicate?: string;
  axis?: string;
  /** Case-insensitive substring over predicate, slot and object. */
  query?: string;
  includeInactive?: boolean;
  limit?: number;
}

function isActive(claim: Claim): boolean {
  return claim.status !== 'invalidated' && claim.status !== 'retracted' && claim.status !== 'superseded';
}

function sourcesOf(claim: Claim, events: ReadonlyMap<string, LedgerEvent>): ClaimView['sources'] {
  return claim.evidence
    .map((ref) => events.get(ref.eventId))
    .filter((event): event is LedgerEvent => event !== undefined)
    .map((event) => ({
      eventId: event.id,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      occurredAt: event.occurredAt,
      text: event.contentText,
    }));
}

export function listClaimViews(
  state: PalimpsestState,
  userId: string,
  filter: ClaimFilter = {},
): ClaimView[] {
  const events = new Map(state.events.filter((event) => event.userId === userId).map((event) => [event.id, event]));
  const entities = new Map(state.entities.map((entity) => [entity.id, entity]));
  const claims = new Map(state.claims.filter((claim) => claim.userId === userId).map((claim) => [claim.id, claim]));
  const needle = filter.query?.trim().toLowerCase();

  const views = state.claims
    .filter((claim) => claim.userId === userId)
    .filter((claim) => filter.includeInactive === true || isActive(claim))
    .filter((claim) => (filter.tier ? (claim.tier ?? 'short_term') === filter.tier : true))
    .filter((claim) => (filter.status ? claim.status === filter.status : true))
    .filter((claim) => (filter.predicate ? claim.predicate === filter.predicate : true))
    .filter((claim) =>
      needle ? `${claim.predicate} ${claim.slot ?? ''} ${claim.objectText}`.toLowerCase().includes(needle) : true,
    )
    .map((claim) => {
      const successor = claim.supersededBy ? claims.get(claim.supersededBy) : undefined;
      const predecessor = state.claims.find((candidate) => candidate.supersededBy === claim.id);
      return {
        claim,
        axis: axesForClaim(claim),
        subjectName: entities.get(claim.subjectId)?.canonicalName ?? 'User',
        rendered: renderClaim(claim, entities.get(claim.subjectId), state),
        sources: sourcesOf(claim, events),
        ...(predecessor
          ? { supersedes: { id: predecessor.id, objectText: predecessor.objectText, ...(predecessor.validTo ? { validTo: predecessor.validTo } : {}) } }
          : {}),
        ...(successor ? { supersededBy: { id: successor.id, objectText: successor.objectText } } : {}),
      } satisfies ClaimView;
    })
    .filter((view) => (filter.axis ? view.axis.includes(filter.axis) : true))
    .sort((left, right) => {
      const leftTime = Date.parse(left.claim.lastConfirmed ?? left.claim.observedAt);
      const rightTime = Date.parse(right.claim.lastConfirmed ?? right.claim.observedAt);
      if (rightTime !== leftTime) return rightTime - leftTime;
      return left.claim.id.localeCompare(right.claim.id);
    });

  return filter.limit ? views.slice(0, filter.limit) : views;
}

export interface ClaimHistory {
  versions: Claim[];
  events: LedgerEvent[];
}

/** Every version of a fact: the claim, what it replaced, and what replaced it. */
export function claimHistory(state: PalimpsestState, claimId: string): ClaimHistory {
  const claim = state.claims.find((candidate) => candidate.id === claimId);
  if (!claim) return { versions: [], events: [] };

  const versions = new Map<string, Claim>();
  let cursor: Claim | undefined = claim;
  // Walk backwards to the first value in the chain.
  while (cursor) {
    versions.set(cursor.id, cursor);
    const predecessor: Claim | undefined = state.claims.find((candidate) => candidate.supersededBy === cursor?.id);
    cursor = predecessor;
  }
  // Then forwards to the current value.
  cursor = claim;
  while (cursor?.supersededBy) {
    const next = state.claims.find((candidate) => candidate.id === cursor?.supersededBy);
    if (!next || versions.has(next.id)) break;
    versions.set(next.id, next);
    cursor = next;
  }

  const ordered = [...versions.values()].sort((left, right) => {
    for (let index = 0; index < 3; index++) {
      if (left.observedOrder[index] !== right.observedOrder[index]) {
        return left.observedOrder[index] - right.observedOrder[index];
      }
    }
    return left.id.localeCompare(right.id);
  });
  const eventIds = new Set(ordered.flatMap((version) => version.evidence.map((ref) => ref.eventId)));
  return {
    versions: ordered,
    events: state.events.filter((event) => eventIds.has(event.id)),
  };
}

export interface MemoryOverview {
  claims: number;
  longTerm: number;
  shortTerm: number;
  working: number;
  disputed: number;
  superseded: number;
  episodes: number;
  beliefs: Belief[];
  patterns: Pattern[];
  episodesList: Episode[];
  lastLearnedAt: string | null;
}

export function memoryOverview(state: PalimpsestState, userId: string): MemoryOverview {
  const claims = state.claims.filter((claim) => claim.userId === userId);
  const active = claims.filter(isActive);
  const beliefBuild = state.activeBuilds.beliefs;
  const patternBuild = state.activeBuilds.patterns;
  const timestamps = active
    .map((claim) => claim.lastConfirmed ?? claim.observedAt)
    .sort((left, right) => Date.parse(right) - Date.parse(left));

  return {
    claims: active.length,
    longTerm: active.filter((claim) => claim.tier === 'long_term').length,
    shortTerm: active.filter((claim) => claim.tier === 'short_term').length,
    working: active.filter((claim) => claim.tier === 'working').length,
    disputed: active.filter((claim) => claim.status === 'disputed').length,
    superseded: claims.filter((claim) => claim.status === 'superseded').length,
    episodes: state.episodes.filter((episode) => episode.userId === userId).length,
    beliefs: state.beliefs.filter(
      (belief) =>
        belief.userId === userId && !belief.invalidated && (beliefBuild === undefined || belief.buildId === beliefBuild),
    ),
    patterns: state.patterns.filter(
      (pattern) =>
        pattern.userId === userId && !pattern.invalidated && (patternBuild === undefined || pattern.buildId === patternBuild),
    ),
    episodesList: state.episodes
      .filter((episode) => episode.userId === userId)
      .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt)),
    lastLearnedAt: timestamps[0] ?? null,
  };
}

// ─── Memory health diagnostics and maintenance doctor ───────────

export interface MemoryHealthReport {
  userId: string;
  generatedAt: string;
  policyVersion: string;
  counts: {
    totalClaims: number;
    active: number;
    dormant: number;
    archived: number;
    expired: number;
    superseded: number;
    disputed: number;
    projectScoped: number;
    globalOrPersonalScoped: number;
  };
  projectDistribution: Record<string, number>;
  staleCandidates: number;
  unresolvedContradictions: number;
  duplicateRatio: number;
  unsupportedInferences: number;
  retrieval: {
    traces: number;
    totalInjected: number;
    meanRejected: number;
    helpfulMemoryRate: number;
    falseActivationRate: number;
  };
  utility: {
    exposedMemories: number;
    helpfulMemories: number;
    correctionFrequency: number;
  };
  dream: {
    pendingJobs: number;
    completedJobs: number;
    failedJobs: number;
    lastCompletedAt: string | null;
    consolidationSuccessRate: number;
    backlog: number;
  };
}

export interface MemoryDoctorFinding {
  code: string;
  severity: 'info' | 'warn';
  message: string;
  memoryIds: string[];
  proposal: string;
}

export interface MemoryDoctorReport {
  userId: string;
  generatedAt: string;
  findings: MemoryDoctorFinding[];
  applied?: { repairedApplicability: number };
}

export function inspectMemoryHealth(
  state: PalimpsestState,
  userId: string,
  now: string,
  options: { policyVersion: string },
): MemoryHealthReport {
  const claims = state.claims.filter((claim) => claim.userId === userId);
  const active = claims.filter((claim) => isActive(claim));
  const nowMs = Date.parse(now);
  const projectDistribution: Record<string, number> = {};
  let projectScoped = 0;
  let dormant = 0;
  let archived = 0;
  let expired = 0;

  for (const claim of claims) {
    if (claim.lifecycle === 'dormant') dormant += 1;
    if (claim.lifecycle === 'archived') archived += 1;
    if (claim.lifecycle === 'expired' || (claim.expiredAt && claim.status !== 'superseded')) expired += 1;
    const optional = claim as Claim & { applicability?: { scope?: string; projects?: string[] } };
    const projects = optional.applicability?.projects ?? [];
    if (optional.applicability?.scope === 'project' || claim.predicate === 'works_on' || claim.predicate === 'project_uses' || claim.predicate === 'project_constraint') {
      projectScoped += 1;
      const anchors = projects.length > 0 ? projects : ['unknown'];
      for (const anchor of anchors) projectDistribution[anchor] = (projectDistribution[anchor] ?? 0) + 1;
    }
  }

  const staleCandidates = active.filter((claim) => {
    const ageDays = (nowMs - Date.parse(claim.lastConfirmed ?? claim.observedAt)) / 86_400_000;
    if (claim.predicate === 'current_status') return ageDays > 14;
    if (claim.predicate === 'works_on' || claim.predicate === 'project_uses') return ageDays > 180;
    return false;
  }).length;

  // Duplicate ratio: live claims sharing predicate + slot + normalised object.
  const buckets = new Map<string, number>();
  for (const claim of active) {
    const key = `${claim.subjectId}:${claim.predicate}:${claim.slot ?? ''}:${claim.objectText.trim().toLowerCase()}`;
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  let duplicateGroups = 0;
  let extraDuplicates = 0;
  for (const count of buckets.values()) {
    if (count > 1) {
      duplicateGroups += 1;
      extraDuplicates += count - 1;
    }
  }
  const duplicateRatio = active.length === 0 ? 0 : Number((extraDuplicates / active.length).toFixed(3));

  const eventIds = new Set(state.events.filter((event) => event.userId === userId).map((event) => event.id));
  let unsupportedInferences = 0;
  for (const pattern of state.patterns) {
    if (pattern.userId !== userId || pattern.invalidated) continue;
    if (pattern.supportEventIds.length < 2 || pattern.supportEventIds.some((id) => !eventIds.has(id))) {
      unsupportedInferences += 1;
    }
  }
  for (const belief of state.beliefs) {
    if (belief.userId !== userId || belief.invalidated) continue;
    if (belief.stage === 'established' && belief.supportCount < 2) unsupportedInferences += 1;
  }

  const traces = state.traces.filter((trace) => trace.userId === userId);
  const totalInjected = traces.reduce((sum, trace) => sum + trace.served.length, 0);
  const totalRejected = traces.reduce((sum, trace) => sum + (trace.rejections?.length ?? 0), 0);
  const outcomes = state.outcomes.filter((outcome) =>
    traces.some((trace) => trace.id === outcome.traceId),
  );
  const negativeSignals = new Set(['thumbs_down', 'user_corrected', 'memory_edited', 're_asked', 'abstained_then_supplied', 'task_fail', 'memory_irrelevant']);
  const negativeCount = outcomes.filter((outcome) => negativeSignals.has(outcome.signal)).length;
  const exposedMemories = active.filter((claim) => (claim.exposureCount ?? claim.recallCount ?? 0) > 0);
  const helpfulMemories = exposedMemories.filter((claim) => (claim.usefulCount ?? 0) > 0);
  const corrections = state.journal.filter((entry) => entry.userId === userId && entry.kind === 'correction').length;

  const dreamJobs = state.dreamJobs.filter((job) => job.userId === userId);
  const completedJobs = dreamJobs.filter((job) => job.status === 'completed').length;
  const failedJobs = dreamJobs.filter((job) => job.status === 'failed').length;
  const pendingJobs = dreamJobs.filter((job) => job.status === 'pending' || job.status === 'scheduled' || job.status === 'running').length;
  const lastCompleted = dreamJobs
    .filter((job) => job.status === 'completed' && job.completedAt)
    .sort((left, right) => Date.parse(right.completedAt ?? '') - Date.parse(left.completedAt ?? ''))[0];
  const checkpoint = state.dreamCheckpoints?.[userId]?.replayThroughSeq ?? 0;
  const maxSeq = state.events.filter((event) => event.userId === userId).reduce((max, event) => Math.max(max, event.seq), 0);

  return {
    userId,
    generatedAt: now,
    policyVersion: options.policyVersion,
    counts: {
      totalClaims: claims.length,
      active: active.length,
      dormant,
      archived,
      expired,
      superseded: claims.filter((claim) => claim.status === 'superseded').length,
      disputed: claims.filter((claim) => claim.status === 'disputed').length,
      projectScoped,
      globalOrPersonalScoped: claims.length - projectScoped,
    },
    projectDistribution,
    staleCandidates,
    unresolvedContradictions: claims.filter((claim) => claim.status === 'disputed').length,
    duplicateRatio,
    unsupportedInferences,
    retrieval: {
      traces: traces.length,
      totalInjected,
      meanRejected: traces.length === 0 ? 0 : Number((totalRejected / traces.length).toFixed(2)),
      helpfulMemoryRate: exposedMemories.length === 0 ? 0 : Number((helpfulMemories.length / exposedMemories.length).toFixed(3)),
      falseActivationRate: totalInjected === 0 ? 0 : Number((negativeCount / totalInjected).toFixed(3)),
    },
    utility: {
      exposedMemories: exposedMemories.length,
      helpfulMemories: helpfulMemories.length,
      correctionFrequency: claims.length === 0 ? 0 : Number((corrections / claims.length).toFixed(3)),
    },
    dream: {
      pendingJobs,
      completedJobs,
      failedJobs,
      lastCompletedAt: lastCompleted?.completedAt ?? null,
      consolidationSuccessRate: completedJobs + failedJobs === 0 ? 0 : Number((completedJobs / (completedJobs + failedJobs)).toFixed(3)),
      backlog: Math.max(0, maxSeq - checkpoint) + (duplicateGroups > 0 ? duplicateGroups : 0),
    },
  };
}

export function inspectMemoryDoctor(
  state: PalimpsestState,
  userId: string,
  now: string,
): MemoryDoctorReport {
  const findings: MemoryDoctorFinding[] = [];
  const claims = state.claims.filter((claim) => claim.userId === userId);
  const live = claims.filter(isActive);
  const nowMs = Date.parse(now);

  // 1. Project facts not classified as project-scoped.
  const misclassified = live.filter((claim) => {
    const projectPredicate = claim.predicate === 'works_on' || claim.predicate === 'project_uses' || claim.predicate === 'project_constraint';
    const applicability = (claim as Claim & { applicability?: { scope?: string } }).applicability;
    return projectPredicate && applicability !== undefined && applicability.scope !== 'project';
  });
  if (misclassified.length > 0) {
    findings.push({
      code: 'project-fact-global',
      severity: 'warn',
      message: `${misclassified.length} project fact(s) are not project-scoped.`,
      memoryIds: misclassified.map((claim) => claim.id),
      proposal: 'Backfill applicability with conservative project scope (ranks as repair; no data deleted).',
    });
  }

  // 2. Duplicate entities.
  const entityGroups = new Map<string, string[]>();
  for (const entity of state.entities.filter((candidate) => candidate.userId === userId)) {
    const names = [entity.canonicalName, ...entity.aliases].map((name) => name.trim().toLowerCase());
    for (const name of names) {
      const group = entityGroups.get(name);
      if (group) group.push(entity.id);
      else entityGroups.set(name, [entity.id]);
    }
  }
  const duplicateEntityIds = new Set<string>();
  for (const ids of entityGroups.values()) {
    if (ids.length > 1) for (const id of ids) duplicateEntityIds.add(id);
  }
  if (duplicateEntityIds.size > 0) {
    findings.push({
      code: 'duplicate-entities',
      severity: 'info',
      message: `${duplicateEntityIds.size} entities share a canonical name or alias.`,
      memoryIds: [...duplicateEntityIds],
      proposal: 'Review and merge aliases manually; no automatic merge is proposed.',
    });
  }

  // 3. Orphaned derived rows.
  const claimIds = new Set(claims.map((claim) => claim.id));
  const orphanBeliefs = state.beliefs.filter(
    (belief) => belief.userId === userId && !belief.invalidated && belief.supportClaimIds.some((id) => !claimIds.has(id)),
  );
  const orphanPatterns = state.patterns.filter(
    (pattern) => pattern.userId === userId && !pattern.invalidated && pattern.supportClaimIds.some((id) => !claimIds.has(id)),
  );
  if (orphanBeliefs.length + orphanPatterns.length > 0) {
    findings.push({
      code: 'orphaned-derived',
      severity: 'warn',
      message: `${orphanBeliefs.length + orphanPatterns.length} derived rows cite missing claims.`,
      memoryIds: [...orphanBeliefs, ...orphanPatterns].map((row) => row.id),
      proposal: 'Rebuild consolidation in Dream or retract the orphaned derived row.',
    });
  }

  // 4. Stale current-state claims.
  const staleStatus = live.filter(
    (claim) => claim.predicate === 'current_status' && (nowMs - Date.parse(claim.lastConfirmed ?? claim.observedAt)) / 86_400_000 > 14,
  );
  if (staleStatus.length > 0) {
    findings.push({
      code: 'stale-current-state',
      severity: 'warn',
      message: `${staleStatus.length} current-status claim(s) are older than 14 days.`,
      memoryIds: staleStatus.map((claim) => claim.id),
      proposal: 'Let curation mark them dormant; do not rewrite truth.',
    });
  }

  // 5. Unsupported generalizations.
  const eventIds = new Set(state.events.filter((event) => event.userId === userId).map((event) => event.id));
  const unsupportedPatterns = state.patterns.filter(
    (pattern) =>
      pattern.userId === userId &&
      !pattern.invalidated &&
      (pattern.supportEventIds.length < 2 || pattern.supportEventIds.some((id) => !eventIds.has(id)) || pattern.sessions < 2),
  );
  if (unsupportedPatterns.length > 0) {
    findings.push({
      code: 'unsupported-generalization',
      severity: 'warn',
      message: `${unsupportedPatterns.length} pattern(s) lack independent evidence.`,
      memoryIds: unsupportedPatterns.map((pattern) => pattern.id),
      proposal: 'Reject or roll back the pattern build; never serve it as global knowledge.',
    });
  }

  // 6. Unresolved contradictions.
  const disputed = claims.filter((claim) => claim.status === 'disputed');
  if (disputed.length > 0) {
    findings.push({
      code: 'unresolved-contradiction',
      severity: 'info',
      message: `${disputed.length} disputed claim(s) need a user decision.`,
      memoryIds: disputed.map((claim) => claim.id),
      proposal: 'Ask the user to confirm or correct; keep both rows until then.',
    });
  }

  // 7. Oversized global profile.
  const globalItems = live.filter((claim) => claim.predicate !== 'works_on' && claim.predicate !== 'project_uses' && claim.predicate !== 'project_constraint');
  if (globalItems.length > 40) {
    findings.push({
      code: 'oversized-global-profile',
      severity: 'info',
      message: `${globalItems.length} global/personal memories exceed the small global profile target.`,
      memoryIds: globalItems.slice(0, 20).map((claim) => claim.id),
      proposal: 'Review low-utility global memories; move project details to project scope.',
    });
  }

  // 8. Frequently injected but rarely useful.
  const noisy = live.filter(
    (claim) =>
      (claim.exposureCount ?? 0) >= 5 &&
      (claim.usefulCount ?? 0) === 0 &&
      claim.utility.beta > claim.utility.alpha,
  );
  if (noisy.length > 0) {
    findings.push({
      code: 'frequently-injected-unhelpful',
      severity: 'info',
      message: `${noisy.length} memory/memories were injected repeatedly without positive outcomes.`,
      memoryIds: noisy.map((claim) => claim.id),
      proposal: 'Suppress in the relevant project/domain or let them go dormant; do not delete valid facts.',
    });
  }

  return { userId, generatedAt: now, findings };
}
