/**
 * Dream: durable, idempotent memory consolidation.
 *
 * Inspired by Mem0's Dream concepts (merge, supersede, synthesise) and
 * implemented against Palimpsest's own rules:
 *
 *  - nothing is destructive: merged and superseded rows are retained as history;
 *  - patterns are additive and cite their evidence;
 *  - a candidate build is audited before one pointer flip makes it visible;
 *  - the job lives in the memory snapshot, so it survives a tab close (browser)
 *    or a restart (server) instead of vanishing with an interval timer.
 *
 * There is no cron in either runtime, so "scheduled" means: a job exists with a
 * due time, and whoever is awake claims it with a lease. The UI shows that state
 * honestly rather than pretending a background daemon is running.
 */

import type { AuditCheck } from './audit';
import {
  archiveStaleStatus,
  buildPattern,
  detectContradictions,
  mergeDuplicates,
  reclassifyPatternApplicability,
  refineMemory,
  synthesizeCandidates,
  supersedeOutdated,
  type DreamOpsDeps,
  type DreamPolicy,
  DREAM_POLICY,
} from './dream-ops';
import { sha256Hex, stableStringify } from './hash';

import type { PolicyConfig } from './policy';
import type { PalimpsestState } from './store';
import { looksInstructionLike, looksSensitive } from './extract';
import type { BuildIdentity, DreamAuditRecord, DreamChange, DreamJob, DreamSummary, Pattern } from './types';
import { transitionDreamJobStatus } from './types';

export interface DreamConfig {
  enabled: boolean;
  /** Synthesis writes pattern memories; merge and supersede run regardless. */
  synthesis: boolean;
  /** Minimum time between scheduled cycles for one user. */
  cadenceMs: number;
  /** A model may propose pattern wording; deterministic checks still decide. */
  modelSynthesis: boolean;
}

export const DEFAULT_DREAM_CONFIG: DreamConfig = {
  enabled: true,
  synthesis: true,
  cadenceMs: 7 * 86_400_000,
  modelSynthesis: false,
};

export const DREAM_MAX_ATTEMPTS = 3;
/** A lease longer than this is presumed abandoned and may be reclaimed. */
export const DREAM_LEASE_MS = 2 * 60_000;

export interface DreamDeps {
  now: () => string;
  newId: () => string;
  policy: PolicyConfig;
  dreamPolicy?: DreamPolicy;
  config?: DreamConfig;
  /** Identity of the worker holding the lease; defaults to a per-call id. */
  owner?: string;
}

export interface DreamProposal {
  statement: string;
  supportClaimIds: string[];
}

export type DreamSynthesizer = (input: {
  axis: string;
  claims: { id: string; text: string }[];
}) => Promise<DreamProposal[]>;

export interface DreamRunReport {
  status: 'completed' | 'skipped' | 'failed' | 'rejected';
  jobId?: string;
  buildId?: string;
  summary: DreamSummary;
  checks: AuditCheck[];
  reason?: string;
}

export function emptyDreamSummary(): DreamSummary {
  return {
    merged: 0,
    superseded: 0,
    synthesized: 0,
    refined: 0,
    contradictions: 0,
    rejected: 0,
    examined: 0,
    changes: [],
    rejectedReasons: [],
  };
}

export function dreamConfigVersion(config: DreamConfig, policy: DreamPolicy = DREAM_POLICY): string {
  return `dream_${sha256Hex(stableStringify({ ...config, policy: policy.version, thresholds: policy })).slice(0, 12)}`;
}

/**
 * Everything that can change consolidation output: which claims exist, what
 * they say, and whether they are still current. Two cycles with the same digest
 * must not both produce patterns.
 */
