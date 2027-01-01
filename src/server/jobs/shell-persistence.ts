/**
 * Shell task metadata joins the jobs database.
 *
 * The background job runtime already owns the execution kernel's SQLite handle
 * and its one-writer lease. Shell tasks are the same kind of durable fact: a
 * process this host started, whose row must survive a restart so reconciliation
 * can mark it interrupted instead of forgetting it. There is no second queue,
 * no second database and no second writer.
 *
 * Output buffers are not persisted: a restart cannot reattach to a process, so
 * replaying a stale log would be a lie. Only metadata survives.
 */

import { getBackgroundJobRuntime } from './runtime';
import {
  configureShellTaskPersistence,
  createDurableShellTaskPersistence,
  type ShellTaskRecord,
} from '../shell/server-shell-tasks';

type ShellTaskRow = Record<string, unknown>;

export function installShellTaskPersistence(): void {
  const jobs = getBackgroundJobRuntime().jobs;
  configureShellTaskPersistence(
    createDurableShellTaskPersistence({
      putShellTask: (record) => jobs.putShellTask(record as unknown as ShellTaskRow),
      // The store returns the JSON it wrote; the adapter's cast only bridges the
      // structural interface the shell layer owns to the generic job rows.
      listShellTasks: () => jobs.listShellTasks({ limit: 2_000 }) as unknown as ShellTaskRecord[],
      deleteShellTask: (taskId) => jobs.deleteShellTask(taskId),
    }),
  );
}
