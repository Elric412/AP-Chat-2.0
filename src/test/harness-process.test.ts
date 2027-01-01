import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { ServerShellTaskStore } from '../server/shell/server-shell-tasks';
import { ProcessSupervisor, probePty } from '../harness/process-supervisor';

describe('ProcessSupervisor', () => {
  let root: string;
  let manager: ServerSandboxManager;
  let supervisor: ProcessSupervisor;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-p0-'));
    manager = new ServerSandboxManager(path.join(root, 'sandboxes'));
    supervisor = new ProcessSupervisor(new ServerShellTaskStore(manager, null));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs a short command and reports its exit honestly', async () => {
    const handle = supervisor.start({ conversationId: 'c1', command: 'echo hello', cwd: root, workspaceRoot: root });
    const done = await supervisor.waitForExit(handle.processId, 'c1', 10_000);
    expect(done.state).toBe('EXITED');
    expect(done.exitCode).toBe(0);
    const out = supervisor.readOutput(handle.processId, 'c1', 0, 8000, 'stdout');
    expect(out.text).toContain('hello');
  });

  it('waits for new output after a cursor without polling', async () => {
    const handle = supervisor.start({ conversationId: 'c1', command: 'echo later', cwd: root, workspaceRoot: root });
    await supervisor.waitForExit(handle.processId, 'c1', 10_000);
    const win = await supervisor.waitForOutput(handle.processId, 'c1', 0, 5_000);
    expect(win.text).toContain('later');
    expect(win.nextOffset).toBeGreaterThan(0);
  });

  it('refuses cross-conversation access', () => {
    const handle = supervisor.start({ conversationId: 'c1', command: 'echo x', cwd: root, workspaceRoot: root });
    expect(() => supervisor.status(handle.processId, 'c2')).toThrow(/ownership/);
  });

  it('reports PTY availability honestly', () => {
    const probe = probePty();
    expect(probe.available === true || probe.available === false).toBe(true);
    if (!probe.available) {
      expect(() => supervisor.startPty({ conversationId: 'c1', command: 'echo x', cwd: root, workspaceRoot: root })).toThrow(/PTY/);
      expect(() => supervisor.writeInput('x', 'c1', 'hi')).toThrow(/terminal/);
    }
  });

  it.runIf(probePty().available)('runs a real interactive terminal when node-pty loads', async () => {
    const handle = supervisor.startPty({ conversationId: 'c1', command: 'cat', cwd: root, workspaceRoot: root });
    expect(handle.state).toBe('RUNNING');
    supervisor.writeInput(handle.processId, 'c1', 'hello-pty\n');
    const win = await supervisor.waitForOutput(handle.processId, 'c1', 0, 8_000);
    expect(win.text).toContain('hello-pty');
    supervisor.resize(handle.processId, 'c1', 100, 30);
    const cancelled = supervisor.cancel(handle.processId, 'c1');
    expect(cancelled.state).toBe('CANCELLED');
  }, 15_000);
});
