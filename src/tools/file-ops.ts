/**
 * Shared file-tool semantics.
 *
 * The browser sandbox and the server sandbox each had their own read/write/edit
 * handling, so the same call could succeed on one surface and fail on the other
 * and the two returned different shapes. This module owns the parts that must
 * be identical everywhere:
 *
 *   - one path rule (rooted at the sandbox, no traversal, no NUL)
 *   - bounded reads with honest metadata instead of a silent flood
 *   - writes that say created / updated / unchanged and what changed
 *   - transactional multi-edit with CRLF tolerance and line feedback
 *
 * Nothing here touches a filesystem. The callers already own storage; a
 * function here only decides what the model should be told.
 */

import { applySurgicalEdit } from '../sandbox/patch';

/** A whole-file read is bounded; larger files are read through offset windows. */
export const READ_FILE_MAX_CHARS = 80_000;
/** Byte ceiling, independent of the character ceiling (multi-byte text differs). */
export const READ_FILE_MAX_BYTES = 80_000;
/** Per-line ceiling: one huge line must not flood a read. */
export const READ_FILE_MAX_LINE_CHARS = 2000;
/** One edit call may carry this many replacements, applied atomically. */
export const EDIT_BATCH_MAX = 20;
const MAX_PATH_CHARS = 512;
const MAX_EDIT_TARGET_CHARS = 200_000;
/** Replacement-character share that marks a decoded binary payload. */
const BINARY_REPLACEMENT_RATIO = 0.1;
const BINARY_SAMPLE_CHARS = 4_000;

export type PathCheck = { ok: true; path: string } | { ok: false; error: string };

/**
 * Normalize a model-supplied sandbox path.
 *
 * The sandbox is a rooted virtual filesystem, so `/notes.txt` and `notes.txt`
 * name the same file and `./notes.txt` must not create a second entry. A path
 * that escapes the root is refused by name rather than silently rewritten:
 * `../secret` in a model call is a bug worth surfacing.
 */
export function normalizeVirtualPath(raw: unknown): PathCheck {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, error: 'A non-empty path is required, for example "src/app.ts".' };
  }
  const input = raw.trim();
  if (input.length > MAX_PATH_CHARS) {
    return { ok: false, error: `The path is longer than ${MAX_PATH_CHARS} characters, so it was rejected. Use a shorter relative path, for example "notes.md".` };
  }
  if (input.includes('\0')) {
    return { ok: false, error: 'The path contains a NUL byte.' };
  }
  // A model that copied a Windows path is naming the same virtual entry.
  const unified = input.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(unified)) {
    return { ok: false, error: `Absolute paths are not allowed in the sandbox: "${input}". Use a path relative to the sandbox root.` };
  }

  if (unified.endsWith('/')) {
    return { ok: false, error: `"${input}" names a directory. Name a file, for example "${unified.replace(/\/+$/, '')}/notes.md".` };
  }
  // `/sandbox/x` is how the root is displayed; a relative `sandbox/x` is a
  // real directory inside it and must not be silently rewritten.
  const withoutRoot = unified.replace(/^\/+(?:sandbox\/)?/i, '');
  const segments = withoutRoot.split('/');
  if (segments.some((segment) => segment === '..')) {
    return { ok: false, error: `"${input}" escapes the sandbox root, so it was rejected. Use a path inside the sandbox, without "..", for example "notes.md".` };
  }
  const clean = segments.filter((segment) => segment.length > 0 && segment !== '.').join('/');
  if (!clean) {
    return { ok: false, error: 'The path resolves to the sandbox root, which is a directory. Name a file, for example "notes.md".' };
  }
  return { ok: true, path: clean };
}

/**
 * Why a decoded payload should not be treated as editable text, or null.
 *
 * `readFile` decodes bytes as UTF-8, so a PNG reaches the model as replacement
 * characters and a model that "edits" it corrupts the file. NUL bytes and a
 * high replacement-character share are both strong signals; ordinary text
 * (including CJK and emoji) is unaffected.
 */
