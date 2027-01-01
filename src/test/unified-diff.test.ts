import { describe, expect, it } from 'vitest';

import {
  createUnifiedDiff,
  diffRowsFromUnified,
  parseUnifiedDiff,
} from '../engine/unified-diff';

describe('unified diff', () => {
  it('returns null when the file did not change', () => {
    expect(createUnifiedDiff('a.txt', 'same\n', 'same\n')).toBeNull();
  });

  it('produces additions, removals and real line numbers', () => {
    const diff = createUnifiedDiff(
      'src/a.ts',
      'one\ntwo\nthree\n',
      'one\nTWO\nthree\nfour\n',
    );
    expect(diff).not.toBeNull();
    if (!diff) return;

    expect(diff.path).toBe('src/a.ts');
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(1);
    expect(diff.unified).toContain('--- a/src/a.ts');
    expect(diff.unified).toContain('+++ b/src/a.ts');
    expect(diff.unified).toContain('-two');
    expect(diff.unified).toContain('+TWO');
    expect(diff.unified).toContain('+four');

    const removed = diff.lines.find((line) => line.type === 'removed');
    expect(removed?.oldLine).toBe(2);
    const added = diff.lines.find((line) => line.type === 'added' && line.text === 'four');
    expect(added?.newLine).toBe(4);
  });

  it('treats a new file as a pure addition, with no phantom removals', () => {
    const diff = createUnifiedDiff('new.html', '', '<h1>Hi</h1>\n');
    expect(diff).not.toBeNull();
    expect(diff?.deletions).toBe(0);
    expect(diff?.additions).toBe(1);
  });

  it('degrades a very large file to a bounded whole-file diff', () => {
    const before = Array.from({ length: 4500 }, (_, index) => `old ${index}`).join('\n');
    const after = `${before}\nnew line`;
    const diff = createUnifiedDiff('huge.txt', before, after);
    expect(diff?.truncated).toBe(true);
    expect(diff?.additions).toBe(1);
    expect(diff?.deletions).toBe(0);
  });

  it('parses counts and paths from a producer-provided diff', () => {
    const parsed = parseUnifiedDiff(
      [
        '--- a/lib/x.ts',
        '+++ b/lib/x.ts',
        '@@ -1,2 +1,2 @@',
        '-a',
        '+b',
        ' c',
      ].join('\n'),
    );
    expect(parsed.path).toBe('lib/x.ts');
    expect(parsed.additions).toBe(1);
    expect(parsed.deletions).toBe(1);
  });

  it('numbers rows for the viewer from the hunk header', () => {
    const rows = diffRowsFromUnified(
      [
        '--- a/x',
        '+++ b/x',
        '@@ -10,2 +10,3 @@',
        ' context',
        '-old',
        '+new',
        '+extra',
      ].join('\n'),
    );

    expect(rows).toEqual([
      { prefix: ' ', text: 'context', oldLine: 10, newLine: 10 },
      { prefix: '-', text: 'old', oldLine: 11, newLine: null },
      { prefix: '+', text: 'new', oldLine: null, newLine: 11 },
      { prefix: '+', text: 'extra', oldLine: null, newLine: 12 },
    ]);
  });
});
