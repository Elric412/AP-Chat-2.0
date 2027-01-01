import { describe, expect, it } from 'vitest';
import {
  applyFileEdits,
  binaryFileReason,
  describeEdits,
  normalizeVirtualPath,
  parseEditList,
  readFilePayload,
  summarizeWrite,
} from '../tools/file-ops';
import { EDIT_BATCH_MAX } from '../tools/file-ops';

describe('normalizeVirtualPath', () => {
  it('roots paths at the sandbox and collapses harmless aliases', () => {
    expect(normalizeVirtualPath('notes.md')).toEqual({ ok: true, path: 'notes.md' });
    expect(normalizeVirtualPath('/notes.md')).toEqual({ ok: true, path: 'notes.md' });
    expect(normalizeVirtualPath('./notes.md')).toEqual({ ok: true, path: 'notes.md' });
    expect(normalizeVirtualPath('/sandbox/src/app.ts')).toEqual({ ok: true, path: 'src/app.ts' });
    // A relative "sandbox/" is a directory in the filesystem, not the root.
    expect(normalizeVirtualPath('sandbox/src/app.ts')).toEqual({ ok: true, path: 'sandbox/src/app.ts' });
    expect(normalizeVirtualPath('src\\app.ts')).toEqual({ ok: true, path: 'src/app.ts' });
    expect(normalizeVirtualPath('src//app.ts')).toEqual({ ok: true, path: 'src/app.ts' });
  });

  it('refuses traversal, drives, NULs and directories by name', () => {
    for (const value of ['../secret', 'a/../../b', 'C:\\tmp\\x', 'a\0b', '', '   ', 'src/']) {
      const result = normalizeVirtualPath(value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(10);
    }
  });
});

describe('readFilePayload', () => {
  const lines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join('\n');

  it('returns a whole small file with honest metadata and no injected gutters', () => {
    const result = readFilePayload(lines, 'notes.txt');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.content).toBe(lines);
    expect(result.payload.totalLines).toBe(100);
    expect(result.payload.truncated).toBe(false);
    expect(result.payload.startLine).toBe(1);
    expect(result.payload.endLine).toBe(100);
    expect(result.payload.bytes).toBe(Buffer.byteLength(lines, 'utf8'));
  });

  it('pages by 1-based lines and points at the next window', () => {
    const result = readFilePayload(lines, 'notes.txt', 11, 5);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.content).toBe('line 11\nline 12\nline 13\nline 14\nline 15');
    expect(result.payload.startLine).toBe(11);
    expect(result.payload.endLine).toBe(15);
    expect(result.payload.truncated).toBe(true);
    expect(result.payload.nextOffset).toBe(16);
  });

  it('bounds a huge whole-file read at a line boundary', () => {
    const huge = Array.from({ length: 4000 }, (_, index) => `${index}: ${'x'.repeat(40)}`).join('\n');
    const result = readFilePayload(huge, 'huge.log', undefined, undefined, 1000);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.truncated).toBe(true);
    expect(result.payload.content.length).toBeLessThanOrEqual(1000);
    // Every returned line is complete: the cut lands on a line boundary.
    const returned = result.payload.content.split('\n');
    if (returned[returned.length - 1] === '') returned.pop();
    expect(returned.every((line) => /^\d+: x+$/.test(line))).toBe(true);
    expect(result.payload.totalLines).toBe(4000);
    expect(result.payload.nextOffset).toBe(result.payload.endLine + 1);
  });

  it('reports an out-of-range offset as an actionable error', () => {
    const result = readFilePayload(lines, 'notes.txt', 101);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('offset=100');
  });

  it('refuses binary content instead of returning replacement characters', () => {
    const result = readFilePayload('PNG\0\u0001\u0002', 'logo.png');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not a text file/i);
  });

  it('distinguishes text with emoji from binary data', () => {
    expect(binaryFileReason('hello 🌍 — 日本語')).toBeNull();
  });
});

describe('summarizeWrite', () => {
  it('distinguishes create, update and unchanged', () => {
    expect(summarizeWrite(null, 'a\nb')).toMatchObject({ created: true, unchanged: false, totalLines: 2 });
    expect(summarizeWrite('a\nb', 'a\nb')).toMatchObject({ created: false, unchanged: true, deltaBytes: 0 });
    expect(summarizeWrite('a\nb', 'a\nb\nc')).toMatchObject({ unchanged: false, deltaLines: 1 });
  });
});

describe('applyFileEdits', () => {
  it('applies edits in order and reports where each landed', () => {
    const before = ['const a = 1;', 'const b = 2;', 'export { a, b };'].join('\n');
    const parsed = parseEditList([
      { target: 'const a = 1;', replacement: 'const a = 10;' },
      { target: 'const b = 2;', replacement: 'const b = 20;' },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = applyFileEdits(before, parsed.edits);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content).toContain('const a = 10;');
    expect(result.content).toContain('const b = 20;');
    expect(result.applied.map((edit) => edit.line)).toEqual([1, 2]);
    expect(describeEdits(result.applied)).toContain('Applied 2 edits');
  });

  it('is atomic: a later failure writes nothing', () => {
    const parsed = parseEditList([
      { target: 'alpha', replacement: 'ALPHA' },
      { target: 'missing', replacement: 'x' },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = applyFileEdits('alpha beta', parsed.edits);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Edit 2 of 2');
      expect(result.error).toContain('not found');
    }
  });

  it('tolerates LF targets against a CRLF file and keeps CRLF endings', () => {
    const before = 'first\r\nsecond\r\nthird\r\n';
    const parsed = parseEditList([{ target: 'second', replacement: 'SECOND\nSECOND' }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = applyFileEdits(before, parsed.edits);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content).toBe('first\r\nSECOND\r\nSECOND\r\nthird\r\n');
  });

  it('refuses an ambiguous target with the matching lines', () => {
    const parsed = parseEditList([{ target: 'x = 1;', replacement: 'x = 2;' }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = applyFileEdits('x = 1;\nx = 1;\n', parsed.edits);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/matches 2 times|lines 1, 2/i);
  });

  it('rejects no-op and oversized batches before touching the file', () => {
    expect(parseEditList([{ target: 'a', replacement: 'a' }]).ok).toBe(false);
    expect(parseEditList([]).ok).toBe(false);
    const tooMany = Array.from({ length: EDIT_BATCH_MAX + 1 }, (_, index) => ({
      target: `t${index}`,
      replacement: `r${index}`,
    }));
    expect(parseEditList(tooMany).ok).toBe(false);
  });
});
