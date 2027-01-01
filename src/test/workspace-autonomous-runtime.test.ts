import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceService, type WorkspaceRegistryPort, type WorkspaceSandboxBindingPort } from '../server/workspace/workspace-service';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { orchestrateWorkspaceForRun, workspaceToolGateFromOrchestration } from '../server/workspace/workspace-orchestrator';
import { WorkspaceScriptToolStore } from '../server/workspace/script-tools';
import { classifyWorkspaceIntent } from '../server/workspace/autonomous-policy';
import { WorkspaceError, type WorkspaceRecord } from '../workspace/types';
import { allToolDefinitions, getToolSpec, selectTools } from '../tools/registry';
import { planToolDisclosure, toolProfileFor } from '../tools/disclosure';
import { authorizeToolAgainstContract, resolveExecutionContract } from '../execution/contract';

class MemoryRegistry implements WorkspaceRegistryPort {
  records = new Map<string, WorkspaceRecord>();
  load(): WorkspaceRecord[] { return [...this.records.values()]; }
  put(record: WorkspaceRecord): void { this.records.set(record.workspaceId, record); }
  remove(workspaceId: string): void { this.records.delete(workspaceId); }
}

const tempDirs: string[] = [];
const services: WorkspaceService[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeSandbox implements WorkspaceSandboxBindingPort {
  bindings = new Map<string, { workspaceId: string; rootDir: string }>();
  bindWorkspace(conversationId: string, rootDir: string, workspaceId: string): string {
    this.bindings.set(conversationId, { workspaceId, rootDir });
    return rootDir;
  }
  unbindWorkspace(conversationId: string): void {
    this.bindings.delete(conversationId);
  }
  workspaceForConversation(conversationId: string): { workspaceId: string; rootDir: string } | null {
    return this.bindings.get(conversationId) ?? null;
  }
}

function makeService(sandbox?: WorkspaceSandboxBindingPort): { service: WorkspaceService; sandbox: WorkspaceSandboxBindingPort } {
  const baseDir = tempDir('apchat-ws-auto-');
  const registry = new MemoryRegistry();
  const binding: WorkspaceSandboxBindingPort = sandbox ?? new FakeSandbox();
  const service = new WorkspaceService({ baseDir, registry, sandbox: binding, runtimeKind: () => 'local' });
  services.push(service);
  return { service, sandbox: binding };
}

function gateFor(result: Awaited<ReturnType<typeof orchestrateWorkspaceForRun>>) {
  const gate = workspaceToolGateFromOrchestration(result);
  if (!gate) throw new Error('expected a workspace tool gate');
  return gate;
}

function selectionNames(result: Awaited<ReturnType<typeof orchestrateWorkspaceForRun>>): string[] {
  return selectTools({
    sandboxEnabled: true,
    webSearchEnabled: true,
    memoryEnabled: true,
    agentMode: true,
    surface: 'server',
    workspace: gateFor(result),
  }).definitions.map((definition) => definition.name);
}

function buildContract(result: Awaited<ReturnType<typeof orchestrateWorkspaceForRun>>, sandboxEnabled: boolean) {
  const offered = selectTools({
    sandboxEnabled,
    webSearchEnabled: false,
    memoryEnabled: false,
    agentMode: true,
    surface: 'server',
    ...(result.manifest ? { workspace: gateFor(result) } : {}),
  }).definitions;
  return resolveExecutionContract({
    identity: {
      tenantId: 'user-a',
      userId: 'user-a',
      workspaceId: result.workspaceId ?? 'conversation:conv-contract',
      conversationId: 'conv-contract',
      sessionId: 'conv-contract',
      runId: 'run-contract',
      agentId: 'run-contract',
      surface: 'server',
      mode: 'agent',
      policyVersion: 'execution-policy/1',
      workspaceRevision: result.revision ?? 'absent',
      correlationId: 'run-contract',
    },
    mode: 'agent',
    target: 'server',
    agentMode: true,
    sandboxEnabled,
    webSearchEnabled: false,
    memoryEnabled: false,
    offeredTools: offered.map((definition) => ({
      name: definition.name,
      capability: getToolSpec(definition.name)?.capability,
      requiresApproval: definition.requiresApproval,
    })),
    ptcIsolation: false,
    runKind: 'agent',
  });
}

afterEach(() => {
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
    delete savedEnv[key];
  }
  for (const service of services.splice(0)) service.dispose();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('autonomous workspace provisioning', () => {
  it('provisions a workspace before the first model call for a React app request and exposes real workspace tools', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    setEnv('AP_CHAT_WORKSPACE_ALLOW_INSTALL', '1');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-react',
      runId: 'run-react',
      objective: 'Create a simple React application with a landing page.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);

    expect(result.intent.intent).toBe('required');
    expect(result.provisioned).toBe(true);
    expect(result.state).toBe('ready');
    expect(result.ready).toBe(true);
    expect(result.workspaceId).toMatch(/^ws_/);
    expect(result.workspaceId).not.toBe('conv-react');
    expect(result.runtimeSessionId).toMatch(/^rt_/);
    expect(result.revision).toMatch(/^rev_/);
    expect(result.rootDir).toBeTruthy();
    expect(fs.existsSync(result.rootDir!)).toBe(true);
    expect(result.manifest?.capabilities.some((entry) => entry.id === 'terminal.shell' && entry.available)).toBe(true);
    expect(result.manifest?.capabilities.some((entry) => entry.id === 'fs.write' && entry.available)).toBe(true);
    expect(result.briefText).toContain('<execution_environment>');
    expect(result.briefText).toContain(result.workspaceId!);
    expect(result.briefText).toContain('Workspace state: ready');
    expect(result.briefText).toContain(result.revision!);
    expect(result.briefText).toContain('Capabilities:');

    // The model's effective tool set contains the workspace tools it needs.
    const names = selectionNames(result);
    for (const expected of [
      'workspace_info', 'workspace_dev', 'workspace_tool',
      'write_file', 'edit_file', 'view_file', 'read_file', 'list_files',
      'run_shell', 'run_shell_background', 'shell_status', 'pty_session',
    ]) {
      expect(names).toContain(expected);
    }

    // Contract identity carries the real workspace identity and revision.
    const contract = buildContract(result, true);
    expect(contract.identity.workspaceId).toBe(result.workspaceId);
    expect(contract.identity.workspaceRevision).toBe(result.revision);
    expect(contract.capabilities.tools).toEqual(expect.arrayContaining(['workspace_dev', 'write_file', 'run_shell']));
    expect(authorizeToolAgainstContract(contract, 'workspace_dev').allowed).toBe(true);

    // Lifecycle observability is recorded in order.
    const events = service.listEvents('user-a', result.workspaceId!, { limit: 50 }).map((event) => event.type);
    expect(events).toEqual(expect.arrayContaining([
      'workspace.requested',
      'workspace.initializing',
      'workspace.validating',
      'workspace.ready',
    ]));
    const record = service.get('user-a', result.workspaceId!);
    expect(record.lifecycle?.state).toBe('ready');
    expect(record.lifecycle?.revision).toBe(result.revision);
  });

  it('creates project files, discovers the framework and runs a real build in the provisioned workspace', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    setEnv('AP_CHAT_WORKSPACE_ALLOW_INSTALL', '1');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-build',
      objective: 'Create a simple React application with a landing page.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime } = service.runtimeForUser('user-a', result.workspaceId!);
    await runtime.writeText('package.json', JSON.stringify({
      name: 'landing',
      private: true,
      scripts: { build: 'node build.mjs' },
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: { vite: '^7.0.0' },
    }, null, 2));
    await runtime.writeText('build.mjs', [
      "import fs from 'node:fs';",
      "fs.mkdirSync('dist', { recursive: true });",
      "fs.writeFileSync('dist/index.html', '<!doctype html><title>Landing</title><div id=\"root\"></div>');",
      "console.log('built landing page');",
    ].join('\n'));
    const profile = await runtime.detectProject();
    expect(profile.frameworks).toEqual(expect.arrayContaining(['react', 'vite']));
    expect(profile.suggested.build).toBe('npm run build');
    const installManifest = result.manifest?.capabilities.find((entry) => entry.id === 'dev.install');
    expect(installManifest?.authorized).toBe(true);
    expect(installManifest?.available).toBe(true);

    const build = await runtime.runTask({ task: 'build' });
    expect(build.status).toBe('success');
    expect(build.exitCode).toBe(0);
    expect(build.stdout).toContain('built landing page');
    const artifact = await runtime.readText('dist/index.html');
    expect(artifact.binary).toBe(false);
    if (!artifact.binary) expect(artifact.content).toContain('Landing');
  });

  it('does not create a workspace for an explanation task', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-explain',
      objective: 'Explain recursion in simple terms.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    expect(classifyWorkspaceIntent('Explain recursion in simple terms.').intent).toBe('not_required');
    expect(result.state).toBe('absent');
    expect(result.workspaceId).toBeNull();
    expect(result.provisioned).toBe(false);
    expect(result.lazy).toBe(true);
    expect(result.briefText).toBe('');
    expect(service.list('user-a')).toEqual([]);
  });

  it('keeps ambiguous tasks lazy and provisions on the first workspace tool call', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-lazy',
      objective: 'What is in my project?',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    expect(result.intent.intent).toBe('ambiguous');
    expect(result.state).toBe('absent');
    expect(result.lazy).toBe(true);
    expect(service.list('user-a')).toEqual([]);
    const lazy = service.ensureWorkspaceForConversation('user-a', 'conv-lazy');
    expect(lazy.workspaceId).toMatch(/^ws_/);
    expect(service.list('user-a')).toHaveLength(1);
    expect(lazy.policy.executionProfile).toBe('trusted-local');
  });

  it('reuses the workspace across runs, updates the revision on real changes and preserves files', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const first = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-continue',
      objective: 'Create a Python script that prints hello.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime } = service.runtimeForUser('user-a', first.workspaceId!);
    await runtime.writeText('hello.py', 'print("hello")\n');
    const afterWrite = await service.workspaceRevision(first.workspaceId!, runtime);
    expect(afterWrite).not.toBe(first.revision);

    const second = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-continue',
      objective: 'Continue the project and add a README file.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(second.reused).toBe(true);
    expect(second.revision).toBe(afterWrite);
    const hello = await runtime.readText('hello.py');
    expect(hello.binary).toBe(false);
    if (!hello.binary) expect(hello.content).toContain('hello');

    // Another user can never reach this workspace or attach their conversation to it.
    expect(() => service.runtimeForUser('user-b', first.workspaceId!)).toThrowError(WorkspaceError);
    expect(() => service.ensureWorkspaceForConversation('user-b', 'conv-continue')).toThrowError(WorkspaceError);
  });

  it('attaches a second conversation to the same project workspace and isolates other users', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const first = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-proj-a',
      projectId: 'proj-42',
      objective: 'Create a project workspace with a README.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime } = service.runtimeForUser('user-a', first.workspaceId!);
    await runtime.writeText('README.md', '# Project 42\n');
    const second = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-proj-b',
      projectId: 'proj-42',
      objective: 'Continue the project and add a notes file.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(second.reused).toBe(true);
    expect(service.get('user-a', first.workspaceId!).conversationIds).toEqual(expect.arrayContaining(['conv-proj-a', 'conv-proj-b']));
    const other = await orchestrateWorkspaceForRun({
      userId: 'user-b',
      conversationId: 'conv-proj-b-other',
      projectId: 'proj-42',
      objective: 'Create a project workspace with a README.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    expect(other.workspaceId).not.toBe(first.workspaceId);
  });

  it('does not advertise process capabilities when isolated execution is refused', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', undefined);
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-isolated',
      objective: 'Create a Python script that prints hello.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime } = service.runtimeForUser('user-a', result.workspaceId!);
    const report = runtime.isolation();
    if (report.enforced) {
      expect(result.state).toBe('ready');
      return;
    }
    expect(result.state).toBe('blocked');
    expect(result.ready).toBe(false);
    expect(result.reason).toMatch(/sandbox|isolation/i);
    const shellCap = result.manifest?.capabilities.find((entry) => entry.id === 'terminal.shell');
    expect(shellCap?.available).toBe(false);
    expect(shellCap?.reason).toMatch(/sandbox|isolation/i);
    const fsCap = result.manifest?.capabilities.find((entry) => entry.id === 'fs.write');
    expect(fsCap?.available).toBe(true);
    const names = selectionNames(result);
    expect(names).toContain('write_file');
    expect(names).toContain('read_file');
    expect(names).toContain('workspace_info');
    expect(names).not.toContain('run_shell');
    expect(names).not.toContain('pty_session');
    expect(names).not.toContain('install_package');
    // A write through the file API still works; execution fails with the real reason.
    await runtime.writeText('notes.txt', 'still editable');
    const exec = await runtime.execute({ command: 'echo hello' });
    expect(exec.status).toBe('error');
    expect(exec.isolation).toBe('refused');
  });
});

