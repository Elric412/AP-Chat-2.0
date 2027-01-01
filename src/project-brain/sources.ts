/**
 * Workspace sources.
 *
 * Every workspace does not have the same access mechanism, so Project Brain
 * talks to one contract and the source decides what "read a file" means:
 *
 *   memory   — an in-memory fixture (tests, ephemeral analysis)
 *   sandbox  — the browser sandbox's virtual filesystem, via a narrow adapter
 *   server   — an explicitly configured root on the Node host, strictly
 *              contained, with symlinks resolved and escape refused
 *   github   — a public repository read through the GitHub API
 *
 * The contract is intentionally read-only. Writing stays where it already
 * lives: the sandbox tools and the execution kernel's file capabilities.
 */

import fs from 'node:fs/promises';
import { realpathSync as realpathSyncFs } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { sha256 } from '../apx/digest';
import { EXCLUDED_DIRECTORIES } from './inventory';
import type { WorkspaceSourceRef } from './types';

export interface WorkspaceFileEntry {
  path: string;
  bytes: number;
}

export interface WorkspaceSource {
  readonly ref: WorkspaceSourceRef;
  /** Files the workspace declares, before any index policy is applied. */
  list(): Promise<WorkspaceFileEntry[]>;
  read(path: string): Promise<string | null>;
  /** A content-derived or commit-derived identity for the current state. */
  revision(): Promise<string>;
  available(): Promise<boolean>;
  /**
   * Optional per-file content identity (a blob sha, a stored hash). When a
   * source can supply it, an unchanged file is neither read nor parsed.
   */
  fingerprints?(): Promise<Map<string, string>>;
  /** Optional diagnostic note (rate limits, truncation, …). */
  notes?(): string[];
  /**
   * Canonical local directory for server-backed workspaces. Only the server
   * source supplies it; other kinds return null so callers apply their own
   * honest unsupported path instead of guessing a host path from a locator.
   */
  localWorkspaceRoot?(): string | null;
}

// ─── Memory ─────────────────────────────────────────────────────────────

export class MemoryWorkspaceSource implements WorkspaceSource {
  public readonly ref: WorkspaceSourceRef;
  constructor(
    private readonly files: Record<string, string>,
    id = 'memory',
    private readonly revisionLabel?: string,
  ) {
    this.ref = { kind: 'memory', id, locator: id };
  }

  async list(): Promise<WorkspaceFileEntry[]> {
    return Object.entries(this.files).map(([path, content]) => ({ path, bytes: content.length }));
  }

  async read(filePath: string): Promise<string | null> {
    return this.files[filePath] ?? null;
  }

  async revision(): Promise<string> {
    if (this.revisionLabel) return this.revisionLabel;
    return sha256(
      Object.keys(this.files)
        .sort()
        .map((key) => `${key}:${sha256(this.files[key])}`)
        .join('\n'),
    ).slice(0, 16);
  }

  async available(): Promise<boolean> {
    return true;
  }
}

// ─── Sandbox (browser VFS adapter) ──────────────────────────────────────

export interface SandboxFileProvider {
  listFiles(): Array<{ path: string; content: string | null; bytes?: number }>;
  readFile(path: string): string | null;
}

/**
 * The browser sandbox exposes a virtual filesystem. This adapter takes only
 * the two operations the index needs, so Project Brain never depends on the
 * worker implementation and can run in a test without one.
 */
export class SandboxWorkspaceSource implements WorkspaceSource {
  public readonly ref: WorkspaceSourceRef;
  constructor(private readonly provider: SandboxFileProvider, conversationId: string) {
    this.ref = { kind: 'sandbox', id: conversationId, locator: conversationId };
  }

  async list(): Promise<WorkspaceFileEntry[]> {
    return this.provider
      .listFiles()
      .filter((file) => file.content !== null)
      .map((file) => ({ path: file.path, bytes: file.bytes ?? file.content?.length ?? 0 }));
  }

  async read(filePath: string): Promise<string | null> {
    return this.provider.readFile(filePath);
  }

  async revision(): Promise<string> {
    const entries = this.provider.listFiles().filter((file) => file.content !== null);
    return sha256(
      entries
        .map((file) => `${file.path}:${sha256(file.content ?? '')}`)
        .sort()
        .join('\n'),
    ).slice(0, 16);
  }

  async available(): Promise<boolean> {
    return true;
  }
}

// ─── Server workspace ──────────────────────────────────────────────────

export interface ServerWorkspaceOptions {
  root: string;
  /** Extra roots an operator allows; containment is checked against these. */
  allowedRoots: readonly string[];
  maxFileBytes: number;
}

