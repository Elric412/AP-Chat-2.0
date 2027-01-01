/**
 * Apply declarative resolution operations to the claim table.
 *
 * This is the only place a claim row changes. Existing rows are never
 * rewritten: `supersede` closes their event-time window and points at the new
 * row, `dispute` keeps both values visible, `confirm` only adds evidence.
 */

import { classifyApplicability } from './activation';
import { compareObservedOrder, type ClaimDraft, type ResolutionOp } from './resolve';
import type { PalimpsestState } from './store';
import { deriveTrust, type Claim } from './types';

export interface CommitDeps {
  userId: string;
  scopeId: string;
  buildId: string;
  now: string;
  newId: () => string;
}

export interface CommitResult {
  claim: Claim;
  actions: ('added' | 'confirmed' | 'superseded' | 'disputed')[];
}

export function applyResolution(
  state: PalimpsestState,
  draft: ClaimDraft,
  operations: readonly ResolutionOp[],
  deps: CommitDeps,
): CommitResult {
  const actions: CommitResult['actions'] = [];
  const additions = operations.filter((op): op is Extract<ResolutionOp, { kind: 'add' }> => op.kind === 'add');

  let added: Claim | undefined;
  for (const addition of additions) {
    added = {
      id: deps.newId(),
      userId: deps.userId,
      scopeId: deps.scopeId,
      subjectId: draft.subjectId,
      predicate: draft.predicate,
      ...(draft.slot ? { slot: draft.slot } : {}),
      object: draft.object,
      objectText: draft.objectText,
      claimant: draft.claimant,
      polarity: draft.polarity,
      evidence: dedupeEvidence(draft.evidence),
      observedOrder: [...draft.observedOrder] as [number, number, number],
      observedAt: draft.observedAt,
      ...(addition.validFrom ?? draft.validFrom ? { validFrom: addition.validFrom ?? draft.validFrom } : {}),
      ...(addition.validTo ?? draft.validTo ? { validTo: addition.validTo ?? draft.validTo } : {}),
      recordedAt: deps.now,
      volatility: draft.volatility,
      confidence: draft.confidence,
      ...(draft.importance !== undefined ? { importance: draft.importance } : {}),
      lastConfirmed: draft.observedAt,
      recallCount: 0,
      trust: draft.trust,
      status: addition.status,
      flags: { ...draft.flags },
      buildId: deps.buildId,
      utility: { alpha: 1, beta: 1 },
    };
    // Semantic applicability is assigned deterministically at write time so a
    // project fact can never become globally retrievable by omission.
    added.applicability = classifyApplicability(added, state, deps.userId);
    state.claims.push(added);
    actions.push('added');
  }

  let confirmed: Claim | undefined;
  for (const operation of operations) {
    if (operation.kind === 'confirm') {
      const existing = state.claims.find((claim) => claim.id === operation.claimId);
      if (!existing) throw new Error(`Cannot confirm unknown claim ${operation.claimId}`);
      existing.evidence = dedupeEvidence([...existing.evidence, ...draft.evidence]);
      // Additional evidence may agree but must never raise trust (I3).
      existing.trust = deriveTrust([existing.trust, draft.trust]);
      existing.confidence = Math.min(0.99, existing.confidence + (draft.confidence - existing.confidence) * 0.3);
      // Confirmation is reinforcement: a restated fact gets more important, but
      // never more trusted (I3).
      existing.importance = Math.min(1, Math.max(existing.importance ?? 0.5, draft.importance ?? 0));
      existing.lastConfirmed = draft.observedAt;
      if (!existing.applicability) existing.applicability = classifyApplicability(existing, state, deps.userId);
      // A confirmation is also a fresh observation: without this, a fact the
      // user restates today could be superseded by a claim it already outranks.
      if (compareObservedOrder(draft.observedOrder, existing.observedOrder) > 0) {
        existing.observedOrder = [...draft.observedOrder] as [number, number, number];
      }
      confirmed = existing;
      actions.push('confirmed');
    }

    if (operation.kind === 'supersede') {
      const existing = state.claims.find((claim) => claim.id === operation.claimId);
      if (!existing) throw new Error(`Cannot supersede unknown claim ${operation.claimId}`);
      existing.status = 'superseded';
      existing.validTo = operation.validTo;
      existing.expiredAt = deps.now;
      if (added) existing.supersededBy = added.id;
      actions.push('superseded');
    }

    if (operation.kind === 'dispute') {
      const existing = state.claims.find((claim) => claim.id === operation.claimId);
      if (!existing) throw new Error(`Cannot dispute unknown claim ${operation.claimId}`);
      existing.status = 'disputed';
      existing.expiredAt = deps.now;
      actions.push('disputed');
    }
  }

  const claim = added ?? confirmed;
  if (!claim) throw new Error('Resolution produced no claim to commit');
  return { claim, actions };
}

function dedupeEvidence(evidence: Claim['evidence']): Claim['evidence'] {
  const seen = new Set<string>();
  return evidence.filter((ref) => {
    const key = `${ref.eventId}:${ref.start ?? ''}:${ref.end ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
