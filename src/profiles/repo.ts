/**
 * IndexedDB persistence for profiles, steering queues and compaction
 * candidates. These are the browser-side stores added in schema v10; the
 * server keeps its own durable records through the existing durable store.
 */

import { getDB } from '../db/connection';
import type { AgentProfile } from './types';
import type { ProfilePersistence } from './registry';
import type { QueueItem } from '../session/steering';
import type { QueuePersistence } from '../session/steering';
import type { CompactionCandidate } from '../context/compaction';

export function indexedDbProfilePersistence(): ProfilePersistence {
  return {
    async list() {
      const db = await getDB();
      return db.getAll('agent_profiles');
    },
    async put(profile: AgentProfile) {
      const db = await getDB();
      await db.put('agent_profiles', profile);
    },
    async remove(id: string) {
      const db = await getDB();
      await db.delete('agent_profiles', id);
    },
  };
}

export function indexedDbQueuePersistence(): QueuePersistence {
  return {
    async save(sessionId: string, items: readonly QueueItem[]) {
      const db = await getDB();
      await db.put('steering_queues', { sessionId, items, updatedAt: Date.now() });
    },
    async load(sessionId: string) {
      const db = await getDB();
      const record = await db.get('steering_queues', sessionId);
      return record?.items ?? [];
    },
  };
}

export async function saveCompactionCandidate(candidate: CompactionCandidate): Promise<void> {
  const db = await getDB();
  await db.put('compaction_candidates', candidate);
}

export async function listCompactionCandidates(sessionId: string): Promise<CompactionCandidate[]> {
  const db = await getDB();
  return db.getAllFromIndex('compaction_candidates', 'by-sessionId', sessionId);
}

export async function deleteCompactionCandidate(id: string): Promise<void> {
  const db = await getDB();
  await db.delete('compaction_candidates', id);
}
