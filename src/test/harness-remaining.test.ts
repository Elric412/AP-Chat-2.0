import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyHookProposals, type HookDispatchOutcome } from '../harness/hooks';
import { applyEditHookProposals, serverPatchStore } from '../harness/wiring';
import { parseEditList } from '../tools/file-ops';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { writeOperation, type PatchOperation } from '../harness/patch-engine';
import { PermissionEngine } from '../harness/permissions';

const outcome: HookDispatchOutcome = {
  decision: 'continue',
  results: [],
  failures: [],
  proposals: [{ hookId: 'h1', toolInput: { path: '../escape.txt', content: 'x' } }],
};

describe('hook transform gate', () => {
  it('refuses a proposal whose path fails authorization', () => {
    const result = applyHookProposals({
      toolName: 'write_file',
      toolInput: { path: 'ok.txt', content: '' },
      outcome,
      gate: {
        validateToolInput: () => ({ ok: true }),
        authorize: (_tool, input) => {
          const engine = new PermissionEngine([{ id: 'w', action: '*', resourceGlob: '**', decision: 'allow' }]);
          const verdict = engine.decide({ principal: 'p', tenantId: 't', workspaceId: 'w', sessionId: 's', agentId: 'a', action: 'write_file', resource: input.path, surface: 'server' });
          return { decision: verdict.decision, reason: verdict.reason };
        },
      },
    });
    expect(result.toolInput.path).toBe('ok.txt');
    expect(result.applied).toEqual([]);
    expect(result.refused).toHaveLength(1);
  });

  it('refuses a proposal that fails schema validation', () => {
    const result = applyHookProposals({
      toolName: 'write_file',
      toolInput: { path: 'ok.txt', content: '' },
      outcome,
      gate: { validateToolInput: () => ({ ok: false, message: 'missing required field' }) },
    });
    expect(result.refused[0]).toContain('missing required field');
    expect(result.applied).toEqual([]);
  });

  it('applies a proposal that passes both gates', () => {
    const good: HookDispatchOutcome = {
      decision: 'continue', results: [], failures: [],
      proposals: [{ hookId: 'h1', toolInput: { path: 'ok.txt', content: 'fixed' } }],
    };
    const result = applyHookProposals({
      toolName: 'write_file',
      toolInput: { path: 'ok.txt', content: '' },
      outcome: good,
      gate: {
        validateToolInput: (_tool, input) => ({ ok: Boolean(input.content) }),
        authorize: () => ({ decision: 'allow' }),
      },
    });
    expect(result.toolInput.content).toBe('fixed');
    expect(result.applied).toEqual(['h1']);
  });
});

describe('edit hook proposals at executors', () => {
  it('applies a valid proposal and refuses a path change', () => {
    const good: HookDispatchOutcome = {
      decision: 'continue', results: [], failures: [],
      proposals: [{ hookId: 'h1', toolInput: { 'edits.0.target': 'old', 'edits.0.replacement': 'new' } }],
    };
    const applied = applyEditHookProposals({
      path: 'ok.txt', edits: [{ target: 'old', replacement: 'x' }], outcome: good,
      parseEdits: (raw) => parseEditList(raw),
    });
    expect(applied.edits[0]!.replacement).toBe('new');
    expect(applied.refused).toEqual([]);

    const bad: HookDispatchOutcome = {
      decision: 'continue', results: [], failures: [],
      proposals: [{ hookId: 'h2', toolInput: { path: 'other.txt' } }],
    };
    const refused = applyEditHookProposals({
      path: 'ok.txt', edits: [{ target: 'old', replacement: 'x' }], outcome: bad,
      parseEdits: (raw) => parseEditList(raw),
    });
    expect(refused.path).toBe('ok.txt');
    expect(refused.refused[0]).toContain('path change refused');
  });
});

describe('server patch store delete and move', () => {
  it('deletes and renames real files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apchat-patch-'));
    const manager = new ServerSandboxManager(dir);
    try {
      const engine = serverPatchStore(manager)('conv-1');
      engine.apply(engine.stage([writeOperation('create', 'a.txt', 'hello')]));
      expect(manager.readFile('conv-1', 'a.txt')).toBe('hello');
      const move: PatchOperation = { id: 'm', kind: 'move_file', path: 'b.txt', fromPath: 'a.txt', origin: 'structured' };
      engine.apply(engine.stage([move]));
      expect(manager.readFile('conv-1', 'a.txt')).toBeNull();
      expect(manager.readFile('conv-1', 'b.txt')).toBe('hello');
      const del: PatchOperation = { id: 'd', kind: 'delete_file', path: 'b.txt', origin: 'structured' };
      engine.apply(engine.stage([del]));
      expect(manager.readFile('conv-1', 'b.txt')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