export function binaryFileReason(content: string): string | null {
  if (content.includes('\0')) {
    return 'the file contains NUL bytes';
  }
  const sample = content.slice(0, BINARY_SAMPLE_CHARS);
  if (sample.length === 0) return null;
  let replacements = 0;
  for (const char of sample) {
    if (char === '\uFFFD') replacements += 1;
  }
  if (replacements / sample.length > BINARY_REPLACEMENT_RATIO) {
    return `about ${Math.round((replacements / sample.length) * 100)}% of the first ${sample.length} characters decoded as invalid UTF-8`;
  }
  return null;
}

function countLines(content: string): number {
  return content.length === 0 ? 0 : content.split('\n').length;
}

function lineAt(content: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < content.length; cursor += 1) {
    if (content.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

export interface ReadWindowOptions {
  /** 1-based first line to include. */
  offset?: number;
  /** Maximum number of lines to include. */
  limit?: number;
  /** Character ceiling for the returned lines. */
  maxChars?: number;
  /** UTF-8 byte ceiling for the returned lines. */
  maxBytes?: number;
}

export interface ReadWindow {
  /** Clipped text of each returned line, in order. */
  lines: string[];
  startLine: number;
  endLine: number;
  totalLines: number;
  /** True when lines remain after `endLine`. */
  truncated: boolean;
  /** True when a returned line was clipped by the per-line ceiling. */
  lineTruncated: boolean;
  /** 1-based first line not returned, when `truncated`. */
  nextOffset?: number;
  omittedLines: number;
  chars: number;
  bytes: number;
}

/**
 * The one line-window engine.
 *
 * `read_file` and `view_file` present different output, but they must select the
 * same lines under the same three ceilings. Both call this, so a change to a
 * ceiling or to the continuation rule cannot make one surface skip a line the
 * other returns.
 */
export function selectReadWindow(content: string, options: ReadWindowOptions = {}): ReadWindow {
  const allLines = content.length === 0 ? [] : content.split('\n');
  const totalLines = allLines.length;
  const startLine = totalLines === 0 ? 0 : Math.max(1, Math.min(Math.floor(options.offset ?? 1), totalLines));
  const maxChars = options.maxChars ?? READ_FILE_MAX_CHARS;
  const maxBytes = options.maxBytes ?? READ_FILE_MAX_BYTES;
  const maxLines = options.limit === undefined ? Infinity : Math.max(0, Math.floor(options.limit));
  const lines: string[] = [];
  let chars = 0;
  let bytes = 0;
  let lineTruncated = false;
  let index = totalLines === 0 ? 0 : startLine - 1;
  while (index < totalLines && lines.length < maxLines) {
    const clipped = clipLine(allLines[index]!);
    const cost = clipped.text.length + 1;
    const byteCost = byteLength(clipped.text) + 1;
    // The first line is always returned even when it alone exceeds a ceiling,
    // clipped by the per-line rule, so a read is never blank for real content.
    if (lines.length > 0 && (chars + cost > maxChars || bytes + byteCost > maxBytes)) break;
    lines.push(clipped.text);
    chars += cost;
    bytes += byteCost;
    lineTruncated ||= clipped.clipped;
    index += 1;
  }
  const endLine = lines.length === 0 ? startLine - 1 : startLine + lines.length - 1;
  const truncated = endLine < totalLines;
  return {
    lines,
    startLine,
    endLine,
    totalLines,
    truncated,
    lineTruncated,
    ...(truncated ? { nextOffset: endLine + 1 } : {}),
    omittedLines: Math.max(0, totalLines - endLine),
    chars,
    bytes,
  };
}

/** A required whole-number argument, or a model-readable refusal. */
export function readWholeNumber(value: unknown, name: string, fallback: number): { ok: true; value: number } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    const shown = typeof value === 'number' ? String(value) : `"${String(value)}"`;
    return { ok: false, error: `${name} must be a whole number; received ${shown}. Use an integer such as 1, not ${shown.includes('.') ? shown.split('.')[0] : 'a fraction'}.` };
  }
  return { ok: true, value: parsed };
}

