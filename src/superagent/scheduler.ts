/**
 * Deterministic scheduler and stale-work jobs.
 *
 * The scheduler is a hub, but it is stateless between ticks: every decision is
 * derived from Postgres-equivalent rows in the ledger.
 */

import { Ledger } from './ledger';
import type { Commitment, CommitmentLogEntry } from './types';

export interface RunnableCommitment {
  commitment: Commitment;
  reason: 'wake_time' | 'immediate';
}

export function selectRunnable(ledger: Ledger, now = ledger.now()): RunnableCommitment[] {
  const rows: RunnableCommitment[] = [];
  for (const commitment of ledger.listCommitments({ state: 'active' })) {
    if (!commitment.wake) {
      rows.push({ commitment, reason: 'immediate' });
      continue;
    }
    if (commitment.wake.type === 'time') {
      const at = Number(commitment.wake.spec.at ?? 0);
      if (!Number.isFinite(at) || at <= now) {
        rows.push({ commitment, reason: 'wake_time' });
      }
    }
  }
  return rows.sort((a, b) => {
    if (a.commitment.priority !== b.commitment.priority) return b.commitment.priority - a.commitment.priority;
    const aDue = a.commitment.dueAt ?? Number.MAX_SAFE_INTEGER;
    const bDue = b.commitment.dueAt ?? Number.MAX_SAFE_INTEGER;
    return aDue - bDue;
  });
}

export interface StaleCheckResult {
  nudged: string[];
  escalated: string[];
}

/**
 * Any active commitment with no new log entry for `staleMs` is nudged; after
 * three nudges it escalates to the user as a tier-2 card.
 */
export function runStaleCheck(
  ledger: Ledger,
  options: { staleMs?: number; now?: number } = {},
): StaleCheckResult {
  const now = options.now ?? ledger.now();
  const staleMs = options.staleMs ?? 2 * 60 * 60 * 1000;
  const nudged: string[] = [];
  const escalated: string[] = [];

  for (const commitment of ledger.listCommitments({ state: 'active' })) {
    const log = ledger.listLog(commitment.id);
    const last = log[log.length - 1];
    const lastTs = last?.ts ?? commitment.createdAt;
    if (now - lastTs < staleMs) continue;

    const nudges = log.filter((entry) => entry.kind === 'note' && entry.payload.event === 'stale_nudge').length;
    if (nudges >= 3) {
      const open = ledger.listDecisions({ commitmentId: commitment.id, status: 'open' });
      if (open.length === 0) {
        ledger.createDecision({
          commitmentId: commitment.id,
          kind: 'clarify',
          card: {
            title: `“${commitment.title}” has been stalled for ${Math.round((now - lastTs) / 3_600_000)}h`,
            recommended: 'retry',
            options: [
              { id: 'retry', label: 'Retry now', consequence: 'Wakes the commitment and runs one advance.' },
              { id: 'pause', label: 'Pause', consequence: 'Keeps the commitment but stops nudging.' },
              { id: 'cancel', label: 'Cancel', consequence: 'Closes the commitment without delivering.' },
            ],
            evidence: [{ label: 'Last log entry', uri: `log:${last?.id ?? 'none'}` }],
            undo: 'reopen',
            deadline: null,
            defaultIfNoReply: 'retry',
          },
        });
      }
      escalated.push(commitment.id);
      continue;
    }

    ledger.appendLog(commitment.id, 'note', {
      event: 'stale_nudge',
      nudge: nudges + 1,
      idleMs: now - lastTs,
    });
    nudged.push(commitment.id);
  }
  return { nudged, escalated };
}

export function lastActivity(log: CommitmentLogEntry[]): number | null {
  const last = log[log.length - 1];
  return last ? last.ts : null;
}
