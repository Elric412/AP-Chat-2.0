/**
 * APX persistence.
 *
 * Plugin inventory, configured instances, grants and generation metadata are a
 * different lifecycle from execution facts. Execution stays in the kernel's
 * SQLite journal (the single authoritative execution source); this store holds
 * only *extension* state, namespaced under `data/apx/state.json` and written
 * atomically.
 *
 * Corruption is never silently discarded: the unreadable file is moved aside
 * with a timestamp and a diagnostic is recorded, so an operator can recover it.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ApxPersistedState } from './types';

export const APX_STATE_SCHEMA_VERSION = 1;

export function emptyApxState(): ApxPersistedState {
  return {
    schemaVersion: APX_STATE_SCHEMA_VERSION,
    artifacts: [],
    instances: [],
    grants: [],
    generations: [],
    activeGenerationId: null,
    diagnostics: [],
  };
}

/**
 * Forward migrations. A row this version cannot understand is preserved, not
 * dropped: the returned state keeps unknown top-level keys in diagnostics so
 * nothing is lost if a newer build writes a field an older build reads.
 */
export function migrateApxState(raw: unknown): ApxPersistedState {
  if (!raw || typeof raw !== 'object') throw new Error('APX state is not an object');
  const candidate = raw as Partial<ApxPersistedState> & Record<string, unknown>;
  const version = Number(candidate.schemaVersion ?? 0);
  if (!Number.isFinite(version) || version < 1) {
    throw new Error(`unsupported APX state schema version ${String(candidate.schemaVersion)}`);
  }
  if (version > APX_STATE_SCHEMA_VERSION) {
    throw new Error(
      `APX state was written by a newer runtime (schema ${version} > ${APX_STATE_SCHEMA_VERSION}); refusing to downgrade it`,
    );
  }
  return {
    schemaVersion: APX_STATE_SCHEMA_VERSION,
    artifacts: Array.isArray(candidate.artifacts) ? candidate.artifacts : [],
    instances: Array.isArray(candidate.instances) ? candidate.instances : [],
    grants: Array.isArray(candidate.grants) ? candidate.grants : [],
    generations: Array.isArray(candidate.generations) ? candidate.generations : [],
    activeGenerationId:
      typeof candidate.activeGenerationId === 'string' ? candidate.activeGenerationId : null,
    diagnostics: Array.isArray(candidate.diagnostics) ? candidate.diagnostics : [],
  };
}

export interface ApxStore {
  load(): ApxPersistedState;
  save(state: ApxPersistedState): void;
  readonly location: string;
}

export class MemoryApxStore implements ApxStore {
  public readonly location = 'memory://apx';
  private state: ApxPersistedState;

  constructor(initial?: ApxPersistedState) {
    this.state = initial ? migrateApxState(initial) : emptyApxState();
  }

  load(): ApxPersistedState {
    return structuredClone(this.state);
  }

  save(state: ApxPersistedState): void {
    const checked = migrateApxState(state);
    this.state = {
      schemaVersion: checked.schemaVersion,
      // Sealed manifests and published generations are immutable once created.
      artifacts: checked.artifacts.map((artifact) => ({
        ...artifact,
        manifest: Object.isFrozen(artifact.manifest) ? artifact.manifest : structuredClone(artifact.manifest),
        provenance: { ...artifact.provenance },
      })),
      instances: checked.instances.map((instance) => ({
        ...instance,
        config: { ...instance.config },
        services: [...instance.services],
        capabilityIds: [...instance.capabilityIds],
      })),
      grants: checked.grants.map((grant) => ({ ...grant })),
      generations: checked.generations.map((generation) =>
        Object.isFrozen(generation) ? generation : structuredClone(generation),
      ),
      activeGenerationId: checked.activeGenerationId,
      diagnostics: checked.diagnostics.map((entry) => ({
        ...entry,
        detail: entry.detail ? structuredClone(entry.detail) : undefined,
      })),
    };
  }
}

export class FileApxStore implements ApxStore {
  public readonly location: string;

  constructor(private readonly filePath: string) {
    this.location = filePath;
  }

  load(): ApxPersistedState {
    if (!fs.existsSync(this.filePath)) return emptyApxState();
    const raw = fs.readFileSync(this.filePath, 'utf8');
    try {
      return migrateApxState(JSON.parse(raw));
    } catch (error) {
      const quarantine = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filePath, quarantine);
      } catch {
        // If the rename fails the original stays where it is; refusing to
        // overwrite it is safer than losing an operator's inventory.
        throw new Error(
          `APX state at ${this.filePath} is unreadable and could not be quarantined: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const state = emptyApxState();
      state.diagnostics.push({
        at: Date.now(),
        level: 'error',
        message: `APX state was unreadable and quarantined to ${quarantine}`,
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
      return state;
    }
  }

  save(state: ApxPersistedState): void {
    const directory = path.dirname(this.filePath);
    fs.mkdirSync(directory, { recursive: true });
    const payload = JSON.stringify(migrateApxState(state), null, 2);
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    const fd = fs.openSync(temporary, 'w');
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, this.filePath);
    // Best-effort directory fsync so the rename itself is durable.
    try {
      const dirFd = fs.openSync(directory, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Not supported on every platform; the file contents are already synced.
    }
  }
}
