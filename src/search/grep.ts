/**
 * Exhaustive exact search (workspace_grep).
 *
 * This engine answers "every occurrence in this declared scope" or explicitly
 * says it could not. A limit, timeout, cancellation, unreadable file or
 * oversized file turns coverage into "limited" — never silently into a
 * successful exhaustive result.
 */

import os from 'node:os';
import type { GrepLimits, GrepReport, GrepRequest, SearchError, SearchMatch, IndexFreshness } from './types';
import { WorkspaceRoot } from './workspace';
import { looksBinary, readTraversedFile, scanWorkspace, type TraversedFile } from './traversal';
import {
  compileMatcher,
  computeLineStartBytes,
  lineIndexForOffset,
  SearchValidationError,
  type CompiledMatcher,
  type RawMatch,
} from './matchers';

export const DEFAULT_GREP_LIMITS: Required<Omit<GrepLimits, 'contextLines'>> & { contextLines: number } = {
  maxMatches: 5_000,
  maxOutputBytes: 4_000_000,
  maxFiles: 50_000,
  maxBytesScanned: 200_000_000,
  maxFileBytes: 2_000_000,
  maxLineLength: 2_000,
  timeoutMs: 30_000,
  contextLines: 0,
  maxMatchesPerFile: 1_000,
};

export interface GrepCount {
  path: string;
  count: number;
}

interface SharedState {
  matches: SearchMatch[];
  counts: GrepCount[];
  filesMatched: number;
  filesScanned: number;
  matchesFound: number;
  bytesScanned: number;
  outputBytes: number;
  truncated: boolean;
  cancelled: boolean;
  timedOut: boolean;
  errors: SearchError[];
  skipped: { binary: number; tooLarge: number; ignored: number; symlink: number };
}

function isStop(state: SharedState, signal: AbortSignal | undefined, deadline: number): boolean {
  if (signal?.aborted) {
    state.cancelled = true;
    return true;
  }
  if (Date.now() > deadline) {
    state.timedOut = true;
    return true;
  }
  return false;
}

