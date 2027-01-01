/**
 * Palimpsest persistence — one snapshot per user in IndexedDB.
 *
 * Chat-scale state fits comfortably in a snapshot; the repository serialises
 * read-modify-write so two turns cannot clobber each other. A server
 * deployment would replace this adapter, not the engine.
 */

import { resilientIDB } from '../engine/resilience';
import { emptyState, type PalimpsestState } from '../memory/palimpsest/store';
import { getDB } from './connection';

const STORE = 'palimpsest_state' as const;

interface PalimpsestSnapshot {
  userId: string;
  state: PalimpsestState;
  updatedAt: number;
}

export async function loadPalimpsestState(userId: string): Promise<PalimpsestState | undefined> {
  return resilientIDB(async () => {
    const db = await getDB();
    const record = (await db.get(STORE as never, userId as never)) as PalimpsestSnapshot | undefined;
    return record?.state ? normalizeSnapshot(record.state) : undefined;
  }, undefined);
}

/**
 * Snapshots written before the decision journal existed have no `journal` and
 * no `observedOrder`. Backfill both on read so an upgrade never crashes recall
 * or silently loses a user's memory.
 */
function normalizeSnapshot(state: PalimpsestState): PalimpsestState {
  const normalized: PalimpsestState = { ...emptyState(), ...state };
  const events = new Map(normalized.events.map((event) => [event.id, event]));

  for (const claim of normalized.claims) {
    if (!claim.observedOrder) {
      const ref = claim.evidence[0];
      claim.observedOrder = [ref ? (events.get(ref.eventId)?.seq ?? 0) : 0, ref?.start ?? 0, 0];
    }
  }
  for (const belief of normalized.beliefs) {
    if (belief.assumed === undefined) belief.assumed = false;
  }

  return normalized;
}

export async function savePalimpsestState(userId: string, state: PalimpsestState): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    const snapshot: PalimpsestSnapshot = { userId, state, updatedAt: Date.now() };
    await db.put(STORE as never, snapshot as never);
  });
}
