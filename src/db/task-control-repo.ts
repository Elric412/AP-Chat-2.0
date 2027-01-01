/**
 * Durable Agent task + task-control snapshots.
 *
 * Two shapes, one store boundary:
 * - `agent_task_states` is the runtime's own record (the source of truth for a
 *   resumed run).
 * - `task_control_snapshots` is the control plane's projection of that record,
 *   so the engine can be restored without re-deriving a plan.
 *
 * Both are written by the browser surfaces; the server already has a durable
 * store and uses the same serialised snapshot shape.
 */

import { getDB } from './connection';
import { resilientIDB } from '../engine/resilience';
import type { AgentTaskState } from '../agent/task-runtime';
import type { SerializedTaskControl } from '../agent/task-control/persistence';

const TASKS = 'agent_task_states' as const;
const SNAPSHOTS = 'task_control_snapshots' as const;

export async function putAgentTaskState(state: AgentTaskState): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    await db.put(TASKS as never, state as never);
  });
}

export async function getAgentTaskState(id: string): Promise<AgentTaskState | null> {
  return resilientIDB(async () => {
    const db = await getDB();
    return ((await db.get(TASKS as never, id as never)) as AgentTaskState | undefined) ?? null;
  }, null);
}

export async function deleteAgentTaskState(id: string): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    await db.delete(TASKS as never, id as never);
  });
}

export async function listAgentTaskStates(conversationId: string): Promise<AgentTaskState[]> {
  return resilientIDB(async () => {
    const db = await getDB();
    const all = (await db.getAll(TASKS as never)) as AgentTaskState[];
    return all.filter((state) => state.conversationId === conversationId);
  }, []);
}

export async function putTaskControlSnapshot(snapshot: SerializedTaskControl): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    await db.put(SNAPSHOTS as never, snapshot as never);
  });
}

export async function getTaskControlSnapshot(taskId: string): Promise<SerializedTaskControl | null> {
  return resilientIDB(async () => {
    const db = await getDB();
    return ((await db.get(SNAPSHOTS as never, taskId as never)) as SerializedTaskControl | undefined) ?? null;
  }, null);
}

export async function deleteTaskControlSnapshot(taskId: string): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    await db.delete(SNAPSHOTS as never, taskId as never);
  });
}
