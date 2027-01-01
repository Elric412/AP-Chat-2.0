/**
 * Unified diff generation for real file modifications.
 *
 * The sandbox tools compute these before/after values themselves, so a diff in
 * the UI is always the difference between what was on disk and what the tool
 * actually wrote — never a decorative example.
 *
 * The line diff is a plain LCS over lines, capped so a huge generated file
 * cannot freeze the tab. When the cap is hit the diff degrades to a whole-file
 * replacement and says so via `truncated`.
 */

export interface DiffLine {
  type: 'context' | 'added' | 'removed';
  text: string;
  /** 1-based line number in the old file, or null for an added line. */
  oldLine: number | null;
  /** 1-based line number in the new file, or null for a removed line. */
  newLine: number | null;
}

export interface FileDiff {
  path: string;
  lines: DiffLine[];
  additions: number;
  deletions: number;
  /** Ready-to-copy unified diff text (headers + one hunk). */
  unified: string;
  /** True when the file was too large to diff line-by-line. */
  truncated: boolean;
}

/** Above this many lines, compare whole files instead of every pair. */
const MAX_DIFF_LINES = 4000;

/** Above this many cells, the LCS table is too large to build in a tab. */
const MAX_LCS_CELLS = 1_500_000;

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  // A trailing newline terminates the last line; it is not an extra blank line.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function wholeFileDiff(
  path: string,
  before: string,
  after: string,
  truncated: boolean,
): FileDiff | null {
  if (before === after) return null;
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const lines: DiffLine[] = [
    ...oldLines.map((text, index) => ({
      type: 'removed' as const,
      text,
      oldLine: index + 1,
      newLine: null,
    })),
    ...newLines.map((text, index) => ({
      type: 'added' as const,
      text,
      oldLine: null,
      newLine: index + 1,
    })),
  ];
  return finish(path, lines, oldLines.length, newLines.length, truncated);
}

const CONTEXT_AROUND_LARGE_CHANGE = 3;

/**
 * For files too large to LCS, compare the common prefix/suffix and show only the
 * changed middle plus a little context. Counts stay truthful (unlike marking the
 * whole file added) and the work stays linear.
 */
function largeFileDiff(path: string, oldLines: string[], newLines: string[]): FileDiff | null {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  if (oldEnd === prefix && newEnd === prefix) return null;

  const contextStart = Math.max(0, prefix - CONTEXT_AROUND_LARGE_CHANGE);
  const contextEndOld = Math.min(oldLines.length, oldEnd + CONTEXT_AROUND_LARGE_CHANGE);
  const lines: DiffLine[] = [];

  for (let index = contextStart; index < prefix; index += 1) {
    lines.push({ type: 'context', text: oldLines[index], oldLine: index + 1, newLine: index + 1 });
  }
  for (let index = prefix; index < oldEnd; index += 1) {
    lines.push({ type: 'removed', text: oldLines[index], oldLine: index + 1, newLine: null });
  }
  for (let index = prefix; index < newEnd; index += 1) {
    lines.push({ type: 'added', text: newLines[index], oldLine: null, newLine: index + 1 });
  }
  for (let index = oldEnd; index < contextEndOld; index += 1) {
    lines.push({
      type: 'context',
      text: oldLines[index],
      oldLine: index + 1,
      newLine: newEnd + (index - oldEnd) + 1,
    });
  }

  return finish(path, lines, oldLines.length, newLines.length, true);
}

function finish(
  path: string,
  lines: DiffLine[],
  oldCount: number,
  newCount: number,
  truncated: boolean,
): FileDiff {
  const additions = lines.filter((line) => line.type === 'added').length;
  const deletions = lines.filter((line) => line.type === 'removed').length;
  const header = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${oldCount === 0 ? 0 : 1},${oldCount} +${newCount === 0 ? 0 : 1},${newCount} @@`,
  ];
  const body = lines.map((line) => {
    if (line.type === 'added') return `+${line.text}`;
    if (line.type === 'removed') return `-${line.text}`;
    return ` ${line.text}`;
  });
  return {
    path,
    lines,
    additions,
    deletions,
    unified: [...header, ...body].join('\n'),
    truncated,
  };
}

/**
 * Build a unified diff between two file states. Returns null when nothing
 * changed, so callers never attach an empty diff to a tool result.
 */
export function createUnifiedDiff(path: string, before: string, after: string): FileDiff | null {
  if (before === after) return null;

  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  // A file that did not exist before is an addition, not 0-line LCS work.
  if (oldLines.length === 0) {
    return wholeFileDiff(path, before, after, false);
  }

  if (
    oldLines.length > MAX_DIFF_LINES ||
    newLines.length > MAX_DIFF_LINES ||
    oldLines.length * newLines.length > MAX_LCS_CELLS
  ) {
    return largeFileDiff(path, oldLines, newLines);
  }

  const m = oldLines.length;
  const n = newLines.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = oldLines[i] === newLines[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      lines.push({ type: 'context', text: oldLines[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ type: 'removed', text: oldLines[i], oldLine: i + 1, newLine: null });
      i += 1;
    } else {
      lines.push({ type: 'added', text: newLines[j], oldLine: null, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    lines.push({ type: 'removed', text: oldLines[i], oldLine: i + 1, newLine: null });
    i += 1;
  }
  while (j < n) {
    lines.push({ type: 'added', text: newLines[j], oldLine: null, newLine: j + 1 });
    j += 1;
  }

  return finish(path, lines, m, n, false);
}

const DIFF_PATH = /^(?:---|\+\+\+) [ab]\/(.+)$/;
const HUNK = /^@@ /;

export interface ParsedDiff {
  path: string;
  additions: number;
  deletions: number;
}

/**
 * Read back a diff that arrived as a string (e.g. a tool result persisted by a
 * different runtime) without re-running the diff. The viewer uses this so it
 * never has to trust the producer's counts.
 */
export function parseUnifiedDiff(diff: string, fallbackPath = 'file'): ParsedDiff {
  let path = fallbackPath;
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    const pathMatch = DIFF_PATH.exec(line);
    if (pathMatch && path === fallbackPath) path = pathMatch[1];
    if (HUNK.test(line)) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { path, additions, deletions };
}

export interface DiffRow {
  prefix: ' ' | '+' | '-';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

/**
 * Turn unified diff text into numbered rows for the viewer. Unknown lines are
 * kept as context so a malformed diff still shows what it contains.
 */
export function diffRowsFromUnified(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const raw of diff.split('\n')) {
    if (raw.startsWith('--- ') || raw.startsWith('+++ ')) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;

    if (raw.startsWith('+')) {
      rows.push({ prefix: '+', text: raw.slice(1), oldLine: null, newLine });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      rows.push({ prefix: '-', text: raw.slice(1), oldLine, newLine: null });
      oldLine += 1;
    } else if (raw.startsWith(' ') || raw.length === 0) {
      rows.push({
        prefix: ' ',
        text: raw.startsWith(' ') ? raw.slice(1) : raw,
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}
