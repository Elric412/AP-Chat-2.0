import { describe, expect, it } from 'vitest';
import { MemoryPatchStore, PatchEngine, diffOperation, exactEditOperation, revisionOf, writeOperation } from '../harness/patch-engine';

describe('PatchEngine', () => {
  it('applies an exact edit against the expected revision', () => {
    const store = new MemoryPatchStore();
    store.write('a.ts', 'const x = 1;\n');
    const engine = new PatchEngine(store, () => 1);
    const set = engine.stage([exactEditOperation('o1', 'a.ts', [{ target: 'const x = 1;', replacement: 'const x = 2;' }], revisionOf('const x = 1;\n') ?? undefined)]);
    const result = engine.apply(set);
    expect(result.journalState).toBe('applied');
    expect(store.read('a.ts')).toBe('const x = 2;\n');
    expect(result.events[0]?.afterRevision).toBe(revisionOf('const x = 2;\n'));
  });

  it('rejects stale revisions at staging', () => {
    const store = new MemoryPatchStore();
    store.write('a.ts', 'v2\n');
    const engine = new PatchEngine(store, () => 1);
    expect(() => engine.stage([exactEditOperation('o1', 'a.ts', [{ target: 'v2', replacement: 'v3' }], 'stale-rev')])).toThrow(/revision/);
  });

  it('rejects ambiguous targets without writing', () => {
    const store = new MemoryPatchStore();
    store.write('a.ts', 'dup\ndup\n');
    const engine = new PatchEngine(store, () => 1);
    expect(() => engine.stage([exactEditOperation('o1', 'a.ts', [{ target: 'dup', replacement: 'x' }])])).toThrow(/matches/);
    expect(store.read('a.ts')).toBe('dup\ndup\n');
  });

  it('creates, deletes and moves files', () => {
    const store = new MemoryPatchStore();
    const engine = new PatchEngine(store, () => 1);
    engine.apply(engine.stage([writeOperation('c1', 'new.txt', 'hello\n', undefined, true)]));
    expect(store.read('new.txt')).toBe('hello\n');
    engine.apply(engine.stage([{ id: 'm1', kind: 'move_file', path: 'moved.txt', fromPath: 'new.txt', origin: 'structured' }]));
    expect(store.read('new.txt')).toBeNull();
    expect(store.read('moved.txt')).toBe('hello\n');
    engine.apply(engine.stage([{ id: 'd1', kind: 'delete_file', path: 'moved.txt', expectedRevision: revisionOf('hello\n') ?? undefined, origin: 'structured' }]));
    expect(store.read('moved.txt')).toBeNull();
  });

  it('applies a unified diff and rejects a mismatched one', () => {
    const store = new MemoryPatchStore();
    store.write('a.txt', 'one\ntwo\nthree\n');
    const engine = new PatchEngine(store, () => 1);
    const diff = '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n';
    engine.apply(engine.stage([diffOperation('d1', 'a.txt', diff, revisionOf('one\ntwo\nthree\n') ?? undefined)]));
    expect(store.read('a.txt')).toBe('one\nTWO\nthree\n');
    const bad = '--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-nope\n+yep\n';
    expect(() => engine.stage([diffOperation('d2', 'a.txt', bad)])).toThrow(/does not match/);
  });

  it('rejects path traversal', () => {
    expect(() => writeOperation('x', '../escape.txt', 'x')).toThrow(/escapes/);
  });

  it('produces previews with diffs', () => {
    const store = new MemoryPatchStore();
    store.write('a.ts', 'const a = 1;\n');
    const engine = new PatchEngine(store, () => 1);
    const set = engine.stage([writeOperation('w1', 'a.ts', 'const a = 2;\n', revisionOf('const a = 1;\n') ?? undefined)]);
    expect(set.previews[0]?.additions).toBe(1);
    expect(set.previews[0]?.unified).toContain('+const a = 2;');
    expect(set.hash.length).toBeGreaterThan(0);
  });
});
