import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalWorkspaceRuntime } from './local-runtime';
import { WorkspaceScriptToolStore } from './script-tools';
import {
  DEFAULT_WORKSPACE_LIMITS,
  DEFAULT_WORKSPACE_POLICY,
  WorkspaceError,
  type WorkspaceLimits,
  type WorkspacePolicy,
} from '../../workspace/types';

const tempDirs: string[] = [];
const runtimes: LocalWorkspaceRuntime[] = [];

function tempWorkspace(): { base: string; controlDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-ws-'));
  tempDirs.push(base);
  const controlDir = path.join(base, 'ws');
  fs.mkdirSync(controlDir, { recursive: true });
  return { base, controlDir };
}

function makeRuntime(controlDir: string, overrides: Partial<WorkspacePolicy> = {}, limits: Partial<WorkspaceLimits> = {}): LocalWorkspaceRuntime {
  const runtime = new LocalWorkspaceRuntime({
    workspaceId: 'ws_testruntime01',
    workspaceDir: controlDir,
    policy: { ...DEFAULT_WORKSPACE_POLICY, executionProfile: 'trusted-local', ...overrides },
    limits: { ...DEFAULT_WORKSPACE_LIMITS, ...limits },
  });
  runtimes.push(runtime);
  return runtime;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(() => {
  for (const runtime of runtimes.splice(0)) {
    try { runtime.cleanup(); } catch { /* already gone */ }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace runtime isolation contract', () => {
  it('refuses isolated execution without an OS sandbox and reports honest protection', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir, { executionProfile: 'isolated' });
    const report = runtime.isolation();
    if (!report.enforced) {
      expect(report.canExecute).toBe(false);
      expect(report.refusalReason).toBeTruthy();
      expect(report.filesystemIsolation).toBe(false);
      const result = await runtime.execute({ command: 'echo hello' });
      expect(result.status).toBe('error');
      expect(result.errorKind).toBe('sandbox_unavailable');
      expect(result.isolation).toBe('refused');
      await expect(runtime.startProcess({ command: 'sleep 1' })).rejects.toMatchObject({ kind: 'sandbox_unavailable' });
    } else {
      expect(['bubblewrap', 'linux-namespaces']).toContain(report.adapter);
      expect(report.canExecute).toBe(true);
      expect(report.filesystemIsolation).toBe(true);
      const result = await runtime.execute({ command: 'echo hello | tr a-z A-Z' });
      expect(result.status).toBe('success');
      expect(result.stdout.trim()).toBe('HELLO');
      expect(result.isolation).toBe('os');
    }
  });

  it('does not silently run trusted-local when isolated is requested', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir, { executionProfile: 'trusted-local' });
    const result = await runtime.execute({ command: 'echo ok' });
    expect(result.status).toBe('success');
    expect(result.isolation).toBe('trusted-local');
    expect(result.sandboxEnforced).toBe(false);
    expect(result.degradedReason).toMatch(/not enforced/i);
  });
});

