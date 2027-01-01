/**
 * Ignore-aware parallel workspace traversal.
 *
 * Traversal never follows symlinks by default. When symlinks are requested,
 * each target is resolved and must remain inside the canonical workspace root.
 * Every filesystem failure becomes a SearchError instead of disappearing.
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FileKind, LanguageId, SearchError } from './types';
import { WorkspaceRoot, WorkspaceContainmentError } from './workspace';
import {
  createIgnoreLayer,
  createPathFilter,
  isIgnoredByLayers,
  type FilterOptions,
  type IgnoreLayer,
} from './filters';
import { detectLanguage, fileKindOf } from './language';
import { readScannedFile } from './file-cache';

export interface TraversedFile {
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  modificationTime: number;
  /** Exact filesystem metadata used only for cache and freshness validation. */
  mtimeMsExact: number;
  ctimeMs: number;
  inode: number;
  language: LanguageId;
  fileKind: FileKind;
}

export interface TraversalStats {
  filesVisited: number;
  directoriesVisited: number;
  bytesDiscovered: number;
  skipped: { binary: number; tooLarge: number; ignored: number; symlink: number };
  truncated: boolean;
  cancelled: boolean;
  timedOut: boolean;
}

export interface ScanResult {
  files: TraversedFile[];
  stats: TraversalStats;
  errors: SearchError[];
  root: WorkspaceRoot;
  /** Hash of the effective .gitignore content encountered during the scan. */
  ignoreFingerprint: string;
}

export interface TraversalOptions extends FilterOptions {
  followSymlinks?: boolean;
  maxFiles?: number;
  maxFileBytes?: number;
  maxDepth?: number;
  concurrency?: number;
  signal?: AbortSignal;
  deadline?: number;
  /** Optional subdirectory scope, relative to the workspace root. */
  scope?: string;
}

interface DirTask {
  relative: string;
  absolute: string;
  depth: number;
  layers: readonly IgnoreLayer[];
}

const MAX_DEFAULT_FILES = 50_000;
const MAX_DEFAULT_DEPTH = 40;
const STAT_CONCURRENCY = 32;

