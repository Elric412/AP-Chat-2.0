import { describe, expect, it } from 'vitest';
import { parseAnsi, resolveAnsiColor, stripAnsi, tailTerminalBuffer } from '../lib/ansi';

describe('parseAnsi', () => {
  it('passes plain text through as a single segment', () => {
    expect(parseAnsi('hello world')).toEqual([{ text: 'hello world' }]);
    expect(parseAnsi('')).toEqual([]);
  });

  it('renders 16-color foreground and resets', () => {
    const segments = parseAnsi('\x1b[31mred\x1b[0m plain');
    expect(segments[0]).toMatchObject({ text: 'red', color: 'var(--ansi-1)' });
    expect(segments[1]).toEqual({ text: ' plain' });
  });

  it('tracks bright colors and text attributes', () => {
    const segments = parseAnsi('\x1b[1;3;4;9;91mhot\x1b[22;24m normal');
    expect(segments[0]).toMatchObject({
      text: 'hot',
      color: 'var(--ansi-9)',
      bold: true,
      italic: true,
      underline: true,
      strike: true,
    });
    expect(segments[1].bold).toBeUndefined();
    expect(segments[1].underline).toBeUndefined();
    expect(segments[1].color).toBe('var(--ansi-9)');
  });

  it('resolves 256-color and truecolor values', () => {
    expect(resolveAnsiColor(196)).toBe('rgb(255, 0, 0)');
    expect(resolveAnsiColor(232)).toBe('rgb(8, 8, 8)');
    expect(resolveAnsiColor(255)).toBe('rgb(238, 238, 238)');
    expect(resolveAnsiColor(4)).toBe('var(--ansi-4)');

    const segments = parseAnsi('\x1b[38;5;196mred\x1b[48;5;4mblue-bg\x1b[38;2;12;34;56;48;2;1;2;3mrgb\x1b[39;49mplain');
    expect(segments[0]).toMatchObject({ text: 'red', color: 'rgb(255, 0, 0)' });
    expect(segments[1]).toMatchObject({ text: 'blue-bg', backgroundColor: 'var(--ansi-4)' });
    expect(segments[2]).toMatchObject({
      text: 'rgb',
      color: 'rgb(12, 34, 56)',
      backgroundColor: 'rgb(1, 2, 3)',
    });
    expect(segments[3]).toEqual({ text: 'plain' });
  });

  it('strips cursor, erase, window and hyperlink sequences while keeping labels', () => {
    const input = '\x1b[2K\x1b[?25lhi \x1b]8;;https://example.com\x07link\x1b]8;;\x07\x1b[?25h!';
    expect(parseAnsi(input)).toEqual([{ text: 'hi link!' }]);
  });

  it('collapses carriage-return progress writes into the final line state', () => {
    expect(stripAnsi('10%\r50%\r100%\n')).toBe('100%\n');
    expect(stripAnsi('one\r\ntwo\r\n')).toBe('one\ntwo\n');
    expect(stripAnsi('status\rok')).toBe('ok');
    expect(stripAnsi('keep\r')).toBe('keep');
  });

  it('clears the current line when a carriage return is followed by erase-line', () => {
    expect(stripAnsi('old text\r\x1b[Knew')).toBe('new');
  });

  it('applies backspace to the previous character', () => {
    expect(stripAnsi('ab\bc!')).toBe('ac!');
  });

  it('merges adjacent text with identical styles to keep spans small', () => {
    const segments = parseAnsi('a\x1b[32mb\x1b[0mc');
    expect(segments).toHaveLength(3);
    const merged = parseAnsi('\x1b[32ma\x1b[32mb');
    expect(merged).toEqual([{ text: 'ab', color: 'var(--ansi-2)' }]);
  });

  it('drops an incomplete trailing escape sequence instead of leaking it', () => {
    expect(stripAnsi('done\x1b[')).toBe('done');
    expect(stripAnsi('done\x1b[38;5;')).toBe('done');
  });

  it('preserves tabs and newlines and never emits raw escape bytes', () => {
    const segments = parseAnsi('col1\tcol2\n\x1b[31mred\x1b[0m\n');
    expect(segments.map((segment) => segment.text).join('')).toBe('col1\tcol2\nred\n');
    expect(segments.some((segment) => segment.text.includes('\x1b'))).toBe(false);
  });
});

describe('tailTerminalBuffer', () => {
  it('keeps only the tail lines and reports how many were hidden', () => {
    const input = '1\n2\n3\n4\n5';
    expect(tailTerminalBuffer(input, 3)).toEqual({ text: '3\n4\n5', hiddenLines: 2 });
    expect(tailTerminalBuffer(input, 10)).toEqual({ text: input, hiddenLines: 0 });
    expect(tailTerminalBuffer('', 10)).toEqual({ text: '', hiddenLines: 0 });
  });
});
