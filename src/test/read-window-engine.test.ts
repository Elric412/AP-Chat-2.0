// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { readFilePayload, selectReadWindow, READ_FILE_MAX_CHARS } from '../tools/file-ops';
import { viewFileWindow } from '../tools/file-window';

const documents = 'alpha\nbravo\ncharlie\ndelta\n';

describe('shared read window', () => {
  it('selects the same lines for a window and for a whole-file read', () => {
    const whole = readFilePayload(documents, 'doc.txt');
    expect(whole.ok).toBe(true);
    if (!whole.ok) return;
    const window = selectReadWindow(documents, { offset: 1 });
    expect(window.lines).toEqual(whole.payload.content.split('\n'));
    expect(window.endLine).toBe(whole.payload.endLine);
    expect(window.totalLines).toBe(whole.payload.totalLines);
  });

  it('reports the continuation line both surfaces would use', () => {
    const first = selectReadWindow(documents, { offset: 1, limit: 2 });
    expect(first.lines).toEqual(['alpha', 'bravo']);
    expect(first.nextOffset).toBe(3);
    // The trailing newline is a line, so 5 lines exist and 3 remain.
    expect(first.omittedLines).toBe(3);
    const next = selectReadWindow(documents, { offset: first.nextOffset });
    expect(next.lines[0]).toBe('charlie');
  });

  it('applies one character ceiling to both surfaces', () => {
    const line = 'x'.repeat(40);
    const content = Array.from({ length: 5 }, () => line).join('\n');
    const window = selectReadWindow(content, { maxChars: 100 });
    expect(window.lines.length).toBeGreaterThan(0);
    expect(window.chars).toBeLessThanOrEqual(100);
    const read = readFilePayload(content, 'big.txt', undefined, undefined, 100);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.payload.content.split('\n').length).toBe(window.lines.length);
    expect(read.payload.truncated).toBe(true);
  });

  it('always returns the first line, clipped, when it alone exceeds the ceiling', () => {
    const window = selectReadWindow('y'.repeat(READ_FILE_MAX_CHARS * 2), {});
    expect(window.lines).toHaveLength(1);
    expect(window.lineTruncated).toBe(true);
    expect(window.endLine).toBe(1);
  });

  it('refuses a fractional offset instead of flooring it', () => {
    const read = readFilePayload(documents, 'doc.txt', 2.5);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toContain('whole number');

    const view = viewFileWindow(documents, 'doc.txt', 2.5);
    expect(view.isError).toBe(true);
    expect(view.output).toContain('whole number');
  });

  it('refuses a fractional limit on view_file', () => {
    const view = viewFileWindow(documents, 'doc.txt', 1, 1.5);
    expect(view.isError).toBe(true);
    expect(view.output).toContain('whole number');
  });

  it('keeps view_file and read_file line ranges aligned', () => {
    const content = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
    const view = viewFileWindow(content, 'doc.txt', 10, 5);
    expect(view.isError).toBe(false);
    expect(view.output).toContain('lines 10–14 of 50');
    const read = readFilePayload(content, 'doc.txt', 10, 5);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.payload.startLine).toBe(10);
    expect(read.payload.endLine).toBe(14);
    expect(read.payload.content.split('\n')).toEqual(
      Array.from({ length: 5 }, (_, i) => `line ${i + 10}`),
    );
  });
});
