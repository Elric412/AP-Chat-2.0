/**
 * Mirror files changed by a Tier 1 relay into the local sandbox VFS.
 *
 * Remote files are untrusted input: paths are sanitized, per-file and total
 * sizes are capped, and nothing is written when a full batch would exceed the
 * budget. Once mirrored, the normal Canvas promotion path can surface them.
 */

import { safeRemotePath } from '../lib/remote-path';
import type { RemoteFileArtifact } from '../agent/topology/types';
import { sandboxManager } from './manager';

const MAX_FILES = 64;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ts: 'text/plain',
  tsx: 'text/plain',
  py: 'text/x-python',
  json: 'application/json',
  md: 'text/markdown',
  markdown: 'text/markdown',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  csv: 'text/csv',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

function mimeFor(path: string): string {
  const extension = (path.split('/').pop() ?? path).split('.').pop()?.toLowerCase() ?? '';
  return MIME_TYPES[extension] ?? 'application/octet-stream';
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Write relay artifacts into the conversation VFS. Returns the paths actually
 * written, which the caller may promote to Canvas artifacts.
 */
export function importRemoteArtifacts(
  conversationId: string,
  files: RemoteFileArtifact[] | undefined,
): string[] {
  const written: string[] = [];
  let totalBytes = 0;

  for (const file of files ?? []) {
    if (written.length >= MAX_FILES) break;
    const path = safeRemotePath(file.path);
    if (!path) continue;

    const bytes = file.encoding === 'base64'
      ? decodeBase64(file.content)
      : new TextEncoder().encode(file.content);
    if (!bytes) continue;
    if (bytes.length > MAX_FILE_BYTES || totalBytes + bytes.length > MAX_TOTAL_BYTES) continue;

    totalBytes += bytes.length;
    if (file.encoding === 'base64') {
      sandboxManager.writeBinaryFile(conversationId, path, bytes, mimeFor(path));
    } else {
      sandboxManager.writeFile(conversationId, path, file.content, mimeFor(path));
    }
    written.push(path);
  }

  return written;
}
