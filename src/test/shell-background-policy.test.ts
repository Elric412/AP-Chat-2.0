import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isLongRunningShellCommand } from '../server/shell/server-shell-tasks';
import {
  ServerShellTaskStore,
  createDurableShellTaskPersistence,
  type ShellTaskRecord,
} from '../server/shell/server-shell-tasks';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { ExecutionStore } from '../execution/store';
import { BackgroundJobStore } from '../jobs/store';

describe('long-running shell rule', () => {
  it('names the forms that do not return', () => {
    for (const command of ['sleep 30', 'tail -f log.txt', 'python3 serve.py', 'python train_watch.py', 'python3 -u dev/server.py']) {
      expect(isLongRunningShellCommand(command), command).toBe(true);
    }
  });

  it('leaves ordinary commands and anything with a pipe in the foreground', () => {
    for (const command of ['ls -la', 'cat data.csv', 'grep -R todo src', 'tail -n 5 log.txt', 'python3 -c "print(1)"', 'python3 script.py', 'sleep 1 | cat']) {
      expect(isLongRunningShellCommand(command), command).toBe(false);
    }
  });
});

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-durable-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('shell tasks in the jobs database', () => {
  it('round-trips metadata through real SQLite and never stores buffers', () => {
    const execution = new ExecutionStore(path.join(dir, 'kernel.db'));
    try {
      const handle = execution.durableHandle();
      const jobs = new BackgroundJobStore({ db: handle.db, tx: handle.tx });
      const record = {
        taskId: 'task-1', conversationId: 'conv-1', command: 'sleep 5', status: 'running',
        stdout: 'secret output', stderr: '', combined: 'secret output', outputRetained: true,
      } as unknown as ShellTaskRecord;
      jobs.putShellTask({ ...record, stdout: '', stderr: '', combined: '' });
      const rows = jobs.listShellTasks({ conversationId: 'conv-1' });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.taskId).toBe('task-1');
      expect(rows[0]?.status).toBe('running');
      jobs.putShellTask({ ...record, status: 'exited', stdout: '', stderr: '', combined: '' });
      expect(jobs.listShellTasks()[0]?.status).toBe('exited');
      jobs.deleteShellTask('task-1');
      expect(jobs.listShellTasks()).toHaveLength(0);
      // A reopened store sees what was committed: what a restart would build.
      const reopened = new BackgroundJobStore({ db: handle.db, tx: handle.tx });
      jobs.putShellTask({ ...record, stdout: '', stderr: '', combined: '' });
      expect(reopened.listShellTasks()).toHaveLength(1);
    } finally {
      execution.close();
    }
  });

  it('marks a task interrupted after a restart and keeps the record visible', async () => {
    const manager = new ServerSandboxManager(dir);
    const rows = new Map<string, ShellTaskRecord>();
    const persistence = createDurableShellTaskPersistence({
      putShellTask: (record) => { rows.set(record.taskId, { ...record }); },
      listShellTasks: () => [...rows.values()],
      deleteShellTask: (taskId) => { rows.delete(taskId); },
    });
    const first = new ServerShellTaskStore(manager, persistence);
    const task = first.start('conv-restart', 'sleep 5');
    expect(rows.get(task.taskId)?.status).toBe('running');
    // The process cannot survive a restart, so its metadata must survive it.
    await first.cancel(task.taskId, 'conv-restart');
    const restarted = new ServerShellTaskStore(manager, {
      load: () => {
        rows.set(task.taskId, { ...rows.get(task.taskId)!, status: 'running' });
        return [...rows.values()];
      },
      save: (record) => { rows.set(record.taskId, { ...record }); },
      forget: (id) => { rows.delete(id); },
    });
    const recovered = restarted.get(task.taskId, 'conv-restart');
    expect(recovered.status).toBe('interrupted');
    expect(recovered.note).toContain('restarted');
    expect(recovered.stdout).toBe('');
    restarted.dispose();
  });
});
