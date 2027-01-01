import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceService, forkConversationId, type WorkspaceRegistryPort, type WorkspaceSandboxBindingPort } from './workspace-service';
import { LocalWorkspaceRuntime } from './local-runtime';
import { ProcessSupervisor } from '../../harness/process-supervisor';
import { probeRemoteSandboxConfig } from './remote-sandbox';
import { VercelSandboxRuntime } from './vercel-sandbox-runtime';
import { WorkspaceError, type WorkspaceRecord } from '../../workspace/types';

const tempDirs: string[] = [];
const services: WorkspaceService[] = [];

function tempBase(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-ws-service-'));
  tempDirs.push(dir);
  return dir;
}

class MemoryRegistry implements WorkspaceRegistryPort {
  records = new Map<string, WorkspaceRecord>();
  load(): WorkspaceRecord[] {
    return [...this.records.values()];
  }
  put(record: WorkspaceRecord): void {
    this.records.set(record.workspaceId, record);
  }
  remove(workspaceId: string): void {
    this.records.delete(workspaceId);
  }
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

function makeService(baseDir: string, registry: MemoryRegistry, sandbox: FakeSandbox): WorkspaceService {
  // These tests exercise the local runtime contract; remote selection has its own tests below.
  const service = new WorkspaceService({ baseDir, registry, sandbox, runtimeKind: () => 'local' });
  services.push(service);
  return service;
}

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace service lifecycle', () => {
  it('creates, binds conversation, isolates tenants and survives restart', async () => {
    const baseDir = tempBase();
    const registry = new MemoryRegistry();
    const sandbox = new FakeSandbox();
    const service = makeService(baseDir, registry, sandbox);
    const record = service.create('user-a', { name: 'Experiment', conversationId: 'conv_a1' });
    expect(record.workspaceId).toMatch(/^ws_/);
    expect(record.policy.executionProfile).toBe('isolated');
    expect(record.policy.networkMode).toBe('restricted');
    expect(record.policy.allowDependencyInstall).toBe(false);
    expect(sandbox.workspaceForConversation('conv_a1')).toEqual({
      workspaceId: record.workspaceId,
      rootDir: path.join(baseDir, record.workspaceId, 'root'),
    });

    expect(service.list('user-a')).toHaveLength(1);
    expect(service.list('user-b')).toHaveLength(0);
    expect(() => service.get('user-b', record.workspaceId)).toThrowError(WorkspaceError);
    expect(() => service.runtimeForUser('user-b', record.workspaceId)).toThrowError(/not found/i);

    const ensured = service.ensureWorkspaceForConversation('user-a', 'conv_a1');
    expect(ensured.workspaceId).toBe(record.workspaceId);
    const lazilyCreated = service.ensureWorkspaceForConversation('user-a', 'conv_a2');
    expect(lazilyCreated.workspaceId).not.toBe(record.workspaceId);
    expect(sandbox.workspaceForConversation('conv_a2')?.workspaceId).toBe(lazilyCreated.workspaceId);
    const again = service.ensureWorkspaceForConversation('user-a', 'conv_a2');
    expect(again.workspaceId).toBe(lazilyCreated.workspaceId);

    // Restart: a fresh service reads the same registry and reattaches bindings.
    const restartedSandbox = new FakeSandbox();
    const restarted = makeService(baseDir, registry, restartedSandbox);
    restarted.initialize();
    expect(restarted.list('user-a')).toHaveLength(2);
    expect(restartedSandbox.workspaceForConversation('conv_a1')?.workspaceId).toBe(record.workspaceId);
    expect(restartedSandbox.workspaceForConversation('conv_a2')?.workspaceId).toBe(lazilyCreated.workspaceId);
  });

  it('refuses to rebind a conversation attached to another account\'s workspace', () => {
    const baseDir = tempBase();
    const registry = new MemoryRegistry();
    const sandbox = new FakeSandbox();
    const service = makeService(baseDir, registry, sandbox);
    const record = service.create('user-a', { name: 'Owned', conversationId: 'conv_owned' });

    expect(() => service.ensureWorkspaceForConversation('user-b', 'conv_owned')).toThrowError(/not found/i);
    expect(sandbox.workspaceForConversation('conv_owned')).toEqual({
      workspaceId: record.workspaceId,
      rootDir: path.join(baseDir, record.workspaceId, 'root'),
    });
    expect(service.list('user-b')).toHaveLength(0);
    expect(service.processBackendForConversation('user-b', 'conv_owned')).toBeNull();
  });

