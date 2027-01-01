/**
 * Forget: redaction with a provenance cascade.
 *
 * The ledger is append-only, so a forget keeps every row but clears its
 * content and embeddings. Rows derived from redacted evidence are invalidated;
 * views that cite them are dropped because they are cache, not truth. A probe
 * then verifies that nothing still points at the redacted material.
 */

import { resealJournalEntry } from './journal';
import type { PalimpsestState } from './store';
import { tokenize } from './text';
import type { ForgetSelector } from './types';

export interface ForgetResult {
  redactedEvents: number;
  invalidatedArtifacts: number;
  probe: { clean: boolean; leaks: string[] };
}

export interface ForgetDeps {
  now: string;
}

export function forgetSelector(
  state: PalimpsestState,
  userId: string,
  selector: ForgetSelector,
  deps: ForgetDeps,
): ForgetResult {
  const selectedEvents = state.events.filter(
    (event) => event.userId === userId && !event.redactedAt && matchesSelector(state, event, selector),
  );
  const redactedIds = new Set(selectedEvents.map((event) => event.id));

  for (const event of selectedEvents) {
    event.content = null;
    event.contentText = null;
    event.redactedAt = deps.now;
  }

  let invalidated = 0;
  const invalidatedClaims = new Set<string>();

  for (const claim of state.claims) {
    if (claim.userId !== userId) continue;
    const entitySelected = selector.by === 'entity' && claim.subjectId === selector.entityId;
    const evidenceGone = claim.evidence.some((ref) => redactedIds.has(ref.eventId));
    if (!entitySelected && !evidenceGone) continue;
    if (claim.status === 'invalidated' || claim.status === 'retracted') continue;

    claim.status = 'invalidated';
    claim.expiredAt = deps.now;
    // The user asked for this content to be gone, so derived copies are
    // scrubbed too; the ledger keeps only hashes and ids.
    claim.object = { type: 'string', value: '[redacted]' };
    claim.objectText = '[redacted]';
    invalidatedClaims.add(claim.id);
    invalidated++;
  }

  const invalidatedBeliefs = new Set<string>();
  for (const belief of state.beliefs) {
    if (belief.userId !== userId || belief.invalidated) continue;
    const affected = [...belief.supportClaimIds, ...belief.counterClaimIds].some((id) => invalidatedClaims.has(id));
    if (!affected) continue;
    belief.invalidated = true;
    belief.stage = 'retired';
    belief.statement = '[redacted]';
    invalidatedBeliefs.add(belief.id);
    invalidated++;
  }

  const redactedSessions = new Set(
    selectedEvents.flatMap((event) => (event.sessionId ? [event.sessionId] : [])),
  );

  // Journal entries contain the model's exact proposals, quotes included. A
  // forget that leaves them behind is not a forget, so scrub and re-seal them;
  // replay skips a redacted extraction record.
  for (const entry of state.journal) {
    if (entry.userId !== userId) continue;

    if (entry.kind === 'extraction') {
      if (!entry.sessionId || !redactedSessions.has(entry.sessionId)) continue;
      const overlaps = state.events.some(
        (event) =>
          event.userId === userId &&
          event.sessionId === entry.sessionId &&
          event.seq >= entry.fromSeq &&
          event.seq <= entry.toSeq &&
          redactedIds.has(event.id),
      );
      if (!overlaps) continue;
      entry.proposals = [];
      entry.verdicts = [];
      entry.redacted = true;
      resealJournalEntry(entry);
      continue;
    }

    if (entry.kind === 'correction' && redactedIds.has(entry.evidenceEventId)) {
      delete entry.note;
      resealJournalEntry(entry);
    }
  }

  const affectedEpisodes = new Set(
    state.episodes
      .filter(
        (episode) =>
          episode.userId === userId &&
          (redactedSessions.has(episode.sessionId) || episodeBelongsToRedaction(state, episode.id, redactedIds)),
      )
      .map((episode) => episode.id),
  );
  for (const episodeId of affectedEpisodes) {
    const episode = state.episodes.find((candidate) => candidate.id === episodeId);
    if (!episode) continue;
    // Episode titles are deterministic and were copied from user text, so a
    // forget has to scrub them as well.
    if (episode.title !== 'Redacted session') invalidated++;
    episode.title = 'Redacted session';
    delete episode.gist;
  }

  for (const procedure of state.procedures) {
    if (procedure.userId !== userId || procedure.invalidated) continue;
    if (!procedure.evidenceEpisodeIds.some((id) => affectedEpisodes.has(id))) continue;
    procedure.invalidated = true;
    procedure.stage = 'retired';
    procedure.steps = ['[redacted]'];
    invalidated++;
  }

  for (let index = state.views.length - 1; index >= 0; index--) {
    const view = state.views[index];
    if (view.userId !== userId) continue;
    const citesRemoved = view.citations.some(
      (id) => invalidatedClaims.has(id) || invalidatedBeliefs.has(id),
    );
    if (!citesRemoved) continue;
    // Views are a derived cache; dropping one is cheaper and safer than
    // rewriting it around a hole.
    state.views.splice(index, 1);
    invalidated++;
  }

  for (const trigger of state.triggers) {
    if (trigger.userId !== userId) continue;
    if (!redactedIds.has(trigger.sourceEventId)) continue;
    trigger.status = 'cancelled';
    trigger.action = { ...trigger.action, text: '[redacted]' };
  }

  return {
    redactedEvents: selectedEvents.length,
    invalidatedArtifacts: invalidated,
    probe: probeForRedaction(state, userId, redactedIds, invalidatedClaims, redactedSessions),
  };
}