export async function runGrep(root: WorkspaceRoot, request: GrepRequest): Promise<GrepReport> {
  const started = Date.now();
  const limits = {
    ...DEFAULT_GREP_LIMITS,
    ...(request.limits ?? {}),
    maxFileBytes: request.limits?.maxFileBytes ?? root.maxFileBytes,
  };
  const state: SharedState = {
    matches: [],
    counts: [],
    filesMatched: 0,
    filesScanned: 0,
    matchesFound: 0,
    bytesScanned: 0,
    outputBytes: 0,
    truncated: false,
    cancelled: false,
    timedOut: false,
    errors: [],
    skipped: { binary: 0, tooLarge: 0, ignored: 0, symlink: 0 },
  };

  let matcher: CompiledMatcher;
  try {
    matcher = compileMatcher({
      patterns: request.patterns,
      mode: request.mode,
      caseSensitive: request.caseSensitive,
      wholeWord: request.wholeWord,
      unicodeWord: request.unicodeWord,
      multiline: request.multiline,
      regexFlags: request.regexFlags,
    });
  } catch (error) {
    const message = error instanceof SearchValidationError ? error.message : error instanceof Error ? error.message : String(error);
    return {
      matches: [],
      filesVisited: 0,
      filesMatched: 0,
      filesScanned: 0,
      matchesFound: 0,
      elapsedMs: Date.now() - started,
      bytesScanned: 0,
      complete: false,
      truncated: false,
      cancelled: false,
      coverage: 'limited',
      timedOut: false,
      searchMode: 'grep',
      scope: request.path ?? '.',
      freshness: 'unavailable',
      errors: [{ path: null, code: 'invalid_pattern', message }],
      skipped: state.skipped,
      counts: [],
    };
  }

  const deadline = started + Math.max(1, limits.timeoutMs);
  const scan = await scanWorkspace(root, {
    includeGlobs: request.includeGlobs,
    excludeGlobs: request.excludeGlobs,
    extensions: request.extensions,
    includePaths: request.path ? [request.path] : request.includePaths,
    excludePaths: request.excludePaths,
    includeHidden: request.includeHidden,
    useGitignore: request.useGitignore,
    followSymlinks: request.followSymlinks,
    maxFiles: limits.maxFiles,
    maxFileBytes: limits.maxFileBytes,
    signal: request.signal,
    deadline,
    scope: request.path,
  });
  state.errors.push(...scan.errors);
  state.skipped.tooLarge = scan.stats.skipped.tooLarge;
  state.skipped.ignored = scan.stats.skipped.ignored;
  state.skipped.symlink = scan.stats.skipped.symlink;
  if (scan.stats.truncated) state.truncated = true;
  if (scan.stats.cancelled) state.cancelled = true;
  if (scan.stats.timedOut) state.timedOut = true;

  const matchKind: SearchMatch['matchKind'] = matcher.kind === 'regex'
    ? 'regex'
    : request.wholeWord === true || request.mode === 'word'
      ? 'word'
      : matcher.patternCount > 1
        ? 'multi_literal'
        : 'literal';

  let cursor = 0;
  const concurrency = Math.max(1, Math.min(32, os.availableParallelism?.() ?? 8));
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, scan.files.length)) }, async () => {
    for (;;) {
      if (isStop(state, request.signal, deadline)) return;
      const index = cursor;
      cursor += 1;
      const file = scan.files[index];
      if (!file) return;
      if (state.matchesFound >= limits.maxMatches) {
        state.truncated = true;
        return;
      }
      if (state.bytesScanned >= limits.maxBytesScanned) {
        state.truncated = true;
        return;
      }
      await scanFile(root, file, matcher, request, limits, state, deadline);
    }
  });
  await Promise.all(workers);

  if (state.skipped.tooLarge > 0 && !state.truncated) {
    state.truncated = true;
    state.errors.push({
      path: null,
      code: 'limit',
      message: `${state.skipped.tooLarge} file(s) exceeded maxFileBytes and were not searched`,
    });
  }
  if (state.matchesFound >= limits.maxMatches) {
    state.truncated = true;
  }

  const errorLimited = state.errors.length > 0;
  const complete = !state.truncated && !state.cancelled && !state.timedOut && !errorLimited;
  const coverage: 'exhaustive' | 'limited' = complete ? 'exhaustive' : 'limited';
  state.matches.sort((a, b) => a.path.localeCompare(b.path) || a.byteStart - b.byteStart || a.byteEnd - b.byteEnd);

  let freshness: IndexFreshness = 'fresh';
  if (state.cancelled || state.timedOut) freshness = 'unavailable';

  return {
    matches: request.countOnly === true || request.filesOnly === true ? [] : state.matches,
    filesVisited: scan.stats.filesVisited,
    filesMatched: state.filesMatched,
    filesScanned: state.filesScanned,
    matchesFound: state.matchesFound,
    elapsedMs: Date.now() - started,
    bytesScanned: state.bytesScanned,
    complete,
    truncated: state.truncated,
    cancelled: state.cancelled,
    coverage,
    timedOut: state.timedOut,
    searchMode: 'grep',
    scope: request.path ?? '.',
    freshness,
    errors: state.errors,
    skipped: state.skipped,
    counts: state.counts,
  };
}

async function scanFile(
  root: WorkspaceRoot,
  file: TraversedFile,
  matcher: CompiledMatcher,
  request: GrepRequest,
  limits: typeof DEFAULT_GREP_LIMITS,
  state: SharedState,
  deadline: number,
): Promise<void> {
  if (state.bytesScanned >= limits.maxBytesScanned || state.matchesFound >= limits.maxMatches) {
    state.truncated = true;
    return;
  }
  const read = await readTraversedFile(root, file, limits.maxFileBytes);
  if ('error' in read) {
    state.errors.push(read.error);
    return;
  }
  const buffer = read.buffer;
  if (looksBinary(buffer)) {
    state.skipped.binary += 1;
    return;
  }
  state.filesScanned += 1;
  state.bytesScanned += buffer.length;
  if (state.bytesScanned > limits.maxBytesScanned) {
    state.truncated = true;
    // Still complete the current file; the overrun is reported.
  }

  const remainingPerFile = Math.min(
    limits.maxMatchesPerFile,
    Math.max(1, limits.maxMatches - state.matchesFound + 1),
  );
  const result = matcher.find(buffer, remainingPerFile);
  if (result.hitLimit) state.truncated = true;
  if (result.matches.length === 0) return;

  state.filesMatched += 1;
  if (request.countOnly === true || request.filesOnly === true) {
    state.matchesFound += result.matches.length;
    state.counts.push({ path: file.relativePath, count: result.matches.length });
    return;
  }

  const lineStarts = computeLineStartBytes(buffer);
  const rawMatches = [...result.matches].sort((a, b) => a.start - b.start || a.end - b.end);
  let fileCount = 0;
  for (const raw of rawMatches) {
    if (state.matchesFound >= limits.maxMatches) {
      state.truncated = true;
      break;
    }
    if (Date.now() > deadline) {
      state.timedOut = true;
      break;
    }
    const match = buildMatch(file.relativePath, buffer, lineStarts, raw, request, matcher, limits, state);
    if (!match) {
      state.truncated = true;
      break;
    }
    state.matchesFound += 1;
    fileCount += 1;
    state.matches.push(match);
  }
  if (fileCount > 0) state.counts.push({ path: file.relativePath, count: fileCount });
}