  it('shares the workspace process registry with legacy background shell tools', async () => {
    const baseDir = tempBase();
    const registry = new MemoryRegistry();
    const sandbox = new FakeSandbox();
    const service = makeService(baseDir, registry, sandbox);
    const record = service.create('user-a', {
      name: 'Processes',
      conversationId: 'conv_proc',
      policy: { executionProfile: 'trusted-local' },
    });

    expect(service.processBackendForConversation('user-a', 'conv_unbound')).toBeNull();
    const backend = service.processBackendForConversation('user-a', 'conv_proc');
    expect(backend).not.toBeNull();
    expect(backend!.scopeId).toBe(record.workspaceId);
    const { runtime } = service.runtimeForUser('user-a', record.workspaceId);
    expect(backend!.store).toBe((runtime as LocalWorkspaceRuntime).shellBackend().store);

    // A process started the way the legacy shell tools start one is the same
    // process the workspace runtime lists, reads and streams.
    const supervisor = new ProcessSupervisor(backend!.store);
    const handle = supervisor.start({
      conversationId: backend!.scopeId,
      command: 'echo legacy-process-ready',
      cwd: backend!.rootDir,
      workspaceRoot: backend!.rootDir,
      timeoutMs: 10_000,
    });
    const exited = await supervisor.waitForExit(handle.processId, backend!.scopeId, 10_000);
    expect(exited.state).toBe('EXITED');
    expect(exited.exitCode).toBe(0);

    const listed = runtime.listProcesses().find((proc) => proc.processId === handle.processId);
    expect(listed).toBeDefined();
    expect(listed!.command).toContain('legacy-process-ready');
    const log = await runtime.readProcessLog(handle.processId, { offset: 0, limit: 8000, stream: 'stdout' });
    expect(log.text).toContain('legacy-process-ready');
  });

  it('applies policy and limit changes, stops processes, suspends and resumes', async () => {
    const baseDir = tempBase();
    const registry = new MemoryRegistry();
    const sandbox = new FakeSandbox();
    const service = makeService(baseDir, registry, sandbox);
    const record = service.create('user-a', { name: 'Policy', conversationId: 'conv_policy' });
    const refused = await service.runtimeForUser('user-a', record.workspaceId).runtime.execute({ command: 'echo hi' });
    expect(refused.status).toBe('error');
    expect(refused.errorKind).toBe('sandbox_unavailable');

    const updated = service.update('user-a', record.workspaceId, {
      policy: { executionProfile: 'trusted-local', allowDependencyInstall: true },
      limits: { maxProcesses: 9999, timeoutMs: 5000 },
    });
    expect(updated.policy.executionProfile).toBe('trusted-local');
    expect(updated.policy.allowDependencyInstall).toBe(true);
    expect(updated.limits.maxProcesses).toBe(128);
    expect(updated.limits.timeoutMs).toBe(5000);

    const run = await service.runtimeForUser('user-a', record.workspaceId).runtime.execute({ command: 'echo ready' });
    expect(run.status).toBe('success');
    expect(run.isolation).toBe('trusted-local');

    const suspended = service.suspend('user-a', record.workspaceId);
    expect(suspended.status).toBe('suspended');
    const blocked = await service.runtimeForUser('user-a', record.workspaceId).runtime.execute({ command: 'echo nope' });
    expect(blocked.errorKind).toBe('policy_blocked');
    service.resume('user-a', record.workspaceId);
    const resumed = await service.runtimeForUser('user-a', record.workspaceId).runtime.execute({ command: 'echo back' });
    expect(resumed.status).toBe('success');
    expect(() => service.update('user-a', record.workspaceId, { policy: { executionProfile: 'invalid' } })).toThrowError(/executionProfile/);
    expect(() => service.update('user-a', record.workspaceId, { limits: { maxProcesses: 'lots' } })).toThrowError(/must be a number/);
    expect(() => service.update('user-b', record.workspaceId, { name: 'stolen' })).toThrowError(/not found/i);
  });

