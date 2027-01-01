/**
 * Session log — append-only.
 *
 * Events are written once and never rewritten. Appends for a session are
 * serialised through a per-session promise chain so `seq` is monotonic without
 * rescanning the log on every write.
 */

import { getDB } from '../db/connection';
import { uuidv7 } from '../lib/uuid';
import type { SessionEvent, SessionEventInput } from './types';

const STORE = 'session_events' as const;

/** Highest sequence already handed out, per session. */
const sequences = new Map<string, number>();
/** In-flight append chain, per session. */
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(sessionId) ?? Promise.resolve();
  const next = previous.then(task, task);
  queues.set(sessionId, next.catch(() => undefined));
  return next;
}

/** Append a batch and return the stored events, in order. */
export async function appendSessionEvents(
  sessionId: string,
  inputs: readonly SessionEventInput[],
): Promise<SessionEvent[]> {
  if (inputs.length === 0) return [];
  return serialize(sessionId, async () => {
    const db = await getDB();
    let seq = sequences.get(sessionId);
    if (seq === undefined) {
      const existing = (await db.getAllFromIndex(STORE, 'by-sessionId', sessionId)) as SessionEvent[];
      seq = existing.length === 0 ? 0 : Math.max(...existing.map((event) => event.seq)) + 1;
    }
    const now = Date.now();
    const events: SessionEvent[] = [];
    const tx = db.transaction(STORE, 'readwrite');
    for (const input of inputs) {
      const event = { ...input, id: uuidv7(), sessionId, seq: seq++, at: now } as SessionEvent;
      await tx.store.put(event);
      events.push(event);
    }
    await tx.done;
    sequences.set(sessionId, seq);
    return events;
  });
}

/** Read a session's log in order. */
export async function listSessionEvents(sessionId: string): Promise<SessionEvent[]> {
  const db = await getDB();
  const events = (await db.getAllFromIndex(STORE, 'by-sessionId', sessionId)) as SessionEvent[];
  return events.sort((a, b) => a.seq - b.seq);
}