export interface FileReadPayload {
  path: string;
  content: string;
  /** UTF-8 byte length of the whole file, not just the returned window. */
  bytes: number;
  /** Lines in the whole file. */
  totalLines: number;
  startLine: number;
  endLine: number;
  /** True when only part of the file is in `content`. */
  truncated: boolean;
  /** 1-based line to request next, when `truncated`. */
  nextOffset?: number;
  /** Exact lines not returned (lines after endLine). */
  omittedLines?: number;
  /** Exact bytes not returned (bytes after the returned window). */
  omittedBytes?: number;
  /** True when individual lines were clipped by the per-line ceiling. */
  lineTruncated?: boolean;
  /** Content revision this read refers to; a later write invalidates it. */
  revision?: string;
}

export type FileReadOutcome =
  | { ok: true; payload: FileReadPayload }
  | { ok: false; error: string };

export function contentRevision(content: string): string {
  let h = 2166136261;
  for (let i = 0; i < content.length; i += 1) { h ^= content.charCodeAt(i); h = Math.imul(h, 16777619); }
  return `${content.length}:${(h >>> 0).toString(36)}`;
}

function clipLine(line: string): { text: string; clipped: boolean } {
  if (line.length <= READ_FILE_MAX_LINE_CHARS) return { text: line, clipped: false };
  return { text: `${line.slice(0, READ_FILE_MAX_LINE_CHARS)} …[line truncated at ${READ_FILE_MAX_LINE_CHARS} chars]`, clipped: true };
}

/**
 * Build the bounded read result.
 *
 * Three independent ceilings hold on every read: requested lines, total
 * bytes (80,000 UTF-8 bytes), and characters (80,000 legacy default), plus a
 * per-line ceiling. A truncated read reports exact omitted lines/bytes and a
 * continuation offset; it never returns a blank result for existing content.
 * Reads are exact apart from per-line clipping, which is flagged.
 */
export function readFilePayload(
  content: string,
  rawPath: unknown,
  offset?: unknown,
  limit?: unknown,
  maxChars: number = READ_FILE_MAX_CHARS,
): FileReadOutcome {
  const pathCheck = normalizeVirtualPath(rawPath);
  if (!pathCheck.ok) return { ok: false, error: pathCheck.error };
  const path = pathCheck.path;
  const binary = binaryFileReason(content);
  if (binary) {
    return {
      ok: false,
      error: `"${path}" is not a text file (${binary}). It cannot be read or edited as text. Use run_code to inspect or transform it as bytes.`,
    };
  }
  const totalBytes = byteLength(content);
  const revision = contentRevision(content);
  const totalLines = countLines(content);
  const wantsWindow = offset !== undefined || limit !== undefined;
  const byteCeiling = Math.min(maxChars, READ_FILE_MAX_BYTES);

  // A fractional or malformed offset/limit used to be floored, which silently
  // changed the lines returned. It is refused instead.
  const offsetCheck = readWholeNumber(offset, 'offset', 1);
  if (!offsetCheck.ok) return { ok: false, error: `${offsetCheck.error} Read it from nextOffset of the previous result.` };
  const limitCheck = readWholeNumber(limit, 'limit', 500);
  if (!limitCheck.ok) return { ok: false, error: limitCheck.error };

  if (totalLines === 0) {
    return { ok: true, payload: { path, content: '', bytes: 0, totalLines: 0, startLine: 0, endLine: 0, truncated: false, revision } };
  }
  if (wantsWindow && offsetCheck.value > totalLines) {
    return { ok: false, error: `offset ${offsetCheck.value} is past the end of "${path}" (${totalLines} line${totalLines === 1 ? '' : 's'}). Use offset=${totalLines} to read the last line.` };
  }

  const window = selectReadWindow(content, {
    offset: wantsWindow ? Math.max(1, offsetCheck.value) : 1,
    limit: wantsWindow ? Math.max(1, limitCheck.value) : undefined,
    maxChars,
    maxBytes: byteCeiling,
  });
  const body = window.lines.join('\n');
  const deliveredBytes = byteLength(body);
  return {
    ok: true,
    payload: {
      path, content: body, bytes: totalBytes, totalLines,
      startLine: window.startLine, endLine: window.endLine,
      truncated: window.truncated || window.lineTruncated,
      ...(window.nextOffset !== undefined ? { nextOffset: window.nextOffset, omittedLines: window.omittedLines } : {}),
      ...(totalBytes > deliveredBytes ? { omittedBytes: totalBytes - deliveredBytes } : {}),
      ...(window.lineTruncated ? { lineTruncated: true } : {}),
      revision,
    },
  };
}