  it('moves conversations between owned workspaces, forks, snapshots, restores and deletes', async () => {
    const baseDir = tempBase();
    const registry = new MemoryRegistry();
    const sandbox = new FakeSandbox();
    const service = makeService(baseDir, registry, sandbox);
    const first = service.create('user-a', { name: 'First', conversationId: 'conv_move' });
    const second = service.create('user-a', { name: 'Second' });
    const moved = service.attachConversation('user-a', second.workspaceId, 'conv_move');
    expect(moved.conversationIds).toContain('conv_move');
    expect(service.get('user-a', first.workspaceId).conversationIds).not.toContain('conv_move');
    expect(sandbox.workspaceForConversation('conv_move')?.workspaceId).toBe(second.workspaceId);

    const record = service.update('user-a', second.workspaceId, { policy: { executionProfile: 'trusted-local' } });
    const { runtime } = service.runtimeForUser('user-a', record.workspaceId);
    await runtime.writeText('data.txt', 'original');
    const snap = await service.snapshot('user-a', record.workspaceId, 'checkpoint');
    await runtime.writeText('data.txt', 'changed');
    await service.restore('user-a', record.workspaceId, snap.snapshotId);
    const restored = await service.runtimeForUser('user-a', record.workspaceId).runtime.readText('data.txt');
    expect(restored.binary ? '' : restored.content).toBe('original');

    const fork = await service.fork('user-a', record.workspaceId, 'Forked experiment');
    expect(fork.workspaceId).not.toBe(record.workspaceId);
    expect(fork.name).toBe('Forked experiment');
    expect(fork.conversationIds).toEqual([]);
    const forkRuntime = service.runtimeForUser('user-a', fork.workspaceId).runtime;
    const forked = await forkRuntime.readText('data.txt');
    expect(forked.binary ? '' : forked.content).toBe('original');
    await forkRuntime.writeText('data.txt', 'fork edit');
    const sourceAgain = await service.runtimeForUser('user-a', record.workspaceId).runtime.readText('data.txt');
    expect(sourceAgain.binary ? '' : sourceAgain.content).toBe('original');

    // Events are tenant-scoped and redact secret-shaped keys.
    service.emit(record.workspaceId, { type: 'file.written', data: { path: 'data.txt', apiKey: 'super-secret-value' } });
    const events = service.listEvents('user-a', record.workspaceId);
    const written = events.find((event) => event.type === 'file.written' && event.data?.apiKey !== undefined);
    expect(written?.data?.apiKey).toBe('[redacted]');
    expect(JSON.stringify(events)).not.toContain('super-secret-value');
    expect(() => service.listEvents('user-b', record.workspaceId)).toThrowError(/not found/i);

    const rootDir = service.workspaceRoot(record.workspaceId);
    expect(fs.existsSync(rootDir)).toBe(true);
    service.delete('user-a', record.workspaceId);
    expect(fs.existsSync(rootDir)).toBe(false);
    expect(service.list('user-a').map((item) => item.workspaceId)).toEqual([fork.workspaceId, first.workspaceId]);
    expect(sandbox.workspaceForConversation('conv_move')).toBeNull();
  });

  it('streams sanitized events to subscribers and stops after unsubscribe', () => {
    const baseDir = tempBase();
    const service = makeService(baseDir, new MemoryRegistry(), new FakeSandbox());
    const record = service.create('user-a', { name: 'Events' });
    const received: string[] = [];
    const unsubscribe = service.subscribe('user-a', record.workspaceId, (event) => received.push(event.type));
    service.emit(record.workspaceId, { type: 'file.written', data: { path: 'a.txt', token: 'abc123' } });
    unsubscribe();
    service.emit(record.workspaceId, { type: 'file.removed', data: { path: 'a.txt' } });
    expect(received).toEqual(['file.written']);
    const events = service.listEvents('user-a', record.workspaceId);
    expect(events.find((event) => event.type === 'file.written')?.data?.token).toBe('[redacted]');
  });
});