export function dreamInputDigest(state: PalimpsestState, userId: string, configVersion: string): {
  digest: string;
  claims: number;
  journalSeq: number;
} {
  const claims = state.claims
    .filter((claim) => claim.userId === userId)
    // Retention tier is deliberately excluded: curation changing a tier is not
    // new material to consolidate, and including it would make every run look
    // like a different input.
    .map((claim) => `${claim.id}:${claim.objectText}:${claim.status}:${claim.validTo ?? ''}`)
    .sort();
  const journalSeq = state.journal
    .filter((entry) => entry.userId === userId)
    .reduce((highest, entry) => Math.max(highest, entry.seq), 0);
  // New raw experiences are replay material even before extraction produces
  // claims, so the event boundary is part of the input digest.
  const eventSeq = state.events
    .filter((event) => event.userId === userId)
    .reduce((highest, event) => Math.max(highest, event.seq), 0);
  return {
    digest: sha256Hex(stableStringify({ claims, journalSeq, eventSeq, configVersion })),
    claims: claims.length,
    journalSeq,
  };
}

// ─── Job lifecycle ──────────────────────────────────────────────

function terminal(job: DreamJob): boolean {
  return job.status === 'completed' || job.status === 'cancelled';
}

function leaseFree(job: DreamJob, now: string): boolean {
  if (!job.lease) return true;
  return Date.parse(job.lease.expiresAt) <= Date.parse(now);
}

export function latestDreamJob(state: PalimpsestState, userId: string): DreamJob | undefined {
  return state.dreamJobs
    .filter((job) => job.userId === userId)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
}

export function activeDreamJob(state: PalimpsestState, userId: string): DreamJob | undefined {
  return state.dreamJobs.find(
    (job) => job.userId === userId && (job.status === 'pending' || job.status === 'scheduled' || job.status === 'running'),
  );
}

/**
 * Ensure a runnable job exists.
 *
 * Returns the existing open job if there is one (so a double click cannot queue
 * two cycles), and refuses to schedule when the last completed run covers the
 * current input or the cadence has not elapsed.
 */
export function scheduleDreamJob(
  state: PalimpsestState,
  userId: string,
  deps: DreamDeps,
  trigger: DreamJob['trigger'] = 'schedule',
): DreamJob | null {
  const config = deps.config ?? DEFAULT_DREAM_CONFIG;
  if (!config.enabled) return null;

  const open = activeDreamJob(state, userId);
  if (open) return open;

  const now = deps.now();
  const configVersion = dreamConfigVersion(config, deps.dreamPolicy ?? DREAM_POLICY);
  const boundary = dreamInputDigest(state, userId, configVersion);

  const completed = state.dreamJobs
    .filter((job) => job.userId === userId && job.status === 'completed')
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));

  const lastCompleted = completed[0];
  if (trigger !== 'manual' && lastCompleted) {
    const unchanged = lastCompleted.inputBoundary.inputDigest === boundary.digest;
    const withinCadence = Date.parse(now) - Date.parse(lastCompleted.createdAt) < config.cadenceMs;
    // Intelligent scheduling: a large volume of new experiences justifies an
    // early consolidation even inside the nominal cadence.
    const completedAt = Date.parse(lastCompleted.completedAt ?? lastCompleted.createdAt);
    const newEvents = state.events.filter(
      (event) => event.userId === userId && Date.parse(event.ingestedAt) > completedAt,
    ).length;
    const significantNewEvidence = newEvents >= 25;
    if (unchanged) return null;
    if (withinCadence && !significantNewEvidence) return null;
  }
  if (trigger === 'schedule' && !lastCompleted && boundary.claims === 0) return null;

  const job: DreamJob = {
    id: deps.newId(),
    userId,
    scopeId: state.claims.find((claim) => claim.userId === userId)?.scopeId ?? 'personal',
    status: 'scheduled',
    trigger,
    attempts: 0,
    maxAttempts: DREAM_MAX_ATTEMPTS,
    createdAt: now,
    scheduledFor: now,
    policyVersionId: deps.policy.version,
    configVersion,
    inputBoundary: { claims: boundary.claims, journalSeq: boundary.journalSeq, inputDigest: boundary.digest },
  };
  state.dreamJobs.push(job);
  trimJobs(state, userId);
  return job;
}

/**
 * Take the oldest runnable job for this user.
 *
 * A lease is required even in a single-process deployment: two tabs share one
 * IndexedDB snapshot and can both wake up, and the loser must not double-apply.
 */