export function byteLength(content: string): number {
  return typeof TextEncoder !== 'undefined'
    ? new TextEncoder().encode(content).length
    : Buffer.byteLength(content, 'utf8');
}

export interface FileWriteSummary {
  created: boolean;
  unchanged: boolean;
  bytes: number;
  totalLines: number;
  deltaBytes: number;
  deltaLines: number;
}

/** What changed in a full-file write. `previous === null` means it is new. */
export function summarizeWrite(previous: string | null, content: string): FileWriteSummary {
  const bytes = byteLength(content);
  const totalLines = countLines(content);
  if (previous === null) {
    return { created: true, unchanged: false, bytes, totalLines, deltaBytes: bytes, deltaLines: totalLines };
  }
  const previousBytes = byteLength(previous);
  const previousLines = countLines(previous);
  return {
    created: false,
    unchanged: previous === content,
    bytes,
    totalLines,
    deltaBytes: bytes - previousBytes,
    deltaLines: totalLines - previousLines,
  };
}

/**
 * Apply a list of unique replacements atomically.
 *
 * Each edit sees the result of the previous one, so a later target may refer to
 * text an earlier edit introduced. If any edit fails, NOTHING is written: a
 * partially applied batch is how a file ends up in a state the model never
 * described and cannot reason about.
 */
export interface FileEdit {
  target: string;
  replacement: string;
}

export interface AppliedEdit {
  /** 1-based position of this edit in the call. */
  edit: number;
  /** 1-based line where the target started when this edit was applied. */
  line: number;
  removedLines: number;
  addedLines: number;
  /** First line of the target, trimmed, for the result summary. */
  preview: string;
}

export type EditBatchOutcome =
  | { ok: true; content: string; applied: AppliedEdit[]; notes: string[] }
  | { ok: false; error: string };

export function parseEditList(raw: unknown): { ok: true; edits: FileEdit[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'Provide at least one edit as {target, replacement}.' };
  }
  if (raw.length > EDIT_BATCH_MAX) {
    return { ok: false, error: `At most ${EDIT_BATCH_MAX} edits are allowed in one call; got ${raw.length}.` };
  }
  const edits: FileEdit[] = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `Edit ${index + 1} must be an object with "target" and "replacement".` };
    }
    const record = entry as Record<string, unknown>;
    const target = typeof record.target === 'string' ? record.target : '';
    const replacement = typeof record.replacement === 'string' ? record.replacement : '';
    if (target.length === 0) {
      return { ok: false, error: `Edit ${index + 1} has an empty "target". Copy the exact existing text to replace.` };
    }
    if (target.length > MAX_EDIT_TARGET_CHARS) {
      return { ok: false, error: `Edit ${index + 1} has a target larger than ${MAX_EDIT_TARGET_CHARS} characters.` };
    }
    if (replacement === target) {
      return { ok: false, error: `Edit ${index + 1} would change nothing: "replacement" is identical to "target".` };
    }
    edits.push({ target, replacement });
  }
  return { ok: true, edits };
}

/** Common prefix length; used to locate the span an edit replaced. */
function commonPrefix(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return index;
}

/**
 * The span an edit actually replaced.
 *
 * A common prefix alone is not enough: a same-length replacement (`abc` →
 * `axc`) has a shared suffix too, and slicing by length alone produced an empty
 * span, so the result reported "0 lines → 0 lines" for a one-line change.
 */
