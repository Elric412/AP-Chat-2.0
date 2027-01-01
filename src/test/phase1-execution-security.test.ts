import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ServerSandboxManager, parseShellCommand } from '../server/sandbox/server-sandbox-manager';
import { ServerShellTaskStore } from '../server/shell/server-shell-tasks';
import { prepareSandboxLaunch, probeSandbox } from '../harness/permissions';
import { resolvePathWithinRoot, resolveProcessPolicy, prlimitBinary } from '../harness/execution-policy';
import {
  ProcessCancelledError,
  ProcessLaunchError,
  ProcessTimeoutError,
  launchContextFor,
  runPreparedProcess,
  spawnTargetFor,
} from '../harness/process-launcher';
import { ProcessSupervisor, probePty } from '../harness/process-supervisor';
import { executeShellStages, parseShellScript } from '../sandbox/shell-command';

const cleanup: Array<() => void> = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    try { fn(); } catch { /* best effort */ }
  }
});

describe('P0 execution policy and filesystem containment', () => {
  it('rejects traversal, symlink and dangling-symlink escapes', () => {
    const root = tempDir('p0-root-');
    const outside = tempDir('p0-out-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');
    expect(resolvePathWithinRoot(root, path.join(root, '..', 'x')).ok).toBe(false);
    expect(resolvePathWithinRoot(root, path.join(outside, 'secret.txt')).ok).toBe(false);

    const link = path.join(root, 'escape');
    fs.symlinkSync(outside, link, 'dir');
    const linked = resolvePathWithinRoot(root, path.join(link, 'secret.txt'));
    expect(linked.ok).toBe(false);

    const dangling = path.join(root, 'dangling');
    fs.symlinkSync(path.join(outside, 'new.txt'), dangling);
    const danglingCheck = resolvePathWithinRoot(root, dangling);
    expect(danglingCheck.ok).toBe(false);

    expect(() => resolveProcessPolicy({
      executable: 'cat', args: [path.join(link, 'secret.txt')], cwd: root, roots: [root],
    })).toThrow(/outside/);
    expect(() => prepareSandboxLaunch({
      profile: 'workspace-write', command: 'ls', args: [], cwd: link, workspaceRoot: root,
    })).toThrow(/outside|path_escape|workspace/i);
  });

  it('guards Python script launches through shell and background routes with the same audit boundary', async () => {
    const root = tempDir('p0-python-route-');
    fs.writeFileSync(path.join(root, 'script.py'), 'print(open("/etc/hostname").read())\n');
    expect(() => resolveProcessPolicy({
      executable: 'python3', args: ['-c', 'print(1)'], cwd: root, roots: [root],
    })).toThrow(/not permitted|script file/i);
    expect(() => resolveProcessPolicy({
      executable: 'python3', args: ['-m', 'http.server'], cwd: root, roots: [root],
    })).toThrow(/not permitted|script file/i);
    const manager = new ServerSandboxManager(path.join(root, 'sandboxes'));
    const store = new ServerShellTaskStore(manager, null);
    cleanup.push(() => store.dispose());
    manager.writeFile('c1', 'script.py', 'print(open("/etc/hostname").read())\n');
    manager.writeFile('c1', 'ok.py', 'print("guarded-ok")\n');
    const blocked = store.startArgv('c1', 'python3', ['script.py'], 5000);
    const blockedDone = await store.waitForExit(blocked.taskId, 'c1', 8000);
    expect(blockedDone.status).toBe('exited');
    expect(blockedDone.exitCode).not.toBe(0);
    expect(`${blockedDone.stdout}${blockedDone.stderr}`).toMatch(/sandbox|PermissionError/i);
    expect(blockedDone.stdout).not.toContain('host');
    const ok = store.startArgv('c1', 'python3', ['ok.py'], 5000);
    const okDone = await store.waitForExit(ok.taskId, 'c1', 8000);
    expect(okDone.exitCode).toBe(0);
    expect(okDone.stdout).toContain('guarded-ok');
  });

  it('keeps sandbox file operations inside the session even through symlinks', async () => {
    const root = tempDir('p0-files-');
    const outside = tempDir('p0-files-out-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');
    const manager = new ServerSandboxManager(root);
    await manager.execute({
      sessionId: 's1', language: 'javascript', code: 'console.log(1)',
    });
    const sessionDir = manager.getOrCreateSession('s1').sandboxDir;
    expect(() => manager.resolveSafePath(sessionDir, '../outside.txt')).toThrow(/outside|escape|traversal/i);
    fs.symlinkSync(outside, path.join(sessionDir, 'escape'), 'dir');
    fs.symlinkSync(path.join(outside, 'new.txt'), path.join(sessionDir, 'dangling'));
    expect(() => manager.readFile('s1', 'escape/secret.txt')).toThrow(/outside|escape|traversal|symlink/i);
    expect(() => manager.writeFile('s1', 'escape/pwn.txt', 'pwn')).toThrow(/outside|escape|traversal|symlink/i);
    expect(() => manager.writeFile('s1', 'dangling', 'pwn')).toThrow(/outside|escape|traversal|symlink/i);
    expect(fs.existsSync(path.join(outside, 'pwn.txt'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
  });
});

describe('P0 Python and shell isolation', () => {
  async function runPython(code: string) {
    const root = tempDir('p0-py-');
    const manager = new ServerSandboxManager(root);
    const result = await manager.execute({ sessionId: 'py', language: 'python', code });
    return { manager, result };
  }

  it('blocks host file reads through plain path and __import__ bypasses', async () => {
    const host = await runPython("print(open('/etc/hostname').read())");
    expect(host.result.status).toBe('error');
    expect(`${host.result.stderr}${host.result.error ?? ''}`).toMatch(/sandbox|PermissionError/i);

    const proc = await runPython("print(open('/proc/self/environ').read())");
    expect(proc.result.status).toBe('error');

    const listing = await runPython("print(__import__('os').listdir('/etc'))");
    expect(listing.result.status).toBe('error');
    expect(listing.result.stdout).not.toMatch(/passwd|hostname/);
  }, 30_000);

  it('blocks host writes and symlink escapes and still permits workspace reads', async () => {
    const outsidePath = path.join(os.tmpdir(), `p0-py-escape-${process.pid}-${Date.now()}.txt`);
    cleanup.push(() => { try { fs.unlinkSync(outsidePath); } catch { /* none */ } });
    const write = await runPython(`open(${JSON.stringify(outsidePath)}, 'w').write('pwn')`);
    expect(write.result.status).toBe('error');
    expect(fs.existsSync(outsidePath)).toBe(false);

    const root = tempDir('p0-py-workspace-');
    const outside = tempDir('p0-py-workspace-out-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');
    const manager = new ServerSandboxManager(root);
    manager.writeFile('py', 'data.txt', 'workspace-data');
    fs.symlinkSync(outside, path.join(manager.getOrCreateSession('py').sandboxDir, 'escape'), 'dir');
    const read = await manager.execute({
      sessionId: 'py', language: 'python',
      code: "print(open('data.txt').read()); open('escape/secret.txt').read()",
    });
    expect(read.stdout).toContain('workspace-data');
    expect(read.status).toBe('error');
    expect(`${read.stderr}${read.error ?? ''}`).not.toContain('TOP-SECRET');
  }, 30_000);

  it('blocks subprocess creation and network access even through dynamic imports', async () => {
    const child = await runPython("__import__('subprocess').Popen(['id'])");
    expect(child.result.status).toBe('error');
    expect(`${child.result.stdout}${child.result.stderr}`).not.toMatch(/uid=\d+/);

    const net = await runPython("s=__import__('socket'); s.socket(); print('connected')");
    expect(net.result.status).toBe('error');
    expect(net.result.stdout).not.toContain('connected');
  }, 30_000);

  it('rejects shell operators, traversal, dangerous flags and absolute paths', async () => {
    const root = tempDir('p0-shell-');
    const manager = new ServerSandboxManager(root);
    const attempts = [
      'echo hi && id',
      'echo hi | cat',
      'echo hi\nid',
      'cat /etc/hostname',
      'cat ../secret',
      'find . -exec id ;',
      'env PATH=/bin id',
      'curl http://127.0.0.1',
    ];
    for (const command of attempts) {
      const result = await manager.runShell('sh', command);
      expect(result.status).toBe('error');
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/root:|uid=|127\.0\.0\.1/);
    }
    expect(parseShellCommand('ls | wc -l')).toBeNull();
  });

  it('applies the same policy to every pipeline stage', async () => {
    const root = tempDir('p0-pipe-');
    const manager = new ServerSandboxManager(root);
    const plan = parseShellScript('echo hello | cat /etc/hostname', { allowPipes: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const sequence = await executeShellStages(plan.stages, {
      run: async (stage, stdin) => {
        const result = await manager.runShell('pipe', stage, undefined, undefined, stdin);
        return { status: result.status, stdout: result.stdout, stderr: result.stderr, changedFiles: result.changedFiles };
      },
      read: (file) => manager.readFile('pipe', file),
      write: (file, content) => { manager.writeFile('pipe', file, content); },
    });
    expect(sequence.status).toBe('error');
    expect(sequence.stdout).not.toContain('root:');
    expect(sequence.steps.some((step) => step.status === 'error')).toBe(true);
  });
});

describe('P0 lifecycle, cancellation, resource limits and fail-closed isolation', () => {
  it('truncates bounded output and enforces timeout and cancellation with typed errors', async () => {
    const root = tempDir('p0-run-');
    const big = prepareSandboxLaunch({
      profile: 'workspace-write', command: 'cat', args: [], cwd: root, workspaceRoot: root,
    });
    const capped = await runPreparedProcess(big, {
      stdin: 'x'.repeat(60_000),
      maxOutputBytes: 512,
      timeoutMs: 5000,
    });
    expect(capped.exitCode).toBe(0);
    expect(capped.truncated).toBe(true);
    expect(capped.stdout.length).toBeLessThanOrEqual(512);
    expect(capped.stdout.startsWith('x')).toBe(true);

    const sleeper = prepareSandboxLaunch({
      profile: 'workspace-write', command: 'sleep', args: ['10'], cwd: root, workspaceRoot: root,
    });
    const started = Date.now();
    await expect(runPreparedProcess(sleeper, { timeoutMs: 100 })).rejects.toBeInstanceOf(ProcessTimeoutError);
    expect(Date.now() - started).toBeLessThan(5000);

    const controller = new AbortController();
    const running = runPreparedProcess(sleeper, { timeoutMs: 5000, signal: controller.signal });
    setTimeout(() => controller.abort(), 80);
    await expect(running).rejects.toBeInstanceOf(ProcessCancelledError);
    await expect(runPreparedProcess(sleeper, { signal: controller.signal })).rejects.toBeInstanceOf(ProcessCancelledError);

    const rejected = prepareSandboxLaunch({
      profile: 'workspace-write', command: 'ls', args: [], cwd: root, workspaceRoot: root,
    });
    expect(() => launchContextFor({ ...rejected, cwd: os.tmpdir() })).toThrow(ProcessLaunchError);
  });

  it('wraps prepared launches with real rlimits when prlimit exists', () => {
    const root = tempDir('p0-limit-');
    const launch = prepareSandboxLaunch({
      profile: 'workspace-write', command: 'echo', args: ['x'], cwd: root, workspaceRoot: root,
    });
    const target = spawnTargetFor(launch, { memoryBytes: 1024, cpuSeconds: 2, maxProcesses: 4 });
    const prlimit = prlimitBinary();
    if (prlimit) {
      expect(target.executable).toBe(prlimit);
      expect(target.args).toEqual(expect.arrayContaining(['--as=1024', '--cpu=2', '--nproc=4']));
    } else {
      expect(target.executable).toBe(launch.executable);
    }
  });

  it('reports trusted-local honestly and fails closed whenever OS isolation is mandatory', () => {
    const root = tempDir('p0-iso-');
    const capability = probeSandbox();
    process.env.PHASE1_SANDBOX_SECRET = 'must-not-leak';
    try {
      if (!capability.enforced) {
        const local = prepareSandboxLaunch({
          profile: 'workspace-write', command: 'echo', args: ['x'], cwd: root, workspaceRoot: root,
        });
        expect(local.isolation).toBe('trusted-local');
        expect(local.filesystemIsolation).toBe(false);
        expect(local.networkIsolation).toBe(false);
        expect(local.degradedReason).toMatch(/trusted-local/i);
        expect(local.env.PHASE1_SANDBOX_SECRET).toBeUndefined();
        expect(() => prepareSandboxLaunch({
          profile: 'workspace-write', command: 'ls', args: [], cwd: root, workspaceRoot: root,
          requireOsIsolation: true,
        })).toThrow(/sandbox|enforced/i);
        expect(() => prepareSandboxLaunch({
          profile: 'elevated', command: 'ls', args: [], cwd: root, workspaceRoot: root,
        })).toThrow(/sandbox|enforced/i);
        const supervisor = new ProcessSupervisor(new ServerShellTaskStore(new ServerSandboxManager(path.join(root, 'sb')), null));
        const handle = supervisor.start({
          conversationId: 'iso', command: 'echo', args: ['ok'], cwd: root, workspaceRoot: root,
        });
        expect(handle.sandboxAdapter).toBe(capability.adapter);
        expect(handle.sandboxEnforced).toBe(false);
      } else {
        const isolated = prepareSandboxLaunch({
          profile: 'workspace-write', command: 'echo', args: ['x'], cwd: root, workspaceRoot: root,
        });
        expect(isolated.isolation).toBe('os');
        expect(isolated.filesystemIsolation).toBe(true);
        expect(isolated.networkIsolation).toBe(true);
        expect(isolated.degradedReason).toBeNull();
      }
    } finally {
      delete process.env.PHASE1_SANDBOX_SECRET;
    }
  });

  it('cleans up background tasks on cancel and timeout, and rejects PTY with honest capability reporting', async () => {
    const root = tempDir('p0-bg-');
    const manager = new ServerSandboxManager(path.join(root, 'sb'));
    const store = new ServerShellTaskStore(manager, null);
    cleanup.push(() => store.dispose());
    expect(() => store.startArgv('bg', 'cat', ['/etc/passwd'], 5000)).toThrow(/outside/);

    const task = store.startArgv('bg', 'sleep', ['10'], 5000);
    expect(task.status).toBe('running');
    const pid = task.pid;
    const cancelled = store.cancel(task.taskId, 'bg');
    expect(cancelled.status).toBe('cancelled');
    if (pid) {
      await waitUntil(() => {
        try { process.kill(pid, 0); return false; } catch { return true; }
      }, 3000);
    }

    const timed = store.startArgv('bg', 'sleep', ['10'], 1000);
    await waitUntil(() => store.get(timed.taskId, 'bg').status !== 'running', 4000);
    expect(store.get(timed.taskId, 'bg').status).toBe('timed_out');

    const pty = probePty();
    if (!pty.available) {
      expect(() => store.startPty('bg', 'echo hi', 5000)).toThrow(/unavailable|PTY/i);
      expect(() => store.startPtyArgv('bg', 'echo', ['hi'], 5000)).toThrow(/unavailable|PTY/i);
    } else {
      const ptyTask = store.startPtyArgv('bg', 'sleep', ['10'], 5000);
      const cancelledPty = store.cancel(ptyTask.taskId, 'bg');
      expect(cancelledPty.status).toBe('cancelled');
    }
  }, 20_000);
});

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