describe('workspace forks, conflict-safe merge and pruning', () => {
  it('merges non-conflicting child changes and reports conflicting paths without overwriting parent edits', async () => {
    const baseDir = tempBase();
    const registry = new MemoryRegistry();
    const sandbox = new FakeSandbox();
    const service = makeService(baseDir, registry, sandbox);
    const parent = service.create('user-a', {
      name: 'Parent',
      conversationId: 'conv_parent',
      policy: { executionProfile: 'trusted-local' },
    });
    const parentRuntime = service.runtimeForUser('user-a', parent.workspaceId).runtime;
    await parentRuntime.writeText('shared.txt', 'base');
    await parentRuntime.writeText('keep.txt', 'keep');

    const childA = await service.forkForAgent('user-a', parent.workspaceId, { runId: 'run-1', agentId: 'agent-a' });
    const childB = await service.forkForAgent('user-a', parent.workspaceId, { runId: 'run-1', agentId: 'agent-b' });
    expect(childA.record.temporary).toBe(true);
    expect(childA.record.parentWorkspaceId).toBe(parent.workspaceId);
    expect(sandbox.workspaceForConversation(childA.conversationId)?.workspaceId).toBe(childA.record.workspaceId);
    const runtimeA = service.runtimeForUser('user-a', childA.record.workspaceId).runtime;
    const runtimeB = service.runtimeForUser('user-a', childB.record.workspaceId).runtime;

    // Independent child files merge cleanly.
    await runtimeA.writeText('from-a.txt', 'alpha');
    await runtimeB.writeText('from-b.txt', 'beta');
    const mergeA = await service.mergeFork('user-a', childA.record.workspaceId);
    expect(mergeA.conflicts).toEqual([]);
    expect(mergeA.applied.map((change) => change.path)).toEqual(['from-a.txt']);
    expect(mergeA.forkDeleted).toBe(true);
    expect(service.get('user-a', parent.workspaceId)).toBeTruthy();
    expect(() => service.get('user-a', childA.record.workspaceId)).toThrowError(/not found/i);
    expect(sandbox.workspaceForConversation(childA.conversationId)).toBeNull();
    const afterA = await parentRuntime.readText('from-a.txt');
    expect(afterA.binary ? '' : afterA.content).toBe('alpha');

    // Both parent and child change the same file: parent wins and the conflict is reported.
    const childC = await service.forkForAgent('user-a', parent.workspaceId, { runId: 'run-1', agentId: 'agent-c' });
    const runtimeC = service.runtimeForUser('user-a', childC.record.workspaceId).runtime;
    await runtimeC.writeText('shared.txt', 'child edit');
    await runtimeC.writeText('child-only.txt', 'added');
    await parentRuntime.writeText('shared.txt', 'parent edit');
    const mergeC = await service.mergeFork('user-a', childC.record.workspaceId);
    expect(mergeC.conflicts.map((conflict) => conflict.path)).toEqual(['shared.txt']);
    expect(mergeC.applied.map((change) => change.path)).toEqual(['child-only.txt']);
    expect(mergeC.forkDeleted).toBe(false);
    const shared = await parentRuntime.readText('shared.txt');
    expect(shared.binary ? '' : shared.content).toBe('parent edit');
    // The fork is kept for inspection and can be discarded explicitly.
    const discarded = await service.mergeFork('user-a', childC.record.workspaceId, { discard: true });
    expect(discarded.discarded).toBe(true);
    expect(discarded.forkDeleted).toBe(true);

    // Deletions and identical concurrent edits are handled.
    const childD = await service.forkForAgent('user-a', parent.workspaceId, { runId: 'run-1', agentId: 'agent-d' });
    const runtimeD = service.runtimeForUser('user-a', childD.record.workspaceId).runtime;
    await runtimeD.remove('keep.txt');
    await parentRuntime.writeText('same.txt', 'same');
    await runtimeD.writeText('same.txt', 'same');
    const mergeD = await service.mergeFork('user-a', childD.record.workspaceId);
    expect(mergeD.conflicts).toEqual([]);
    expect(mergeD.applied).toEqual([{ path: 'keep.txt', change: 'deleted' }]);
    expect(await parentRuntime.stat('keep.txt')).toBeNull();

    const resultB = await service.mergeFork('user-a', childB.record.workspaceId);
    expect(resultB.conflicts).toEqual([]);
    const afterB = await parentRuntime.readText('from-b.txt');
    expect(afterB.binary ? '' : afterB.content).toBe('beta');
  });

  it('prunes only expired temporary workspaces and skips active forks', async () => {
    const baseDir = tempBase();
    const registry = new MemoryRegistry();
    const sandbox = new FakeSandbox();
    const service = makeService(baseDir, registry, sandbox);
    const parent = service.create('user-a', { name: 'Parent', conversationId: 'conv_prune' });
    const active = await service.forkForAgent('user-a', parent.workspaceId, { runId: 'run-2', agentId: 'active-agent' });
    // A stale fork left by an interrupted run has no active marker in this process.
    const staleAlias = forkConversationId('run-2', 'stale-agent');
    const staleRecord = await service.fork('user-a', parent.workspaceId, 'Stale agent fork', {
      temporary: true,
      runId: 'run-2',
      agentId: 'stale-agent',
      conversationId: staleAlias,
    });
    const stale = { record: staleRecord, conversationId: staleAlias };
    const fresh = await service.forkForAgent('user-a', parent.workspaceId, { runId: 'run-2', agentId: 'fresh-agent' });

    // A live child's fork is never pruned even when its timestamp is old.
    registry.records.set(active.record.workspaceId, { ...service.get('user-a', active.record.workspaceId), lastUsedAt: 1 });
    registry.records.set(stale.record.workspaceId, { ...service.get('user-a', stale.record.workspaceId), lastUsedAt: 1 });
    const skippedActive = service.pruneTemporaryWorkspaces({ now: 1_000_000, maxAgeMs: 100 });
    expect(skippedActive.pruned).not.toContain(active.record.workspaceId);
    expect(skippedActive.pruned).toContain(stale.record.workspaceId);
    expect(skippedActive.pruned).not.toContain(fresh.record.workspaceId);
    expect(sandbox.workspaceForConversation(stale.conversationId)).toBeNull();
    expect(fs.existsSync(service.workspaceRoot(stale.record.workspaceId))).toBe(false);

    // After a restart the active set is gone; an expired leftover fork is cleaned up.
    registry.records.set(active.record.workspaceId, { ...fresh.record, workspaceId: active.record.workspaceId, lastUsedAt: 1 });
    const restartedSandbox = new FakeSandbox();
    const restarted = makeService(baseDir, registry, restartedSandbox);
    restarted.initialize();
    const dry = restarted.pruneTemporaryWorkspaces({ now: 1_000_000, maxAgeMs: 100, dryRun: true });
    expect(dry.pruned).toContain(active.record.workspaceId);
    expect(restarted.list('user-a').some((item) => item.workspaceId === active.record.workspaceId)).toBe(true);
    const pruned = restarted.pruneTemporaryWorkspaces({ now: 1_000_000, maxAgeMs: 100 });
    expect(pruned.pruned).toContain(active.record.workspaceId);
    expect(restarted.list('user-a').some((item) => item.workspaceId === active.record.workspaceId)).toBe(false);
    // Ordinary workspaces are never pruned.
    expect(restarted.get('user-a', parent.workspaceId).workspaceId).toBe(parent.workspaceId);
    expect(restarted.list('user-a').some((item) => item.workspaceId === fresh.record.workspaceId)).toBe(true);
  });
});

