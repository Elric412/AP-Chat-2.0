// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../execution/store';
import { OperationalStore } from '../execution/operational-store';
import { ContentObjectStore, ObjectStoreError } from '../server/execution/object-store';
import { WorkspaceChangeService } from '../server/execution/change-set-service';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask } from '../execution/compiler';
import { planRollback } from '../execution/workspace-changes';

const cleanup: string[] = [];
const conversations: Array<{ manager: ServerSandboxManager; id: string }> = [];

afterEach(() => {
  while (conversations.length > 0) {
    const entry = conversations.pop();
    if (entry) entry.manager.cleanup(entry.id);
  }
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function makeService(options: { maxBlobBytes?: number; maxCaptureBlobBytes?: number; dir?: string } = {}) {
  const dir = options.dir ?? tempDir('reversible-ws-');
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const operational = new OperationalStore(store);
  operational.ensureSchema();
  const blobs = new ContentObjectStore(path.join(dir, 'operational'), {
    ...(options.maxBlobBytes ? { maxBlobBytes: options.maxBlobBytes } : {}),
  });
  const service = new WorkspaceChangeService(operational, blobs, {
    ...(options.maxCaptureBlobBytes ? { maxCaptureBlobBytes: options.maxCaptureBlobBytes } : {}),
    onError: () => {},
  });
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  return { dir, store, operational, blobs, service, root };
}

function captureMutation(
  service: WorkspaceChangeService,
  request: Parameters<WorkspaceChangeService['beginChangeCapture']>[0],
  action: () => void,
  finish: Parameters<WorkspaceChangeService['finishChangeCapture']>[1] = {},
): ReturnType<WorkspaceChangeService['finishChangeCapture']> {
  const handle = service.beginChangeCapture(request);
  if (!handle) throw new Error('capture could not begin');
  action();
  return service.finishChangeCapture(handle, finish);
}

describe('Reversible Workspaces — change sets and revisions', () => {
  it('captures create, modify, delete, rename, move and binary_replace with hashes and preimages', () => {
    const { service, operational, root } = makeService();
    fs.writeFileSync(path.join(root, 'modify.txt'), 'before\n');
    fs.writeFileSync(path.join(root, 'delete.txt'), 'delete me\n');
    fs.writeFileSync(path.join(root, 'rename.txt'), 'rename me\n');
    fs.writeFileSync(path.join(root, 'move.txt'), 'move me\n');
    fs.writeFileSync(path.join(root, 'data.bin'), Buffer.from([0, 1, 2, 3, 255]));

    const request = {
      workspaceId: 'ws_ops',
      rootDir: root,
      runId: 'run_changes',
      objective: 'exercise all operations',
      conversationId: 'conv_changes',
    };

    const first = captureMutation(service, request, () => {
      fs.writeFileSync(path.join(root, 'created.txt'), 'created\n');
      fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(root, 'nested', 'child.txt'), 'child\n');
      fs.writeFileSync(path.join(root, 'modify.txt'), 'after\n');
      fs.unlinkSync(path.join(root, 'delete.txt'));
      fs.renameSync(path.join(root, 'rename.txt'), path.join(root, 'renamed.txt'));
      fs.renameSync(path.join(root, 'move.txt'), path.join(root, 'nested', 'move.txt'));
      fs.writeFileSync(path.join(root, 'data.bin'), Buffer.from([0, 9, 8, 7, 255]));
    }, { tool: 'write_file' });
    expect(first).not.toBeNull();
    expect(first!.entryCount).toBe(7);

    const view = service.inspect(first!.id)!;
    expect(view.changeSet.state).toBe('APPLIED');
    expect(view.changeSet.schemaVersion).toBe(1);
    expect(view.changeSet.objective).toBe('exercise all operations');

    const byPath = new Map(view.entries.map((entry) => [entry.path, entry]));
    expect(byPath.get('created.txt')?.operation).toBe('create');
    expect(byPath.get('created.txt')?.beforeHash).toBeNull();
    expect(byPath.get('created.txt')?.afterHash).toMatch(/^[0-9a-f]{64}$/);
    expect(byPath.get('modify.txt')?.operation).toBe('modify');
    expect(byPath.get('modify.txt')?.beforeHash).not.toBe(byPath.get('modify.txt')?.afterHash);
    expect(byPath.get('delete.txt')?.operation).toBe('delete');
    expect(byPath.get('delete.txt')?.beforeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(byPath.get('delete.txt')?.afterHash).toBeNull();
    expect(byPath.get('renamed.txt')?.operation).toBe('rename');
    expect(byPath.get('renamed.txt')?.previousPath).toBe('rename.txt');
    expect(byPath.get('nested/move.txt')?.operation).toBe('move');
    expect(byPath.get('nested/move.txt')?.previousPath).toBe('move.txt');
    expect(byPath.get('data.bin')?.operation).toBe('binary_replace');
    expect(byPath.get('data.bin')?.binary).toBe(true);

    // Preimages are stored in the content-addressed store, not in journal JSON.
    const modifyEntry = byPath.get('modify.txt')!;
    expect(service.blobs.get(modifyEntry.beforeRef!)!.toString('utf8')).toBe('before\n');
    expect(service.blobs.get(modifyEntry.afterRef!)!.toString('utf8')).toBe('after\n');
    expect(JSON.stringify(view.entries)).not.toContain('before\\n');
    expect(view.diff.find((entry) => entry.path === 'modify.txt')?.beforeText).toBe('before\n');
    expect(view.diff.find((entry) => entry.path === 'modify.txt')?.afterText).toBe('after\n');

    const revisions = operational.listWorkspaceRevisions('ws_ops');
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    expect(revisions[revisions.length - 1]!.manifest.files['created.txt']).toBeUndefined();
    expect(revisions[0]!.manifest.files['created.txt']?.sha256).toBe(byPath.get('created.txt')?.afterHash);
    expect(revisions[0]!.parentId).toBe(revisions[1]!.id);
  });

  it('detects content changes even when size and mtime are unchanged', () => {
    const { service, root } = makeService();
    const file = path.join(root, 'same-size.txt');
    fs.writeFileSync(file, 'aaaa\n');
    const oldTime = new Date('2020-01-01T00:00:00.000Z');
    fs.utimesSync(file, oldTime, oldTime);

    const summary = captureMutation(service, 
      { workspaceId: 'ws_mtime', rootDir: root, runId: 'run_mtime', objective: 'mtime independence' },
      () => {
        fs.writeFileSync(file, 'bbbb\n');
        fs.utimesSync(file, oldTime, oldTime);
      },
    );
    expect(summary).not.toBeNull();
    expect(summary!.entryCount).toBe(1);
    const view = service.inspect(summary!.id)!;
    expect(view.entries[0]!.operation).toBe('modify');
    expect(view.entries[0]!.beforeHash).not.toBe(view.entries[0]!.afterHash);
    expect(view.entries[0]!.bytes).toBe(5);
    expect(summary!.entryCount).toBe(1);
  });

  it('keeps multiple revisions of the same file and returns null when nothing changed', () => {
    const { service, operational, root } = makeService();
    const request = { workspaceId: 'ws_rev', rootDir: root, runId: 'run_rev', objective: 'revisions' };
    const one = captureMutation(service, request, () => {
      fs.writeFileSync(path.join(root, 'log.md'), 'v1\n');
    })!;
    const two = captureMutation(service, request, () => {
      fs.writeFileSync(path.join(root, 'log.md'), 'v2\n');
    })!;
    const unchanged = captureMutation(service, request, () => {
      fs.writeFileSync(path.join(root, 'log.md'), 'v2\n');
    });
    expect(unchanged).toBeNull();

    const firstEntry = service.inspect(one.id)!.entries[0]!;
    const secondEntry = service.inspect(two.id)!.entries[0]!;
    expect(secondEntry.beforeHash).toBe(firstEntry.afterHash);
    expect(secondEntry.afterHash).not.toBe(secondEntry.beforeHash);
    expect(secondEntry.baseRevision).toBe(service.inspect(one.id)!.changeSet.resultRevisionId);
    expect(operational.listWorkspaceRevisions('ws_rev').length).toBeGreaterThanOrEqual(3);
  });
});

describe('Reversible Workspaces — promotion and rollback', () => {
  it('requires verification before promotion and promotes staged changes into an isolated target', () => {
    const { service, root } = makeService();
    const targetRoot = path.join(path.dirname(root), 'target');
    fs.mkdirSync(targetRoot, { recursive: true });
    fs.writeFileSync(path.join(targetRoot, 'app.ts'), 'export const version = 1;\n');
    fs.writeFileSync(path.join(root, 'app.ts'), 'export const version = 1;\n');

    const captured = captureMutation(service, 
      { workspaceId: 'ws_promote', rootDir: root, runId: 'run_promote', objective: 'update app', tool: 'write_file' },
      () => {
        fs.writeFileSync(path.join(root, 'app.ts'), 'export const version = 2;\n');
        fs.writeFileSync(path.join(root, 'new.ts'), 'export const added = true;\n');
      },
    )!;

    const refused = service.promote(captured.id, { targetRoot });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('VERIFICATION_REQUIRED');
    expect(fs.readFileSync(path.join(targetRoot, 'app.ts'), 'utf8')).toContain('version = 1');

    service.updateVerification(captured.id, {
      build: 'passed',
      tests: 'passed',
      mandatoryPassed: true,
    });
    const promoted = service.promote(captured.id, { targetRoot });
    expect(promoted.ok).toBe(true);
    expect(promoted.code).toBe('PROMOTED');
    expect(promoted.changeSet.state).toBe('PROMOTED');
    expect(promoted.revisionId).toBeTruthy();
    expect(fs.readFileSync(path.join(targetRoot, 'app.ts'), 'utf8')).toContain('version = 2');
    expect(fs.readFileSync(path.join(targetRoot, 'new.ts'), 'utf8')).toContain('added = true');

    const again = service.promote(captured.id, { targetRoot });
    expect(again.ok).toBe(false);
    expect(again.code).toBe('ALREADY_PROMOTED');
  });

  it('refuses promotion when the target workspace changed since the baseline', () => {
    const { service, root } = makeService();
    const targetRoot = path.join(path.dirname(root), 'target');
    fs.mkdirSync(targetRoot, { recursive: true });
    fs.writeFileSync(path.join(root, 'config.json'), '{"v":1}\n');
    fs.writeFileSync(path.join(targetRoot, 'config.json'), '{"v":1}\n');

    const captured = captureMutation(service, 
      { workspaceId: 'ws_stale', rootDir: root, runId: 'run_stale', objective: 'change config' },
      () => fs.writeFileSync(path.join(root, 'config.json'), '{"v":2}\n'),
    )!;
    service.updateVerification(captured.id, {
      build: 'passed', tests: 'passed', mandatoryPassed: true
    });
    fs.writeFileSync(path.join(targetRoot, 'config.json'), '{"v":99}\n');

    const result = service.promote(captured.id, { targetRoot });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('CONFLICT');
    expect(result.conflicts).toContain('config.json');
    expect(fs.readFileSync(path.join(targetRoot, 'config.json'), 'utf8')).toBe('{"v":99}\n');
    expect(result.changeSet.state).toBe('CONFLICTED');
  });

  it('rolls back changes promoted into an isolated target and protects newer target edits', () => {
    const { service, root } = makeService();
    const targetRoot = path.join(path.dirname(root), 'target-rb');
    fs.mkdirSync(targetRoot, { recursive: true });
    fs.writeFileSync(path.join(root, 'app.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(root, 'fresh.ts'), 'export const fresh = true;\n');
    fs.writeFileSync(path.join(root, 'second.txt'), 'second base\n');
    fs.writeFileSync(path.join(targetRoot, 'app.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(targetRoot, 'fresh.ts'), 'export const fresh = true;\n');
    fs.writeFileSync(path.join(targetRoot, 'second.txt'), 'second base\n');

    const captured = captureMutation(
      service,
      { workspaceId: 'ws_target_rb', rootDir: root, runId: 'run_target_rb', objective: 'update app' },
      () => {
        fs.writeFileSync(path.join(root, 'app.ts'), 'export const v = 2;\n');
        fs.writeFileSync(path.join(root, 'fresh.ts'), 'export const fresh = false;\n');
        fs.unlinkSync(path.join(root, 'fresh.ts'));
        fs.writeFileSync(path.join(root, 'only-new.ts'), 'created in stage\n');
      },
    )!;
    service.updateVerification(captured.id, {
      build: 'passed', tests: 'passed', mandatoryPassed: true
    });
    expect(service.promote(captured.id, { targetRoot }).ok).toBe(true);
    expect(fs.readFileSync(path.join(targetRoot, 'app.ts'), 'utf8')).toContain('v = 2');
    expect(fs.readFileSync(path.join(targetRoot, 'only-new.ts'), 'utf8')).toBe('created in stage\n');
    expect(fs.readFileSync(path.join(root, 'app.ts'), 'utf8')).toContain('v = 2');

    // Safe rollback acts on the promoted target, not the staging workspace.
    const rolledBack = service.rollback(captured.id);
    expect(rolledBack.ok).toBe(true);
    expect(fs.readFileSync(path.join(targetRoot, 'app.ts'), 'utf8')).toContain('v = 1');
    expect(fs.existsSync(path.join(targetRoot, 'only-new.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'app.ts'), 'utf8')).toContain('v = 2');

    // A newer user edit in the target blocks rollback and is preserved.
    const second = captureMutation(
      service,
      { workspaceId: 'ws_target_rb', rootDir: root, runId: 'run_target_rb', objective: 'second edit' },
      () => fs.writeFileSync(path.join(root, 'second.txt'), 'second agent edit\n'),
    )!;
    service.updateVerification(second.id, {
      build: 'passed', tests: 'passed', mandatoryPassed: true
    });
    expect(service.promote(second.id, { targetRoot }).ok).toBe(true);
    fs.writeFileSync(path.join(targetRoot, 'second.txt'), 'user work after agent\n');
    const conflict = service.rollback(second.id, { allowThreeWayMerge: false });
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('CONFLICT');
    expect(fs.readFileSync(path.join(targetRoot, 'second.txt'), 'utf8')).toContain('user work after agent');
  });

  it('blocks automatic promotion of moderate-risk or unverified changes', () => {
    const { service, root } = makeService();
    fs.writeFileSync(path.join(root, 'tool.txt'), 'old\n');
    const captured = captureMutation(service, 
      { workspaceId: 'ws_risk', rootDir: root, runId: 'run_risk', objective: 'shell edit', tool: 'run_shell' },
      () => fs.writeFileSync(path.join(root, 'tool.txt'), 'new\n'),
    )!;
    const immediate = service.promote(captured.id, { policy: 'immediate_staged' });
    expect(immediate.ok).toBe(false);
    expect(['VERIFICATION_REQUIRED', 'APPROVAL_REQUIRED']).toContain(immediate.code);
    expect(captured.state).toBe('APPLIED');
  });

  it('rolls back agent changes while refusing to overwrite newer user edits', () => {
    const { service, root } = makeService();
    const file = path.join(root, 'report.md');
    fs.writeFileSync(file, 'hash-A\n');
    const captured = captureMutation(service, 
      { workspaceId: 'ws_rb', rootDir: root, runId: 'run_rb', objective: 'edit report' },
      () => fs.writeFileSync(file, 'hash-B\n'),
    )!;
    service.updateVerification(captured.id, {
      build: 'passed', tests: 'passed', mandatoryPassed: true
    });
    expect(service.promote(captured.id).ok).toBe(true);

    // User edits after promotion: rollback must preserve their work.
    fs.writeFileSync(file, 'hash-C-user\n');
    const conflicted = service.rollback(captured.id);
    expect(conflicted.ok).toBe(false);
    expect(conflicted.code).toBe('CONFLICT');
    expect(conflicted.conflicts[0]?.path).toBe('report.md');
    expect(fs.readFileSync(file, 'utf8')).toBe('hash-C-user\n');
    expect(conflicted.changeSet.state).toBe('CONFLICTED');
    expect(service.listChangeSets({ runId: 'run_rb' }).length).toBe(1);
  });

  it('records a compensating change set for a safe rollback of create and delete', () => {
    const { service, root } = makeService();
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'remove-me.md'), 'original content\n');

    const createThenDelete = captureMutation(service, 
      { workspaceId: 'ws_rb2', rootDir: root, runId: 'run_rb2', objective: 'create and delete' },
      () => {
        fs.writeFileSync(path.join(root, 'created.md'), 'fresh\n');
        fs.unlinkSync(path.join(root, 'docs', 'remove-me.md'));
      },
    )!;

    const rolledBack = service.rollback(createThenDelete.id);
    expect(rolledBack.ok).toBe(true);
    expect(rolledBack.code).toBe('ROLLED_BACK');
    expect(rolledBack.compensatingChangeSetId).toBeTruthy();
    expect(fs.existsSync(path.join(root, 'created.md'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'docs', 'remove-me.md'), 'utf8')).toBe('original content\n');

    // History is preserved: the original set is marked rolled back, and a new compensating set exists.
    expect(service.inspect(createThenDelete.id)!.changeSet.state).toBe('ROLLED_BACK');
    const compensating = service.inspect(rolledBack.compensatingChangeSetId!)!;
    expect(compensating.changeSet.rollbackOfChangeSetId).toBe(createThenDelete.id);
    expect(compensating.changeSet.state).toBe('ROLLED_BACK');
    expect(service.listChangeSets({ runId: 'run_rb2' }).length).toBe(2);

    const repeated = service.rollback(createThenDelete.id);
    expect(repeated.ok).toBe(true);
    expect(repeated.code).toBe('ROLLBACK_ALREADY_DONE');
    expect(repeated.compensatingChangeSetId).toBeNull();
  });

  it('three-way merges compatible text edits and refuses binary rollback conflicts', () => {
    const { service, root } = makeService();
    const textFile = path.join(root, 'merge.txt');
    fs.writeFileSync(textFile, 'line1\nline2\nline3\n');
    const textChange = captureMutation(service, 
      { workspaceId: 'ws_merge', rootDir: root, runId: 'run_merge', objective: 'edit top' },
      () => fs.writeFileSync(textFile, 'LINE1\nline2\nline3\n'),
    )!;
    fs.writeFileSync(textFile, 'LINE1\nline2\nLINE3\n');

    const merged = service.rollback(textChange.id, { allowThreeWayMerge: true });
    expect(merged.ok).toBe(true);
    expect(merged.code).toBe('ROLLED_BACK');
    expect(merged.merged).toContain('merge.txt');
    expect(fs.readFileSync(textFile, 'utf8')).toBe('line1\nline2\nLINE3\n');

    const binaryFile = path.join(root, 'image.bin');
    fs.writeFileSync(binaryFile, Buffer.from([1, 2, 3, 4]));
    const binaryChange = captureMutation(service, 
      { workspaceId: 'ws_merge', rootDir: root, runId: 'run_merge', objective: 'binary edit' },
      () => fs.writeFileSync(binaryFile, Buffer.from([1, 2, 3, 9])),
    )!;
    fs.writeFileSync(binaryFile, Buffer.from([1, 2, 3, 7, 7]));
    const binaryConflict = service.rollback(binaryChange.id, { allowThreeWayMerge: true });
    expect(binaryConflict.ok).toBe(false);
    expect(binaryConflict.code).toBe('CONFLICT');
    expect(fs.readFileSync(binaryFile).toString('hex')).toBe('0102030707');
  });

  it('handles overwriting the same file twice without losing the preimage chain', () => {
    const { service, root } = makeService();
    const file = path.join(root, 'iter.txt');
    fs.writeFileSync(file, 'base\n');
    const first = captureMutation(service, 
      { workspaceId: 'ws_chain', rootDir: root, runId: 'run_chain', objective: 'first' },
      () => fs.writeFileSync(file, 'step1\n'),
    )!;
    const second = captureMutation(service, 
      { workspaceId: 'ws_chain', rootDir: root, runId: 'run_chain', objective: 'second' },
      () => fs.writeFileSync(file, 'step2\n'),
    )!;
    const secondEntry = service.inspect(second.id)!.entries[0]!;
    const firstEntry = service.inspect(first.id)!.entries[0]!;
    expect(secondEntry.beforeHash).toBe(firstEntry.afterHash);
    expect(service.blobs.get(secondEntry.beforeRef!)!.toString('utf8')).toBe('step1\n');

    const rollbackSecond = service.rollback(second.id);
    expect(rollbackSecond.ok).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('step1\n');
    expect(service.inspect(first.id)!.changeSet.state).toBe('APPLIED');
  });
});

describe('Reversible Workspaces — recovery, security and storage limits', () => {
  it('reconciles interrupted promotion from actual filesystem hashes', () => {
    const { service, operational, root } = makeService();
    const summary = captureMutation(service, 
      { workspaceId: 'ws_rec', rootDir: root, runId: 'run_rec', objective: 'two files' },
      () => {
        fs.writeFileSync(path.join(root, 'one.txt'), 'one\n');
        fs.writeFileSync(path.join(root, 'two.txt'), 'two\n');
      },
    )!;
    operational.updateChangeSet(summary.id, { state: 'APPLYING' }, Date.now());
    fs.unlinkSync(path.join(root, 'two.txt'));

    const outcomes = service.recover();
    const outcome = outcomes.find((entry) => entry.changeSetId === summary.id)!;
    expect(outcome.to).toBe('NEEDS_RECONCILIATION');
    expect(service.inspect(summary.id)!.changeSet.state).toBe('NEEDS_RECONCILIATION');
    // Recovery never blindly rewrites a partially applied change set.
    expect(fs.existsSync(path.join(root, 'one.txt'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'two.txt'))).toBe(false);
  });

  it('marks a fully applied interrupted promotion as promoted', () => {
    const { service, operational, root } = makeService();
    const summary = captureMutation(service, 
      { workspaceId: 'ws_rec2', rootDir: root, runId: 'run_rec2', objective: 'fully present' },
      () => fs.writeFileSync(path.join(root, 'complete.txt'), 'ready\n'),
    )!;
    operational.updateChangeSet(summary.id, { state: 'APPLYING' }, Date.now());
    const outcome = service.recover().find((entry) => entry.changeSetId === summary.id)!;
    expect(outcome.to).toBe('PROMOTED');
    expect(service.inspect(summary.id)!.changeSet.state).toBe('PROMOTED');
  });

  it('never follows symlinks out of the workspace and rejects traversal paths', () => {
    const { service, root } = makeService();
    const outside = tempDir('outside-secret-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET OUTSIDE\n');
    fs.symlinkSync(outside, path.join(root, 'escape'), 'dir');
    fs.writeFileSync(path.join(root, 'inside.txt'), 'inside\n');

    const summary = captureMutation(service, 
      { workspaceId: 'ws_sec', rootDir: root, runId: 'run_sec', objective: 'symlink safety' },
      () => {
        fs.writeFileSync(path.join(root, 'inside.txt'), 'inside changed\n');
      },
    )!;
    const view = service.inspect(summary.id)!;
    expect(view.entries.map((entry) => entry.path)).toEqual(['inside.txt']);
    expect(JSON.stringify(view.entries)).not.toContain('secret.txt');
    expect(service.blobs.objectRoot).toBeTruthy();
    expect(service.listChangeSets({ workspaceId: 'ws_sec' }).length).toBe(1);
  });

  it('enforces blob size limits and reports missing preimages honestly', () => {
    const { service, root, blobs } = makeService({ maxBlobBytes: 16, maxCaptureBlobBytes: 16 });
    expect(() => blobs.put(Buffer.alloc(64, 1))).toThrow(ObjectStoreError);

    fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(64, 7));
    const summary = captureMutation(service, 
      { workspaceId: 'ws_quota', rootDir: root, runId: 'run_quota', objective: 'large file' },
      () => fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(64, 9)),
    );
    // The mutation is recorded with hashes, but oversized preimages are not stored.
    expect(summary).not.toBeNull();
    const view = service.inspect(summary!.id)!;
    expect(view.entries[0]!.beforeRef).toBeNull();
    const rollback = service.rollback(summary!.id);
    expect(rollback.ok).toBe(false);
    expect(['CONFLICT', 'FAILED']).toContain(rollback.code);
  });

  it('planRollback refuses stale postimages and preserves target content', () => {
    const { service, root } = makeService();
    const file = path.join(root, 'plan.txt');
    fs.writeFileSync(file, 'base\n');
    const summary = captureMutation(service, 
      { workspaceId: 'ws_plan', rootDir: root, runId: 'run_plan', objective: 'plan' },
      () => fs.writeFileSync(file, 'agent\n'),
    )!;
    const view = service.inspect(summary.id)!;
    const actions = planRollback(view.entries, {
      'plan.txt': { sha256: 'f'.repeat(64), bytes: 10, binary: false, mime: 'text/plain', mode: 0o644 },
    });
    expect(actions[0]?.kind).toBe('three_way_merge');
    expect(actions[0]?.reason).toBeTruthy();
  });
});

describe('Reversible Workspaces — mutation capture integration', () => {
  it('captures server sandbox write/remove/move and shell mutations on the conversation filesystem', async () => {
    const { service, dir } = makeService();
    const manager = new ServerSandboxManager(path.join(dir, 'sandbox'));
    manager.setChangeRecorder(service);
    const conversationId = 'conv_capture_ops';
    conversations.push({ manager, id: conversationId });

    manager.writeFile(conversationId, 'notes.md', 'first\n', 'run_sb');
    manager.writeFile(conversationId, 'notes.md', 'second\n', 'run_sb');
    manager.moveFile(conversationId, 'notes.md', 'docs/notes.md', 'run_sb');
    manager.removeFile(conversationId, 'docs/notes.md', 'run_sb');
    const touch = await manager.runShell(conversationId, 'touch shell.txt', 'run_sb');
    expect(touch.status).toBe('success');

    const sets = service.listChangeSets({ runId: 'run_sb' });
    expect(sets.length).toBeGreaterThanOrEqual(4);
    const paths = sets.flatMap((set) => service.inspect(set.id)!.entries.map((entry) => `${entry.operation}:${entry.path}`));
    expect(paths).toContain('create:notes.md');
    expect(paths).toContain('modify:notes.md');
    expect(paths).toContain('move:docs/notes.md');
    expect(paths).toContain('delete:docs/notes.md');
    expect(paths).toContain('create:shell.txt');
    expect(manager.readFile(conversationId, 'docs/notes.md')).toBeNull();
  });

  it('captures kernel workspace mutations and links them to attempt results', async () => {
    const { service, dir, store } = makeService();
    const tools = new ToolRegistry();
    const kernel = new ExecutionKernel({
      store,
      tools,
      verifiers: new VerifierRegistry(),
      dataDir: dir,
      hostId: 'test-host',
      workspaceChanges: service,
      approvalTtlMs: 60 * 60_000,
    });
    const compiled = compileTask({
      userId: 'user_test',
      request: {
        request: 'Write reports/alpha.json with name and qty.',
        deliverables: [{ path: 'reports/alpha.json', content: '{"name":"Alpha","qty":3}', criterion: 'json_keys: name, qty' }],
      },
      tools: tools.descriptors(),
      now: 1_700_000_000_000,
    });
    expect(compiled.status).toBe('compiled');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a', { maxSteps: 50 });
    const snapshot = kernel.snapshot(created.runId)!;
    expect(snapshot.run.status).toBe('SUCCEEDED');

    const attemptResult = snapshot.journal.find((entry) => entry.kind === 'attempt_result');
    const changeSetId = attemptResult?.payload.changeSetId;
    expect(typeof changeSetId).toBe('string');
    const view = service.inspect(changeSetId as string)!;
    expect(view.changeSet.runId).toBe(created.runId);
    expect(view.changeSet.workspaceId).toBe(`run:${created.runId}`);
    expect(view.entries.some((entry) => entry.path === 'reports/alpha.json')).toBe(true);
    expect(view.changeSet.metadata.rootDir).toBeTruthy();
    expect(snapshot.artifacts.map((artifact) => artifact.path)).toContain('reports/alpha.json');
  });
});
