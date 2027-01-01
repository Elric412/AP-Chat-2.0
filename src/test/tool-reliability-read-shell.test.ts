// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { readFilePayload, contentRevision } from '../tools/file-ops';
import { viewFileWindow, VIEW_FILE_MAX_CHARS } from '../tools/file-window';
import { ServerShellTaskStore, shellOutputWindow } from '../server/shell/server-shell-tasks';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('P3 read ceilings', () => {
  it('per-line ceiling clips a huge single line and flags it, never blank', () => {
    const content = `${'x'.repeat(10_000)}\nsecond`;
    const r = readFilePayload(content, 'big.txt');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.lineTruncated).toBe(true);
    expect(r.payload.content.length).toBeLessThan(3000);
    expect(r.payload.content).not.toBe('');
  });

  it('reports exact omitted lines and bytes with continuation', () => {
    const content = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    const r = readFilePayload(content, 'a.txt', 1, 10);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.omittedLines).toBe(90);
    expect(r.payload.nextOffset).toBe(11);
    expect(r.payload.omittedBytes).toBeGreaterThan(0);
    expect(r.payload.revision).toBe(contentRevision(content));
    expect(contentRevision('changed')).not.toBe(r.payload.revision);
  });

  it('view_file concentrates under the char ceiling', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1} ${'y'.repeat(300)}`).join('\n');
    const v = viewFileWindow(lines, 'a.txt', 1, 1000);
    expect(v.isError).toBe(false);
    expect(v.output.length).toBeLessThan(VIEW_FILE_MAX_CHARS + 2500);
    expect(v.output.length).toBeLessThan(120_000);
    expect(v.output).toContain('not shown');
  });
});

describe('P4 server shell background tasks', () => {
  it('runs background, waits by event, offset reads, cancel ownership', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tasks-'));
    try {
      const mgr = new ServerSandboxManager(root);
      mgr.writeFile('conv-bg', 'a.txt', 'hello\nworld\n');
      const store = new ServerShellTaskStore(mgr);
      const started = store.start('conv-bg', 'cat a.txt');
      expect(started.pid).toBeGreaterThan(0);
      expect(started.status).toBe('running');
      const done = await store.waitForExit(started.taskId, 'conv-bg', 5000);
      expect(done.status).toBe('exited');
      expect(done.exitCode).toBe(0);
      const page = store.readOutput(started.taskId, 'conv-bg', 0);
      expect(page.text).toContain('hello');
      expect(page.nextOffset).toBeGreaterThan(0);
      const again = store.readOutput(started.taskId, 'conv-bg', page.nextOffset);
      expect(again.text).toBe('');
      // Cross-conversation access is refused.
      expect(() => store.readOutput(started.taskId, 'other-conv', 0)).toThrow(/ownership|not found/i);
      void shellOutputWindow('abcdef', 2, 3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('grep no-match is a note, not a system failure (exitCode 1 surfaced honestly)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-grep-'));
    try {
      const mgr = new ServerSandboxManager(root);
      mgr.writeFile('conv-grep', 'a.txt', 'hello\n');
      const store = new ServerShellTaskStore(mgr);
      const started = store.start('conv-grep', 'grep zzz a.txt');
      const done = await store.waitForExit(started.taskId, 'conv-grep', 5000);
      expect(done.exitCode).toBe(1);
      expect(done.note ?? '').toMatch(/no matches/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
