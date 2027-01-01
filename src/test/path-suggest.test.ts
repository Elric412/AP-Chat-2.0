import { describe, expect, it } from 'vitest';
import { foldPath, pathSuggestionHint, suggestPaths } from '../tools/path-suggest';

describe('path lookup resilience', () => {
  it('folds invisible differences without changing the file system', () => {
    expect(foldPath('Cafe\u0301.txt')).toBe(foldPath('Café.txt'));
    expect(foldPath('a\u00A0b.md')).toBe('a b.md');
    expect(foldPath('it\u2019s.md')).toBe("it's.md");
    expect(foldPath('./src//app.ts')).toBe('src/app.ts');
  });

  it('suggests an exact folded match first', () => {
    const existing = ['café.md', 'notes.md'];
    expect(suggestPaths('Cafe\u0301.md', existing)[0]).toBe('café.md');
  });

  it('suggests a contained path only when the requested path is part of it', () => {
    const existing = ['src/app.ts', 'src/app.test.ts', 'readme.md'];
    expect(suggestPaths('app.ts', existing)).toContain('src/app.ts');
    expect(suggestPaths('totally-unrelated.rs', existing)).toEqual([]);
  });

  it('never suggests the same path back and is bounded', () => {
    const existing = ['a.ts', 'src/a.ts', 'lib/a.ts', 'x/a.ts'];
    const suggestions = suggestPaths('a.ts', existing);
    expect(suggestions).not.toContain('a.ts');
    expect(suggestions.length).toBeLessThanOrEqual(3);
  });

  it('produces an actionable hint, or nothing at all', () => {
    expect(pathSuggestionHint('nope.md', ['readme.md'])).toBe('');
    expect(pathSuggestionHint('readme.mdx', ['readme.md'])).toContain('Did you mean');
  });
});
