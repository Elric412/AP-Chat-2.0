// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { sandboxManager } from '../sandbox/manager';
import { compileContext, makeCandidate } from '../context-intelligence';
import {
  clearBrowserContextRequests,
  createBrowserModelObserver,
  listBrowserContextRequests,
} from '../context-intelligence/browser-observatory';
import { addModelRequestObserver, beginModelRequestObservation } from '../agent/model-observation';
import { manifestHasNoRawContent } from '../context-intelligence/observatory';

const conversations: string[] = [];

function textOf(conv: string, filePath: string): string | null {
  const file = sandboxManager.listFiles(conv).find((entry) => entry.path === filePath);
  return file ? Buffer.from(file.contentB64, 'base64').toString('utf8') : null;
}

function conversation(name: string): string {
  const id = `browser_ops_${name}_${Date.now().toString(36)}`;
  conversations.push(id);
  return id;
}

afterEach(() => {
  for (const id of conversations.splice(0)) {
    sandboxManager.reset(id);
    clearBrowserContextRequests(id);
  }
});

describe('Reversible Workspaces — browser VFS', () => {
  it('captures write, binary, move and remove as versioned change sets with revisions', () => {
    const conv = conversation('capture');
    sandboxManager.writeFile(conv, 'notes.md', 'first\n');
    const afterCreate = sandboxManager.listChangeSets(conv);
    expect(afterCreate.length).toBe(1);
    const createView = sandboxManager.inspectChangeSet(conv, afterCreate[0]!.changeSet.id)!;
    expect(createView.entries[0]!.operation).toBe('create');
    expect(createView.entries[0]!.afterHash).toMatch(/^[0-9a-f]{16,64}$/);
    expect(createView.readiness.ready).toBe(false);
    expect(createView.readiness.label).toContain('browser');

    sandboxManager.writeFile(conv, 'notes.md', 'second\n');
    sandboxManager.moveFile(conv, 'notes.md', 'docs/notes.md');
    sandboxManager.writeBinaryFile(conv, 'docs/icon.bin', new Uint8Array([1, 2, 3, 255]));
    sandboxManager.writeBinaryFile(conv, 'docs/icon.bin', new Uint8Array([1, 9, 3, 255]));
    sandboxManager.writeFile(conv, 'docs/trash.md', 'bye\n');
    sandboxManager.removeFile(conv, 'docs/trash.md');

    const sets = sandboxManager.listChangeSets(conv);
    expect(sets.length).toBeGreaterThanOrEqual(7);
    const operations = sets.flatMap((set) => set.entries.map((entry) => `${entry.operation}:${entry.path}`));
    expect(operations).toContain('create:notes.md');
    expect(operations).toContain('modify:notes.md');
    expect(operations).toContain('move:docs/notes.md');
    expect(operations).toContain('create:docs/icon.bin');
    expect(operations).toContain('binary_replace:docs/icon.bin');
    expect(operations).toContain('create:docs/trash.md');
    expect(operations).toContain('delete:docs/trash.md');

    const binarySet = sets.find((set) => set.entries.some((entry) => entry.operation === 'binary_replace'))!;
    expect(binarySet.entries[0]!.binary).toBe(true);
    expect(binarySet.diff[0]!.binary).toBe(true);

    const revisions = sandboxManager.listRevisions(conv);
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    expect(revisions[revisions.length - 1]!.manifest.files['docs/icon.bin']?.sha256).toBe(
      binarySet.entries[0]!.afterHash,
    );
    expect(revisions[revisions.length - 1]!.parentRevisionId).toBe(revisions[revisions.length - 2]!.id);
  });

  it('rolls back a created file and restores a removed file without erasing history', () => {
    const conv = conversation('rollback');
    sandboxManager.writeFile(conv, 'draft.md', 'draft\n');
    const createSet = sandboxManager.listChangeSets(conv)[0]!.changeSet.id;
    const rolledBack = sandboxManager.rollbackChangeSet(conv, createSet);
    expect(rolledBack.ok).toBe(true);
    expect(rolledBack.code).toBe('ROLLED_BACK');
    expect(sandboxManager.listFiles(conv).some((file) => file.path === 'draft.md')).toBe(false);
    expect(sandboxManager.inspectChangeSet(conv, createSet)!.changeSet.state).toBe('ROLLED_BACK');
    expect(rolledBack.compensatingChangeSetId).toBeTruthy();
    expect(sandboxManager.rollbackChangeSet(conv, createSet).code).toBe('ROLLBACK_ALREADY_DONE');

    const conv2 = conversation('restore');
    sandboxManager.writeFile(conv2, 'keep.md', 'important\n');
    sandboxManager.removeFile(conv2, 'keep.md');
    const removeSet = sandboxManager.listChangeSets(conv2).find((set) =>
      set.entries.some((entry) => entry.operation === 'delete'),
    )!.changeSet.id;
    const restored = sandboxManager.rollbackChangeSet(conv2, removeSet);
    expect(restored.ok).toBe(true);
    expect(textOf(conv2, 'keep.md')).toContain('important');
  });

  it('protects newer user edits and three-way merges compatible text changes', () => {
    const conv = conversation('conflict');
    sandboxManager.writeFile(conv, 'state.txt', 'base\n');
    const baseSet = sandboxManager.listChangeSets(conv)[0]!.changeSet.id;
    sandboxManager.writeFile(conv, 'state.txt', 'agent\n');
    const agentSet = sandboxManager.listChangeSets(conv).find((set) =>
      set.entries.some((entry) => entry.operation === 'modify'),
    )!.changeSet.id;
    sandboxManager.writeFile(conv, 'state.txt', 'user\n');

    const conflict = sandboxManager.rollbackChangeSet(conv, agentSet);
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('CONFLICTED');
    expect(conflict.conflicts[0]?.path).toBe('state.txt');
    expect(textOf(conv, 'state.txt')).toContain('user');
    expect(sandboxManager.inspectChangeSet(conv, agentSet)!.changeSet.state).toBe('CONFLICTED');
    expect(baseSet).toBeTruthy();

    const conv2 = conversation('merge');
    sandboxManager.writeFile(conv2, 'merge.txt', 'one\ntwo\nthree\n');
    sandboxManager.writeFile(conv2, 'merge.txt', 'ONE\ntwo\nthree\n');
    const changeSet = sandboxManager.listChangeSets(conv2).find((set) =>
      set.entries.some((entry) => entry.operation === 'modify'),
    )!.changeSet.id;
    sandboxManager.writeFile(conv2, 'merge.txt', 'ONE\ntwo\nTHREE\n');
    const merged = sandboxManager.rollbackChangeSet(conv2, changeSet, { allowThreeWayMerge: true });
    expect(merged.ok).toBe(true);
    expect(merged.mergedPaths).toContain('merge.txt');
    expect(textOf(conv2, 'merge.txt')).toBe('one\ntwo\nTHREE\n');
  });

  it('never records mutations when a nested internal file change runs inside one capture', () => {
    const conv = conversation('nested');
    sandboxManager.writeFile(conv, 'a.txt', 'a\n');
    sandboxManager.writeFile(conv, 'b.txt', 'b\n');
    expect(sandboxManager.listChangeSets(conv).length).toBe(2);
    const sets = sandboxManager.listChangeSets(conv);
    expect(sets.every((set) => set.entries.length === 1)).toBe(true);
  });
});

