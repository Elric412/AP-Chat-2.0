/**
 * The only synchronous write in the engine: append evidence.
 *
 * No model runs here. That keeps `observe` fast, deterministic, and safe to
 * call on the chat hot path. Facts are derived later from what this records,
 * so a failed extraction job can never lose user history.
 */

import { sha256Hex, stableStringify } from './hash';
import type { PolicyConfig } from './policy';
import type { PalimpsestState } from './store';
import { hasExplicitSalience, looksInformative, redactSensitive, truncate } from './text';
import {
  trustFor,
  type Claim,
  type EventKind,
  type LedgerEvent,
  type ObserveEvent,
} from './types';

const EVENT_KINDS: readonly EventKind[] = [
  'message',
  'tool_call',
  'tool_result',
  'user_edit',
  'system',
  'import',
  'retraction',
];

export interface ObserveDeps {
  now: () => string;
  newId: () => string;
  policy: PolicyConfig;
}

export interface ExtractionWindow {
  userId: string;
  scopeId: string;
  sessionId: string;
  fromSeq: number;
  toSeq: number;
  reason: 'turn-count' | 'salience' | 'idle' | 'correction' | 'retraction';
}

export interface ObserveResult {
  eventIds: string[];
  duplicates: number;
  extraction: ExtractionWindow | null;
}

/** Validate at the boundary; never trust a caller-shaped event. */
export function assertValidObserveEvent(event: ObserveEvent): void {
  requireNonEmpty(event.userId, 'userId');
  requireNonEmpty(event.scopeId, 'scopeId');
  requireNonEmpty(event.idempotencyKey, 'idempotencyKey');
  if (!EVENT_KINDS.includes(event.kind)) {
    throw new Error(`Unknown event kind "${String(event.kind)}"`);
  }
  if (!event.content || typeof event.content !== 'object') {
    throw new Error('ObserveEvent.content is required');
  }
  if (!Number.isFinite(Date.parse(event.occurredAt))) {
    throw new Error(`ObserveEvent.occurredAt is not a valid ISO timestamp: ${event.occurredAt}`);
  }
  if (event.principal.kind === 'tool' && !event.principal.name) {
    throw new Error('A tool principal requires a name');
  }
  if (event.principal.kind === 'third_party' && !event.principal.channel) {
    throw new Error('A third_party principal requires a channel');
  }
}

function requireNonEmpty(value: string, field: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
}

/**
 * Append one batch of evidence, hash-chained per user in ingestion order.
 *
 * The chain is what makes later auditing and "show me why you think X" cheap:
 * every row commits to the row before it, and redaction keeps the hash so a
 * forget does not break verification.
 */
export function appendEvents(
  state: PalimpsestState,
  input: ObserveEvent | ObserveEvent[],
  deps: ObserveDeps,
): ObserveResult {
  const events = Array.isArray(input) ? input : [input];
  const eventIds: string[] = [];
  let duplicates = 0;

  // One pass to find each user's chain head, then keep it current. A backfill
  // of many events must not rescan the whole ledger per event.
  const lastByUser = new Map<string, LedgerEvent>();
  for (const existing of state.events) {
    const head = lastByUser.get(existing.userId);
    if (!head || existing.seq > head.seq) lastByUser.set(existing.userId, existing);
  }

  for (const event of events) {
    assertValidObserveEvent(event);

    const contentHash = sha256Hex(stableStringify(event.content));
    const existing = state.events.find(
      (candidate) => candidate.userId === event.userId && candidate.idempotencyKey === event.idempotencyKey,
    );

    if (existing) {
      if (existing.contentHash !== contentHash) {
        throw new Error(
          `Idempotency key "${event.idempotencyKey}" was already used for different content`,
        );
      }
      duplicates++;
      eventIds.push(existing.id);
      continue;
    }

    const trust = trustFor(event.principal, event.kind);
    const previous = lastByUser.get(event.userId);
    const occurredAt = new Date(event.occurredAt).toISOString();
    const chainHash = sha256Hex(
      `${previous?.chainHash ?? ''}${contentHash}${stableStringify({
        principal: event.principal,
        kind: event.kind,
        occurredAt,
      })}`,
    );

    const record: LedgerEvent = {
      id: deps.newId(),
      userId: event.userId,
      scopeId: event.scopeId,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      seq: (previous?.seq ?? 0) + 1,
      idempotencyKey: event.idempotencyKey,
      kind: event.kind,
      principal: event.principal,
      ...(event.channel ? { channel: event.channel } : {}),
      trust,
      occurredAt,
      ingestedAt: deps.now(),
      content: structuredClone(event.content),
      contentText: event.content.text ?? null,
      contentHash,
      prevHash: previous?.chainHash ?? null,
      chainHash,
    };

    state.events.push(record);
    lastByUser.set(event.userId, record);
    eventIds.push(record.id);

    if (record.sessionId) {
      upsertEpisode(state, record, deps);
    }
    if (record.kind === 'retraction') {
      retractClaimsForText(state, record, deps.now());
    }
  }

  const lastRecord = state.events.find((event) => event.id === eventIds[eventIds.length - 1]);
  return {
    eventIds,
    duplicates,
    extraction: lastRecord ? detectExtractionWindow(state, lastRecord, deps) : null,
  };
}