describe('workspace filesystem confinement', () => {
  it('reads, writes, pages, searches, renames and removes inside the root', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir);
    const write = await runtime.writeText('src/app.txt', 'line one\nline two\nline three\n');
    expect(write.created).toBe(true);
    const read = await runtime.readText('src/app.txt', { offset: 2, limit: 1 });
    expect(read.binary).toBe(false);
    if (!read.binary) {
      expect(read.content).toBe('line two');
      expect(read.startLine).toBe(2);
      expect(read.nextOffset).toBe(3);
    }
    const search = await runtime.search('THREE', { caseSensitive: false });
    expect(search.matches).toHaveLength(1);
    expect(search.matches[0]?.path).toBe('src/app.txt');
    await runtime.rename('src/app.txt', 'src/main.txt');
    await expect(runtime.readText('src/app.txt')).rejects.toMatchObject({ kind: 'not_found' });
    const entries = await runtime.list('src');
    expect(entries.map((entry) => entry.name)).toEqual(['main.txt']);
    await runtime.remove('src/main.txt');
    expect(await runtime.stat('src/main.txt')).toBeNull();
  });

  it('rejects traversal, attachment paths and symlink escapes', async () => {
    const { base, controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir);
    const secret = path.join(base, 'secret.txt');
    fs.writeFileSync(secret, 'host secret');
    await expect(runtime.readText('../secret.txt')).rejects.toMatchObject({ kind: 'invalid_path' });
    await expect(runtime.readText('/etc/passwd')).rejects.toMatchObject({ kind: 'invalid_path' });
    await expect(runtime.writeText('a/../../escape.txt', 'x')).rejects.toMatchObject({ kind: 'invalid_path' });
    fs.symlinkSync(secret, path.join(runtime.rootDir, 'leak.txt'));
    await expect(runtime.readText('leak.txt')).rejects.toMatchObject({ kind: 'invalid_path', message: expect.stringMatching(/outside the workspace/i) });
  });

  it('snapshots, restores and forks workspace trees without leaking excluded directories', async () => {
    const { base, controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir);
    await runtime.writeText('app.py', 'print("v1")\n');
    fs.mkdirSync(path.join(runtime.rootDir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(runtime.rootDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;');
    const snap = await runtime.snapshot('before change');
    expect(snap.files).toBe(1);
    expect(snap.excluded).toContain('node_modules');
    await runtime.writeText('app.py', 'print("v2")\n');
    await runtime.restore(snap.snapshotId);
    const restored = await runtime.readText('app.py');
    expect(restored.binary ? '' : restored.content).toBe('print("v1")\n');

    await runtime.writeText('notes.txt', 'shared base\n');
    const childDir = path.join(base, 'fork');
    fs.mkdirSync(childDir, { recursive: true });
    const fork = await runtime.fork('ws_forkruntime01', childDir);
    runtimes.push(fork as LocalWorkspaceRuntime);
    const forked = await fork.readText('notes.txt');
    expect(forked.binary ? '' : forked.content).toBe('shared base\n');
    await fork.writeText('notes.txt', 'fork only\n');
    const source = await runtime.readText('notes.txt');
    expect(source.binary ? '' : source.content).toBe('shared base\n');
    await expect(fork.readText('node_modules/dep/index.js')).rejects.toMatchObject({ kind: 'not_found' });
  });
});

describe('Python experiment (acceptance test 2)', () => {
  it('imports a helper module, reads config and input data, and produces an artifact', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir);
    await runtime.writeText('experiment/helper.py', [
      'def summarize(values):',
      '    return {"count": len(values), "total": sum(values), "mean": round(sum(values) / len(values), 3)}',
      '',
    ].join('\n'));
    await runtime.writeText('experiment/config.json', JSON.stringify({ scale: 2 }));
    await runtime.writeText('experiment/data.txt', '1\n2\n3\n4\n');
    await runtime.writeText('experiment/run.py', [
      'import json',
      'from pathlib import Path',
      'from helper import summarize',
      'cfg = json.loads(Path("config.json").read_text())',
      'values = [int(line) * cfg["scale"] for line in Path("data.txt").read_text().splitlines() if line.strip()]',
      'result = summarize(values)',
      'Path("result.json").write_text(json.dumps(result))',
      'print(json.dumps(result))',
      '',
    ].join('\n'));
    const result = await runtime.execute({ executable: 'python3', args: ['run.py'], cwd: 'experiment' });
    expect(result.status, `${result.stderr} ${result.error ?? ''}`).toBe('success');
    expect(JSON.parse(result.stdout)).toEqual({ count: 4, total: 20, mean: 5 });
    expect(result.changedFiles).toContain('experiment/result.json');
    const artifact = await runtime.readText('experiment/result.json');
    expect(artifact.binary ? '' : JSON.parse(artifact.content)).toEqual({ count: 4, total: 20, mean: 5 });
  });
});

describe('staged shell and trusted-local policy', () => {
  it('runs staged pipelines and redirects while blocking nested shells in trusted-local mode', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir);
    const redirect = await runtime.execute({ command: 'echo "alpha beta" > notes.txt' });
    expect(redirect.status, redirect.stderr).toBe('success');
    const piped = await runtime.execute({ command: 'cat notes.txt | tr a-z A-Z' });
    expect(piped.status, piped.stderr).toBe('success');
    expect(piped.stdout.trim()).toBe('ALPHA BETA');
    const blocked = await runtime.execute({ command: 'bash -c "echo escaped"' });
    expect(blocked.status).toBe('error');
    expect(['policy_blocked', 'permission_denied']).toContain(blocked.errorKind);
    const traversal = await runtime.execute({ executable: 'cat', args: ['../secret'] });
    expect(traversal.status).toBe('error');
  });
});

