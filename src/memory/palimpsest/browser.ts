/**
 * Browser entry point: one engine per local user, persisted to IndexedDB.
 *
 * The local-first build has a single tenant, so each user id gets its own
 * snapshot record. A multi-user deployment should keep this same pattern but
 * scope the key by authenticated user id on the server instead.
 */

import { loadPalimpsestState, savePalimpsestState } from '../../db/palimpsest-repo';
import { createLexicalHashEmbedder } from './embed';
import { Palimpsest } from './engine';
import { createSnapshotRepository } from './store';

const engines = new Map<string, Palimpsest>();

export function palimpsestFor(userId: string): Palimpsest {
  const existing = engines.get(userId);
  if (existing) return existing;

  const engine = new Palimpsest({
    repository: createSnapshotRepository({
      load: () => loadPalimpsestState(userId),
      save: (state) => savePalimpsestState(userId, state),
    }),
    // Local, dependency-free vectors: the dense channel works with no provider
    // key. A BYOK embedding provider can replace this without changing storage.
    embedder: createLexicalHashEmbedder(),
  });
  engines.set(userId, engine);
  return engine;
}

/** Test seam: drop cached engines after a storage reset. */
export function resetPalimpsestEngines(): void {
  engines.clear();
}
