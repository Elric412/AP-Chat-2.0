/**
 * Build audits and no-model invariant checks.
 *
 * These are the gates a candidate build must pass before promotion, and the
 * same checks the self-quiz uses to grade memory without an LLM. A failure is
 * reported, never repaired silently.
 */

import { sha256Hex, stableStringify } from './hash';
import { verifyJournal } from './journal';
import type { PalimpsestState } from './store';
import type { Claim, TrustLevel } from './types';

export interface AuditCheck {
  name: string;
  ok: boolean;
  failures: string[];
}

export interface AuditReport {
  ok: boolean;
  checks: AuditCheck[];
}

export function auditState(state: PalimpsestState, userId: string): AuditReport {
  const checks: AuditCheck[] = [
    verifyLedgerChain(state, userId),
    verifyClaimEvidence(state, userId),
    verifyNonAmplification(state, userId),
    verifySupersession(state, userId),
    verifyCitations(state, userId),
    verifyActiveBuilds(state, userId),
    journalIntegrity(state, userId),
  ];
  return { ok: checks.every((check) => check.ok), checks };
}

/** Recompute the hash chain, including redacted rows (their hashes stay). */
export function verifyLedgerChain(state: PalimpsestState, userId: string): AuditCheck {
  const failures: string[] = [];
  const events = state.events
    .filter((event) => event.userId === userId)
    .sort((left, right) => left.seq - right.seq);

  let previousHash: string | null = null;
  events.forEach((event, index) => {
    if (index > 0 && event.seq !== events[index - 1].seq + 1) {
      failures.push(`event:${event.id} sequence gap`);
    }
    if (event.content !== null) {
      const contentHash = sha256Hex(stableStringify(event.content));
      if (contentHash !== event.contentHash) failures.push(`event:${event.id} content hash mismatch`);
    }
    if (event.prevHash !== previousHash) {
      failures.push(`event:${event.id} previous hash mismatch`);
    }
    const chainHash = sha256Hex(
      `${event.prevHash ?? ''}${event.contentHash}${stableStringify({
        principal: event.principal,
        kind: event.kind,
        occurredAt: event.occurredAt,
      })}`,
    );
    if (chainHash !== event.chainHash) failures.push(`event:${event.id} chain hash mismatch`);
    previousHash = event.chainHash;
  });

  return { name: 'ledger-chain', ok: failures.length === 0, failures };
}

/** Every derived row points at real evidence and a real build (invariant I2). */
export function verifyClaimEvidence(state: PalimpsestState, userId: string): AuditCheck {
  const failures: string[] = [];
  const eventIds = new Set(state.events.filter((event) => event.userId === userId).map((event) => event.id));
  const buildIds = new Set(state.builds.filter((build) => build.userId === userId).map((build) => build.id));

  for (const claim of state.claims) {
    if (claim.userId !== userId) continue;
    if (claim.evidence.length === 0) failures.push(`claim:${claim.id} has no evidence`);
    for (const ref of claim.evidence) {
      if (!eventIds.has(ref.eventId)) failures.push(`claim:${claim.id} cites missing event:${ref.eventId}`);
    }
    if (!buildIds.has(claim.buildId)) failures.push(`claim:${claim.id} has no build`);
  }

  for (const belief of state.beliefs) {
    if (belief.userId !== userId) continue;
    if (belief.supportClaimIds.length === 0) failures.push(`belief:${belief.id} has no support`);
  }

  return { name: 'evidence-and-builds', ok: failures.length === 0, failures };
}

/** trust(derived) <= min(trust(inputs)); summarising never launders provenance. */
export function verifyNonAmplification(state: PalimpsestState, userId: string): AuditCheck {
  const failures: string[] = [];
  const events = new Map(state.events.map((event) => [event.id, event]));
  const claims = new Map(state.claims.map((claim) => [claim.id, claim]));

  for (const claim of state.claims) {
    if (claim.userId !== userId) continue;
    const inputTrust = claim.evidence
      .map((ref) => events.get(ref.eventId)?.trust)
      .filter((trust): trust is TrustLevel => trust !== undefined);
    if (inputTrust.length === 0) continue;
    const cap = Math.min(...inputTrust);
    if (claim.trust > cap) failures.push(`claim:${claim.id} trust ${claim.trust} exceeds evidence ${cap}`);
  }

  for (const belief of state.beliefs) {
    if (belief.userId !== userId) continue;
    const inputTrust = belief.supportClaimIds
      .map((id) => claims.get(id)?.trust)
      .filter((trust): trust is TrustLevel => trust !== undefined);
    if (inputTrust.length === 0) continue;
    const cap = Math.min(...inputTrust);
    if (belief.trust > cap) failures.push(`belief:${belief.id} trust ${belief.trust} exceeds support ${cap}`);
  }

  for (const procedure of state.procedures) {
    if (procedure.userId !== userId) continue;
    if (procedure.trust > 2) {
      failures.push(`procedure:${procedure.id} may not exceed first-party trust without a user statement`);
    }
  }

  return { name: 'non-amplification', ok: failures.length === 0, failures };
}