export function claimDueDreamJob(
  state: PalimpsestState,
  userId: string,
  owner: string,
  now = new Date().toISOString(),
): DreamJob | null {
  const runnable = state.dreamJobs
    .filter(
      (job) =>
        job.userId === userId &&
        !terminal(job) &&
        leaseFree(job, now) &&
        (job.status === 'pending' ||
          job.status === 'scheduled' ||
          // An expired lease means whoever held it is gone; the run may be
          // reclaimed so a crashed worker cannot wedge consolidation forever.
          job.status === 'running' ||
          (job.status === 'failed' && job.attempts < job.maxAttempts)),
    )
    .sort((left, right) => Date.parse(left.scheduledFor) - Date.parse(right.scheduledFor));

  const job = runnable[0];
  if (!job) return null;
  // Only a job that is legally runnable may be claimed; a late claim must not
  // revive a cycle that finished or was cancelled while this worker slept.
  if (!transitionDreamJobStatus(job, 'running')) return null;
  job.attempts += 1;
  job.startedAt = now;
  job.lease = { owner, expiresAt: new Date(Date.parse(now) + DREAM_LEASE_MS).toISOString() };
  delete job.error;
  return job;
}

export function completeDreamJob(
  state: PalimpsestState,
  jobId: string,
  summary: DreamSummary,
  buildId: string | undefined,
  now: string,
): void {
  const job = state.dreamJobs.find((candidate) => candidate.id === jobId);
  if (!job) return;
  // A cancelled or already-completed cycle keeps its verdict even if the
  // worker that was running it finishes later.
  if (!transitionDreamJobStatus(job, 'completed')) return;
  job.completedAt = now;
  job.summary = summary;
  delete job.lease;
  if (buildId) job.buildId = buildId;
}

export function failDreamJob(state: PalimpsestState, jobId: string, error: string, now: string): void {
  const job = state.dreamJobs.find((candidate) => candidate.id === jobId);
  if (!job) return;
  // A failure below the attempt ceiling stays retryable; once the ceiling is
  // reached the job is failed for good so it cannot spin forever.
  if (!transitionDreamJobStatus(job, 'failed')) return;
  job.error = error.slice(0, 300);
  job.completedAt = now;
  delete job.lease;
}

export function cancelDreamJob(state: PalimpsestState, jobId: string, now: string): boolean {
  const job = state.dreamJobs.find((candidate) => candidate.id === jobId);
  if (!job || terminal(job)) return false;
  if (!transitionDreamJobStatus(job, 'cancelled')) return false;
  job.cancelledAt = now;
  delete job.lease;
  return true;
}

export function nextDreamRunAt(state: PalimpsestState, userId: string, config: DreamConfig = DEFAULT_DREAM_CONFIG): string | null {
  if (!config.enabled) return null;
  const open = activeDreamJob(state, userId);
  if (open) return open.scheduledFor;
  const last = latestDreamJob(state, userId);
  if (!last || last.status !== 'completed') return null;
  return new Date(Date.parse(last.createdAt) + config.cadenceMs).toISOString();
}

function trimJobs(state: PalimpsestState, userId: string): void {
  const finished = state.dreamJobs
    .filter((job) => job.userId === userId && (job.status === 'completed' || job.status === 'cancelled'))
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  // Keep the audit trail bounded but long enough to explain recent behaviour.
  const removable = new Set(finished.slice(20).map((job) => job.id));
  if (removable.size === 0) return;
  state.dreamJobs = state.dreamJobs.filter((job) => !removable.has(job.id));
}

// ─── Candidate gates and promotion ──────────────────────────────

