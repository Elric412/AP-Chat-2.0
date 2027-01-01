/**
 * Atomic, fsynced JSON snapshot file for the SuperAgent ledger.
 *
 * The ledger is the durable record of long-horizon commitments, so its file
 * deserves the same care as the durable store: write a temp file, fsync it,
 * rename, then fsync the directory so the rename itself survives power loss.
 *
 * A corrupt snapshot is evidence, not garbage. It is preserved beside the
 * original; the runtime then starts fresh rather than letting the next save
 * overwrite the only copy of the failure.
 */

import fs from 'node:fs';
import path from 'node:path';

export function writeSnapshotSync(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  const temp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(temp, 'w');
    fs.writeFileSync(fd, JSON.stringify(value), 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // A leaked temp file is harmless.
    }
    throw error;
  }
  // Best-effort: without this the rename can be lost after a crash even though
  // the file content was synced. Some filesystems refuse directory fsync.
  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Not supported here; the write itself is still atomic.
  }
}

export type SnapshotRead<T> =
  | { kind: 'missing' }
  | { kind: 'loaded'; value: T }
  | { kind: 'corrupt'; error: string; quarantinedTo: string | null };

export function readSnapshotSync<T>(filePath: string): SnapshotRead<T> {
  if (!fs.existsSync(filePath)) return { kind: 'missing' };
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw.trim()) throw new Error('snapshot is empty');
    return { kind: 'loaded', value: JSON.parse(raw) as T };
  } catch (error) {
    let quarantinedTo: string | null = null;
    const target = `${filePath}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(filePath, target);
      quarantinedTo = target;
    } catch {
      // If it cannot even be moved, leave it untouched rather than deleting it.
    }
    return {
      kind: 'corrupt',
      error: error instanceof Error ? error.message : String(error),
      quarantinedTo,
    };
  }
}
