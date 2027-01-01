/**
 * Control-plane persistence.
 *
 * The engine itself does no I/O. This module defines the one serialisable
 * shape a caller persists and the store interface both browser and server
 * adapters implement, so a snapshot written by one surface can be restored by
 * the other.
 */

import { TaskController, type ControllerOptions } from './controller';
import { compilePlan } from './compiler';
import type { TaskContract } from './types';

export interface SerializedTaskControl {
  version: 1;
  taskId: string;
  conversationId: string | null;
  plan: TaskContract[];
  snapshot: ReturnType<TaskController['snapshot']>;
  updatedAt: number;
}

export interface TaskControlStore {
  load(taskId: string): Promise<SerializedTaskControl | null>;
  save(value: SerializedTaskControl): Promise<void>;
  delete(taskId: string): Promise<void>;
}

export class InMemoryTaskControlStore implements TaskControlStore {
  private readonly values = new Map<string, SerializedTaskControl>();

  async load(taskId: string): Promise<SerializedTaskControl | null> {
    const value = this.values.get(taskId);
    return value ? structuredClone(value) : null;
  }

  async save(value: SerializedTaskControl): Promise<void> {
    this.values.set(value.taskId, structuredClone(value));
  }

  async delete(taskId: string): Promise<void> {
    this.values.delete(taskId);
  }
}

/** Snapshot a live controller into the shape every store persists. */
export function snapshotTaskControl(
  controller: TaskController,
  meta: { taskId: string; conversationId: string | null },
  now: () => number = Date.now,
): SerializedTaskControl {
  return {
    version: 1,
    taskId: meta.taskId,
    conversationId: meta.conversationId,
    // `tasks` is the compiled contract list, which the compiler accepts again.
    plan: controller.tasks,
    snapshot: controller.snapshot(),
    updatedAt: now(),
  };
}

/**
 * Restore a controller from a persisted snapshot.
 *
 * A snapshot whose plan no longer compiles is discarded rather than half
 * adopted; the caller then starts a fresh controller from the runtime.
 */
export function restoreTaskControl(
  value: SerializedTaskControl,
  options: ControllerOptions = {},
): { ok: true; controller: TaskController } | { ok: false; error: string } {
  if (value.version !== 1) {
    return { ok: false, error: `Unsupported task-control snapshot version ${String(value.version)}.` };
  }
  const compiled = compilePlan(value.plan, {
    capabilities: options.capabilities,
    requireSuccessCriteria: options.requireSuccessCriteria,
  });
  if (!compiled.ok) {
    return {
      ok: false,
      error: compiled.issues
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.message)
        .join(' '),
    };
  }
  return TaskController.restore(value.plan, value.snapshot, options);
}

/** A store backed by `localStorage`-like synchronous storage. */
export function createStorageTaskControlStore(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  prefix = 'task-control:',
): TaskControlStore {
  return {
    async load(taskId) {
      const raw = storage.getItem(`${prefix}${taskId}`);
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed as SerializedTaskControl;
      } catch {
        return null;
      }
    },
    async save(value) {
      storage.setItem(`${prefix}${value.taskId}`, JSON.stringify(value));
    },
    async delete(taskId) {
      storage.removeItem(`${prefix}${taskId}`);
    },
  };
}
