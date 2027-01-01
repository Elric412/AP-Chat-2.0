/**
 * Rebuild: the proof that derived memory is a projection, not a second truth.
 *
 * Claims are deleted and replayed from the decision journal. Everything that
 * affects a claim — extraction windows, the model's exact proposals, user
 * corrections and outcome credit — is an input, so a rebuild is deterministic.
 *
 * A store written before the journal existed cannot be replayed. Rather than
 * silently erasing it, `rebuildClaims` reports `unreplayable` and leaves memory
 * untouched. Loss of history is never an acceptable "upgrade".
 */

import type { ExtractDeps } from './extract';
import { replayExtractionRecord } from './extract';
import { journalForUser, type CorrectionJournalEntry } from './journal';
import type { PalimpsestState } from './store';
import { creditOutcome } from './utility';

export interface RebuildResult {
  status: 'rebuilt' | 'empty' | 'unreplayable';
  reason?: string;
  extractions: number;
  corrections: number;
  outcomes: number;
  claims: number;
}

export function rebuildClaims(
  state: PalimpsestState,
  userId: string,
  deps: ExtractDeps,
): RebuildResult {
  const entries = journalForUser(state, userId);
  const existingClaims = state.claims.filter((claim) => claim.userId === userId).length;
  const hasExtractions = entries.some((entry) => entry.kind === 'extraction');

  if (existingClaims > 0 && !hasExtractions) {
    return {
      status: 'unreplayable',
      reason: 'Memory predates the decision journal; it cannot be replayed without losing provenance',
      extractions: 0,
      corrections: 0,
      outcomes: 0,
      claims: existingClaims,
    };
  }

  state.claims = state.claims.filter((claim) => claim.userId !== userId);
  state.entities = state.entities.filter((entity) => entity.userId !== userId);
  state.builds = state.builds.filter(
    (build) => !(build.userId === userId && build.layer === 'claims'),
  );
  state.beliefs = state.beliefs.filter((belief) => belief.userId !== userId);
  state.views = state.views.filter((view) => view.userId !== userId);
  delete state.activeBuilds.claims;
  delete state.activeBuilds.beliefs;
  delete state.activeBuilds.views;

  let extractions = 0;
  let corrections = 0;
  let outcomes = 0;

  for (const entry of entries) {
    if (entry.kind === 'extraction') {
      const result = replayExtractionRecord(state, entry, deps);
      if (result.status === 'committed') extractions++;
      continue;
    }
    if (entry.kind === 'correction') {
      applyCorrection(state, userId, entry, false);
      corrections++;
      continue;
    }
    creditOutcome(state, entry.traceId, entry.signal, deps.policy);
    outcomes++;
  }

  return {
    status: 'rebuilt',
    extractions,
    corrections,
    outcomes,
    claims: state.claims.filter((claim) => claim.userId === userId).length,
  };
}

/**
 * Apply a recorded user correction. Shared by live writes and replay so the
 * two can never drift; `strict` distinguishes "unknown id is a caller bug"
 * from "the claim was redacted since the correction was recorded".
 */
export function applyCorrection(
  state: PalimpsestState,
  userId: string,
  entry: CorrectionJournalEntry,
  strict = true,
): void {
  const claim = state.claims.find(
    (candidate) => candidate.id === entry.claimId && candidate.userId === userId,
  );
  if (!claim) {
    if (strict) throw new Error(`Unknown memory id ${entry.claimId} for this user`);
    return;
  }

  if (entry.op === 'pin') {
    claim.flags.pinned = true;
    claim.importance = Math.max(claim.importance ?? 0.5, 0.9);
    claim.tier = 'long_term';
    return;
  }

  if (!claim.evidence.some((ref) => ref.eventId === entry.evidenceEventId)) {
    claim.evidence.push({ eventId: entry.evidenceEventId });
  }

  if (entry.op === 'suppress') {
    const current = claim.suppression ?? {};
    const scope = entry.suppressScope ?? 'project';
    if (scope === 'global') {
      claim.suppression = { ...current, globally: true, ...(entry.note ? { note: entry.note } : {}), updatedAt: entry.createdAt };
    } else if (scope === 'task') {
      const context = entry.suppressContext ?? entry.suppressDomain ?? 'task';
      claim.suppression = {
        ...current,
        contexts: [...new Set([...(current.contexts ?? []), context])],
        ...(entry.note ? { note: entry.note } : {}),
        updatedAt: entry.createdAt,
      };
    } else {
      const project = entry.suppressProject?.trim().toLowerCase();
      if (project) {
        claim.suppression = {
          ...current,
          projects: [...new Set([...(current.projects ?? []), project])],
          ...(entry.note ? { note: entry.note } : {}),
          updatedAt: entry.createdAt,
        };
      } else if (entry.suppressDomain) {
        claim.suppression = {
          ...current,
          domains: [...new Set([...(current.domains ?? []), entry.suppressDomain])],
          ...(entry.note ? { note: entry.note } : {}),
          updatedAt: entry.createdAt,
        };
      } else {
        claim.suppression = { ...current, globally: true, ...(entry.note ? { note: entry.note } : {}), updatedAt: entry.createdAt };
      }
    }
    return;
  }

  if (entry.op === 'delete') {
    // A user deletion is replayed so a later rebuild cannot resurrect it.
    state.claims = state.claims.filter((candidate) => candidate.id !== claim.id);
    return;
  }

  if (entry.op === 'edit') {
    const value = entry.newObject?.trim();
    if (!value) return;
    claim.object = { type: 'string', value };
    claim.objectText = value;
    claim.confidence = Math.max(claim.confidence, 0.9);
    claim.importance = Math.max(claim.importance ?? 0.5, 0.8);
    claim.status = 'asserted';
    claim.lastConfirmed = entry.createdAt;
    return;
  }

  if (entry.op === 'wrong') {
    claim.status = 'disputed';
    claim.confidence = Math.min(claim.confidence, 0.2);
    claim.expiredAt = entry.createdAt;
    return;
  }

  claim.confidence = Math.min(0.99, claim.confidence + 0.1);
}