export function auditPatternCandidate(
  state: PalimpsestState,
  userId: string,
  pattern: Pattern,
): AuditCheck[] {
  const claims = new Map(
    state.claims.filter((claim) => claim.userId === userId).map((claim) => [claim.id, claim]),
  );
  const evidenceFailures: string[] = [];
  const amplificationFailures: string[] = [];
  const independenceFailures: string[] = [];

  for (const id of pattern.supportClaimIds) {
    const claim = claims.get(id);
    if (!claim) {
      evidenceFailures.push(`pattern:${pattern.id} cites missing claim:${id}`);
      continue;
    }
    if (claim.status !== 'asserted' && claim.status !== 'third_party_claim') {
      evidenceFailures.push(`pattern:${pattern.id} cites retired claim:${id}`);
    }
    if (claim.trust < pattern.trust) {
      amplificationFailures.push(`pattern:${pattern.id} trust ${pattern.trust} exceeds claim ${id}`);
    }
    if (claim.flags.sensitive) evidenceFailures.push(`pattern:${pattern.id} cites a sensitive claim:${id}`);
  }

  const events = new Set(
    state.events.filter((event) => event.userId === userId).map((event) => event.id),
  );
  const supportEvidence = new Set<string>();
  for (const id of pattern.supportClaimIds) {
    const claim = claims.get(id);
    if (claim) for (const ref of claim.evidence) supportEvidence.add(ref.eventId);
  }
  for (const id of pattern.supportEventIds) {
    if (!events.has(id)) evidenceFailures.push(`pattern:${pattern.id} cites missing evidence:${id}`);
    else if (supportEvidence.size > 0 && !supportEvidence.has(id)) {
      evidenceFailures.push(`pattern:${pattern.id} cites evidence not referenced by its support claims:${id}`);
    }
  }
  if (pattern.supportEventIds.length < 2) {
    independenceFailures.push(`pattern:${pattern.id} rests on a single observation`);
  }
  if (looksSensitive(pattern.statement) || looksInstructionLike(pattern.statement)) {
    evidenceFailures.push(`pattern:${pattern.id} statement looks sensitive or instruction-like`);
  }

  return [
    { name: 'pattern-evidence', ok: evidenceFailures.length === 0, failures: evidenceFailures },
    { name: 'pattern-non-amplification', ok: amplificationFailures.length === 0, failures: amplificationFailures },
    { name: 'pattern-independence', ok: independenceFailures.length === 0, failures: independenceFailures },
  ];
}

function existingPatternCovers(existing: readonly Pattern[], candidate: Pattern): boolean {
  const support = new Set(candidate.supportClaimIds);
  return existing.some(
    (pattern) =>
      !pattern.invalidated &&
      (pattern.id === candidate.id ||
        pattern.supportClaimIds.every((id) => support.has(id)) ||
        (pattern.axis === candidate.axis && pattern.statement === candidate.statement)),
  );
}

/**
 * Promote a pattern build with one pointer flip.
 *
 * A rejected candidate leaves the previous build serving recall, exactly like
 * the beliefs build: the user never sees a half-consolidated memory.
 */
function promotePatterns(
  state: PalimpsestState,
  userId: string,
  candidates: readonly Pattern[],
  deps: DreamDeps,
): { buildId: string | null; checks: AuditCheck[]; rejected: string[] } {
  if (candidates.length === 0) return { buildId: null, checks: [], rejected: [] };

  const checks = candidates.flatMap((pattern) => auditPatternCandidate(state, userId, pattern));
  const failures = checks.filter((check) => !check.ok);
  if (failures.length > 0) {
    return {
      buildId: null,
      checks,
      rejected: failures.flatMap((check) => check.failures),
    };
  }

  const build: BuildIdentity = {
    id: `build_${sha256Hex(`${deps.newId()}:patterns`).slice(0, 20)}`,
    userId,
    layer: 'patterns',
    compilerVersion: 'patterns-compiler-1',
    policyVersionId: deps.policy.version,
    promptIds: {},
    modelIds: {},
    inputDigest: sha256Hex(
      stableStringify(candidates.map((pattern) => `${pattern.id}:${pattern.statement}`).sort()),
    ),
    status: 'candidate',
    createdAt: deps.now(),
  };
  state.builds.push(build);

  const fresh = candidates.map((pattern) => ({ ...pattern, buildId: build.id }));
  state.patterns.push(...fresh);

  const previousId = state.activeBuilds.patterns;
  const previous = state.builds.find((candidate) => candidate.id === previousId);
  if (previous) previous.status = 'retired';
  build.status = 'active';
  build.promotedAt = deps.now();
  state.activeBuilds.patterns = build.id;

  prunePatternBuilds(state, userId);
  return { buildId: build.id, checks, rejected: [] };
}

