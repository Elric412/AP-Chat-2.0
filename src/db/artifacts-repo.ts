import { getDB } from './connection';
import { resilientIDB } from '../engine/resilience';
import type { Artifact } from '../types/artifacts';

/**
 * Artifact durability.
 *
 * The object store has existed since the first schema version (keyed by id,
 * indexed by conversation) but nothing ever wrote to it, so every generated
 * file vanished on reload. These are the only writers.
 */

export async function putArtifacts(artifacts: Artifact[]): Promise<void> {
  const list = artifacts.filter(Boolean);
  if (list.length === 0) return;
  try {
    await resilientIDB(async () => {
      const db = await getDB();
      const tx = db.transaction('artifacts', 'readwrite');
      for (const artifact of list) {
        await tx.store.put(artifact);
      }
      await tx.done;
    });
  } catch {
    // Storage can be unavailable (blocked IndexedDB, quota). The artifacts stay
    // in memory for this session; delivery must not fail because a write did.
  }
}

export async function getArtifactsByConversation(conversationId: string): Promise<Artifact[]> {
  return resilientIDB(async () => {
    const db = await getDB();
    const artifacts = await db.getAllFromIndex('artifacts', 'by-conversationId', conversationId);
    return artifacts.sort((a, b) => a.createdAt - b.createdAt);
  }, []);
}

export async function getAllArtifacts(): Promise<Artifact[]> {
  return resilientIDB(async () => {
    const db = await getDB();
    const artifacts = await db.getAll('artifacts');
    return artifacts.sort((a, b) => b.updatedAt - a.updatedAt);
  }, []);
}

export async function deleteArtifact(id: string): Promise<void> {
  try {
    await resilientIDB(async () => {
      const db = await getDB();
      await db.delete('artifacts', id);
    });
  } catch {
    // Nothing to clean up when storage is unavailable.
  }
}

export async function deleteArtifactsByConversation(conversationId: string): Promise<void> {
  try {
    await resilientIDB(async () => {
      const db = await getDB();
      const artifacts = await db.getAllFromIndex('artifacts', 'by-conversationId', conversationId);
      const tx = db.transaction('artifacts', 'readwrite');
      for (const artifact of artifacts) {
        await tx.store.delete(artifact.id);
      }
      await tx.done;
    });
  } catch {
    // Nothing to clean up when storage is unavailable.
  }
}
