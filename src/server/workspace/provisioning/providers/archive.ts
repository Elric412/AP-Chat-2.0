/**
 * Bounded archive extraction for runtime distributions.
 *
 * The archive is listed before extraction. Absolute paths, path traversal,
 * device entries and links that resolve outside the destination are rejected.
 * Extraction happens in staging, and the total extracted size is checked before
 * the caller publishes the directory atomically.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface ExtractLimits {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

export interface ExtractResult {
  readonly files: number;
  readonly bytes: number;
  readonly symlinks: number;
}

const DEFAULT_MAX_ENTRIES = 40_000;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

function listArchive(archivePath: string): { ok: boolean; entries: string[]; detail: string } {
  const result = spawnSync('tar', ['-tf', archivePath], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0) {
    return { ok: false, entries: [], detail: (result.stderr || result.error?.message || 'tar could not list the archive').trim() };
  }
  return { ok: true, entries: (result.stdout || '').split(/\r?\n/).filter(Boolean), detail: '' };
}

function unsafeEntryName(name: string): string | null {
  if (!name || name.includes('\0')) return 'contains a NUL byte or is empty';
  if (path.isAbsolute(name) || /^[A-Za-z]:[\\/]/.test(name) || name.startsWith('\\\\')) return 'is an absolute path';
  const segments = name.replace(/\\/g, '/').split('/');
  if (segments.some((segment) => segment === '..')) return 'contains a parent-directory segment';
  return null;
}

/** Reject symlinks whose target resolves outside the extracted tree. */
function assertLinksContained(root: string, maxBytes: number): void {
  let bytes = 0;
  let files = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        const resolved = path.resolve(path.dirname(full), target);
        const inside = resolved === root || resolved.startsWith(`${root}${path.sep}`);
        if (!inside) throw new Error(`Archive symlink "${rel}" escapes the extraction directory.`);
        continue;
      }
      if (stat.isDirectory()) {
        if (stat.size > maxBytes) throw new Error('Extracted archive exceeds the size limit.');
        stack.push(full);
        continue;
      }
      if (!stat.isFile()) throw new Error(`Archive entry "${rel}" is not a regular file or directory.`);
      files += 1;
      bytes += stat.size;
      if (bytes > maxBytes) throw new Error(`Extracted archive exceeds the ${maxBytes} byte limit.`);
    }
  }
  void files;
}

export function safeExtractArchive(archivePath: string, destination: string, limits: ExtractLimits = {}): ExtractResult {
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const listed = listArchive(archivePath);
  if (!listed.ok) throw new Error(`Archive listing failed: ${listed.detail}`);
  if (listed.entries.length === 0) throw new Error('Archive is empty.');
  if (listed.entries.length > maxEntries) throw new Error(`Archive has ${listed.entries.length} entries, above the ${maxEntries} entry limit.`);
  for (const entry of listed.entries) {
    const problem = unsafeEntryName(entry);
    if (problem) throw new Error(`Unsafe archive entry "${entry.slice(0, 120)}": ${problem}.`);
  }
  fs.mkdirSync(destination, { recursive: true });
  const extracted = spawnSync('tar', ['-xf', archivePath, '-C', destination, '--no-same-owner', '--no-same-permissions'], {
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (extracted.status !== 0) {
    throw new Error(`Archive extraction failed: ${(extracted.stderr || extracted.error?.message || 'tar exited non-zero').trim().slice(0, 400)}`);
  }
  assertLinksContained(destination, maxBytes);

  let files = 0;
  let bytes = 0;
  let symlinks = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) { symlinks += 1; continue; }
      if (stat.isDirectory()) { walk(full); continue; }
      if (stat.isFile()) { files += 1; bytes += stat.size; }
    }
  };
  walk(destination);
  return { files, bytes, symlinks };
}

/** Find the single top-level directory in a typical runtime archive. */
export function findExtractedRoot(stagingDir: string, requiredFile: string): string {
  const direct = path.join(stagingDir, requiredFile);
  if (fs.existsSync(direct)) return stagingDir;
  const children = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (children.length === 1) {
    const candidate = path.join(stagingDir, children[0]!.name);
    if (fs.existsSync(path.join(candidate, requiredFile))) return candidate;
  }
  for (const child of children) {
    const candidate = path.join(stagingDir, child.name);
    if (fs.existsSync(path.join(candidate, requiredFile))) return candidate;
  }
  throw new Error(`Archive did not contain the expected runtime file "${requiredFile}".`);
}