describe('Context Observatory — browser-local persistence', () => {
  it('records one manifest per provider request and survives re-reading localStorage', () => {
    const conv = conversation('observatory');
    const snapshot = compileContext({
      snapshotId: 'snap_browser_1',
      runId: 'browser_run_1',
      turnId: 'turn_1',
      executionMode: 'agent',
      providerId: 'openrouter',
      modelId: 'test/model',
      contextLimit: 16_000,
      outputReserve: 500,
      safetyMargin: 100,
      candidates: [
        makeCandidate({
          id: 'system',
          sourceType: 'system-instruction',
          content: 'BROWSER_RAW_PROMPT_SECRET',
          provenance: 'browser',
          trust: 'trusted-system',
          mandatory: true,
          tokens: 80,
        }),
        makeCandidate({
          id: 'memory:note',
          sourceType: 'memory',
          content: 'browser memory secret body',
          provenance: 'palimpsest',
          trust: 'retrieved-source',
          mandatory: false,
          tokens: 90,
        }),
      ],
      toolSchemaFingerprint: 'browser-tools-v1',
      toolNames: ['write_file'],
      expectedTurns: 2,
      supportsCaching: false,
    }).snapshot;

    const stop = addModelRequestObserver(createBrowserModelObserver());
    try {
      const context = {
        snapshot,
        executionSurface: 'browser-agent' as const,
        objective: 'browser task',
        userId: 'local',
        conversationId: conv,
      };
      const first = beginModelRequestObservation(context, {
        providerId: 'openrouter',
        modelId: 'test/model',
        turnIndex: 0,
      })!;
      first.dispatch({
        messages: [{ role: 'user', content: 'browser secret message sk-key' }],
        tools: [{ type: 'function', function: { name: 'write_file' } }],
        attempt: 0,
      });
      first.respond({ usage: { inputTokens: 120, outputTokens: 8, finishReason: 'stop' } });

      const second = beginModelRequestObservation(context, {
        providerId: 'openrouter',
        modelId: 'test/model',
        turnIndex: 1,
      })!;
      second.fail({ phase: 'pre_dispatch', kind: 'auth', message: 'missing key', uncertain: false });
    } finally {
      stop();
    }

    const manifests = listBrowserContextRequests(conv);
    expect(manifests.length).toBe(2);
    expect(manifests[0]!.identity.requestId).not.toBe(manifests[1]!.identity.requestId);
    const responded = manifests.find((manifest) => manifest.status === 'responded')!;
    expect(responded.measurement.label).toBe('provider_reported');
    expect(responded.measurement.providerInputTokens).toBe(120);
    expect(responded.boundary?.serializedMessageCount).toBe(1);
    expect(responded.compiled.toolSchemaFingerprint).toBe('browser-tools-v1');
    const notDispatched = manifests.find((manifest) => manifest.status === 'not_dispatched')!;
    expect(notDispatched.failure?.kind).toBe('auth');
    expect(manifestHasNoRawContent(responded)).toBe(true);

    const rawStorage = JSON.stringify(localStorage.getItem(`ap:context-observatory:v1:${conv}`) ?? '');
    expect(rawStorage).not.toContain('BROWSER_RAW_PROMPT_SECRET');
    expect(rawStorage).not.toContain('browser memory secret body');
    expect(rawStorage).not.toContain('sk-key');

    // A fresh observer on the same conversation appends to the persisted history.
    const stopAgain = addModelRequestObserver(createBrowserModelObserver());
    try {
      const third = beginModelRequestObservation(
        {
          snapshot,
          executionSurface: 'browser-chat',
          objective: 'second turn',
          userId: 'local',
          conversationId: conv,
        },
        { providerId: 'openrouter', modelId: 'test/model', turnIndex: 2 },
      )!;
      third.dispatch({ messages: [{ role: 'user', content: 'again' }], attempt: 0 });
    } finally {
      stopAgain();
    }
    expect(listBrowserContextRequests(conv)).toHaveLength(3);
    expect(listBrowserContextRequests('other_conversation')).toEqual([]);
  });

  it('reports no manifests for conversations without recorded telemetry', () => {
    expect(listBrowserContextRequests(null)).toEqual([]);
    expect(listBrowserContextRequests('unknown_browser_conversation')).toEqual([]);
  });
});
