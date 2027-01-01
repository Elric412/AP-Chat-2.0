/**
 * Server-side spill store.
 *
 * The run server owns no browser storage, so oversized tool output lives in a
 * bounded in-process map: it is only needed for the lifetime of the run, and a
 * restart legitimately forgets it (the tool can be called again).
 */

import { setSpillStore, type ToolSpillStore } from '../../tools/spill';

const MAX_SPILLS = 50;
const spills = new Map<string, string>();

export const serverSpillStore: ToolSpillStore = {
  async put(id, text) {
    spills.set(id, text);
    // Oldest-first eviction keeps memory bounded; reads of an evicted id are
    // reported as unknown rather than answered with stale text.
    while (spills.size > MAX_SPILLS) {
      const oldest = spills.keys().next().value;
      if (oldest === undefined) break;
      spills.delete(oldest);
    }
  },
  async get(id) {
    return spills.get(id);
  },
};

export function installServerSpillStore(): void {
  setSpillStore(serverSpillStore);
}