/**
 * A directory on the Node host.
 *
 * Containment is enforced twice: the request is resolved against the root and
 * must stay inside it, and a symlink is resolved with `realpath` before its
 * content is read, so a link cannot tunnel out of the root.
 */
export class ServerWorkspaceSource implements WorkspaceSource {
  public readonly ref: WorkspaceSourceRef;
  private readonly root: string;
  private readonly diagnosticNotes: string[] = [];

  constructor(private readonly options: ServerWorkspaceOptions, projectId: string) {
    const canonicalize = (value: string): string => {
      const resolved = path.resolve(value);
      try {
        return realpathSyncFs(resolved);
      } catch {
        return resolved;
      }
    };
    this.root = canonicalize(options.root);
    this.ref = { kind: 'server', id: projectId, locator: this.root };
    const allowed = options.allowedRoots.some((candidate) => {
      const resolvedRoot = canonicalize(candidate);
      return this.root === resolvedRoot || this.root.startsWith(`${resolvedRoot}${path.sep}`);
    });
    if (!allowed) throw new Error(`workspace root ${this.root} is outside the configured roots`);
  }

  async available(): Promise<boolean> {
    try {
      const stats = await fs.stat(this.root);
      return stats.isDirectory();
    } catch {
      return false;
    }
  }

  localWorkspaceRoot(): string | null {
    return this.root;
  }

  async list(): Promise<WorkspaceFileEntry[]> {
    const entries: WorkspaceFileEntry[] = [];
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > 24 || entries.length > 50_000) return;
      let children: Dirent[];
      try {
        children = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      const subdirs: string[] = [];
      const files: Array<{ absolute: string; relative: string }> = [];
      for (const child of children) {
        const absolute = path.join(directory, child.name);
        if (child.isSymbolicLink()) {
          // Links are named but not followed during inventory.
          this.diagnosticNotes.push(`skipped symlink ${path.relative(this.root, absolute)}`);
          continue;
        }
        if (child.isDirectory()) {
          // Prune vendored/derived trees before recursing so node_modules cannot exhaust the entry cap.
          if (EXCLUDED_DIRECTORIES.has(child.name)) continue;
          subdirs.push(absolute);
        } else if (child.isFile()) {
          files.push({
            absolute,
            relative: path.relative(this.root, absolute).replace(/\\/g, '/'),
          });
        }
      }
      if (files.length > 0) {
        const statsList = await Promise.all(
          files.map((file) => fs.lstat(file.absolute).catch(() => null)),
        );
        for (let i = 0; i < files.length; i += 1) {
          const stats = statsList[i];
          if (stats?.isFile()) {
            entries.push({ path: files[i].relative, bytes: stats.size });
          }
        }
      }
      for (const subdir of subdirs) {
        if (entries.length > 50_000) return;
        await walk(subdir, depth + 1);
      }
    };
    await walk(this.root, 0);
    return entries;
  }

  async read(filePath: string): Promise<string | null> {
    const resolved = await this.resolveInsideRoot(filePath);
    if (!resolved) return null;
    const stats = await fs.stat(resolved);
    if (!stats.isFile() || stats.size > this.options.maxFileBytes) return null;
    return fs.readFile(resolved, 'utf8');
  }

  private async resolveInsideRoot(filePath: string): Promise<string | null> {
    const normalised = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalised.split('/').includes('..')) return null;
    const candidate = path.resolve(this.root, normalised);
    if (candidate !== this.root && !candidate.startsWith(`${this.root}${path.sep}`)) return null;
    try {
      const real = await fs.realpath(candidate);
      if (real !== this.root && !real.startsWith(`${this.root}${path.sep}`)) return null;
      return real;
    } catch {
      return null;
    }
  }

  async revision(): Promise<string> {
    const entries = (await this.list()).slice().sort((a, b) => a.path.localeCompare(b.path));
    // Hash actual file contents through resolveInsideRoot so same-size edits and redirected paths are detected.
    const parts: string[] = new Array(entries.length);
    const concurrency = Math.min(16, entries.length);
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      for (;;) {
        const index = cursor++;
        if (index >= entries.length) return;
        const entry = entries[index];
        const content = await this.read(entry.path).catch(() => null);
        parts[index] = `${entry.path}:${entry.bytes}:${content === null ? '<unreadable>' : sha256(content)}`;
      }
    });
    await Promise.all(workers);
    return sha256(parts.join('\n')).slice(0, 16);
  }

  notes(): string[] {
    return [...this.diagnosticNotes];
  }
}

// ─── GitHub ────────────────────────────────────────────────────────────

export interface GitHubWorkspaceOptions {
  owner: string;
  repo: string;
  branch?: string | null;
  fetchImpl?: typeof fetch;
  maxFiles?: number;
  /** Token is read from the host environment, never from project config. */
  token?: string | null;
}