function prunePatternBuilds(state: PalimpsestState, userId: string): void {
  const retired = state.builds
    .filter((build) => build.userId === userId && build.layer === 'patterns' && build.status === 'retired')
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const removable = new Set(retired.slice(2).map((build) => build.id));
  if (removable.size === 0) return;
  state.builds = state.builds.filter((build) => !removable.has(build.id));
  state.patterns = state.patterns.filter((pattern) => !removable.has(pattern.buildId));
}

export function rollbackPatterns(
  state: PalimpsestState,
  userId: string,
): { ok: boolean; activeBuildId?: string; reason?: string } {
  const currentId = state.activeBuilds.patterns;
  const previous = state.builds
    .filter(
      (build) =>
        build.userId === userId &&
        build.layer === 'patterns' &&
        build.id !== currentId &&
        build.status !== 'failed',
    )
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
  if (!previous) return { ok: false, reason: 'No previous pattern build to roll back to' };

  const current = state.builds.find((build) => build.id === currentId);
  if (current) current.status = 'retired';
  previous.status = 'active';
  state.activeBuilds.patterns = previous.id;
  return { ok: true, activeBuildId: previous.id };
}

// ─── The cycle ──────────────────────────────────────────────────

/**
 * Immediate reconciliation, inside the commit that produced the claims.
 * Only the two safe, deterministic operations run here; synthesis waits for a
 * scheduled cycle because it is the expensive and opinionated part.
 */
export function reconcileAfterCommit(
  state: PalimpsestState,
  userId: string,
  deps: DreamDeps,
): { merged: number; superseded: number } {
  const ops: DreamOpsDeps = {
    userId,
    now: deps.now(),
    newId: deps.newId,
    policy: deps.dreamPolicy ?? DREAM_POLICY,
    memoryPolicy: deps.policy,
  };
  const merged = mergeDuplicates(state, ops);
  const superseded = supersedeOutdated(state, ops);
  return { merged: merged.changes.length, superseded: superseded.changes.length };
}

/**
 * Run one dream cycle for one user.
 *
 * The caller owns the repository transaction, so this function only mutates the
 * draft state it is handed. Every failure is captured on the job and returned;
 * nothing throws at the caller.
 */
