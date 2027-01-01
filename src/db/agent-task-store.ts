/**
 * Browser adapters for the two task stores.
 *
 * `BrowserTaskStateStore` is the `TaskStateStore` the agent runtime resumes
 * from; `BrowserTaskControlStore` persists the control plane's projection.
 * They are separate interfaces over separate object stores, so neither engine
 * has to know about the other's persistence.
 */

import type { AgentTaskState, TaskStateStore } from '../agent/task-runtime';
import type { SerializedTaskControl, TaskControlStore } from '../agent/task-control/persistence';
import {
  deleteAgentTaskState,
  deleteTaskControlSnapshot,
  getAgentTaskState,
  getTaskControlSnapshot,
  putAgentTaskState,
  putTaskControlSnapshot,
} from './task-control-repo';

export class BrowserTaskStateStore implements TaskStateStore {
  async load(id: string): Promise<AgentTaskState | null> {
    return getAgentTaskState(id);
  }

  async save(state: AgentTaskState): Promise<void> {
    await putAgentTaskState(state);
  }
}

export class BrowserTaskControlStore implements TaskControlStore {
  async load(taskId: string): Promise<SerializedTaskControl | null> {
    return getTaskControlSnapshot(taskId);
  }

  async save(value: SerializedTaskControl): Promise<void> {
    await putTaskControlSnapshot(value);
  }

  async delete(taskId: string): Promise<void> {
    await deleteTaskControlSnapshot(taskId);
  }
}

export { deleteAgentTaskState, deleteTaskControlSnapshot };