export class GitHubWorkspaceSource implements WorkspaceSource {
  public readonly ref: WorkspaceSourceRef;
  private readonly fetchImpl: typeof fetch;
  private readonly diagnosticNotes: string[] = [];
  private blobCache = new Map<string, string>();
  private tree: Array<{ path: string; bytes: number; sha: string }> | null = null;
  private treeSha: string | null = null;
  private branch: string;

  constructor(private readonly options: GitHubWorkspaceOptions, projectId: string) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.branch = options.branch ?? 'HEAD';
    this.ref = { kind: 'github', id: projectId, locator: `${options.owner}/${options.repo}`, branch: this.branch };
  }

  async available(): Promise<boolean> {
    try {
      await this.loadTree();
      return true;
    } catch {
      return false;
    }
  }

  async list(): Promise<WorkspaceFileEntry[]> {
    const tree = await this.loadTree();
    const limit = this.options.maxFiles ?? 5_000;
    if (tree.length > limit) {
      this.diagnosticNotes.push(`repository tree has ${tree.length} files; indexing the first ${limit}`);
      return tree.slice(0, limit);
    }
    return tree.map((entry) => ({ path: entry.path, bytes: entry.bytes }));
  }

  async read(filePath: string): Promise<string | null> {
    const cached = this.blobCache.get(filePath);
    if (cached !== undefined) return cached;
    const tree = await this.loadTree();
    const entry = tree.find((candidate) => candidate.path === filePath);
    if (!entry) return null;
    const url = `https://raw.githubusercontent.com/${this.options.owner}/${this.options.repo}/${this.branch}/${filePath}`;
    const response = await this.fetchImpl(url, { headers: this.headers() });
    if (!response.ok) {
      if (response.status === 403 || response.status === 429) {
        this.diagnosticNotes.push('GitHub rate limit reached while reading files');
      }
      return null;
    }
    const text = await response.text();
    if (text.length > 1_000_000) return null;
    this.blobCache.set(filePath, text);
    return text;
  }

  async revision(): Promise<string> {
    await this.loadTree();
    return this.treeSha ?? (await this.list()).length.toString();
  }

  async fingerprints(): Promise<Map<string, string>> {
    const tree = await this.loadTree();
    // The blob sha is the file's content identity in git: an unchanged blob
    // has an unchanged sha, so the file is never fetched again.
    return new Map(tree.map((entry) => [entry.path, entry.sha]));
  }

  notes(): string[] {
    return [...this.diagnosticNotes];
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/vnd.github+json' };
    const token = this.options.token ?? process.env.GITHUB_TOKEN ?? null;
    if (token) headers.authorization = `Bearer ${token}`;
    return headers;
  }

  private async loadTree(): Promise<Array<{ path: string; bytes: number; sha: string }>> {
    if (this.tree) return this.tree;
    const base = `https://api.github.com/repos/${this.options.owner}/${this.options.repo}`;
    if (this.branch === 'HEAD') {
      const info = await this.fetchImpl(base, { headers: this.headers() });
      if (!info.ok) throw new Error(`GitHub repository ${this.options.owner}/${this.options.repo} is not readable (${info.status})`);
      const body = (await info.json()) as { default_branch?: string };
      this.branch = body.default_branch ?? 'main';
      this.ref.branch = this.branch;
    }
    const treeResponse = await this.fetchImpl(`${base}/git/trees/${encodeURIComponent(this.branch)}?recursive=1`, {
      headers: this.headers(),
    });
    if (!treeResponse.ok) {
      throw new Error(`GitHub tree request failed (${treeResponse.status})`);
    }
    const payload = (await treeResponse.json()) as {
      sha?: string;
      truncated?: boolean;
      tree?: Array<{ path?: string; type?: string; size?: number; sha?: string }>;
    };
    this.treeSha = payload.sha ?? null;
    if (payload.truncated) this.diagnosticNotes.push('GitHub returned a truncated tree; some files are not indexed');
    this.tree = (payload.tree ?? [])
      .filter((entry): entry is { path: string; type: string; size: number; sha: string } => entry.type === 'blob' && typeof entry.path === 'string')
      .map((entry) => ({ path: entry.path, bytes: entry.size ?? 0, sha: entry.sha ?? '' }));
    return this.tree;
  }
}

/**
 * Read many files with bounded concurrency. Sources are allowed to be slow;
 * the indexer is not allowed to become a stampede.
 */
export async function readMany(
  source: WorkspaceSource,
  paths: readonly string[],
  concurrency = 6,
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, paths.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= paths.length) return;
      const filePath = paths[index];
      const content = await source.read(filePath).catch(() => null);
      if (content !== null) results.set(filePath, content);
    }
  });
  await Promise.all(workers);
  return results;
}