export function runDreamCycle(
  state: PalimpsestState,
  userId: string,
  deps: DreamDeps,
  /** Model-proposed wording per axis, resolved outside the transaction. */
  proposalsByAxis?: ReadonlyMap<string, DreamProposal[]>,
  /** A job already claimed by `claimDueDreamJob`; reuse it instead of a new one. */
  existingJobId?: string,
): DreamRunReport {
  const config = deps.config ?? DEFAULT_DREAM_CONFIG;
  const summary = emptyDreamSummary();
  if (!config.enabled) {
    return { status: 'skipped', summary, checks: [], reason: 'Dream is disabled for this user' };
  }

  const now = deps.now();
  const configVersion = dreamConfigVersion(config, deps.dreamPolicy ?? DREAM_POLICY);
  const boundary = dreamInputDigest(state, userId, configVersion);
  summary.examined = boundary.claims;

  const duplicateRun = state.dreamJobs.find(
    (job) => job.userId === userId && job.status === 'completed' && job.inputBoundary.inputDigest === boundary.digest,
  );
  if (duplicateRun) {
    return {
      status: 'skipped',
      jobId: duplicateRun.id,
      summary,
      checks: [],
      reason: 'This exact memory state was already consolidated',
    };
  }

  const claimed = existingJobId ? state.dreamJobs.find((candidate) => candidate.id === existingJobId) : undefined;
  const job = claimed ?? scheduleDreamJob(state, userId, deps, 'manual') ?? activeDreamJob(state, userId);
  if (!job) {
    return { status: 'skipped', summary, checks: [], reason: 'No dream job could be scheduled' };
  }
  // The job may have been finished by another tab between scheduling and this
  // call; refuse to reopen it instead of silently overwriting a verdict. A
  // still-scheduled job (manual run of an unclaimed job) enters `running` here.
  if (!transitionDreamJobStatus(job, 'running')) {
    return { status: 'skipped', summary, checks: [], reason: 'Dream job has already finished' };
  }
  if (!claimed) {
    job.attempts += 1;
    job.startedAt = now;
  }
  job.lease = { owner: deps.owner ?? 'inline', expiresAt: new Date(Date.parse(now) + DREAM_LEASE_MS).toISOString() };

  const ops: DreamOpsDeps = {
    userId,
    now,
    newId: deps.newId,
    policy: deps.dreamPolicy ?? DREAM_POLICY,
    memoryPolicy: deps.policy,
  };

  try {
    // ─── Replay: bounded, incremental review of new experiences ───
    const userEvents = state.events
      .filter((event) => event.userId === userId)
      .sort((left, right) => left.seq - right.seq);
    const checkpoint = state.dreamCheckpoints?.[userId]?.replayThroughSeq ?? 0;
    const replayEvents = userEvents.filter((event) => event.seq > checkpoint);
    const replayChanges: DreamChange[] = [];
    if (replayEvents.length > 0) {
      const userAuthored = replayEvents.filter((event) => event.principal.kind === 'user').length;
      const sessions = new Set(replayEvents.flatMap((event) => (event.sessionId ? [event.sessionId] : []))).size;
      replayChanges.push({
        kind: 'replay',
        targetId: 'replay',
        detail: `Replayed ${replayEvents.length} new experience(s): ${userAuthored} user, ${sessions} session(s)`,
        evidenceClaimIds: [],
        operation: 'experience-replay',
        reason: 'Incremental replay since last durable checkpoint',
        applied: true,
      });
    }
    summary.replayed = replayEvents.length;
    summary.replayThroughSeq = replayEvents.length > 0 ? replayEvents[replayEvents.length - 1]!.seq : checkpoint;

    const merged = mergeDuplicates(state, ops);
    const superseded = supersedeOutdated(state, ops);
    // Contradictions must be read from the settled set *before* curation, which
    // marks split slots disputed: afterwards there is nothing live left to see.
    const contradictions = detectContradictions(state, ops);
    const refined = refineMemory(state, ops);
    const archived = archiveStaleStatus(state, ops);
    const rejected: string[] = [...merged.rejected, ...superseded.rejected];

    const patterns: Pattern[] = [];
    if (config.synthesis) {
      const synthesis = synthesizeCandidates(state, ops);
      rejected.push(...synthesis.rejected);
      const active = state.patterns.filter(
        (pattern) => !pattern.invalidated && pattern.buildId === state.activeBuilds.patterns,
      );
      const seen = new Set<string>();

      for (const candidate of synthesis.candidates.slice(0, ops.policy.maxPatternsPerRun)) {
        const lead = candidate.claims[0];
        if (!lead) continue;

        const statements: DreamProposal[] = config.modelSynthesis
          ? [...(proposalsByAxis?.get(candidate.axis) ?? [])]
          : [];

        // A model statement is only accepted when it cites real support from
        // this candidate set and passes the same content checks as a claim.
        const accepted = statements.find(
          (proposal) =>
            proposal.statement.trim().length > 0 &&
            proposal.statement.length <= 240 &&
            proposal.supportClaimIds.length >= 2 &&
            proposal.supportClaimIds.every((id) => candidate.claims.some((claim) => claim.id === id)),
        );

        const pattern = buildPattern({
          userId,
          claim: lead,
          axis: candidate.axis,
          claims: candidate.claims,
          supportEventIds: candidate.supportEventIds,
          sessions: candidate.sessions,
          confidence: candidate.confidence,
          now,
          applicability: candidate.applicability,
        });
        if (accepted) pattern.statement = accepted.statement.trim();
        if (seen.has(pattern.id) || existingPatternCovers(active, pattern)) continue;
        seen.add(pattern.id);
        patterns.push(pattern);
      }
    }

    const promotion = promotePatterns(state, userId, patterns, deps);
    rejected.push(...promotion.rejected);
    reclassifyPatternApplicability(state, userId);

    summary.merged = merged.changes.length;
    summary.superseded = superseded.changes.length;
    summary.refined = refined.changes.length;
    summary.synthesized = patterns.length - promotion.rejected.length;
    summary.contradictions = contradictions.changes.length;
    summary.rejected = rejected.length;
    const rawChanges = [
      ...replayChanges,
      ...merged.changes,
      ...superseded.changes,
      ...refined.changes,
      ...archived.changes,
      ...contradictions.changes,
    ];
    const rollbackRef = promotion.buildId ?? undefined;
    summary.changes = rawChanges.map((change) => ({
      ...change,
      operation: change.operation ?? `${change.kind}`,
      ...(change.reason ? {} : { reason: change.detail }),
      policyVersion: deps.policy.version,
      validatorOk: promotion.checks.every((check) => check.ok),
      applied: true,
      ...(rollbackRef && (change.kind === 'synthesis' || change.kind === 'refine') ? { rollbackRef } : {}),
    }));
    summary.rejectedReasons = rejected.slice(0, 40);

    // Auditable, append-only record of every mutation attempt in this cycle.
    if (!state.dreamAudits) state.dreamAudits = [];
    for (const change of summary.changes) {
      const audit: DreamAuditRecord = {
        id: deps.newId(),
        userId,
        jobId: job.id,
        createdAt: now,
        operation: change.operation ?? change.kind,
        sourceMemoryIds: change.evidenceClaimIds,
        supportingExperienceIds: [],
        previousState: change.previousState,
        proposedState: change.proposedState ?? change.detail,
        reason: change.reason ?? change.detail,
        confidence: change.confidence,
        validatorOk: change.validatorOk ?? true,
        policyVersion: deps.policy.version,
        applied: change.applied ?? true,
        rollbackRef: change.rollbackRef,
      };
      state.dreamAudits.push(audit);
    }
    const auditCap = 500;
    if (state.dreamAudits.length > auditCap) {
      state.dreamAudits = state.dreamAudits.slice(-auditCap);
    }

    if (promotion.buildId === null && patterns.length > 0) {
      // Every pattern was rejected by the audit: keep the previous build and
      // record why, rather than promoting a build the checks do not trust.
      failDreamJob(state, job.id, `Candidate patterns failed audit: ${rejected[0] ?? 'unknown'}`, now);
      return { status: 'rejected', jobId: job.id, summary, checks: promotion.checks, reason: rejected[0] };
    }

    // Checkpoint only when the cycle actually commits: a failed run replays
    // the same experiences on retry instead of skipping them.
    if (!state.dreamCheckpoints) state.dreamCheckpoints = {};
    state.dreamCheckpoints[userId] = {
      replayThroughSeq: summary.replayThroughSeq ?? checkpoint,
      lastCompletedAt: now,
    };
    completeDreamJob(state, job.id, summary, promotion.buildId ?? undefined, now);
    return {
      status: 'completed',
      jobId: job.id,
      ...(promotion.buildId ? { buildId: promotion.buildId } : {}),
      summary,
      checks: promotion.checks,
    };
  } catch (error) {
    failDreamJob(state, job.id, messageOf(error), now);
    return { status: 'failed', jobId: job.id, summary, checks: [], reason: messageOf(error) };
  }
}

export function dreamChanges(state: PalimpsestState, userId: string, limit = 20): DreamChange[] {
  const job = latestDreamJob(state, userId);
  return (job?.summary?.changes ?? []).slice(-limit);
}

export function activePatterns(state: PalimpsestState, userId: string): Pattern[] {
  const buildId = state.activeBuilds.patterns;
  return state.patterns.filter(
    (pattern) => pattern.userId === userId && !pattern.invalidated && (buildId === undefined || pattern.buildId === buildId),
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
