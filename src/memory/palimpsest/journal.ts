/**
 * The decision journal: the single ordered history every artifact folds over.
 *
 * The evidence ledger alone cannot make derived memory reproducible, because
 * extraction is a model decision. Recording that decision *as an input* (not
 * just its digest) is what turns claims, beliefs and views into replayable
 * projections rather than one-way writes.
 *
 * Ordering rule: journal `seq` is a total order over decisions. It is used for
 * replay. Fact freshness is decided from evidence order and event-time
 * validity, never from wall-clock timestamps.
 */

import { sha256Hex, stableStringify } from './hash';
import type { PalimpsestState } from './store';
import type { OutcomeSignal } from './types';

interface JournalBase {
  id: string;
  /** Monotone per store; the replay order. */
  seq: number;
  userId: string;
  createdAt: string;
  /** sha256 of every field except `digest`; tamper-evident. */
  digest: string;
}

export interface ExtractionJournalEntry extends JournalBase {
  kind: 'extraction';
  scopeId: string;
  sessionId: string;
  fromSeq: number;
  toSeq: number;
  /** The exact model output, retained so re-validation can be replayed. */
  proposals: unknown[];
  verdicts: unknown[];
  modelIds: Record<string, string>;
  promptIds: Record<string, string>;
  policyVersionId: string;
  buildId: string;
  /** Set by an authorised forget; replay skips the entry. */
  redacted?: boolean;
}

export interface CorrectionJournalEntry extends JournalBase {
  kind: 'correction';
  scopeId: string;
  claimId: string;
  op: 'pin' | 'wrong' | 'confirm' | 'edit' | 'delete' | 'suppress';
  note?: string;
  /** Replacement value for an `edit`; replayed verbatim. */
  newObject?: string;
  /** Suppression details; replayed verbatim. */
  suppressScope?: 'task' | 'project' | 'global';
  suppressProject?: string;
  suppressContext?: string;
  suppressDomain?: string;
  evidenceEventId: string;
}

export interface OutcomeJournalEntry extends JournalBase {
  kind: 'outcome';
  traceId: string;
  signal: OutcomeSignal;
}

export type JournalEntry = ExtractionJournalEntry | CorrectionJournalEntry | OutcomeJournalEntry;

export type JournalInput =
  | Omit<ExtractionJournalEntry, 'seq' | 'digest'>
  | Omit<CorrectionJournalEntry, 'seq' | 'digest'>
  | Omit<OutcomeJournalEntry, 'seq' | 'digest'>;

export function appendJournal(state: PalimpsestState, input: JournalInput, now: string): JournalEntry {
  const seq = state.journal.reduce((highest, entry) => Math.max(highest, entry.seq), 0) + 1;
  const body = { ...input, seq, createdAt: input.createdAt || now } as Omit<JournalEntry, 'digest'>;
  const digest = sha256Hex(stableStringify(body));
  const entry = { ...body, digest } as JournalEntry;
  state.journal.push(entry);
  return entry;
}

/**
 * Re-seal after an authorised mutation (forget). A digest that does not match
 * its body is a tamper signal, so redaction must re-commit rather than leave a
 * permanently failing audit.
 */
export function resealJournalEntry(entry: JournalEntry): void {
  const body: Record<string, unknown> = { ...entry };
  delete body.digest;
  entry.digest = sha256Hex(stableStringify(body));
}

/** Journal integrity: contiguous sequence and a matching digest per entry. */
export function verifyJournal(
  state: PalimpsestState,
  userId: string,
): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  const entries = state.journal
    .filter((entry) => entry.userId === userId)
    .sort((left, right) => left.seq - right.seq);

  entries.forEach((entry, index) => {
    // `seq` is global so one user's entries may skip numbers when another
    // tenant writes; what matters is that a user's own history never reorders.
    if (index > 0 && entry.seq <= entries[index - 1].seq) {
      failures.push(`entry:${entry.id} sequence did not increase`);
    }
    const { digest, ...body } = entry;
    if (sha256Hex(stableStringify(body)) !== digest) {
      failures.push(`entry:${entry.id} digest mismatch`);
    }
  });

  return { ok: failures.length === 0, failures };
}

export function journalForUser(
  state: PalimpsestState,
  userId: string,
  kind?: JournalEntry['kind'],
): JournalEntry[] {
  return state.journal
    .filter((entry) => entry.userId === userId && (kind === undefined || entry.kind === kind))
    .sort((left, right) => left.seq - right.seq);
}
