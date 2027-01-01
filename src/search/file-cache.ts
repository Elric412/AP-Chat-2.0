/**
 * Bounded in-memory caches for workspace file content and hashes.
 *
 * Entries are keyed by absolute path and validated against size, exact mtime,
 * ctime and inode. Callers obtain those fields from a fresh traversal or stat,
 * so a cache hit never skips change detection; it skips only the disk read
 * when the file revision is unchanged.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';

export interface FileRevision {
  sizeBytes: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

interface CacheEntry extends FileRevision {
  buffer: Buffer;
  hash: string | null;
}

const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8_192;

function normalizeRevision(revision: FileRevision): FileRevision {
  return {
    sizeBytes: revision.sizeBytes,
    mtimeMs: Math.trunc(revision.mtimeMs),
    ctimeMs: Math.trunc(revision.ctimeMs),
    ino: revision.ino,
  };
}

class FileBufferCache {
  private readonly entries = new Map<string, CacheEntry>();
  private bytes = 0;

  public get(absolutePath: string, rawRevision: FileRevision): Buffer | null {
    const entry = this.entries.get(absolutePath);
    if (!entry) return null;
    const revision = normalizeRevision(rawRevision);
    if (
      entry.sizeBytes !== revision.sizeBytes
      || entry.mtimeMs !== revision.mtimeMs
      || entry.ctimeMs !== revision.ctimeMs
      || entry.ino !== revision.ino
    ) {
      this.delete(absolutePath, entry);
      return null;
    }
    // Refresh recency for LRU eviction.
    this.entries.delete(absolutePath);
    this.entries.set(absolutePath, entry);
    return entry.buffer;
  }

  public set(absolutePath: string, rawRevision: FileRevision, buffer: Buffer): void {
    if (buffer.length > MAX_CACHE_BYTES) return;
    const existing = this.entries.get(absolutePath);
    if (existing) this.bytes -= existing.sizeBytes;
    const entry: CacheEntry = { ...normalizeRevision(rawRevision), buffer, hash: null };
    this.entries.delete(absolutePath);
    this.entries.set(absolutePath, entry);
    this.bytes += buffer.length;
    while ((this.bytes > MAX_CACHE_BYTES || this.entries.size > MAX_CACHE_ENTRIES) && this.entries.size > 0) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const oldEntry = this.entries.get(oldest);
      if (oldEntry) this.delete(oldest, oldEntry);
    }
  }

  private delete(absolutePath: string, entry: CacheEntry): void {
    this.entries.delete(absolutePath);
    this.bytes -= entry.sizeBytes;
  }

  public clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}

export const sharedFileCache = new FileBufferCache();

const hashByBuffer = new WeakMap<Buffer, string>();

export function contentHashOfBuffer(buffer: Buffer): string {
  const cached = hashByBuffer.get(buffer);
  if (cached !== undefined) return cached;
  const hash = createHash('sha256').update(buffer).digest('hex');
  hashByBuffer.set(buffer, hash);
  return hash;
}

const NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

export interface ReadFailure {
  code: 'unreadable' | 'too_large' | 'escape';
  message: string;
}

/**
 * Read a file reached through a traversal result.
 *
 * The parent directories were resolved from the canonical workspace root and
 * the entry was confirmed to be a non-symlink (or was resolved to a contained
 * target by the traversal). O_NOFOLLOW closes the final-component swap race.
 */
export async function readScannedFile(
  absolutePath: string,
  revision: FileRevision,
  maxBytes: number,
): Promise<{ buffer: Buffer; revision: FileRevision } | { failure: ReadFailure }> {
  const cached = sharedFileCache.get(absolutePath, revision);
  if (cached) return { buffer: cached, revision };
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(absolutePath, fsConstants.O_RDONLY | NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile()) return { failure: { code: 'unreadable', message: 'path is not a regular file' } };
    if (stat.size > maxBytes) {
      return { failure: { code: 'too_large', message: `file is ${stat.size} bytes, above the ${maxBytes} byte limit` } };
    }
    const buffer = await handle.readFile();
    const actual: FileRevision = {
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
    };
    sharedFileCache.set(absolutePath, actual, buffer);
    return { buffer, revision: actual };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      failure: {
        code: code === 'ELOOP' ? 'escape' : 'unreadable',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
