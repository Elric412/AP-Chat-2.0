/**
 * Deterministic supersession.
 *
 * An LLM proposes the claim; this code alone decides what happens to existing
 * claims. Freshness is therefore reproducible and testable instead of being a
 * second model's opinion. Old rows are never rewritten: they are superseded,
 * disputed, or backfilled with an event-time validity window.
 */

import { classifyApplicability } from './activation';
import { getPredicate, type PredicateDef } from './predicates';
import type { PalimpsestState } from './store';
import type { Claim, ClaimStatus, TrustLevel } from './types';

const LIVE_STATUSES: readonly ClaimStatus[] = ['asserted', 'third_party_claim', 'disputed'];

export interface ClaimDraft {
  subjectId: string;
  predicate: string;
  slot?: string;
  object: Claim['object'];
  objectText: string;
  claimant: Claim['claimant'];
  polarity: boolean;
  evidence: Claim['evidence'];
  observedOrder: readonly [number, number, number];
  observedAt: string;
  validFrom?: string;
  validTo?: string;
  volatility: Claim['volatility'];
  confidence: number;
  importance?: number;
  trust: TrustLevel;
  /** Initial status of a new row; conflict rules may override it. */
  status: ClaimStatus;
  flags: Claim['flags'];
}

export type ResolutionOp =
  | { kind: 'add'; status: ClaimStatus; validFrom?: string; validTo?: string }
  | { kind: 'confirm'; claimId: string }
  | { kind: 'supersede'; claimId: string; validTo: string }
  | { kind: 'dispute'; claimId: string };

export function isLiveClaim(claim: Claim): boolean {
  return LIVE_STATUSES.includes(claim.status);
}

function isStable(volatility: Claim['volatility']): boolean {
  return volatility === 'permanent' || volatility === 'durable';
}

function isFleeting(volatility: Claim['volatility']): boolean {
  return volatility === 'transient' || volatility === 'ephemeral';
}

function normalizeObject(object: Claim['object']): string {
  return String(object.value).trim().toLowerCase().replace(/\s+/g, ' ');
}

function eventTime(claim: Pick<Claim, 'validFrom' | 'observedAt'>): string {
  return claim.validFrom ?? claim.observedAt;
}

/** Lexicographic comparison of evidence order tuples. */
export function compareObservedOrder(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/**
 * Resolve a validated proposal against the live claims in its slot.
 *
 * The returned operations are declarative: `add` creates the new claim,
 * `supersede`/`dispute` mutate an existing row, and `confirm` reinforces one.
 */
function applicabilityKey(applicability: { scope: string; projects?: string[]; domains?: string[] }): string {
  if (applicability.scope === 'project') {
    return `project:${(applicability.projects ?? []).slice().sort().join('|')}`;
  }
  if (applicability.scope === 'domain') {
    return `domain:${(applicability.domains ?? []).slice().sort().join('|')}`;
  }
  return applicability.scope;
}

export function resolveProposal(
  draft: ClaimDraft,
  liveClaims: readonly Claim[],
  predicate: PredicateDef | undefined = getPredicate(draft.predicate),
  scope?: { state: PalimpsestState; userId: string },
): ResolutionOp[] {
  const definition = predicate ?? { cardinality: 'many' as const };
  // A faceted preference (indentation, package manager, theme) behaves like a
  // one-valued slot even when the predicate itself is many-valued: a new value
  // for the same facet replaces the old one instead of piling up beside it.
  const cardinality = draft.slot ? 'one' : definition.cardinality;
  // Slot competition only applies inside one semantic scope. Two projects can
  // use different package managers without either superseding the other.
  const draftScopeKey = scope
    ? applicabilityKey(
        classifyApplicability(
          {
            predicate: draft.predicate,
            ...(draft.slot ? { slot: draft.slot } : {}),
            objectText: draft.objectText,
            subjectId: draft.subjectId,
            userId: scope.userId,
          },
          scope.state,
          scope.userId,
        ),
      )
    : null;

  const sameSlot = liveClaims.filter(
    (claim) =>
      claim.subjectId === draft.subjectId &&
      claim.predicate === draft.predicate &&
      (draft.slot === undefined || claim.slot === draft.slot) &&
      isLiveClaim(claim) &&
      (draftScopeKey === null ||
        applicabilityKey(classifyApplicability(claim, scope!.state, scope!.userId)) === draftScopeKey),
  );

  if (cardinality === 'many') {
    const duplicate = sameSlot.find((claim) => normalizeObject(claim.object) === normalizeObject(draft.object));
    if (duplicate && duplicate.polarity === draft.polarity) {
      return [{ kind: 'confirm', claimId: duplicate.id }];
    }
    if (duplicate && duplicate.polarity !== draft.polarity) {
      // "likes X" against "dislikes X": both stay visible until the user decides.
      return [
        { kind: 'add', status: 'disputed' },
        { kind: 'dispute', claimId: duplicate.id },
      ];
    }
    return [{ kind: 'add', status: draft.status }];
  }

  if (sameSlot.length === 0) {
    return [{ kind: 'add', status: draft.status }];
  }

  const operations: ResolutionOp[] = [];
  for (const existing of sameSlot) {
    if (normalizeObject(existing.object) === normalizeObject(draft.object)) {
      if (existing.polarity === draft.polarity) {
        operations.push({ kind: 'confirm', claimId: existing.id });
      } else {
        // Same value, opposite polarity: "likes X" against "dislikes X".
        operations.push({ kind: 'add', status: 'disputed' }, { kind: 'dispute', claimId: existing.id });
      }
      continue;
    }
    operations.push(...resolveConflict(existing, draft));
  }
  return operations;
}

function resolveConflict(existing: Claim, draft: ClaimDraft): ResolutionOp[] {
  // Class guard: a passing cold can never bury a permanent allergy.
  if (isStable(existing.volatility) && isFleeting(draft.volatility)) {
    return [{ kind: 'add', status: 'disputed' }];
  }

  // Derivation never supersedes upward (invariant I3).
  if (draft.trust < existing.trust) {
    return [{ kind: 'add', status: draft.trust <= 1 ? 'third_party_claim' : 'disputed' }];
  }

  const newTime = eventTime(draft);
  const existingTime = eventTime(existing);

  if (newTime > existingTime) {
    return [
      { kind: 'add', status: draft.status },
      { kind: 'supersede', claimId: existing.id, validTo: draft.validFrom ?? newTime },
    ];
  }

  if (newTime < existingTime) {
    // Backfill history: record the older value with a closed validity window
    // and leave the current value alone.
    return [
      {
        kind: 'add',
        status: draft.status,
        validTo: existing.validFrom ?? existingTime,
      },
    ];
  }

  // Same event time is the common case, not an error: several clauses in one
  // message, edits, or providers that round timestamps to the second. A total
  // order over evidence decides; a clock collision does not create a dispute.
  const order = compareObservedOrder(draft.observedOrder, existing.observedOrder);
  if (order > 0) {
    return [
      { kind: 'add', status: draft.status },
      { kind: 'supersede', claimId: existing.id, validTo: newTime },
    ];
  }
  if (order < 0) {
    return [{ kind: 'add', status: draft.status, validTo: existingTime }];
  }

  // Genuinely simultaneous, same-slot evidence with no ordering information.
  return [
    { kind: 'add', status: 'disputed' },
    { kind: 'dispute', claimId: existing.id },
  ];
}