describe('filesystem and terminal parity in one workspace', () => {
  it('shares one filesystem between file tools, terminal execution and the legacy sandbox binding', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const legacyBase = tempDir('apchat-legacy-');
    const legacy = new ServerSandboxManager(legacyBase);
    const { service } = makeService(legacy);
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-parity',
      objective: 'Create a Python script using workspace file tools.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime } = service.runtimeForUser('user-a', result.workspaceId!);

    // File tool write is visible to the legacy sandbox read path immediately.
    await runtime.writeText('parity/file.txt', 'first-version');
    expect(legacy.readFile('conv-parity', 'parity/file.txt')).toBe('first-version');

    // A legacy tool write is visible to the workspace runtime immediately.
    legacy.writeFile('conv-parity', 'parity/from-tool.txt', 'tool-value', 'run-parity');
    const fromTool = await runtime.readText('parity/from-tool.txt');
    expect(fromTool.binary).toBe(false);
    if (!fromTool.binary) expect(fromTool.content).toBe('tool-value');

    // Terminal execution runs a script file that writes into the workspace.
    await runtime.writeText('ops/write.mjs', "import fs from 'node:fs'; fs.writeFileSync('parity/from-terminal.txt', 'terminal-value');\n");
    const created = await runtime.execute({ executable: 'node', args: ['ops/write.mjs'] });
    expect(created.status).toBe('success');
    expect(legacy.readFile('conv-parity', 'parity/from-terminal.txt')).toBe('terminal-value');

    // Terminal modification is read back by the file tools with no stale cache.
    await runtime.writeText('ops/modify.mjs', "import fs from 'node:fs'; fs.writeFileSync('parity/file.txt', 'updated-by-terminal');\n");
    const modified = await runtime.execute({ executable: 'node', args: ['ops/modify.mjs'] });
    expect(modified.status).toBe('success');
    const updated = await runtime.readText('parity/file.txt');
    expect(updated.binary).toBe(false);
    if (!updated.binary) expect(updated.content).toBe('updated-by-terminal');
    expect(legacy.readFile('conv-parity', 'parity/file.txt')).toBe('updated-by-terminal');

    // The shared process registry used by legacy shell tools is this runtime's store.
    const backend = service.processBackendForConversation('user-a', 'conv-parity');
    expect(backend).not.toBeNull();
    expect(path.resolve(backend!.rootDir)).toBe(path.resolve(service.workspaceRoot(result.workspaceId!)));
  });

  it('starts a real background server process, observes output and port, verifies health and stops it', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-server',
      objective: 'Create a small web server, start it in the background and verify that it responds correctly.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime } = service.runtimeForUser('user-a', result.workspaceId!);
    const port = 43000 + Math.floor(Math.random() * 1000);
    await runtime.writeText('server.mjs', [
      "import http from 'node:http';",
      `const port = ${port};`,
      "http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); }).listen(port, '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + port));",
      "setInterval(() => {}, 1000);",
    ].join('\n'));
    const started = await runtime.startProcess({ executable: 'node', args: ['server.mjs'], timeoutMs: 20_000 });
    try {
      const deadline = Date.now() + 8000;
      let logText = '';
      while (Date.now() < deadline) {
        const log = await runtime.readProcessLog(started.processId, { offset: 0, limit: 4000 });
        logText = log.text;
        if (logText.includes(String(port))) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(logText).toContain(`listening on http://127.0.0.1:${port}`);
      const listed = runtime.listProcesses().find((proc) => proc.processId === started.processId);
      expect(listed?.status).toBe('running');
      expect(listed?.detectedPorts).toContain(port);
      const backend = service.processBackendForConversation('user-a', 'conv-server');
      expect(backend?.store.list(backend.scopeId).some((record) => record.taskId === started.processId)).toBe(true);
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
    } finally {
      const stopped = await runtime.stopProcess(started.processId);
      expect(stopped.status).not.toBe('running');
    }
  });
});

