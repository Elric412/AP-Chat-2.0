/**
 * Server adapter for the unified memory service.
 *
 * The run server has no IndexedDB and no vault: each user's memory is a
 * snapshot in the durable store, written through the same atomic snapshot
 * repository the browser uses. The memory brain therefore behaves identically
 * on both execution paths.
 */

import { durableStore } from '../../server/storage/durable-store';
import { reportMemoryDegradation } from '../../lib/degradation';
import { MemoryService, DEFAULT_MEMORY_SETTINGS } from '../memory-service';
import { createLexicalHashEmbedder } from './embed';
import { Palimpsest } from './engine';
import { createSnapshotRepository } from './store';
import { installServerMemoryCapabilityResolver, isServerMemoryLearningEnabled } from '../../server/memory-capability';

installServerMemoryCapabilityResolver();

const services = new Map<string, MemoryService>();
const migrationPromises = new Map<string, Promise<unknown>>();

export function serverMemoryService(userId: string): MemoryService {
  const existing = services.get(userId);
  if (existing) return existing;

  const engine = new Palimpsest({
    repository: createSnapshotRepository({
      load: async () => durableStore.getPalimpsestState(userId),
      loadForRead: async () => durableStore.peekPalimpsestState(userId),
      save: async (state) => durableStore.putPalimpsestState(userId, state),
    }),
    embedder: createLexicalHashEmbedder(),
  });

  const service = new MemoryService({
    engine,
    userId,
    scopeIds: ['personal'],
    // Fail closed when no validated user preference snapshot is provided. Each
    // execution binds its own snapshot via `applyMemoryPolicy`, so this shared
    // default never silently enables learning, injection or Dream on the server.
    settings: {
      ...DEFAULT_MEMORY_SETTINGS,
      autoLearn: false,
      deepLearning: false,
      injectProfile: false,
      dreamEnabled: false,
      dreamSynthesis: false,
      dreamModelSynthesis: false,
    },
    // The run server has no idle concept, so upkeep runs on a macrotask after
    // the executor's own work; the job table still guards against overlap.
    schedule: (task) => {
      const handle = setTimeout(() => void task(), 0);
      (handle as { unref?: () => void }).unref?.();
    },
    prepare: async () => {
      await migrateServerMemory(service, userId);
    },
    onError: (error, operation) => {
      reportMemoryDegradation(operation, error);
    },
  });

  services.set(userId, service);
  if (isServerMemoryLearningEnabled(userId)) void migrateServerMemory(service, userId);
  return service;
}

/**
 * Import legacy records exactly once. The legacy store keeps its rows; the
 * new engine gets evidence, not a copy of the old table.
 */
export function migrateServerMemory(service: MemoryService, userId: string): Promise<unknown> {
  if (!isServerMemoryLearningEnabled(userId)) return Promise.resolve();
  const existing = migrationPromises.get(userId);
  if (existing) return existing;

  const task = (async () => {
    try {
      if (!isServerMemoryLearningEnabled(userId)) return;
      const records = durableStore
        .getMemoryRecords()
        .filter((record) => record.tags.includes(`user:${userId}`));
      if (records.length === 0) return;
      if (!isServerMemoryLearningEnabled(userId)) return;
      await service.migrateLegacy(records);
    } catch (error) {
      console.warn('[memory:server] legacy migration skipped', error);
    }
  })();
  migrationPromises.set(userId, task);
  return task;
}

/** Test seam. */
export function resetServerMemoryServices(): void {
  services.clear();
  migrationPromises.clear();
}
