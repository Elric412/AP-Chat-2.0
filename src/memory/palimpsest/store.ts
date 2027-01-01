/**
 * Persistence boundary for the engine.
 *
 * The engine owns every rule; a repository only stores and returns state. Two
 * implementations ship here: an in-memory repository for tests and the run
 * server, and a snapshot repository that a browser IndexedDB adapter can sit
 * behind. Writes are atomic per call — a mutator that throws leaves the
 * previous state untouched.
 */

import type { StoredEmbedding } from './embed';
import type { JournalEntry } from './journal';
import type {
  Belief,
  BuildIdentity,
  BuildLayer,
  Claim,
  DreamJob,
  Entity,
  Episode,
  LedgerEvent,
  Outcome,
  Pattern,
  Procedure,
  RecallTrace,
  Trigger,
  View,
} from './types';

export interface PalimpsestState {
  events: LedgerEvent[];
  /** Every model/user decision that produced derived state, in replay order. */
  journal: JournalEntry[];
  episodes: Episode[];
  entities: Entity[];
  claims: Claim[];
  beliefs: Belief[];
  procedures: Procedure[];
  views: View[];
  triggers: Trigger[];
  builds: BuildIdentity[];
  activeBuilds: Partial<Record<BuildLayer, string>>;
  traces: RecallTrace[];
  outcomes: Outcome[];
  /** Dream synthesis output; additive rows behind their own build pointer. */
  patterns: Pattern[];
  /** Dense index. Absent or mismatched vectors simply disable one channel. */
  embeddings: StoredEmbedding[];
  /** Durable Dream job history, oldest first. */
  dreamJobs: DreamJob[];
  /** Auditable record of every Dream mutation attempt. */
  dreamAudits: import('./types').DreamAuditRecord[];
  /** Incremental replay checkpoints per user. */
  dreamCheckpoints: Record<string, { replayThroughSeq: number; lastCompletedAt: string }>;
  /** Conversation-to-project associations established by explicit context. */
  conversationProjects: Record<string, { project: string; updatedAt: string }>;
}

export function emptyState(): PalimpsestState {
  return {
    events: [],
    journal: [],
    episodes: [],
    entities: [],
    claims: [],
    beliefs: [],
    procedures: [],
    views: [],
    triggers: [],
    builds: [],
    activeBuilds: {},
    traces: [],
    outcomes: [],
    patterns: [],
    embeddings: [],
    dreamJobs: [],
    dreamAudits: [],
    dreamCheckpoints: {},
    conversationProjects: {},
  };
}

export interface MemoryRepository {
  read<T>(select: (state: PalimpsestState) => T): Promise<T>;
  /** Reads, mutates and commits one state snapshot atomically. */
  write<T>(mutate: (state: PalimpsestState) => T): Promise<T>;
}

/**
 * Snapshot storage, implemented by an adapter (IndexedDB, file, Postgres JSON
 * column). The repository clones before mutating, so a failed write is a no-op.
 */
export interface SnapshotStore {
  load(): Promise<PalimpsestState | undefined>;
  /** Optional clone-free read path; callers must not mutate the returned state. */
  loadForRead?(): Promise<PalimpsestState | undefined>;
  save(state: PalimpsestState): Promise<void>;
}

export function createInMemoryRepository(seed: Partial<PalimpsestState> = {}): MemoryRepository {
  let state: PalimpsestState = mergeSeed(seed);
  return {
    // Writes clone before mutating and swap the reference, so readers cannot see partial writes.
    read: async (select) => select(state),
    write: async (mutate) => {
      const draft = structuredClone(state);
      const result = mutate(draft);
      state = draft;
      return structuredClone(result);
    },
  };
}

export function createSnapshotRepository(store: SnapshotStore): MemoryRepository {
  // Serialise read-modify-write inside this process so two concurrent turns
  // cannot both read the same snapshot and overwrite each other.
  let queue: Promise<unknown> = Promise.resolve();

  const runExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    read: (select) =>
      runExclusive(async () => {
        const snapshot = store.loadForRead ? await store.loadForRead() : await store.load();
        return select(snapshot ?? emptyState());
      }),
    write: (mutate) =>
      runExclusive(async () => {
        const draft = (await store.load()) ?? emptyState();
        const result = mutate(draft);
        await store.save(draft);
        return result;
      }),
  };
}

function mergeSeed(seed: Partial<PalimpsestState>): PalimpsestState {
  return { ...emptyState(), ...structuredClone(seed) };
}
