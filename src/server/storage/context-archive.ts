/**
 * Server persistence adapters for the context compaction layer.
 *
 * Candidates and archived raw context live in the existing durable store, so
 * one snapshot/journal covers runs, tasks, checkpoints, candidates and the
 * archive. They are scoped by session and bounded; a stale candidate is
 * removed by id, never patched into a newer context.
 */

import type { CompactionCandidate } from '../../context/compaction';
import type { ArchivedContextEntry, ContextArchiveStore } from '../../context/archive';
import { durableStore } from './durable-store';

export const serverContextArchiveStore: ContextArchiveStore = {
  async save(entry: ArchivedContextEntry): Promise<void> {
    durableStore.putContextArchiveEntry(entry);
  },
  async get(id: string): Promise<ArchivedContextEntry | undefined> {
    return durableStore.getContextArchiveEntry(id) ?? undefined;
  },
  async listBySession(sessionId: string, limit?: number): Promise<ArchivedContextEntry[]> {
    return durableStore.listContextArchiveBySession(sessionId, limit);
  },
  async remove(id: string): Promise<void> {
    durableStore.deleteContextArchiveEntry(id);
  },
  async clearSession(sessionId: string): Promise<void> {
    durableStore.clearContextArchiveSession(sessionId);
  },
};

export const serverCompactionCandidates = {
  async save(candidate: CompactionCandidate): Promise<void> {
    durableStore.putCompactionCandidate(candidate);
  },
  async load(sessionId: string): Promise<readonly CompactionCandidate[]> {
    return durableStore.listCompactionCandidates(sessionId);
  },
  async remove(candidateId: string): Promise<void> {
    durableStore.deleteCompactionCandidate(candidateId);
  },
};