/**
 * Decide whether this write should wake extraction, and over which span.
 *
 * Corrections and retractions bypass the turn counter: leaving them until the
 * next window would let a wrong belief survive a whole session.
 */
function detectExtractionWindow(
  state: PalimpsestState,
  lastEvent: LedgerEvent,
  deps: ObserveDeps,
): ExtractionWindow | null {
  if (!lastEvent.sessionId) return null;

  const episode = state.episodes.find(
    (candidate) => candidate.userId === lastEvent.userId && candidate.sessionId === lastEvent.sessionId,
  );
  if (!episode) return null;

  const sessionEvents = state.events.filter(
    (event) => event.userId === lastEvent.userId && event.sessionId === lastEvent.sessionId,
  );
  const pending = sessionEvents.filter(
    (event) => event.seq > episode.extractedThroughSeq && event.principal.kind === 'user',
  );
  const toSeq = sessionEvents[sessionEvents.length - 1]?.seq ?? episode.extractedThroughSeq;
  if (toSeq <= episode.extractedThroughSeq) return null;

  // Turns are observed as a user+assistant batch, so the newest event is the
  // assistant's reply. Salience, corrections and retractions belong to the
  // user's message: inspect the newest user event, not merely the batch tail.
  const triggerEvent =
    [...sessionEvents].reverse().find((event) => event.principal.kind === 'user') ?? lastEvent;

  const window = (reason: ExtractionWindow['reason']): ExtractionWindow => ({
    userId: lastEvent.userId,
    scopeId: lastEvent.scopeId,
    sessionId: lastEvent.sessionId as string,
    fromSeq: episode.extractedThroughSeq + 1,
    toSeq,
    reason,
  });

  const text = triggerEvent.contentText ?? '';
  if (triggerEvent.kind === 'retraction') return window('retraction');
  if (triggerEvent.kind === 'user_edit' || /\b(actually|correction|that's wrong|no, i meant)\b/i.test(text)) {
    return window('correction');
  }
  if (hasExplicitSalience(text)) return window('salience');
  if (pending.length >= deps.policy.extraction.everyUserTurns) return window('turn-count');

  // Session resumed after an idle gap: consolidate before the conversation
  // drifts further away from what was recorded.
  const previous = sessionEvents[sessionEvents.length - 2];
  if (previous && looksInformative(previous.contentText ?? '')) {
    const gapMinutes = (Date.parse(triggerEvent.occurredAt) - Date.parse(previous.occurredAt)) / 60_000;
    if (gapMinutes >= deps.policy.extraction.idleMinutes) return window('idle');
  }
  return null;
}

/**
 * A user retraction deterministically retires claims whose value it names.
 * Assistant or third-party text can never retract: revocations require user
 * authority (invariants I4 and I13).
 */
export function retractClaimsForText(state: PalimpsestState, event: LedgerEvent, now: string): void {
  if (event.trust < 3 || !event.contentText) return;
  const text = event.contentText.toLowerCase();

  for (const claim of state.claims) {
    if (claim.userId !== event.userId || claim.scopeId !== event.scopeId) continue;
    if (!isLiveStatus(claim.status)) continue;
    const object = claim.objectText.toLowerCase().trim();
    if (object.length < 3 || !text.includes(object)) continue;

    claim.status = 'retracted';
    claim.expiredAt = now;
  }
}

function isLiveStatus(status: Claim['status']): boolean {
  return status === 'asserted' || status === 'third_party_claim' || status === 'disputed';
}

/**
 * Episodes exist deterministically: no model has to notice that a conversation
 * happened. The title is the first user message, which is stable across rebuilds.
 */
function upsertEpisode(state: PalimpsestState, event: LedgerEvent, deps: ObserveDeps): void {
  const sessionId = event.sessionId as string;
  const episode = state.episodes.find(
    (candidate) => candidate.userId === event.userId && candidate.sessionId === sessionId,
  );

  if (!episode) {
    // The title is rendered back into prompts, so a pasted credential must not
    // ride along just because the session opener contained one.
    const title =
      event.principal.kind === 'user' && event.contentText
        ? truncate(redactSensitive(event.contentText), 80)
        : 'Untitled session';
    state.episodes.push({
      id: deps.newId(),
      userId: event.userId,
      scopeId: event.scopeId,
      sessionId,
      startedAt: event.occurredAt,
      ...(event.kind === 'system' ? { endedAt: event.occurredAt } : {}),
      firstEventId: event.id,
      lastEventId: event.id,
      eventCount: 1,
      title,
      extractedThroughSeq: event.seq - 1,
    });
    return;
  }

  episode.lastEventId = event.id;
  episode.eventCount += 1;
  episode.endedAt = event.occurredAt;
}
