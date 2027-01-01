/**
 * Server memory backend — the durable run store.
 *
 * Records are tagged per user by the caller (`memoryTagFor`); this backend only
 * persists, it does not decide visibility.
 */

import { durableStore } from '../server/storage/durable-store';
import { MemoryEngine, type MemoryBackend } from './engine';

const durableStoreBackend: MemoryBackend = {
  list: async () => durableStore.getMemoryRecords(),
  put: async (record) => durableStore.putMemoryRecord(record),
  patch: async (id, patch) => {
    const current = durableStore.getMemoryRecords().find((record) => record.id === id);
    if (current) durableStore.putMemoryRecord({ ...current, ...patch });
  },
  remove: async (id) => durableStore.deleteMemoryRecord(id),
  removeMany: async (ids) => {
    for (const id of ids) durableStore.deleteMemoryRecord(id);
  },
  patchMany: async (updates) => {
    for (const u of updates) {
      const current = durableStore.getMemoryRecords().find((record) => record.id === u.id);
      if (current) durableStore.putMemoryRecord({ ...current, ...u.patch });
    }
  },
};

export const serverMemory = new MemoryEngine(durableStoreBackend);