function changedSpans(before: string, after: string): { at: number; removed: string; added: string } {
  const at = commonPrefix(before, after);
  const limit = Math.min(before.length - at, after.length - at);
  let suffix = 0;
  while (
    suffix < limit &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  return {
    at,
    removed: before.slice(at, before.length - suffix),
    added: after.slice(at, after.length - suffix),
  };
}

function countNewlinesIn(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

function crlfTolerantEdit(content: string, target: string, replacement: string): { ok: boolean; content?: string; error?: string } {
  // Keep the file's line-ending convention even when the target itself has no
  // newline: inserting "a\nb" into a CRLF file otherwise leaves it mixed.
  const crlfFile = content.includes('\r\n');
  const replacementForFile = crlfFile && !replacement.includes('\r\n')
    ? replacement.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
    : replacement;
  const exact = applySurgicalEdit(content, target, replacementForFile);
  if (exact.ok || !crlfFile) return exact;

  // The model read the file through a decoder (or wrote its target by hand) and
  // used LF while the file uses CRLF. Exact matching is still tried first; this
  // fallback maps the LF match back onto the original bytes.
  const lfContent = content.replace(/\r\n/g, '\n');
  const lfTarget = target.replace(/\r\n/g, '\n');
  const at = lfContent.indexOf(lfTarget);
  if (at === -1 || lfContent.indexOf(lfTarget, at + 1) !== -1) {
    // Re-run on the normalized text so the error names the real ambiguity or
    // offers near-match hints instead of reporting a plain miss.
    return applySurgicalEdit(lfContent, lfTarget, replacement.replace(/\r\n/g, '\n'));
  }
  const newlinesBefore = countNewlinesIn(lfContent.slice(0, at));
  const originalIndex = at + newlinesBefore;
  const originalLength = lfTarget.length + countNewlinesIn(lfTarget);
  const originalSlice = content.slice(originalIndex, originalIndex + originalLength);
  if (originalSlice.replace(/\r\n/g, '\n') !== lfTarget) {
    return exact;
  }
  return {
    ok: true,
    content: content.slice(0, originalIndex) + replacementForFile + content.slice(originalIndex + originalLength),
  };
}

export function applyFileEdits(existing: string, edits: readonly FileEdit[]): EditBatchOutcome {
  if (edits.length === 0) return { ok: false, error: 'No edits were provided.' };
  let working = existing;
  const applied: AppliedEdit[] = [];
  const notes: string[] = [];

  for (const [index, edit] of edits.entries()) {
    const before = working;
    const edited = crlfTolerantEdit(before, edit.target, edit.replacement);
    if (!edited.ok) {
      return {
        ok: false,
        error: `Edit ${index + 1} of ${edits.length} was rejected, so no edits were written.\n${edited.error ?? 'The target was not found.'}`,
      };
    }
    const after = edited.content ?? before;
    if (after === before) {
      notes.push(`Edit ${index + 1} changed nothing and was skipped.`);
      continue;
    }
    const { at, removed, added } = changedSpans(before, after);
    const previewLine = edit.target.split('\n').find((line) => line.trim().length > 0) ?? edit.target;
    applied.push({
      edit: index + 1,
      line: lineAt(before, at),
      removedLines: countLines(removed),
      addedLines: countLines(added),
      preview: previewLine.trim().slice(0, 120),
    });
    working = after;
  }

  if (applied.length === 0) {
    return { ok: false, error: 'Every edit would have changed nothing. Read the file again and change the target or replacement.' };
  }
  return { ok: true, content: working, applied, notes };
}

/**
 * Truncate long tool output at a line boundary, stating exactly what is missing.
 * Silent slicing is how a model concludes it saw the end of a failure log.
 */
export function clipText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const head = text.slice(0, limit);
  const newline = head.lastIndexOf('\n');
  const cut = newline > limit * 0.6 ? newline : limit;
  return {
    text: `${text.slice(0, cut)}\n…[truncated ${text.length - cut} of ${text.length} characters]`,
    truncated: true,
  };
}

/** One-line summary of an applied batch, for the tool result the model reads. */
export function describeEdits(applied: readonly AppliedEdit[]): string {
  if (applied.length === 1) {
    const edit = applied[0]!;
    return `Replaced ${edit.removedLines} line${edit.removedLines === 1 ? '' : 's'} with ${edit.addedLines} at line ${edit.line}.`;
  }
  return `Applied ${applied.length} edits: ${applied
    .map((edit) => `#${edit.edit} at line ${edit.line} (${edit.removedLines}→${edit.addedLines} lines)`)
    .join(', ')}.`;
}
