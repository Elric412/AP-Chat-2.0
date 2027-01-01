import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ServerShellTaskStore,
  createFileShellTaskPersistence,
  normalizeShellTimeout,
} from '../server/shell/server-shell-tasks';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';

const SLOW_SCRIPT = [
  'import sys, time',
  'print("first", flush=True)',
  'time.sleep(0.8)',
  'sys.stderr.write("late-err\\n")',
  'sys.stderr.flush()',
  'time.sleep(0.2)',
  'print("second", flush=True)',
  '',
].join('\n');

const LONG_SCRIPT = ['import time', 'print("started", flush=True)', 'time.sleep(20)', ''].join('\n');

const conversation = 'conv-shell-events';

let root: string;
let manager: ServerSandboxManager;
let store: ServerShellTaskStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-events-'));
  manager = new ServerSandboxManager(root);
  store = new ServerShellTaskStore(manager);
  manager.writeFile(conversation, 'slow.py', SLOW_SCRIPT);
  manager.writeFile(conversation, 'long.py', LONG_SCRIPT);
});

afterEach(() => {
  store.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('background shell: event-driven waits', () => {
  it('wakes on the first new output, not only on process exit', async () => {
    const task = store.start(conversation, 'python3 slow.py');
    const started = Date.now();
    const first = await store.waitForOutput(task.taskId, conversation, 5000, { afterSeq: 0 });
    const elapsed = Date.now() - started;
    expect(first.status).toBe('running');
    expect(first.stdout).toContain('first');
    // Woke on the first chunk (~immediately), not after the 1 s script ended.
    expect(elapsed).toBeLessThan(700);
  });

  it('wakes on stderr output as well as stdout', async () => {
    const task = store.start(conversation, 'python3 slow.py');
    await store.waitForOutput(task.taskId, conversation, 5000, { afterSeq: 0 });
    const afterFirst = store.get(task.taskId, conversation).outputSeq;
    const next = await store.waitForOutput(task.taskId, conversation, 5000, { afterSeq: afterFirst });
    expect(next.stderr).toContain('late-err');
    expect(next.combined).toContain('[stderr] late-err');
  });

  it('cursor reads never repeat bytes and stderr is readable on its own', async () => {
    const task = store.start(conversation, 'python3 slow.py');
    await store.waitForExit(task.taskId, conversation, 8000);
    const page = store.readOutput(task.taskId, conversation, 0, 8000);
    expect(page.text).toContain('first');
    expect(page.text).toContain('second');
    expect(page.nextOffset).toBeGreaterThan(0);
    const again = store.readOutput(task.taskId, conversation, page.nextOffset, 8000);
    expect(again.text).toBe('');

    const stderr = store.readOutput(task.taskId, conversation, 0, 8000, 'stderr');
    expect(stderr.text).toContain('late-err');
    expect(stderr.stream).toBe('stderr');

    const combined = store.readCombined(task.taskId, conversation, 0, 8000);
    expect(combined.text).toContain('first');
    expect(combined.text).toContain('[stderr] late-err');
  });

  it('reports the real exit code and never hides a nonzero exit', async () => {
    manager.writeFile(conversation, 'fail.py', 'import sys\nsys.exit(3)\n');
    const task = store.start(conversation, 'python3 fail.py');
    const done = await store.waitForExit(task.taskId, conversation, 8000);
    expect(done.status).toBe('exited');
    expect(done.exitCode).toBe(3);
  });

  it('cancels a running task and keeps the ownership check', async () => {
    const task = store.start(conversation, 'python3 long.py');
    await store.waitForOutput(task.taskId, conversation, 5000, { afterSeq: 0 });
    expect(() => store.cancel(task.taskId, 'other-conversation')).toThrow(/ownership|not found/i);
    const cancelled = store.cancel(task.taskId, conversation);
    expect(cancelled.status).toBe('cancelled');
    const done = await store.waitForExit(task.taskId, conversation, 5000);
    expect(['cancelled', 'signaled']).toContain(done.status);
  });

  it('a timed-out task is terminated and says timed_out', async () => {
    const task = store.start(conversation, 'python3 long.py', 1200);
    const done = await store.waitForExit(task.taskId, conversation, 8000);
    expect(done.status).toBe('timed_out');
    expect(done.timeoutResolved).toBe(true);
  });

  it('cleans up a waiter that times out', async () => {
    const task = store.start(conversation, 'python3 long.py');
    await store.waitForOutput(task.taskId, conversation, 5000, { afterSeq: 0 });
    const seq = store.get(task.taskId, conversation).outputSeq;
    const waited = await store.waitForOutput(task.taskId, conversation, 120, { afterSeq: seq });
    expect(waited.status).toBe('running');
    // The store still works after the timeout; no timer or waiter is left behind.
    const again = await store.waitForOutput(task.taskId, conversation, 120, { afterSeq: seq });
    expect(again.status).toBe('running');
  });
});

describe('background shell: timeout contract', () => {
  it('accepts a whole number in range and clamps the maximum', () => {
    expect(normalizeShellTimeout(5000)).toEqual({ ok: true, ms: 5000 });
    expect(normalizeShellTimeout(undefined)).toEqual({ ok: true, ms: 120_000 });
    expect(normalizeShellTimeout(9e9)).toEqual({ ok: true, ms: 900_000 });
  });

  it('rejects fractional, negative, zero and malformed values', () => {
    for (const bad of [0.5, 0, -5, '2abc', '1.5', NaN]) {
      const result = normalizeShellTimeout(bad as unknown);
      expect(result.ok, String(bad)).toBe(false);
    }
  });
});

describe('background shell: durable metadata and restart reconciliation', () => {
  it('marks tasks that were running at restart as interrupted, never completed', () => {
    const dir = path.join(root, '.shell-tasks');
    const persistence = createFileShellTaskPersistence(dir);
    const task = store.start(conversation, 'python3 long.py');
    persistence.save({ ...task, status: 'running' });

    const recovered = new ServerShellTaskStore(manager, createFileShellTaskPersistence(dir));
    const record = recovered.get(task.taskId, conversation);
    expect(record.status).toBe('interrupted');
    expect(record.note ?? '').toMatch(/unknown/i);
    expect(record.outputRetained).toBe(false);
    recovered.dispose();
  });
});
