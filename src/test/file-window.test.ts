// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
  viewFileWindow,
  VIEW_FILE_DEFAULT_LINES,
  VIEW_FILE_MAX_LINES,
} from '../tools/file-window';

const LINES = Array.from({ length: 512 }, (_, i) => `line ${i + 1}`).join('\n');

describe('view_file windowing', () => {
  it('returns the requested 1-based window with line numbers', () => {
    const view = viewFileWindow(LINES, 'src/app.ts', 41, 20);
    expect(view.isError).toBe(false);
    expect(view.output).toContain('src/app.ts — lines 41–60 of 512');
    expect(view.output).toContain('41 | line 41');
    expect(view.output).toContain('60 | line 60');
    expect(view.output).not.toContain('40 | line 40');
    expect(view.output).not.toContain('61 | line 61');
  });

  it('defaults to offset 1 and the standard window size', () => {
    const view = viewFileWindow(LINES, 'a.txt');
    expect(view.output).toContain('lines 1–200 of 512');
    expect(view.output).toContain('1 | line 1');
    expect(VIEW_FILE_DEFAULT_LINES).toBe(200);
  });

  it('keeps a footer pointer to the next window and none at EOF', () => {
    const middle = viewFileWindow(LINES, 'a.txt', 1, 10);
    expect(middle.output).toContain('[Lines 11–512 not shown. Call view_file with offset=11 to continue.]');

    const last = viewFileWindow(LINES, 'a.txt', 500, 1000);
    expect(last.output).toContain('lines 500–512 of 512');
    expect(last.output).not.toContain('not shown');
  });

  it('reports an out-of-range offset as an actionable error', () => {
    const view = viewFileWindow(LINES, 'a.txt', 513);
    expect(view.isError).toBe(true);
    expect(view.output).toContain('offset 513 is past the end of a.txt (512 lines)');
  });

  it('handles empty and single-line files', () => {
    expect(viewFileWindow('', 'empty.txt')).toEqual({
      output: 'empty.txt exists but is empty (0 lines).',
      isError: false,
    });
    const single = viewFileWindow('only', 'one.txt', 1, 10);
    expect(single.isError).toBe(false);
    expect(single.output).toContain('lines 1–1 of 1');
    expect(single.output).toContain('1 | only');
  });

  it('clamps the limit to the hard ceiling', () => {
    const longFile = Array.from({ length: VIEW_FILE_MAX_LINES + 100 }, (_, i) => `line ${i + 1}`).join('\n');
    const view = viewFileWindow(longFile, 'a.txt', 1, 100_000);
    expect(view.output).toContain(`lines 1–${VIEW_FILE_MAX_LINES} of ${VIEW_FILE_MAX_LINES + 100}`);
    expect(view.output).toContain(`Call view_file with offset=${VIEW_FILE_MAX_LINES + 1} to continue`);
  });

  it('truncates a single over-long line instead of flooding the window', () => {
    const long = `${'x'.repeat(3000)}\nsecond`;
    const view = viewFileWindow(long, 'big.txt', 1, 10);
    expect(view.isError).toBe(false);
    expect(view.output).toContain('line truncated at 2000 chars');
    expect(view.output.length).toBeLessThan(2500);
  });
});
