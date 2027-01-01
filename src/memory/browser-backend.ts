/**
 * Browser memory backend — IndexedDB, the same `memory_records` store the
 * swarm writes to, so a chat turn and a swarm run share one memory.
 */

import { deleteMemory, listMemories, putMemory, updateMemory } from '../db/memory-repo';
import { asMemoryId } from '../types/swarm/ids';
import { MemoryEngine, type MemoryBackend } from './engine';

const indexedDbBackend: MemoryBackend = {
  list: () => listMemories(),
  put: (record) => putMemory(record),
  patch: (id, patch) => updateMemory(asMemoryId(id), patch),
  remove: (id) => deleteMemory(asMemoryId(id)),
  removeMany: async (ids) => {
    await Promise.all(ids.map((id) => deleteMemory(asMemoryId(id))));
  },
  patchMany: async (updates) => {
    await Promise.all(updates.map((u) => updateMemory(asMemoryId(u.id), u.patch)));
  },
};

/** Singleton for the app: one memory per browser profile. */
export const chatMemory = new MemoryEngine(indexedDbBackend);
