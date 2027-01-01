import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceService, type WorkspaceRegistryPort, type WorkspaceSandboxBindingPort } from './workspace-service';
import { buildExecutionEnvironmentBrief } from './environment-brief';
import type { WorkspaceRecord } from '../../workspace/types';

class MemoryRegistry implements WorkspaceRegistryPort {
  records = new Map<string, WorkspaceRecord>();
  load(): WorkspaceRecord[] { return [...this.records.values()]; }
  put(record: WorkspaceRecord): void { this.records.set(record.workspaceId, record); }
  remove(workspaceId: string): void { this.records.delete(workspaceId); }
}

class FakeSandbox implements WorkspaceSandboxBindingPort {
  bindWorkspace(): string { return ''; }
  unbindWorkspace(): void {}
  workspaceForConversation(): { workspaceId: string; rootDir: string } | null { return null; }
}

const tempDirs: string[] = [];
const services: WorkspaceService[] = [];

function makeService(): WorkspaceService {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-env-brief-'));
  tempDirs.push(baseDir);
  const service = new WorkspaceService({
    baseDir,
    registry: new MemoryRegistry(),
    sandbox: new FakeSandbox(),
    runtimeKind: () => 'local',
  });
  services.push(service);
  return service;
}

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('execution environment brief', () => {
  it('describes the real workspace: id, honest isolation, policy, runtimes and project commands', async () => {
    const service = makeService();
    const record = service.create('user-a', {
      name: 'Project workspace',
      conversationId: 'conv-brief-1',
      policy: { executionProfile: 'trusted-local', allowDependencyInstall: true },
    });
    fs.writeFileSync(path.join(service.workspaceRoot(record.workspaceId), 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { build: 'vite build', test: 'vitest run', dev: 'vite' },
      dependencies: { react: '^19.0.0' },
      devDependencies: { vite: '^7.0.0' },
    }));

    const brief = await buildExecutionEnvironmentBrief({ userId: 'user-a', conversationId: 'conv-brief-1' }, service);
    expect(brief).not.toBeNull();
    expect(brief!.workspaceId).toBe(record.workspaceId);
    expect(brief!.text.startsWith('<execution_environment>')).toBe(true);
    expect(brief!.text.endsWith('</execution_environment>')).toBe(true);
    expect(brief!.text).toContain(record.workspaceId);
    // Trusted-local must never be described as OS isolation.
    expect(brief!.text).toContain('trusted-local profile');
    expect(brief!.text).toContain('OS isolation is not enforced');
    expect(brief!.text).not.toContain('OS sandbox enforced');
    expect(brief!.text).toContain('dependency install allowed');
    expect(brief!.text).toContain('git commit not allowed');
    // Project commands come from the detected manifest, not from an assumption.
    expect(brief!.commands.build).toBe('npm run build');
    expect(brief!.commands.test).toBe('npm test');
    expect(brief!.project.frameworks).toEqual(expect.arrayContaining(['react', 'vite']));
    expect(brief!.text).toContain('build `npm run build`');
    expect(brief!.text).toContain('frameworks');
    // The brief reports the host's real runtimes.
    expect(brief!.runtimes.some((info) => info.id === 'node')).toBe(true);
    expect(brief!.text).toContain('Runtimes:');
  });

  it('reports a refused isolated profile instead of claiming it can execute', async () => {
    const service = makeService();
    const record = service.create('user-a', { name: 'Isolated', conversationId: 'conv-brief-2' });
    const bare = await buildExecutionEnvironmentBrief({ userId: 'user-a', conversationId: 'conv-brief-2' }, service);
    expect(bare).not.toBeNull();
    expect(bare!.isolation.executionProfile).toBe('isolated');
    if (!bare!.isolation.canExecute) {
      expect(bare!.text).toContain('commands are refused');
      expect(bare!.text).toContain('Blocked:');
      expect(bare!.text).not.toContain('Filesystem isolation: yes');
    } else {
      expect(bare!.text).toContain('OS sandbox enforced');
      expect(bare!.text).toContain(`(${bare!.isolation.adapter})`);
    }
    expect(bare!.workspaceId).toBe(record.workspaceId);
  });

  it('returns null instead of throwing when no conversation id is given', async () => {
    const service = makeService();
    expect(await buildExecutionEnvironmentBrief({ userId: 'user-a', conversationId: '' }, service)).toBeNull();
  });

  it('reports running processes with their ports in the brief', async () => {
    const service = makeService();
    service.create('user-a', { name: 'Proc', conversationId: 'conv-brief-3', policy: { executionProfile: 'trusted-local' } });
    const { record, runtime } = service.runtimeForUser('user-a', service.ensureWorkspaceForConversation('user-a', 'conv-brief-3').workspaceId);
    await runtime.writeText('worker.mjs', "console.log('listening on http://localhost:4310'); setInterval(() => {}, 1000);\n");
    const started = await runtime.startProcess({ executable: 'node', args: ['worker.mjs'], timeoutMs: 20_000 });
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const log = await runtime.readProcessLog(started.processId, { offset: 0, limit: 2000 });
      if (log.text.includes('4310')) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const brief = await buildExecutionEnvironmentBrief({ userId: 'user-a', conversationId: 'conv-brief-3' }, service);
    expect(brief).not.toBeNull();
    expect(brief!.text).toContain('Running processes (1)');
    expect(brief!.text).toContain('4310');
    expect(brief!.processes[0]?.processId).toBe(started.processId);
    expect(brief!.workspaceId).toBe(record.workspaceId);
    await runtime.stopProcess(started.processId);
  });
});
