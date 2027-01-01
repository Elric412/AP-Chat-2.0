import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearIsolationProbeCache,
  describeCommandRejection,
  EXECUTABLE_ALLOWLIST,
  executableIsEnforced,
  getCommandCategory,
  resolveProcessPolicy,
} from '../harness/execution-policy';
import { getSandboxCapabilityMatrix } from '../harness/permissions';
import {
  clearRuntimeDiscoveryCache,
  discoverRuntimeCapabilities,
  formatRuntimeSummary,
} from '../harness/runtime-discovery';
import { runProjectCommand } from '../harness/project-commands';
import { executeShellStages, parseShellScript } from '../sandbox/shell-command';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  clearRuntimeDiscoveryCache();
  clearIsolationProbeCache();
});

describe('runtime discovery and categorized command policy', () => {
  it('discovers workspace binaries, lockfile package manager, and scripts', () => {
    const caps = discoverRuntimeCapabilities(process.cwd(), { forceRefresh: true });
    expect(caps.node.available).toBe(true);
    expect(caps.node.source).toBe('current-runtime');
    expect(caps.tooling.tsc.available).toBe(true);
    expect(caps.tooling.tsc.source).toBe('workspace-bin');
    expect(caps.tooling.vitest.available).toBe(true);
    expect(caps.packageManager.preferred).toBe('npm');
    expect(caps.projectScripts.typecheck).toBeTruthy();
    expect(formatRuntimeSummary(caps)).toContain('node ');
  });

  it('categorizes allowed developer tools and blocks shells/privileged commands with alternatives', () => {
    expect(getCommandCategory('node')).toBe('runtime');
    expect(getCommandCategory('npm')).toBe('package_manager');
    expect(getCommandCategory('vitest')).toBe('test_build');
    expect(getCommandCategory('git')).toBe('vcs');
    expect(EXECUTABLE_ALLOWLIST.has('bash')).toBe(false);
    expect(EXECUTABLE_ALLOWLIST.has('sudo')).toBe(false);
    expect(EXECUTABLE_ALLOWLIST.has('env')).toBe(false);

    const shellReject = describeCommandRejection('bash');
    expect(shellReject.policy).toBe('shell_blocked');
    expect(shellReject.alternative).toContain('run_code');

    const privReject = describeCommandRejection('sudo');
    expect(privReject.policy).toBe('privileged_blocked');

    const root = tempDir('policy-');
    expect(() => resolveProcessPolicy({ executable: 'node', args: ['-e', 'console.log(1)'], cwd: root, roots: [root] })).toThrow(/not permitted/);
    expect(() => resolveProcessPolicy({ executable: 'git', args: ['-c', 'core.pager=sh', 'status'], cwd: root, roots: [root] })).toThrow(/not permitted/);
    expect(() => resolveProcessPolicy({ executable: 'npm', args: ['--script-shell=/bin/sh', 'test'], cwd: root, roots: [root] })).toThrow(/not permitted/);
    expect(() => resolveProcessPolicy({ executable: 'cat', args: ['/etc/hostname'], cwd: root, roots: [root] })).toThrow(/outside the sandbox/i);

    const echoPolicy = resolveProcessPolicy({ executable: 'echo', args: ['../literal'], cwd: root, roots: [root] });
    expect(echoPolicy.commandCategory).toBe('workspace');

    const grepPolicy = resolveProcessPolicy({ executable: 'grep', args: ['foo/../bar', 'notes.txt'], cwd: root, roots: [root] });
    expect(grepPolicy.commandCategory).toBe('workspace');
  });

  it('resolves project-local binaries inside workspace node_modules/.bin', () => {
    const root = tempDir('localbin-');
    const binDir = path.join(root, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeVitest = path.join(binDir, 'vitest');
    fs.writeFileSync(fakeVitest, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const policy = resolveProcessPolicy({
      executable: 'vitest',
      args: ['run'],
      cwd: root,
      roots: [root],
    });
    expect(policy.resolvedExecutable).toBe(fs.realpathSync(fakeVitest));
    expect(policy.env.PATH.startsWith(fs.realpathSync(binDir))).toBe(true);
  });

  it('caches executableIsEnforced probe across repeated calls', () => {
    const first = executableIsEnforced();
    const t0 = performance.now();
    for (let i = 0; i < 50; i += 1) {
      const next = executableIsEnforced();
      expect(next).toEqual(first);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(100);
  });

  it('reports an honest cross-platform capability matrix', () => {
    const matrix = getSandboxCapabilityMatrix();
    const darwin = matrix.find((entry) => entry.platform === 'darwin');
    const win32 = matrix.find((entry) => entry.platform === 'win32');
    expect(darwin?.status).toBe('unavailable');
    expect(win32?.status).toBe('partial');
    expect(win32?.filesystemIsolation).toBe(false);
  });
});

describe('structured project commands', () => {
  it('reports runtime_missing cleanly when requested script is absent', async () => {
    const root = tempDir('proj-missing-');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'empty', scripts: {} }));
    const res = await runProjectCommand({ kind: 'test', workspaceRoot: root });
    expect(res.ok).toBe(false);
    expect(res.errorKind).toBe('runtime_missing');
  });

  it('executes allow-listed project command with structured isolation metadata', async () => {
    const root = tempDir('proj-ok-');
    const res = await runProjectCommand({ kind: 'git_status', workspaceRoot: root, timeoutMs: 10_000 });
    expect(res.command).toBe('git');
    expect(res.isolation).not.toBeNull();
    expect(res.sandboxEnforced).toEqual(expect.any(Boolean));
  });
});