describe('processes, logs, limits and cancellation', () => {
  it('streams background logs incrementally, enforces process limits and stops processes', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir, {}, { maxProcesses: 1 });
    await runtime.writeText('worker.mjs', "console.log('tick-1'); setTimeout(() => { console.log('tick-2'); }, 150); setTimeout(() => {}, 5000);\n");
    const started = await runtime.startProcess({ executable: 'node', args: ['worker.mjs'], timeoutMs: 10_000 });
    expect(started.status).toBe('running');
    await waitFor(() => {
      const log = runtime.readProcessLog(started.processId, { offset: 0, limit: 4000 });
      return log.text.includes('tick-1') && log.text.includes('tick-2');
    });
    await expect(runtime.startProcess({ command: 'sleep 2' })).rejects.toMatchObject({ kind: 'quota_exceeded' });
    const stopped = runtime.stopProcess(started.processId);
    expect(['cancelled', 'exited', 'signaled']).toContain(stopped.status);

    // A fresh runtime over the same directory must not pretend the old process
    // is still attached: it reconciles it as interrupted and keeps its log.
    const worker = await runtime.startProcess({ command: 'sleep 30', timeoutMs: 60_000 });
    const restarted = makeRuntime(controlDir, {}, { maxProcesses: 4 });
    const records = restarted.listProcesses();
    const stale = records.find((proc) => proc.processId === worker.processId);
    expect(stale?.status).toBe('interrupted');
    expect(stale?.note ?? '').toMatch(/restarted/i);
  });

  it('enforces timeouts and aborts running commands', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir);
    const timed = await runtime.execute({ command: 'sleep 5', timeoutMs: 1000 });
    expect(['timeout', 'error']).toContain(timed.status);
    expect(timed.errorKind).toBe('timeout');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    const cancelled = await runtime.execute({ command: 'sleep 5', timeoutMs: 10_000, signal: controller.signal });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.errorKind).toBe('cancelled');
  });
});

describe('workspace persistence and restart (acceptance test 8)', () => {
  it('keeps files and persisted process logs across a runtime restart and marks the old process interrupted', async () => {
    const { controlDir } = tempWorkspace();
    const first = makeRuntime(controlDir);
    await first.writeText('notes/plan.md', '# Plan\n\nKeep me.\n');
    await first.writeText('stay.mjs', "console.log('worker booted'); setInterval(() => {}, 1000);\n");
    const started = await first.startProcess({ executable: 'node', args: ['stay.mjs'], timeoutMs: 30_000 });
    await waitFor(() => first.readProcessLog(started.processId, { offset: 0, limit: 4000 }).text.includes('worker booted'), 4000);

    // A second runtime over the same directory behaves like a server restart:
    // it loads persisted state and reconciles the orphaned running process.
    const restarted = makeRuntime(controlDir);
    const read = await restarted.readText('notes/plan.md');
    expect(read.binary ? '' : read.content).toBe('# Plan\n\nKeep me.\n');
    const recovered = restarted.listProcesses().find((item) => item.processId === started.processId);
    expect(recovered).toBeDefined();
    expect(recovered!.status).toBe('interrupted');
    expect(recovered!.note ?? '').toMatch(/restart|interrupted/i);
    expect(restarted.readProcessLog(started.processId, { offset: 0, limit: 4000 }).text).toContain('worker booted');

    // The original runtime can still stop its live child so no orphan remains.
    first.stopProcess(started.processId);
  });
});