/** Supersession moves forward in event time and never upward in trust. */
export function verifySupersession(state: PalimpsestState, userId: string): AuditCheck {
  const failures: string[] = [];
  const claims = new Map(state.claims.map((claim) => [claim.id, claim]));

  for (const claim of state.claims) {
    if (claim.userId !== userId || claim.status !== 'superseded') continue;
    if (!claim.supersededBy) {
      failures.push(`claim:${claim.id} is superseded without a successor`);
      continue;
    }
    const successor = claims.get(claim.supersededBy);
    if (!successor) {
      failures.push(`claim:${claim.id} points at missing successor:${claim.supersededBy}`);
      continue;
    }
    if (!claim.validTo) {
      failures.push(`claim:${claim.id} is superseded without closing validTo`);
    } else {
      const closed = Date.parse(claim.validTo);
      const successorStart = Date.parse(successor.validFrom ?? successor.observedAt);
      if (closed > successorStart) failures.push(`claim:${claim.id} overlaps its successor`);
    }
    if (successor.trust < claim.trust) {
      failures.push(`claim:${claim.id} was superseded by lower-trust claim:${successor.id}`);
    }
  }

  return { name: 'supersession', ok: failures.length === 0, failures };
}

export function verifyCitations(state: PalimpsestState, userId: string): AuditCheck {
  const failures: string[] = [];
  const known = new Set<string>([
    ...state.claims.filter((claim) => claim.userId === userId).map((claim) => claim.id),
    ...state.beliefs.filter((belief) => belief.userId === userId).map((belief) => belief.id),
    ...state.procedures.filter((procedure) => procedure.userId === userId).map((procedure) => procedure.id),
    ...state.events.filter((event) => event.userId === userId).map((event) => event.id),
  ]);

  for (const view of state.views) {
    if (view.userId !== userId) continue;
    for (const citation of view.citations) {
      if (!known.has(citation)) failures.push(`view:${view.path} cites unknown:${citation}`);
    }
  }
  return { name: 'citations', ok: failures.length === 0, failures };
}

/** Derived rows must point at a build, and the pointed-at build must exist. */
export function verifyActiveBuilds(state: PalimpsestState, userId: string): AuditCheck {
  const failures: string[] = [];
  const builds = new Set(
    state.builds.filter((build) => build.userId === userId).map((build) => build.id),
  );

  for (const belief of state.beliefs) {
    if (belief.userId !== userId) continue;
    if (!builds.has(belief.buildId)) failures.push(`belief:${belief.id} has no build`);
  }
  for (const view of state.views) {
    if (view.userId !== userId) continue;
    if (!builds.has(view.buildId)) failures.push(`view:${view.path} has no build`);
  }
  for (const [layer, buildId] of Object.entries(state.activeBuilds)) {
    if (buildId && !builds.has(buildId)) failures.push(`active ${layer} build is missing:${buildId}`);
  }

  return { name: 'active-builds', ok: failures.length === 0, failures };
}

/** The decision history must be contiguous and tamper-evident. */
export function journalIntegrity(state: PalimpsestState, userId: string): AuditCheck {
  const result = verifyJournal(state, userId);
  return { name: 'journal-integrity', ok: result.ok, failures: result.failures };
}

/** Convenience for tests and the health dashboard. */
export function failingChecks(report: AuditReport): AuditCheck[] {
  return report.checks.filter((check) => !check.ok);
}

export function claimTrustCap(claim: Claim, state: PalimpsestState): TrustLevel | undefined {
  const events = new Map(state.events.map((event) => [event.id, event]));
  const trusts = claim.evidence
    .map((ref) => events.get(ref.eventId)?.trust)
    .filter((trust): trust is TrustLevel => trust !== undefined);
  return trusts.length === 0 ? undefined : (Math.min(...trusts) as TrustLevel);
}