describe('pipeline failure propagation', () => {
  it('fails the pipeline when an earlier piped stage fails even if downstream would succeed', async () => {
    const plan = parseShellScript('grep needle missing.txt | cat', { allowPipes: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const result = await executeShellStages(plan.stages, {
      async run(command) {
        if (command.startsWith('grep')) {
          return { status: 'error', stdout: '', stderr: 'No such file' };
        }
        return { status: 'success', stdout: '', stderr: '' };
      },
      read: () => null,
      write: () => {},
    });
    expect(result.status).toBe('error');
    expect(result.error).toContain('No such file');
    expect(result.steps.map((s) => s.status)).toEqual(['error', 'skipped']);
  });
});

describe('ServerSandboxManager v2', () => {
  it('syncs nested subdirectories recursively and ignores escaping symlinks', async () => {
    const base = tempDir('sbx-sync-');
    const outside = tempDir('sbx-outside-');
    const secretFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret');

    const sandbox = new ServerSandboxManager(base);
    const session = sandbox.getOrCreateSession('nested-conv');
    fs.symlinkSync(secretFile, path.join(session.sandboxDir, 'escape.txt'));

    const res = await sandbox.execute({
      sessionId: 'nested-conv',
      language: 'python',
      code: 'import os\nos.makedirs("src/utils", exist_ok=True)\nopen("src/utils/math.txt", "w").write("42")\nprint("ok")',
    });
    expect(res.status).toBe('success');
    expect(res.changedFiles).toContain('src/utils/math.txt');
    expect(res.changedFiles).not.toContain('escape.txt');
    expect(sandbox.readFile('nested-conv', 'src/utils/math.txt')).toBe('42');
    expect(() => sandbox.readFile('nested-conv', 'escape.txt')).toThrow(/escapes sandbox boundary/i);
    expect(res.isolation).toBeTruthy();
    expect(res.sandboxEnforced).toEqual(expect.any(Boolean));
  }, 20_000);

  it('passes read-only argv safely to JavaScript skill scripts without triggering host-escape guard', async () => {
    const base = tempDir('sbx-js-argv-');
    const sandbox = new ServerSandboxManager(base);
    const res = await sandbox.execute({
      sessionId: 'argv-conv',
      language: 'javascript',
      code: 'console.log(JSON.stringify(process.argv))',
      argv: ['scripts/run.js', '--flag', 'value'],
    });
    expect(res.status).toBe('success');
    expect(JSON.parse(res.stdout)).toEqual(['scripts/run.js', '--flag', 'value']);
    expect(res.isolation).toBe('vm-isolated');
    expect(res.sandboxEnforced).toBe(false);
  });

  it('blocks real Python host escapes at audit-hook level without false-positiving comments', async () => {
    const base = tempDir('sbx-py-v2-');
    const sandbox = new ServerSandboxManager(base);

    const safeComment = await sandbox.execute({
      sessionId: 'py-v2',
      language: 'python',
      code: '# import os is forbidden at runtime\nprint("ok")',
    });
    expect(safeComment.status).toBe('success');
    expect(safeComment.stdout).toBe('ok');

    const blocked = await sandbox.execute({
      sessionId: 'py-v2',
      language: 'python',
      code: "print(open('/etc/hostname').read())",
    });
    expect(blocked.status).toBe('error');
    expect(blocked.errorKind).toBe('security_blocked');
  }, 20_000);
});
