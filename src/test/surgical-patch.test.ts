import { describe, expect, it } from 'vitest';
import { applySurgicalEdit } from '../sandbox/patch';

describe('surgical patching', () => {
  it('replaces a unique target literally, without substitution patterns', () => {
    const result = applySurgicalEdit('const a = 1;\n', 'const a = 1;', 'const a = $&;');
    expect(result.ok).toBe(true);
    expect(result.content).toBe('const a = $&;\n');
  });

  it('handles a unique multi-line target', () => {
    const content = 'function greet(name) {\n  return `hi ${name}`;\n}\n';
    const target = 'function greet(name) {\n  return `hi ${name}`;\n}';
    const result = applySurgicalEdit(content, target, 'const greet = (name) => `hi ${name}`;');
    expect(result.ok).toBe(true);
    expect(result.content).toBe('const greet = (name) => `hi ${name}`;\n');
  });

  it('refuses an ambiguous target and names the matching lines', () => {
    const content = 'const x = 1;\nconst x = 1;\nconst y = 2;';
    const result = applySurgicalEdit(content, 'const x = 1;', 'const x = 3;');
    expect(result.ok).toBe(false);
    expect(result.content).toBeUndefined();
    expect(result.error).toMatch(/matches 2 times \(lines 1, 2\)/);
    expect(result.error).toMatch(/surrounding lines/);
  });

  it('points at near matches when the target is missing', () => {
    const content = 'function greet(name) {\n  return `hi ${name}`;\n}';
    const result = applySurgicalEdit(content, 'return `hello ${name}`;', 'x');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not found/);
    expect(result.error).toMatch(/line 2: return `hi \$\{name\}`;/);
    expect(result.error).toMatch(/Read the file again/);
  });

  it('rejects an empty target instead of inserting at position zero', () => {
    const result = applySurgicalEdit('abc', '', 'x');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/empty/i);
  });
});