describe('tool creation and project discovery', () => {
  it('creates, validates, tests and runs a versioned Python script tool in the workspace', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-tool',
      objective: 'Create a reusable Python tool that analyzes CSV files and generates a summary report.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime, record } = service.runtimeForUser('user-a', result.workspaceId!);
    const probe = await runtime.detectProject();
    if (!probe.runtimes.some((info) => info.id === 'python3' && info.available)) return;
    const script = [
      'import json, sys',
      'payload = json.load(sys.stdin)',
      'rows = payload.get("rows", [])',
      'total = sum(float(row.get("amount", 0)) for row in rows)',
      'print(json.dumps({"count": len(rows), "total": total}))',
    ].join('\n');
    await runtime.writeText('tools/csv_summary.py', `${script}\n`);
    const store = new WorkspaceScriptToolStore(
      runtime,
      service.workspaceControlDir(result.workspaceId!),
      record.policy,
      () => undefined,
    );
    const created = store.create({
      id: 'csv_summary',
      name: 'csv_summary',
      description: 'Summarize CSV rows.',
      runtime: 'python',
      implementationPath: 'tools/csv_summary.py',
      inputSchema: {
        type: 'object',
        properties: {
          rows: { type: 'array', items: { type: 'object' }, description: 'Rows with an amount field.' },
        },
        required: ['rows'],
      },
      output: { type: 'json' },
      capabilities: [],
      executionPolicy: { timeoutMs: 10_000 },
      tests: [
        { name: 'empty', input: { rows: [] }, expect: { exitCode: 0, jsonEquals: { count: 0, total: 0 } } },
        { name: 'sums', input: { rows: [{ amount: 2 }, { amount: 3.5 }] }, expect: { exitCode: 0, jsonEquals: { count: 2, total: 5.5 } } },
      ],
    }, { by: 'agent', conversationId: 'conv-tool' });
    expect(created.version).toBe(1);
    expect(created.implementationPath).toBe('tools/csv_summary.py');
    const report = await store.test('csv_summary');
    expect(report.passed).toBe(true);
    const run = await store.run('csv_summary', { rows: [{ amount: 10 }] });
    expect(run.status).toBe('success');
    expect(run.output).toEqual({ count: 1, total: 10 });
    expect(store.list().map((tool) => tool.id)).toContain('csv_summary');
  });

  it('reports a missing runtime instead of claiming success', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-go',
      objective: 'Create and run a Go program.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    expect(result.state).toBe('ready');
    const { runtime } = service.runtimeForUser('user-a', result.workspaceId!);
    const profile = await runtime.detectProject();
    const goRuntime = profile.runtimes.find((info) => info.id === 'go');
    if (goRuntime?.available) return;
    expect(result.briefText).toMatch(/not installed:.*go|go.*not installed/);
    const attempt = await runtime.execute({ command: 'go version' });
    expect(attempt.status).not.toBe('success');
    expect(`${attempt.error ?? ''} ${attempt.stderr}`).toMatch(/go|not found|ENOENT|failed/i);
  });
});