describe('workspace runtime selection', () => {
  it('routes isolated workspaces to the Vercel Sandbox runtime when selected', () => {
    const baseDir = tempBase();
    const service = new WorkspaceService({
      baseDir,
      registry: new MemoryRegistry(),
      sandbox: new FakeSandbox(),
      runtimeKind: () => 'remote',
      remoteSandboxConfig: probeRemoteSandboxConfig({ VERCEL: '1' } as NodeJS.ProcessEnv),
      acquireSandbox: async () => { throw new Error('sandbox startup is lazy and must not run during create'); },
    });
    services.push(service);
    const record = service.create('user-a', { name: 'Serverless isolated' });
    expect(record.lastIsolation?.adapter).toBe('vercel-sandbox');
    expect(record.lastIsolation?.enforced).toBe(true);
    expect(record.lastIsolation?.canExecute).toBe(true);
    const { runtime } = service.runtimeForUser('user-a', record.workspaceId);
    expect(runtime).toBeInstanceOf(VercelSandboxRuntime);
  });

  it('keeps the local runtime when remote execution is disabled', () => {
    const baseDir = tempBase();
    const service = new WorkspaceService({
      baseDir,
      registry: new MemoryRegistry(),
      sandbox: new FakeSandbox(),
      runtimeKind: () => 'local',
    });
    services.push(service);
    const record = service.create('user-a', { name: 'Local isolated' });
    expect(record.lastIsolation?.adapter).not.toBe('vercel-sandbox');
    const { runtime } = service.runtimeForUser('user-a', record.workspaceId);
    expect(runtime).not.toBeInstanceOf(VercelSandboxRuntime);
  });
});