function matchesSelector(
  state: PalimpsestState,
  event: PalimpsestState['events'][number],
  selector: ForgetSelector,
): boolean {
  switch (selector.by) {
    case 'event':
      return selector.ids.includes(event.id);
    case 'session':
      return event.sessionId === selector.sessionId;
    case 'range':
      return Date.parse(event.occurredAt) >= Date.parse(selector.from) && Date.parse(event.occurredAt) <= Date.parse(selector.to);
    case 'entity': {
      const claimIds = new Set(
        state.claims.filter((claim) => claim.subjectId === selector.entityId).map((claim) => claim.id),
      );
      return state.claims
        .filter((claim) => claimIds.has(claim.id))
        .some((claim) => claim.evidence.some((ref) => ref.eventId === event.id));
    }
    case 'query': {
      const tokens = new Set(tokenize(selector.text));
      if (tokens.size === 0) return false;
      return tokenize(event.contentText ?? '').some((token) => tokens.has(token));
    }
  }
}

function episodeBelongsToRedaction(
  state: PalimpsestState,
  episodeId: string,
  redactedIds: ReadonlySet<string>,
): boolean {
  const episode = state.episodes.find((candidate) => candidate.id === episodeId);
  if (!episode) return false;
  return state.events.some(
    (event) =>
      event.sessionId === episode.sessionId &&
      event.userId === episode.userId &&
      redactedIds.has(event.id),
  );
}

/** A forget is not complete until a search for the removed material finds nothing. */
function probeForRedaction(
  state: PalimpsestState,
  userId: string,
  redactedIds: ReadonlySet<string>,
  invalidatedClaims: ReadonlySet<string>,
  redactedSessions: ReadonlySet<string>,
): { clean: boolean; leaks: string[] } {
  const leaks: string[] = [];

  for (const event of state.events) {
    if (event.userId !== userId || !redactedIds.has(event.id)) continue;
    if (event.content !== null || event.contentText !== null) leaks.push(`event:${event.id}`);
  }

  const live = new Set(['asserted', 'third_party_claim', 'disputed']);
  for (const claim of state.claims) {
    if (claim.userId !== userId) continue;
    const referencesRedacted = claim.evidence.some((ref) => redactedIds.has(ref.eventId));
    const stillLive = live.has(claim.status) && !invalidatedClaims.has(claim.id);
    if (referencesRedacted && stillLive) leaks.push(`claim:${claim.id}`);
    if (referencesRedacted && claim.objectText !== '[redacted]') leaks.push(`claim-text:${claim.id}`);
  }

  for (const episode of state.episodes) {
    if (episode.userId !== userId || !redactedSessions.has(episode.sessionId)) continue;
    if (episode.title !== 'Redacted session') leaks.push(`episode:${episode.id}`);
  }

  return { clean: leaks.length === 0, leaks };
}
