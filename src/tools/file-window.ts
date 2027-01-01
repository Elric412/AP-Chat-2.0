/**
 * Windowed file reading — the canonical `view_file` primitive.
 *
 * Reading a megabyte file whole both floods the transcript and forces the
 * runtime to spill it. `view_file` pages by 1-based line numbers instead:
 * the model reads the slice it needs and advances `offset` until the footer
 * says there is nothing left. Line numbers are part of the output so an
 * `edit_file` target can be copied back verbatim.
 *
 * Pure and surface-agnostic: the browser sandbox dispatcher and the server
 * executor both call this, so a window reads identically everywhere.
 */

import { READ_FILE_MAX_CHARS, readWholeNumber, selectReadWindow } from './file-ops';

export interface FileWindowResult {
  output: string;
  isError: boolean;
}

/** Lines returned when the model does not ask for a specific window. */
export const VIEW_FILE_DEFAULT_LINES = 200;
/** Hard ceiling: one call can never request a re-creation of the problem. */
export const VIEW_FILE_MAX_LINES = 1000;
/** Total output ceiling for one window, independent of the line count. */
export const VIEW_FILE_MAX_CHARS = READ_FILE_MAX_CHARS;

/**
 * Format a line-numbered window of `content`.
 *
 * `rawOffset` is the 1-based first line to show; `rawLimit` the maximum
 * number of lines. Out-of-range offsets are actionable errors, not empty
 * successes, so the model can self-correct on the next call.
 */
export function viewFileWindow(
  content: string,
  path: string,
  rawOffset?: unknown,
  rawLimit?: unknown,
): FileWindowResult {
  const total = content.length === 0 ? 0 : content.split('\n').length;

  if (total === 0) {
    return { output: `${path} exists but is empty (0 lines).`, isError: false };
  }

  // Fractional or malformed offsets used to be floored, which silently changed
  // the window. They are refused with the value that was sent.
  const offsetCheck = readWholeNumber(rawOffset, 'offset', 1);
  if (!offsetCheck.ok) return { output: offsetCheck.error, isError: true };
  const limitCheck = readWholeNumber(rawLimit, 'limit', VIEW_FILE_DEFAULT_LINES);
  if (!limitCheck.ok) return { output: limitCheck.error, isError: true };
  const offset = offsetCheck.value;
  const limit = Math.min(VIEW_FILE_MAX_LINES, Math.max(1, limitCheck.value));

  if (offset > total) {
    return {
      output: `offset ${offset} is past the end of ${path} (${total} line${total === 1 ? '' : 's'}). Call view_file again with offset=${total} to read the last lines.`,
      isError: true,
    };
  }

  const start = Math.max(1, offset);
  // Same window engine as `read_file`: identical ceilings, clipping and
  // continuation rule, only the rendering differs.
  const window = selectReadWindow(content, { offset: start, limit, maxChars: VIEW_FILE_MAX_CHARS });
  const end = window.endLine;
  const gutter = String(Math.max(end, start)).length;
  const body = window.lines
    .map((line, index) => `${String(start + index).padStart(gutter, ' ')} | ${line}`)
    .join('\n');

  const header = `${path} — lines ${start}–${end} of ${total}`;
  const parts = [header, '', body];
  if (end < total) {
    parts.push('', `[Lines ${end + 1}–${total} not shown. Call view_file with offset=${end + 1} to continue.]`);
  }
  return { output: parts.join('\n'), isError: false };
}
