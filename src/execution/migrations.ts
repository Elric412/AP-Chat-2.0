/**
 * Replay migrations.
 *
 * History is only replayable when its recorded runtime shape is understood.
 * Unknown node kinds are incompatible; a different runtime version is a
 * migration request unless an explicit, versioned handler exists. A handler is
 * a pure graph transform so replaying the same history always produces the same
 * graph, and simulation still never executes an external operation.
 */

import type { ExecutionGraph } from './types';

export interface ReplayMigrationContext {
  fromVersion: string;
  toVersion: string;
  revision: number;
}

export type ReplayGraphMigration = (graph: ExecutionGraph, context: ReplayMigrationContext) => ExecutionGraph;

interface RegisteredMigration {
  label: string;
  migrate: ReplayGraphMigration;
}

export interface MigrationApplication {
  graph: ExecutionGraph;
  applied: string[];
}

export class ReplayMigrationRegistry {
  private readonly handlers = new Map<string, RegisteredMigration>();

  public register(fromVersion: string, label: string, migrate: ReplayGraphMigration): this {
    if (!fromVersion.trim()) throw new Error('a migration needs a source runtime version');
    if (this.handlers.has(fromVersion)) throw new Error(`a migration from ${fromVersion} is already registered`);
    this.handlers.set(fromVersion, { label, migrate });
    return this;
  }

  public has(fromVersion: string | null): boolean {
    return Boolean(fromVersion && this.handlers.has(fromVersion));
  }

  public list(): Array<{ fromVersion: string; label: string }> {
    return [...this.handlers.entries()].map(([fromVersion, handler]) => ({
      fromVersion,
      label: handler.label,
    }));
  }

  public migrate(
    fromVersion: string,
    graph: ExecutionGraph,
    revision: number,
    toVersion: string,
  ): MigrationApplication | null {
    const handler = this.handlers.get(fromVersion);
    if (!handler) return null;
    const migrated = handler.migrate(structuredClone(graph), {
      fromVersion,
      toVersion,
      revision,
    });
    return { graph: migrated, applied: [`${fromVersion} → ${toVersion}: ${handler.label}`] };
  }
}

/**
 * Process-wide registry for historical replay. Future persisted-shape changes
 * register their transform here; an unregistered older version stays
 * `requires_migration` and cannot be simulated or forked.
 */
export const replayMigrationRegistry = new ReplayMigrationRegistry();