function buildMatch(
  relativePath: string,
  buffer: Buffer,
  lineStarts: readonly number[],
  raw: RawMatch,
  request: GrepRequest,
  matcher: CompiledMatcher,
  limits: typeof DEFAULT_GREP_LIMITS,
  state: SharedState,
): SearchMatch | null {
  const lineIndex = lineIndexForOffset(lineStarts, raw.start);
  const endProbe = raw.end > raw.start ? raw.end - 1 : raw.end;
  const endLineIndex = lineIndexForOffset(lineStarts, endProbe);
  const lineStart = lineIndex + 1;
  const lineEnd = endLineIndex + 1;
  const lineByteStart = lineStarts[lineIndex] ?? 0;
  const lineByteEnd = lineStarts[endLineIndex + 1] !== undefined ? (lineStarts[endLineIndex + 1] ?? buffer.length) - 1 : buffer.length;
  const matchCharLength = buffer.subarray(raw.start, Math.min(raw.end, buffer.length)).toString('utf8').length;

  let excerpt: string;
  const contextLines = Math.max(0, Math.min(20, request.limits?.contextLines ?? limits.contextLines));
  if (contextLines > 0) {
    const firstLine = Math.max(0, lineIndex - contextLines);
    const lastLine = Math.min(lineStarts.length - 1, endLineIndex + contextLines);
    const fromByte = lineStarts[firstLine] ?? 0;
    const toByte = lineStarts[lastLine + 1] !== undefined ? (lineStarts[lastLine + 1] ?? buffer.length) - 1 : buffer.length;
    excerpt = clipLine(buffer.subarray(fromByte, toByte).toString('utf8'), limits.maxLineLength * Math.min(5, lastLine - firstLine + 1));
  } else {
    const toByte = lineByteEnd > lineByteStart ? lineByteEnd : buffer.length;
    const rawLine = buffer.subarray(lineByteStart, toByte).toString('utf8').replace(/\r$/, '');
    excerpt = clipLine(rawLine, limits.maxLineLength);
  }

  const columnStart = buffer.subarray(lineByteStart, Math.min(raw.start, buffer.length)).toString('utf8').length + 1;
  const columnEnd = columnStart + matchCharLength;
  const kind: SearchMatch['matchKind'] = matcher.kind === 'regex'
    ? 'regex'
    : request.wholeWord === true || request.mode === 'word'
      ? 'word'
      : matcher.patternCount > 1
        ? 'multi_literal'
        : 'literal';
  const pattern = request.patterns[raw.patternIndex];
  const encodedSize = Buffer.byteLength(excerpt, 'utf8') + relativePath.length + 64;
  if (state.outputBytes + encodedSize > limits.maxOutputBytes) {
    return null;
  }
  state.outputBytes += encodedSize;

  return {
    path: relativePath,
    lineStart: lineStart,
    lineEnd,
    byteStart: raw.start,
    byteEnd: raw.end,
    excerpt,
    matchKind: kind,
    provenance: ['file-scan', matcher.kind === 'regex' ? 'regex' : matcher.kind === 'multi_literal' ? 'aho-corasick' : 'literal', 'exhaustive'],
    ...(pattern !== undefined ? { pattern } : {}),
    columnStart,
    columnEnd,
  };
}

function clipLine(line: string, maxLength: number): string {
  if (line.length <= maxLength) return line;
  return `${line.slice(0, maxLength)}…`;
}
