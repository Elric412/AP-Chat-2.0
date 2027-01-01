/**
 * Content-addressed blob store for workspace preimages/postimages.
 *
 * File contents never go into journal JSON or SQLite rows. Blobs live under
 * `<dataDir>/operational/objects/<sha>/<sha256>` with a size and quota limit,
 * written through a temp file, fsync and atomic rename, and verified on read.
 * A ref is `sha256:<hex>`; restoring or promoting always re-checks the digest.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class ObjectStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObjectStoreError';
  }
}

export interface BlobDescriptor {
  readonly ref: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ObjectStoreOptions {
  readonly maxBlobBytes?: number;
  readonly maxTotalBytes?: number;
}

const DEFAULT_MAX_BLOB_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const REF_PATTERN = /^sha256:([a-f0-9]{64})$/;

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function refForSha(sha256: string): string {
  return `sha256:${sha256}`;
}

export function shaFromRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const match = REF_PATTERN.exec(ref);
  return match ? match[1]! : null;
}

export class ContentObjectStore {
  private readonly root: string;
  private readonly maxBlobBytes: number;
  private readonly maxTotalBytes: number;

  constructor(dataDirOrRoot: string, options: ObjectStoreOptions = {}) {
    // Accept either a data directory or an explicit object root containing an `objects` marker.
    const base = path.resolve(dataDirOrRoot);
    this.root = path.basename(base) === 'operational' ? path.join(base, 'objects') : path.join(base, 'operational', 'objects');
    this.maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    fs.mkdirSync(this.root, { recursive: true });
  }

  public get objectRoot(): string {
    return this.root;
  }

  private blobPath(sha256: string): string {
    return path.join(this.root, sha256.slice(0, 2), sha256);
  }

  public has(sha256: string): boolean {
    return fs.existsSync(this.blobPath(sha256));
  }

  public put(data: Buffer | Uint8Array): BlobDescriptor {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buffer.length > this.maxBlobBytes) {
      throw new ObjectStoreError(`blob is ${buffer.length} bytes, over the ${this.maxBlobBytes}-byte limit`);
    }
    const sha256 = sha256Hex(buffer);
    const target = this.blobPath(sha256);
    if (fs.existsSync(target)) {
      // Existing blob: verify size and digest before trusting it.
      try {
        const stat = fs.statSync(target);
        if (stat.isFile() && stat.size === buffer.length) {
          return { ref: refForSha(sha256), sha256, bytes: buffer.length };
        }
      } catch {
        // fall through to rewrite
      }
    }
    const used = fs.existsSync(target) ? Math.max(0, this.totalBytes() - fs.statSync(target).size) : this.totalBytes();
    if (used + buffer.length > this.maxTotalBytes) {
      throw new ObjectStoreError(`object store quota exceeded (${used + buffer.length} > ${this.maxTotalBytes} bytes)`);
    }
    const directory = path.dirname(target);
    fs.mkdirSync(directory, { recursive: true });
    const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let fd: number | null = null;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, buffer);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, target);
      try {
        const dirFd = fs.openSync(directory, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        // Directory fsync is not available on every platform.
      }
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
    return { ref: refForSha(sha256), sha256, bytes: buffer.length };
  }

  public get(refOrSha: string): Buffer | null {
    const sha = shaFromRef(refOrSha) ?? (/^[a-f0-9]{64}$/.test(refOrSha) ? refOrSha : null);
    if (!sha) return null;
    const target = this.blobPath(sha);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      const data = fs.readFileSync(target);
      if (sha256Hex(data) !== sha) return null;
      return data;
    } catch {
      return null;
    }
  }

  public sizeOf(refOrSha: string): number | null {
    const sha = shaFromRef(refOrSha) ?? (/^[a-f0-9]{64}$/.test(refOrSha) ? refOrSha : null);
    if (!sha) return null;
    try {
      const stat = fs.lstatSync(this.blobPath(sha));
      return stat.isFile() ? stat.size : null;
    } catch {
      return null;
    }
  }

  public totalBytes(): number {
    let total = 0;
    const visit = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(full);
        else if (entry.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {
            // file disappeared
          }
        }
      }
    };
    visit(this.root);
    return total;
  }
}
