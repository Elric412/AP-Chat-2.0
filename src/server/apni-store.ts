/**
 * Durable APNI store for the run server.
 *
 * One snapshot per user, kept in the existing durable store's `intelligence`
 * section so it rides the same save cadence, backup and exit flush as runs,
 * conversations and missions. A corrupt or older snapshot is dropped through
 * `reviveState`, not guessed at.
 *
 * The durable store is a single-process file today. A multi-instance
 * deployment needs a shared backing store; this class does not pretend to be
 * one. Reading a stale snapshot is safe: the worst case is re-learning.
 */

import { MemoryApniStore, emptyState, reviveState } from '../apni/store';
import type { ApniMutableState } from '../apni/types';
import { durableStore } from './storage/durable-store';

export const APNI_STATE_COLLECTION = 'apni_state';

export class DurableApniStore extends MemoryApniStore {
  constructor(readonly userId: string) {
    super(readPersisted(userId));
  }

  protected override persist(): void {
    durableStore.putIntelligenceRecord(APNI_STATE_COLLECTION, this.userId, this.state);
  }

  override clear(): void {
    super.clear();
    durableStore.removeIntelligenceRecord(APNI_STATE_COLLECTION, this.userId);
  }
}

function readPersisted(userId: string): ApniMutableState {
  const raw = durableStore.getIntelligenceRecord<unknown>(APNI_STATE_COLLECTION, userId);
  return reviveState(raw) ?? emptyState();
}
