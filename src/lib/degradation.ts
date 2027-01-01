/**
 * Degraded memory recall.
 *
 * Recall is fail-soft on purpose: a broken memory store must not end the turn.
 * That was right; the silence was not. A user whose memory store is broken got
 * quietly worse answers with no explanation.
 *
 * This module is the one place that soft failure becomes visible:
 *  - the failure is logged through `logger`, which also records it in the
 *    durable error log (deduplicated there) in the browser;
 *  - one notice per session reaches the UI, so a store broken on every turn
 *    cannot produce a toast on every turn.
 *
 * It covers recall only, because that is the only fail-soft path that reports.
 * Add a feature here when a second one is actually wired, not before.
 */

import { log } from './logger';

export interface DegradationNotice {
  title: string;
  detail: string;
}

const NOTICE: DegradationNotice = {
  title: 'Memory is unavailable',
  detail: 'This reply was written without recalled memories. Check Settings → Memory.',
};

let announced = false;
const listeners = new Set<(notice: DegradationNotice) => void>();

/** Subscribe to the first degraded recall of the session. Returns an unsubscribe. */
export function subscribeDegradation(listener: (notice: DegradationNotice) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const OPTIONAL_MEMORY_OPERATIONS = new Set([
  'deep-extraction',
  'dream',
  'dream-upkeep',
  'dream-schedule',
  'embedding-upkeep',
  'upkeep',
]);

/**
 * Record a soft recall failure and notify once per session.
 *
 * Optional background enhancements (such as `deep-extraction` or `dream`) log
 * a warning without announcing that recall is unavailable, because deterministic
 * recall and extraction continue working.
 */
export function reportMemoryDegradation(operation: string, error: unknown): void {
  if (OPTIONAL_MEMORY_OPERATIONS.has(operation)) {
    // Expected, not a failure: console output keeps it visible to developers
    // without recording it as a user-facing warning in the error log.
    log(
      'warn',
      'memory',
      `optional memory ${operation} skipped; deterministic recall stays active`,
      error,
      { operation },
      { record: false },
    );
    return;
  }

  log('warn', 'memory', `memory ${operation} failed; continuing without recall`, error, {
    operation,
  });

  if (announced) return;
  announced = true;
  for (const listener of listeners) {
    try {
      listener(NOTICE);
    } catch (listenerError) {
      log('warn', 'degradation', 'degradation listener threw', listenerError);
    }
  }
}
