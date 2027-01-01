/**
 * Durable deep-research checkpoints.
 *
 * Browser: IndexedDB (the same connection the rest of the app uses).
 * Run server: the connection falls back to an in-process store, so a resume
 * survives a worker crash but not a server restart. The report always names the
 * run id, so a restart is reported honestly rather than pretending the run is
 * still recoverable.
 */

import { getDB } from './connection';
import type { ResearchCheckpoint, ResearchCheckpointStore } from '../web/deep-research';

export const browserResearchStore: ResearchCheckpointStore = {
  async save(checkpoint: ResearchCheckpoint): Promise<void> {
    const db = await getDB();
    await db.put('research_runs', checkpoint);
  },

  async load(runId: string): Promise<ResearchCheckpoint | undefined> {
    const db = await getDB();
    return (await db.get('research_runs', runId)) as ResearchCheckpoint | undefined;
  },

  async list(): Promise<ResearchCheckpoint[]> {
    const db = await getDB();
    return (await db.getAll('research_runs')) as ResearchCheckpoint[];
  },
};