describe('tool exposure and security boundaries', () => {
  it('keeps workspace tools in the disclosed core set for a large agent catalogue', () => {
    const definitions = selectTools({
      sandboxEnabled: true,
      webSearchEnabled: true,
      memoryEnabled: true,
      agentMode: true,
      surface: 'server',
    }).definitions;
    expect(definitions.length).toBeGreaterThanOrEqual(32);
    const profile = toolProfileFor({ offeredCount: allToolDefinitions().length, env: {} });
    expect(profile).toBe('disclosed');
    const plan = planToolDisclosure({ definitions, profile });
    const offered = plan.offered.map((definition) => definition.name);
    for (const expected of [
      'find_tools', 'workspace_info', 'workspace_dev', 'workspace_tool',
      'write_file', 'edit_file', 'view_file', 'read_file', 'list_files',
      'run_shell', 'run_shell_background', 'shell_status', 'pty_session',
    ]) {
      expect(offered).toContain(expected);
    }
    // Disclosed tools stay authorized; withholding only changes wire exposure.
    expect(plan.withheld.length).toBeGreaterThan(0);
  });

  it('denies workspace tools when the sandbox capability is not granted', () => {
    const result = buildContract({ workspaceId: null, revision: null, manifest: null } as never, false);
    expect(result.capabilities.tools).not.toContain('workspace_dev');
    expect(result.capabilities.tools).not.toContain('run_shell');
    const denied = authorizeToolAgainstContract(result, 'workspace_dev');
    expect(denied.allowed).toBe(false);
  });

  it('rejects path traversal and cross-user workspace access at the runtime boundary', async () => {
    setEnv('AP_CHAT_WORKSPACE_PROFILE', 'trusted-local');
    const { service } = makeService();
    const result = await orchestrateWorkspaceForRun({
      userId: 'user-a',
      conversationId: 'conv-sec',
      objective: 'Create a Python script in the workspace.',
      mode: 'agent',
      workspaceGranted: true,
    }, service);
    const { runtime } = service.runtimeForUser('user-a', result.workspaceId!);
    await expect(runtime.writeText('../escape.txt', 'nope')).rejects.toMatchObject({ kind: 'invalid_path' });
    await expect(runtime.readText('../../etc/passwd')).rejects.toMatchObject({ kind: 'invalid_path' });
    expect(() => service.runtimeForUser('user-b', result.workspaceId!)).toThrowError(WorkspaceError);
    expect(service.bindingForConversation('user-b', 'conv-sec')).toBeNull();
  });
});
