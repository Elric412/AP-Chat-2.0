/**
 * Shared immutable download cache.
 *
 * Cached files are artifacts (archives, checksum files, metadata), never
 * installed dependency trees. Every write is staged in the same directory and
 * renamed, and every read can be revalidated against a recorded SHA-256.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export interface CacheEntry {
  readonly key: string;
  readonly file: string;
  readonly url: string | null;
  readonly size: number;
  readonly sha256: string;
  readonly lastAccessedAt: number;
  readonly createdAt: number;
}

export interface FetchArtifactRequest {
  readonly url: string;
  readonly filename: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly expectedSha256?: string | null;
  readonly integrity?: string | null;
}

export interface FetchArtifactResult {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly fromCache: boolean;
}

export interface CachePruneOptions {
  readonly maxBytes?: number;
  readonly now?: number;
  readonly staleDownloadMs?: number;
  readonly activeKeys?: readonly string[];
}

export interface CachePruneReport {
  readonly removed: readonly string[];
  readonly bytesFreed: number;
  readonly bytesRemaining: number;
  readonly incompleteRemoved: number;
  readonly skippedActive: readonly string[];
}

const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const INDEX_FILE = 'cache-index.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeKey(key: string): string {
  const digest = createHash('sha256').update(key).digest('hex');
  return digest.slice(0, 40);
}

function sha256File(file: string): { sha256: string; size: number } {
  const hash = createHash('sha256');
  const stat = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest('hex'), size: stat.size };
}

function parseIntegrity(integrity: string | null | undefined): { algorithm: 'sha512' | 'sha256' | 'sha1'; digest: string } | null {
  if (!integrity) return null;
  for (const token of integrity.trim().split(/\s+/)) {
    const match = /^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/.exec(token);
    if (match) return { algorithm: match[1] as 'sha512' | 'sha256' | 'sha1', digest: match[2]! };
  }
  return null;
}

function verifyIntegrity(file: string, expectedSha256: string | null | undefined, integrity: string | null | undefined): boolean {
  if (!expectedSha256 && !integrity) return true;
  const parsed = parseIntegrity(integrity);
  if (parsed) {
    const hash = createHash(parsed.algorithm);
    hash.update(fs.readFileSync(file));
    const actual = hash.digest('base64');
    if (actual !== parsed.digest) return false;
  }
  if (expectedSha256) {
    const lower = expectedSha256.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(lower)) return false;
    if (sha256File(file).sha256 !== lower) return false;
  }
  return true;
}

export class DownloadCache {
  readonly root: string;
  private readonly indexPath: string;
  private indexCache: Map<string, CacheEntry> | null = null;

  constructor(root: string) {
    this.root = path.resolve(root);
    fs.mkdirSync(this.root, { recursive: true });
    this.indexPath = path.join(this.root, INDEX_FILE);
  }

  private loadIndex(): Map<string, CacheEntry> {
    if (this.indexCache) return this.indexCache;
    const index = new Map<string, CacheEntry>();
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8'));
      const entries = isRecord(raw) && isRecord(raw.entries) ? raw.entries : {};
      for (const [key, value] of Object.entries(entries)) {
        if (!isRecord(value)) continue;
        if (typeof value.file !== 'string' || typeof value.size !== 'number' || typeof value.sha256 !== 'string') continue;
        const file = path.basename(value.file);
        index.set(key, {
          key,
          file,
          url: typeof value.url === 'string' ? value.url : null,
          size: value.size,
          sha256: value.sha256,
          lastAccessedAt: typeof value.lastAccessedAt === 'number' ? value.lastAccessedAt : 0,
          createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
        });
      }
    } catch {
      // Missing or malformed index is rebuilt from cache misses.
    }
    this.indexCache = index;
    return index;
  }

  private saveIndex(): void {
    const index = this.loadIndex();
    const temp = path.join(this.root, `.${INDEX_FILE}-${process.pid}-${Date.now().toString(36)}.tmp`);
    const body = JSON.stringify({ schemaVersion: 1, entries: Object.fromEntries(index) });
    fs.writeFileSync(temp, body, 'utf-8');
    fs.renameSync(temp, this.indexPath);
  }

  entryPath(entry: CacheEntry): string {
    return path.join(this.root, entry.file);
  }

  /** Return a cached file only when it exists and still matches its recorded hash. */
  lookup(key: string, options: { expectedSha256?: string | null; integrity?: string | null } = {}): CacheEntry | null {
    const index = this.loadIndex();
    const entry = index.get(key);
    if (!entry) return null;
    const file = this.entryPath(entry);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size !== entry.size) {
        index.delete(key);
        this.saveIndex();
        return null;
      }
      const actual = sha256File(file);
      if (actual.sha256 !== entry.sha256) {
        index.delete(key);
        this.saveIndex();
        return null;
      }
      if (!verifyIntegrity(file, options.expectedSha256, options.integrity)) return null;
      const updated: CacheEntry = { ...entry, lastAccessedAt: Date.now() };
      index.set(key, updated);
      this.saveIndex();
      return updated;
    } catch {
      index.delete(key);
      return null;
    }
  }

  /** Download one artifact into the cache with a hard size limit and optional hash check. */
  async fetchArtifact(key: string, request: FetchArtifactRequest, fetchImpl: typeof fetch = fetch): Promise<FetchArtifactResult> {
    const existing = this.lookup(key, request);
    if (existing) {
      return { path: this.entryPath(existing), sha256: existing.sha256, size: existing.size, fromCache: true };
    }
    const maxBytes = Math.min(Math.max(1, request.maxBytes), MAX_ARTIFACT_BYTES);
    if (!/^https:\/\//i.test(request.url)) {
      throw new Error(`Refusing non-HTTPS download URL for ${request.filename}.`);
    }
    const filename = `${safeKey(key)}-${path.basename(request.filename).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100)}`;
    const target = path.join(this.root, filename);
    const part = path.join(this.root, `.${filename}.${process.pid}.${Date.now().toString(36)}.part`);
    const response = await fetchImpl(request.url, {
      redirect: 'follow',
      signal: request.signal,
      headers: { 'user-agent': 'ap-chat-environment-provisioner/1' },
    });
    if (!response.ok || !response.body) {
      throw new Error(`Download failed for ${request.filename}: HTTP ${response.status}.`);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Download for ${request.filename} exceeds the ${maxBytes} byte limit.`);
    }
    const hash = createHash('sha256');
    const handle = await fs.promises.open(part, 'w');
    let size = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const bytes = chunk.value;
        size += bytes.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Download for ${request.filename} exceeds the ${maxBytes} byte limit.`);
        }
        hash.update(bytes);
        await handle.write(bytes);
      }
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      fs.rmSync(part, { force: true });
      throw error;
    }
    await handle.close();
    const sha256 = hash.digest('hex');
    if (request.expectedSha256 && sha256 !== request.expectedSha256.trim().toLowerCase()) {
      fs.rmSync(part, { force: true });
      throw new Error(`Checksum mismatch for ${request.filename}.`);
    }
    if (request.integrity && !verifyIntegrity(part, null, request.integrity)) {
      fs.rmSync(part, { force: true });
      throw new Error(`Integrity check failed for ${request.filename}.`);
    }
    fs.renameSync(part, target);
    const now = Date.now();
    const index = this.loadIndex();
    const entry: CacheEntry = { key, file: filename, url: request.url, size, sha256, lastAccessedAt: now, createdAt: now };
    index.set(key, entry);
    this.saveIndex();
    return { path: target, sha256, size, fromCache: false };
  }

  prune(options: CachePruneOptions = {}): CachePruneReport {
    const now = options.now ?? Date.now();
    const staleMs = options.staleDownloadMs ?? 60 * 60 * 1_000;
    const active = new Set(options.activeKeys ?? []);
    const index = this.loadIndex();
    const removed: string[] = [];
    let bytesFreed = 0;
    let incompleteRemoved = 0;
    let bytesRemaining = 0;

    // Incomplete downloads are never reusable.
    try {
      for (const name of fs.readdirSync(this.root)) {
        if (!name.endsWith('.part')) continue;
        const full = path.join(this.root, name);
        try {
          const stat = fs.statSync(full);
          if (now - stat.mtimeMs >= staleMs) {
            bytesFreed += stat.size;
            fs.rmSync(full, { force: true });
            incompleteRemoved += 1;
          }
        } catch {
          // Vanished between readdir and stat.
        }
      }
    } catch {
      // Cache directory unavailable; report unchanged state.
    }

    const skippedActive: string[] = [];
    const ordered = [...index.values()].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    let total = 0;
    for (const entry of ordered) {
      try { total += fs.statSync(this.entryPath(entry)).size; } catch { /* removed outside */ }
    }
    const maxBytes = options.maxBytes;
    for (const entry of ordered) {
      const file = this.entryPath(entry);
      let size = 0;
      try { size = fs.statSync(file).size; } catch { index.delete(entry.key); continue; }
      if (active.has(entry.key)) {
        skippedActive.push(entry.key);
        bytesRemaining += size;
        continue;
      }
      if (maxBytes !== undefined && total > maxBytes) {
        try {
          fs.rmSync(file, { force: true });
          index.delete(entry.key);
          removed.push(entry.key);
          bytesFreed += size;
          total -= size;
        } catch {
          bytesRemaining += size;
        }
      } else {
        bytesRemaining += size;
      }
    }
    this.saveIndex();
    return { removed, bytesFreed, bytesRemaining, incompleteRemoved, skippedActive };
  }

  inspect(): { readonly entries: readonly CacheEntry[]; readonly bytes: number } {
    const entries = [...this.loadIndex().values()].sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
    let bytes = 0;
    for (const entry of entries) {
      try { bytes += fs.statSync(this.entryPath(entry)).size; } catch { /* missing file */ }
    }
    return { entries, bytes };
  }
}
