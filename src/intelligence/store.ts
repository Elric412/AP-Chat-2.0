/**
 * Intelligence persistence.
 *
 * One interface, three backends. The runtime never touches a backend directly,
 * so the browser and the server cannot drift into different retention or
 * isolation behaviour: they differ only in where bytes live.
 *
 * Every record carries `scope`, and every read in the engine filters by it.
 * The store itself does not enforce isolation — it would have to understand
 * each record shape — so the runtime passes `scope` on every call and the
 * engine re-checks before returning anything to a prompt.
 */

import type {
  IntelligenceCollection,
  IntelligenceStore,
} from './types';

/** Bounded retention per collection. Learning must not grow without limit. */
export const COLLECTION_LIMITS: Record<IntelligenceCollection, number> = {
  experiences: 400,
  lessons: 200,
  facts: 400,
  procedures: 150,
  candidates: 120,
  versions: 120,
  // One working state per scope in practice; the cap only bounds a leak.
  working: 40,
  // One bookkeeping record per scope.
  meta: 40,
  // Experiment evidence is small and worth keeping well beyond a verdict: it is
  // the audit trail a promotion is justified by.
  experiments: 300,
  // Learned harness entries are small and few by construction.
  harness: 160,
  // Version history is the audit trail for a learned change; keep it longer
  // than the entries themselves so a rollback target is always available.
  harness_versions: 600,
  // One goal per scope; the cap only bounds a leak.
  goals: 40,
  heartbeats: 120,
  // Versioned improvement artifacts and their activation audit trail.
  artifacts: 320,
  activations: 500,
  // Improvement effect ledger: one record per attempted improvement.
  improvements: 300,
  // Autonomous trigger cooldowns and bounded experiment queue.
  trigger_state: 80,
  experiment_queue: 120,
  // Decision-to-impact records: exposure, behavioral change and matched impact.
  interventions: 400,
};

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
  } else {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i++) deepFreeze(record[keys[i]!]);
  }
  return value;
}

/**
 * In-process store: records are deep-cloned and frozen on write so reads can
 * return a shallow slice without repeating structuredClone across every item.
 */
export class MemoryIntelligenceStore implements IntelligenceStore {
  private readonly data = new Map<IntelligenceCollection, Map<string, unknown>>();

  constructor(private readonly limits: Partial<Record<IntelligenceCollection, number>> = {}) {}

  private bucket(collection: IntelligenceCollection): Map<string, unknown> {
    let existing = this.data.get(collection);
    if (!existing) {
      existing = new Map<string, unknown>();
      this.data.set(collection, existing);
    }
    return existing;
  }

  async list<T>(collection: IntelligenceCollection): Promise<T[]> {
    const existing = this.data.get(collection);
    if (!existing || existing.size === 0) return [];
    return Array.from(existing.values()) as T[];
  }

  async upsert<T extends { id: string }>(
    collection: IntelligenceCollection,
    record: T,
  ): Promise<void> {
    const bucket = this.bucket(collection);
    const copy = deepFreeze(structuredClone(record));
    // Preserve original insertion position when updating an existing id, matching slice semantics.
    bucket.set(record.id, copy);
    const limit = this.limits[collection] ?? COLLECTION_LIMITS[collection];
    while (bucket.size > limit) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
  }

  async remove(collection: IntelligenceCollection, id: string): Promise<void> {
    this.data.get(collection)?.delete(id);
  }

  async clear(collection: IntelligenceCollection): Promise<void> {
    this.data.delete(collection);
  }
}

/** A serialized, sorted snapshot — the shape both durable backends store. */
export type IntelligenceSnapshot = Partial<Record<IntelligenceCollection, Array<{ id: string }>>>;

export function emptySnapshot(): IntelligenceSnapshot {
  return {};
}
