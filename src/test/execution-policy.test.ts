import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveProcessPolicy, isInsideRoot, canonicalPath } from '../harness/execution-policy';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { ServerShellTaskStore } from '../server/shell/server-shell-tasks';

describe('execution policy', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-pol-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('rejects inline interpreter code', () => {
    expect(() => resolveProcessPolicy({ executable: 'python3', args: ['-c', 'print(1)'], cwd: root, roots: [root] })).toThrow(/not permitted|script file/);
    expect(() => resolveProcessPolicy({ executable: path.join(root, 'python3'), args: ['-c', 'x'], cwd: root, roots: [root] })).toThrow();
  });

  it('rejects find execution flags', () => {
    expect(() => resolveProcessPolicy({ executable: 'find', args: ['.', '-exec', 'id', ';'], cwd: root, roots: [root] })).toThrow(/not permitted/);
    expect(resolveProcessPolicy({ executable: 'find', args: ['.', '-name', '*.ts'], cwd: root, roots: [root] }).executable).toBe('find');
  });

  it('rejects env and unknown executables', () => {
    expect(() => resolveProcessPolicy({ executable: 'env', args: ['ls'], cwd: root, roots: [root] })).toThrow();
    expect(() => resolveProcessPolicy({ executable: 'curl', args: ['http://x'], cwd: root, roots: [root] })).toThrow(/not permitted|allow/);
  });

  it('rejects absolute paths outside root and traversal', () => {
    expect(() => resolveProcessPolicy({ executable: 'cat', args: ['/etc/passwd'], cwd: root, roots: [root] })).toThrow(/outside/);
    expect(() => resolveProcessPolicy({ executable: 'cat', args: ['../secret'], cwd: root, roots: [root] })).toThrow(/outside/);
    expect(resolveProcessPolicy({ executable: 'cat', args: [path.join(root, 'a.txt')], cwd: root, roots: [root] }).args).toContain(path.join(root, 'a.txt'));
  });

  it('rejects sibling-prefix and symlink escapes', () => {
    const sibling = root + '-evil';
    fs.mkdirSync(sibling, { recursive: true });
    expect(isInsideRoot(sibling, root)).toBe(false);
    expect(isInsideRoot(canonicalPath(root), root)).toBe(true);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-out-'));
    const link = path.join(root, 'link-out');
    try { fs.symlinkSync(outside, link, 'dir'); } catch { return; }
    expect(isInsideRoot(canonicalPath(link), root)).toBe(false);
    expect(() => resolveProcessPolicy({ executable: 'ls', args: [link], cwd: root, roots: [root] })).toThrow(/outside/);
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(sibling, { recursive: true, force: true });
  });

  it('allows grep -e (scoped flag rules, no false positive)', () => {
    expect(resolveProcessPolicy({ executable: 'grep', args: ['-e', 'x', 'a.txt'], cwd: root, roots: [root] }).args).toEqual(['-e', 'x', 'a.txt']);
  });

  it('shell task store enforces the same policy on string and argv paths', () => {
    const manager = new ServerSandboxManager(path.join(root, 'sandboxes'));
    const store = new ServerShellTaskStore(manager, null);
    expect(() => store.start('c1', 'python3 -c "print(1)"', 5000)).toThrow();
    expect(() => store.start('c1', 'env FOO=1 ls', 5000)).toThrow();
    expect(() => store.startArgv('c1', 'find', ['.', '-exec', 'id', ';'], 5000)).toThrow();
    expect(() => store.startArgv('c1', 'cat', ['/etc/passwd'], 5000)).toThrow(/outside/);
    const ok = store.startArgv('c1', 'echo', ['hello world'], 5000);
    expect(ok.status).toBe('running');
    store.cancel(ok.taskId, 'c1');
  });
});
