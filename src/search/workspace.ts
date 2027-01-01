/**
 * Workspace containment for the search engine.
 *
 * Security exclusions are enforced here, before ignore rules. A .gitignore is an
 * indexing preference and a user can override it; a credential path or a
 * symlink escape is a hard boundary and cannot be overridden by a query.
 */

import fs from 'node:fs';
import path from 'node:path';

export class WorkspaceContainmentError extends Error {
  constructor(message: string, public readonly reason: 'escape' | 'invalid_path' | 'not_allowed' | 'sensitive') {
    super(message);
    this.name = 'WorkspaceContainmentError';
  }
}

/** Directories that are never traversed for search, regardless of options. */
export const SECURITY_EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.ssh',
  '.gnupg',
  '.apchat-index',
  '.ap-chat-search',
]);

/** Files that are never read or indexed by name, regardless of ignore rules. */
const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.envrc$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)credentials(\.json)?$/i,
  /(^|\/)secrets?(\.|$)/i,
  /(^|\/)service[-_]?account[^/]*\.json$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)kubeconfig$/i,
];

export function normalizeRelativePath(raw: string): string {
  if (typeof raw !== 'string') throw new WorkspaceContainmentError('path must be a string', 'invalid_path');
  if (raw.includes('\0')) throw new WorkspaceContainmentError('path contains a NUL byte', 'invalid_path');
  const unified = raw.replace(/\\/g, '/');
  const segments: string[] = [];
  for (const segment of unified.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') throw new WorkspaceContainmentError('path traversal is not allowed', 'escape');
    segments.push(segment);
  }
  return segments.join('/');
}

export function isSensitivePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function canonicalize(value: string): string {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

export interface WorkspaceRootOptions {
  /** Explicit allow-list of directories that may contain workspace roots. */
  allowedRoots?: readonly string[];
  maxFileBytes?: number;
}

export interface ResolvedWorkspacePath {
  relative: string;
  absolute: string;
}

export class WorkspaceRoot {
  public readonly canonicalRoot: string;
  public readonly maxFileBytes: number;

  constructor(root: string, options: WorkspaceRootOptions = {}) {
    if (!root || typeof root !== 'string') {
      throw new WorkspaceContainmentError('workspace root is required', 'invalid_path');
    }
    const canonical = canonicalize(root);
    const stat = fs.statSync(canonical);
    if (!stat.isDirectory()) {
      throw new WorkspaceContainmentError(`workspace root ${root} is not a directory`, 'invalid_path');
    }
    const allowed = options.allowedRoots ?? [];
    if (allowed.length > 0) {
      const permitted = allowed.some((candidate) => {
        const allowedRoot = canonicalize(candidate);
        return isInside(allowedRoot, canonical);
      });
      if (!permitted) {
        throw new WorkspaceContainmentError(`workspace root ${canonical} is outside the configured roots`, 'not_allowed');
      }
    }
    this.canonicalRoot = canonical;
    this.maxFileBytes = options.maxFileBytes ?? 2_000_000;
  }

  /** Resolve a workspace-relative path and prove it stays inside the root. */
  public resolve(relativePath: string, options: { allowMissing?: boolean } = {}): ResolvedWorkspacePath {
    const relative = normalizeRelativePath(relativePath);
    const absolute = path.resolve(this.canonicalRoot, relative);
    if (!isInside(this.canonicalRoot, absolute)) {
      throw new WorkspaceContainmentError('path escapes the workspace boundary', 'escape');
    }
    if (relative === '') return { relative, absolute: this.canonicalRoot };
    if (isSensitivePath(relative)) {
      throw new WorkspaceContainmentError('path is excluded by the sensitive-file policy', 'sensitive');
    }
    if (!options.allowMissing) {
      let real: string;
      try {
        real = fs.realpathSync(absolute);
      } catch {
        throw new WorkspaceContainmentError(`path does not exist: ${relative}`, 'invalid_path');
      }
      if (!isInside(this.canonicalRoot, real)) {
        throw new WorkspaceContainmentError('resolved symlink escapes the workspace boundary', 'escape');
      }
      return { relative, absolute: real };
    }
    // A path that does not exist yet is checked through its nearest existing ancestor.
    let probe = path.dirname(absolute);
    for (let depth = 0; depth < 64 && !fs.existsSync(probe); depth += 1) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    try {
      const realAncestor = fs.realpathSync(probe);
      if (!isInside(this.canonicalRoot, realAncestor)) {
        throw new WorkspaceContainmentError('parent directory resolves outside the workspace boundary', 'escape');
      }
    } catch (error) {
      if (error instanceof WorkspaceContainmentError) throw error;
    }
    return { relative, absolute };
  }

  public relativeOf(absolutePath: string): string {
    const relative = path.relative(this.canonicalRoot, absolutePath).split(path.sep).join('/');
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new WorkspaceContainmentError('path is outside the workspace boundary', 'escape');
    }
    return relative;
  }

  public contains(candidate: string): boolean {
    return isInside(this.canonicalRoot, path.resolve(candidate));
  }
}
