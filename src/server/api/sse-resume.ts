import type { RunEvent } from '../types';

/** Largest sequence JS can represent exactly. */
const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER;

export interface ResumeCursor {
  since: number;
  /** The client sent an unusable `?since=`; the caller must reject it. */
  invalidQuery: boolean;
}

function parseSequence(raw: unknown): number | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > MAX_SEQUENCE) return null;
  return value;
}

/**
 * Decide which event a stream resumes after.
 *
 * A malformed `?since=` used to become `NaN`, which made every live comparison
 * (`event.sequence > lastSeenSequence`) false: the stream replayed history and
 * then went silent for the rest of the run. Such a query is rejected instead.
 *
 * `Last-Event-ID` is only a hint — the browser resends it on its own reconnect
 * and it may carry a value from an older server — so an unusable one falls back
 * to a full replay rather than failing the reconnect forever.
 */
export function resolveResumeCursor(querySince: unknown, lastEventId?: unknown): ResumeCursor {
  if (querySince !== undefined && querySince !== null) {
    const parsed = parseSequence(querySince);
    return parsed === null ? { since: 0, invalidQuery: true } : { since: parsed, invalidQuery: false };
  }
  return { since: parseSequence(lastEventId) ?? 0, invalidQuery: false };
}

/** One SSE frame. The `id:` line is what makes Last-Event-ID resume work. */
export function sseFrame(event: RunEvent): string {
  return `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`;
}