export async function scanWorkspace(root: WorkspaceRoot, options: TraversalOptions = {}): Promise<ScanResult> {
  const filter = createPathFilter(options);
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_DEFAULT_FILES);
  const maxFileBytes = options.maxFileBytes ?? root.maxFileBytes;
  const maxDepth = options.maxDepth ?? MAX_DEFAULT_DEPTH;
  const concurrency = Math.max(1, Math.min(32, options.concurrency ?? 8));
  const useGitignore = options.useGitignore !== false;
  const followSymlinks = options.followSymlinks === true;
  const errors: SearchError[] = [];
  const files: TraversedFile[] = [];
  const ignoreContents: string[] = [];
  const stats: TraversalStats = {
    filesVisited: 0,
    directoriesVisited: 0,
    bytesDiscovered: 0,
    skipped: { binary: 0, tooLarge: 0, ignored: 0, symlink: 0 },
    truncated: false,
    cancelled: false,
    timedOut: false,
  };

  const checkStop = (): boolean => {
    if (options.signal?.aborted) {
      stats.cancelled = true;
      return true;
    }
    if (options.deadline !== undefined && Date.now() > options.deadline) {
      stats.timedOut = true;
      return true;
    }
    return false;
  };

  let scopeRelative = '';
  let scopeAbsolute = root.canonicalRoot;
  if (options.scope) {
    try {
      const resolved = root.resolve(options.scope);
      scopeRelative = resolved.relative;
      scopeAbsolute = resolved.absolute;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ path: options.scope, code: 'escape', message });
      return { files, stats, errors, root, ignoreFingerprint: '' };
    }
  }

  const pushFile = (relative: string, absolute: string, stat: import('node:fs').Stats): void => {
    if (files.length >= maxFiles) {
      stats.truncated = true;
      return;
    }
    if (stat.size > maxFileBytes) {
      stats.skipped.tooLarge += 1;
      return;
    }
    const language = detectLanguage(relative);
    files.push({
      relativePath: relative,
      absolutePath: absolute,
      sizeBytes: stat.size,
      modificationTime: Math.trunc(stat.mtimeMs),
      mtimeMsExact: stat.mtimeMs,
      ctimeMs: Math.trunc(stat.ctimeMs),
      inode: stat.ino,
      language,
      fileKind: fileKindOf(relative, language),
    });
    stats.filesVisited += 1;
    stats.bytesDiscovered += stat.size;
  };

  let frontier: DirTask[] = [{ relative: scopeRelative, absolute: scopeAbsolute, depth: 0, layers: [] }];
  while (frontier.length > 0 && !checkStop()) {
    const nextFrontier: DirTask[] = [];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, frontier.length) }, async () => {
      for (;;) {
        if (checkStop()) return;
        const index = cursor;
        cursor += 1;
        if (index >= frontier.length) return;
        const task = frontier[index];
        if (!task) return;
        stats.directoriesVisited += 1;
        let entries: import('node:fs').Dirent[];
        try {
          // Small directory reads are cheaper synchronously than through the
          // libuv pool; large trees still use the async path below.
          entries = fsSync.readdirSync(task.absolute, { withFileTypes: true });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          errors.push({
            path: task.relative || '.',
            code: code === 'EACCES' || code === 'EPERM' ? 'permission' : 'unreadable',
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        let layers = task.layers;
        // Only pay for reading .gitignore when this directory actually has one.
        if (useGitignore && entries.some((entry) => entry.name === '.gitignore')) {
          const loaded = await loadIgnoreLayer(task.absolute, task.relative);
          if (loaded) {
            layers = [...layers, loaded.layer];
            ignoreContents.push(loaded.raw);
          }
        }
        const localFiles: Array<{ absolute: string; relative: string }> = [];
        for (const entry of entries) {
          if (checkStop()) return;
          const absolute = path.join(task.absolute, entry.name);
          const relative = task.relative ? `${task.relative}/${entry.name}` : entry.name;
          const isHidden = entry.name.startsWith('.');

          if (entry.isSymbolicLink()) {
            if (!followSymlinks) {
              stats.skipped.symlink += 1;
              continue;
            }
            let target: string;
            try {
              target = await fs.realpath(absolute);
            } catch (error) {
              errors.push({ path: relative, code: 'unreadable', message: error instanceof Error ? error.message : String(error) });
              continue;
            }
            if (!root.contains(target)) {
              stats.skipped.symlink += 1;
              errors.push({ path: relative, code: 'escape', message: 'symlink target is outside the workspace root' });
              continue;
            }
            let stat: import('node:fs').Stats;
            try {
              stat = await fs.stat(target);
            } catch {
              stats.skipped.symlink += 1;
              continue;
            }
            if (stat.isDirectory()) {
              if (task.depth + 1 <= maxDepth && filter.allowsDirectory(relative) && !isIgnoredByLayers(relative, true, layers)) {
                nextFrontier.push({ relative, absolute: target, depth: task.depth + 1, layers });
              }
            } else if (stat.isFile()) {
              if (!filter.allowsFile(relative) || isIgnoredByLayers(relative, false, layers)) {
                stats.skipped.ignored += 1;
              } else {
                pushFile(relative, target, stat);
              }
            }
            continue;
          }

          if (entry.isDirectory()) {
            if (task.depth + 1 > maxDepth) {
              stats.truncated = true;
              continue;
            }
            if (!filter.allowsDirectory(relative) || isIgnoredByLayers(relative, true, layers)) {
              stats.skipped.ignored += 1;
              continue;
            }
            nextFrontier.push({ relative, absolute, depth: task.depth + 1, layers });
            continue;
          }
          if (!entry.isFile()) continue;

          if (isHidden && options.includeHidden !== true) {
            stats.skipped.ignored += 1;
            continue;
          }
          if (!filter.allowsFile(relative) || isIgnoredByLayers(relative, false, layers)) {
            stats.skipped.ignored += 1;
            continue;
          }
          localFiles.push({ absolute, relative });
        }

        if (localFiles.length <= 128) {
          for (const candidate of localFiles) {
            if (checkStop()) return;
            let stat: import('node:fs').Stats;
            try {
              stat = fsSync.lstatSync(candidate.absolute);
            } catch (error) {
              errors.push({ path: candidate.relative, code: 'unreadable', message: error instanceof Error ? error.message : String(error) });
              continue;
            }
            if (!stat.isFile()) continue;
            if (files.length >= maxFiles) {
              stats.truncated = true;
              break;
            }
            pushFile(candidate.relative, candidate.absolute, stat);
          }
          continue;
        }
        // Stat in small parallel batches instead of awaiting each file in sequence.
        let fileCursor = 0;
        const statWorkers = Array.from({ length: Math.min(STAT_CONCURRENCY, localFiles.length) }, async () => {
          for (;;) {
            if (checkStop()) return;
            const fileIndex = fileCursor;
            fileCursor += 1;
            if (fileIndex >= localFiles.length) return;
            const candidate = localFiles[fileIndex];
            if (!candidate) return;
            let stat: import('node:fs').Stats;
            try {
              stat = await fs.lstat(candidate.absolute);
            } catch (error) {
              errors.push({ path: candidate.relative, code: 'unreadable', message: error instanceof Error ? error.message : String(error) });
              continue;
            }
            if (!stat.isFile()) continue;
            if (files.length >= maxFiles) {
              stats.truncated = true;
              return;
            }
            pushFile(candidate.relative, candidate.absolute, stat);
          }
        });
        await Promise.all(statWorkers);
      }
    });
    await Promise.all(workers);
    frontier = nextFrontier;
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const ignoreFingerprint = ignoreContents.length === 0
    ? 'none'
    : createHash('sha256').update(ignoreContents.sort().join('\u0000')).digest('hex').slice(0, 24);
  return { files, stats, errors, root, ignoreFingerprint };
}

async function loadIgnoreLayer(directory: string, base: string): Promise<{ layer: IgnoreLayer; raw: string } | null> {
  try {
    const content = fsSync.readFileSync(path.join(directory, '.gitignore'), 'utf8');
    if (content.length > 200_000) return null;
    return { layer: createIgnoreLayer(base, content), raw: content };
  } catch {
    return null;
  }
}

/** Detect binary content by a NUL byte in the first 8 KiB. */
export function looksBinary(buffer: Uint8Array): boolean {
  const length = Math.min(buffer.length, 8_000);
  for (let index = 0; index < length; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

/** Read a traversal-verified file with a revision-validated cache and O_NOFOLLOW. */
export async function readTraversedFile(
  root: WorkspaceRoot,
  file: TraversedFile,
  maxBytes?: number,
): Promise<{ buffer: Buffer; absolutePath: string } | { error: SearchError }> {
  if (!root.contains(file.absolutePath)) {
    return { error: { path: file.relativePath, code: 'escape', message: 'path escapes the workspace boundary' } };
  }
  const result = await readScannedFile(
    file.absolutePath,
    { sizeBytes: file.sizeBytes, mtimeMs: file.mtimeMsExact, ctimeMs: file.ctimeMs, ino: file.inode },
    maxBytes ?? root.maxFileBytes,
  );
  if ('failure' in result) {
    const code = result.failure.code === 'too_large' ? 'too_large' : result.failure.code === 'escape' ? 'escape' : 'unreadable';
    return { error: { path: file.relativePath, code, message: result.failure.message } };
  }
  return { buffer: result.buffer, absolutePath: file.absolutePath };
}

/** Read a contained file through the revision-validated content cache. */
export async function readContainedFileCached(
  root: WorkspaceRoot,
  relativePath: string,
  options: { maxBytes?: number } = {},
): Promise<{ buffer: Buffer; absolutePath: string } | { error: SearchError }> {
  try {
    const resolved = root.resolve(relativePath);
    const stat = await fs.stat(resolved.absolute);
    if (!stat.isFile()) {
      return { error: { path: relativePath, code: 'unreadable', message: 'path is not a regular file' } };
    }
    if (stat.size > (options.maxBytes ?? root.maxFileBytes)) {
      return { error: { path: relativePath, code: 'too_large', message: `file is ${stat.size} bytes, above the ${options.maxBytes ?? root.maxFileBytes} byte limit` } };
    }
    const result = await readScannedFile(
      resolved.absolute,
      { sizeBytes: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino },
      options.maxBytes ?? root.maxFileBytes,
    );
    if ('failure' in result) {
      const code = result.failure.code === 'too_large' ? 'too_large' : result.failure.code === 'escape' ? 'escape' : 'unreadable';
      return { error: { path: relativePath, code, message: result.failure.message } };
    }
    return { buffer: result.buffer, absolutePath: resolved.absolute };
  } catch (error) {
    if (error instanceof WorkspaceContainmentError) {
      return { error: { path: relativePath, code: error.reason === 'escape' ? 'escape' : error.reason === 'sensitive' ? 'permission' : 'unreadable', message: error.message } };
    }
    const code = (error as NodeJS.ErrnoException).code;
    return {
      error: {
        path: relativePath,
        code: code === 'EACCES' || code === 'EPERM' ? 'permission' : 'unreadable',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** Read a file after proving containment through the workspace root. */
export async function readContainedFile(
  root: WorkspaceRoot,
  relativePath: string,
  options: { maxBytes?: number } = {},
): Promise<{ buffer: Buffer; absolutePath: string } | { error: SearchError }> {
  try {
    const resolved = root.resolve(relativePath);
    const stat = await fs.stat(resolved.absolute);
    if (!stat.isFile()) {
      return { error: { path: relativePath, code: 'unreadable', message: 'path is not a regular file' } };
    }
    if (stat.size > (options.maxBytes ?? root.maxFileBytes)) {
      return { error: { path: relativePath, code: 'too_large', message: `file is ${stat.size} bytes, above the ${options.maxBytes ?? root.maxFileBytes} byte limit` } };
    }
    const buffer = await fs.readFile(resolved.absolute);
    return { buffer, absolutePath: resolved.absolute };
  } catch (error) {
    if (error instanceof WorkspaceContainmentError) {
      return { error: { path: relativePath, code: error.reason === 'escape' ? 'escape' : error.reason === 'sensitive' ? 'permission' : 'unreadable', message: error.message } };
    }
    const code = (error as NodeJS.ErrnoException).code;
    return {
      error: {
        path: relativePath,
        code: code === 'EACCES' || code === 'EPERM' ? 'permission' : 'unreadable',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