describe('full-stack workspace build (acceptance test 1)', () => {
  it('detects a Node project, installs a workspace-scoped dependency, builds, tests, runs a dev server and exposes a preview', async () => {
    const { controlDir } = tempWorkspace();
    const runtime = makeRuntime(controlDir, {
      executionProfile: 'trusted-local',
      allowDependencyInstall: true,
      previewExposed: false,
    });
    await runtime.writeText('package.json', JSON.stringify({
      name: 'demo-app',
      version: '1.0.0',
      type: 'module',
      scripts: { build: 'node build.mjs', test: 'node test.mjs', dev: 'node server.mjs' },
      dependencies: { 'tiny-lib': 'file:./vendor/tiny-lib' },
    }, null, 2));
    await runtime.writeText('vendor/tiny-lib/package.json', JSON.stringify({ name: 'tiny-lib', version: '1.0.0', type: 'module', main: 'index.js' }));
    await runtime.writeText('vendor/tiny-lib/index.js', 'export function greet(name) { return `Hello, ${name}!`; }\n');
    await runtime.writeText('build.mjs', [
      "import fs from 'node:fs';",
      "import { greet } from 'tiny-lib';",
      "fs.mkdirSync('dist', { recursive: true });",
      "fs.writeFileSync('dist/index.html', `<h1>${greet('workspace')}</h1>`);",
      "console.log('built');",
      '',
    ].join('\n'));
    await runtime.writeText('test.mjs', [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "assert.match(fs.readFileSync('dist/index.html', 'utf8'), /Hello, workspace!/);",
      "console.log('1 test passed');",
      '',
    ].join('\n'));
    await runtime.writeText('server.mjs', [
      "import http from 'node:http';",
      "const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<a href=\"/next\">ready</a>'); });",
      "server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));",
      '',
    ].join('\n'));

    const profile = await runtime.detectProject();
    expect(profile.ecosystems).toContain('node');
    expect(profile.manifests).toContain('package.json');
    expect(profile.suggested.install).toBe('npm install');
    expect(profile.suggested.build).toBe('npm run build');
    expect(profile.suggested.test).toBe('npm test');
    expect(profile.suggested.dev).toBe('npm run dev');

    const install = await runtime.installDependencies();
    expect(install.status, `${install.stderr} ${install.error ?? ''}`).toBe('success');
    expect(fs.existsSync(path.join(runtime.rootDir, 'node_modules', 'tiny-lib', 'index.js'))).toBe(true);
    const installed = await runtime.readText('node_modules/tiny-lib/index.js');
    expect(installed.binary ? '' : installed.content).toContain('greet');

    const build = await runtime.runTask({ task: 'build' });
    expect(build.status, `${build.stderr} ${build.error ?? ''}`).toBe('success');
    const html = await runtime.readText('dist/index.html');
    expect(html.binary ? '' : html.content).toBe('<h1>Hello, workspace!</h1>');
    const test = await runtime.runTask({ task: 'test' });
    expect(test.status, `${test.stderr} ${test.error ?? ''}`).toBe('success');

    const dev = await runtime.startProcess({ command: profile.suggested.dev as string, timeoutMs: 20_000 });
    try {
      await waitFor(() => runtime.previews().length > 0, 8000);
    } catch (error) {
      const proc = runtime.listProcesses().find((item) => item.processId === dev.processId);
      throw new Error(`preview not detected: ${JSON.stringify({ proc, log: runtime.readProcessLog(dev.processId, { offset: 0, limit: 4000 }).text, original: String(error) })}`);
    }
    const preview = runtime.previews()[0]!;
    expect(preview.exposed).toBe(false);
    expect(preview.url).toBe(`/api/workspaces/${runtime.workspaceId}/previews/${preview.port}/`);
    const exposed = runtime.exposePreview(preview.port, true);
    expect(exposed.exposed).toBe(true);
    const response = await fetch(`http://127.0.0.1:${preview.port}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('ready');
    runtime.stopProcess(dev.processId);
  });
});

describe('dynamic script tools (acceptance test 5)', () => {
  it('registers, tests, version-checks, invokes, disables and removes a workspace-local tool', async () => {
    const { controlDir } = tempWorkspace();
    const policy: WorkspacePolicy = { ...DEFAULT_WORKSPACE_POLICY, executionProfile: 'trusted-local' };
    const runtime = makeRuntime(controlDir, policy);
    await runtime.writeText('tools-src/add.py', [
      'import json, sys',
      'payload = json.load(sys.stdin)',
      'print(json.dumps({"sum": payload["a"] + payload["b"], "ok": True}))',
      '',
    ].join('\n'));
    const store = new WorkspaceScriptToolStore(runtime, controlDir, policy);
    const tool = store.create({
      name: 'adder',
      description: 'Adds two integers.',
      runtime: 'python',
      implementationPath: 'tools-src/add.py',
      inputSchema: {
        type: 'object',
        properties: {
          a: { type: 'integer' },
          b: { type: 'integer', minimum: 0 },
        },
        required: ['a', 'b'],
        additionalProperties: false,
      },
      capabilities: ['compute'],
      executionPolicy: { timeoutMs: 10_000 },
      tests: [
        { name: 'adds positives', input: { a: 2, b: 3 }, expect: { jsonEquals: { sum: 5, ok: true } } },
        { name: 'contains flag', input: { a: -1, b: 1 }, expect: { jsonContains: { ok: true } } },
      ],
    }, { by: 'agent', conversationId: 'conv_test', toolCallId: 'call_1' });
    expect(tool.id).toMatch(/^wtool_/);
    expect(tool.version).toBe(1);

    const report = await store.test('adder');
    expect(report.passed).toBe(true);
    expect(report.results).toHaveLength(2);

    const run = await store.run('adder', { a: 4, b: 6 });
    expect(run.status, `${run.stderr} ${run.errorKind ?? ''}`).toBe('success');
    expect(run.output).toEqual({ sum: 10, ok: true });

    await expect(store.run('adder', { a: 1, b: -2 })).rejects.toMatchObject({ kind: 'invalid_input' });
    await expect(store.run('adder', { a: 1 })).rejects.toMatchObject({ kind: 'invalid_input' });
    await expect(store.run('adder', { a: 1, b: 2, extra: true })).rejects.toMatchObject({ kind: 'invalid_input' });

    // Editing the script without publishing a new version is refused by the hash check.
    await runtime.writeText('tools-src/add.py', 'print("{}")');
    await expect(store.run('adder', { a: 1, b: 2 })).rejects.toMatchObject({ kind: 'policy_blocked' });

    await runtime.writeText('tools-src/add-v2.py', "import json, sys\npayload = json.load(sys.stdin)\nprint(json.dumps({'product': payload['a'] * payload['b'], 'version': 2}))\n");
    const v2 = store.create({
      id: tool.id,
      implementationPath: 'tools-src/add-v2.py',
      output: { type: 'json' },
      tests: [{ name: 'multiplies', input: { a: 2, b: 2 }, expect: { jsonEquals: { product: 4, version: 2 } } }],
    }, { by: 'agent' });
    expect(v2.version).toBe(2);
    expect(v2.versions).toHaveLength(2);
    expect((await store.test(tool.id)).passed).toBe(true);

    const disabled = store.setEnabled(tool.id, false);
    expect(disabled.enabled).toBe(false);
    await expect(store.run(tool.id, { a: 2, b: 3 })).rejects.toMatchObject({ kind: 'policy_blocked' });
    store.setEnabled(tool.id, true);

    await runtime.writeText('tools-src/net.py', 'import json\nprint(json.dumps({"ok": True}))\n');
    store.create({
      name: 'network-probe',
      description: 'Declares network capability.',
      runtime: 'python',
      implementationPath: 'tools-src/net.py',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      capabilities: ['network'],
    }, { by: 'user' });
    await expect(store.run('network-probe', {})).rejects.toMatchObject({ kind: 'permission_denied' });

    expect(store.remove(tool.id)).toBe(true);
    expect(store.get(tool.id)).toBeNull();
  });

  it('rejects invalid tool declarations and requires script-tool policy', async () => {
    const { controlDir } = tempWorkspace();
    const restricted: WorkspacePolicy = { ...DEFAULT_WORKSPACE_POLICY, executionProfile: 'trusted-local', allowScriptTools: false };
    const runtime = makeRuntime(controlDir, restricted);
    await runtime.writeText('scripts/noop.py', 'print("{}")\n');
    const blockedStore = new WorkspaceScriptToolStore(runtime, controlDir, restricted);
    expect(() => blockedStore.create({
      name: 'noop',
      description: 'Noop.',
      runtime: 'python',
      implementationPath: 'scripts/noop.py',
      inputSchema: { type: 'object', properties: {} },
    }, { by: 'agent' })).toThrowError(WorkspaceError);

    const policy: WorkspacePolicy = { ...DEFAULT_WORKSPACE_POLICY, executionProfile: 'trusted-local' };
    const store = new WorkspaceScriptToolStore(runtime, controlDir, policy);
    expect(() => store.create({
      name: 'Bad Name',
      description: 'x',
      runtime: 'python',
      implementationPath: 'scripts/noop.py',
      inputSchema: { type: 'object', properties: {} },
    }, { by: 'agent' })).toThrowError(/name must be/);
    expect(() => store.create({
      name: 'outside',
      description: 'x',
      runtime: 'python',
      implementationPath: '../escape.py',
      inputSchema: { type: 'object', properties: {} },
    }, { by: 'agent' })).toThrowError(/inside the workspace/i);
    expect(() => store.create({
      name: 'bad-schema',
      description: 'x',
      runtime: 'python',
      implementationPath: 'scripts/noop.py',
      inputSchema: { type: 'array' },
    }, { by: 'agent' })).toThrowError(/Invalid inputSchema/);
    expect(() => store.create({
      name: 'bad-test',
      description: 'x',
      runtime: 'python',
      implementationPath: 'scripts/noop.py',
      inputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
      tests: [{ name: 'missing required', input: {}, expect: { exitCode: 0 } }],
    }, { by: 'agent' })).toThrowError(/violates the schema/);
  });
});
