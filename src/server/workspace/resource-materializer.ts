/**
 * Workspace resource materializer.
 *
 * Git resources are fetched into a shared bare cache (one cache per repository,
 * serialized by a file lock), resolved to an immutable commit, and copied into
 * an isolated per-workspace mount. Local resources are copied with symlink and
 * traversal protection. Existing mounts are reused only when the recorded
 * marker proves they match the requested source and commit; any other existing
 * directory is refused instead of overwritten.
 */

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  normalizeMountPath,
  parseResourceManifest,
  ResourceManifestError,
  type ResourceManifest,
  type WorkspaceResource,
} from '../../infrastructure/resources';

export interface GitCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GitRunner = (args: readonly string[], cwd?: string) => Promise<GitCommandResult>;

export interface MaterializedResource {
  readonly id: string;
  readonly type: WorkspaceResource['type'];
  readonly mountPath: string;
  readonly absolutePath: string;
  readonly access: WorkspaceResource['access'];
  readonly sourceUrl: string | null;
  readonly resolvedCommit: string | null;
  readonly treeSha256: string | null;
  readonly reused: boolean;
  readonly credentialRef: string | null;
}

export interface ResourceProvenanceEvent {
  readonly type: 'resource.materialized' | 'resource.reused' | 'resource.failed';
  readonly resourceId: string;
  readonly mountPath: string;
  readonly resolvedCommit?: string;
  readonly detail?: string;
}

export interface MaterializeResourcesOptions {
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  /** Shared cache + marker state directory. Must be outside the workspace root. */
  readonly cacheRoot: string;
  readonly manifest: unknown;
  readonly runner?: GitRunner;
  readonly timeoutMs?: number;
  /** Allow file:// and local-path git remotes. Off by default. */
  readonly allowLocalGitUrls?: boolean;
  readonly onEvent?: (event: ResourceProvenanceEvent) => void;
}

export interface MaterializeResourcesResult {
  readonly resources: readonly MaterializedResource[];
  readonly manifestFingerprint: string;
}

export class ResourceMaterializationError extends Error {
  constructor(
    readonly code: 'invalid_manifest' | 'unsafe_path' | 'conflict' | 'git_failed' | 'revision_unresolved' | 'source_invalid' | 'lock_timeout',
    message: string,
    readonly resourceId?: string,
  ) {
    super(message);
    this.name = 'ResourceMaterializationError';
  }
}

interface ResourceMarker {
  readonly resourceId: string;
  readonly type: WorkspaceResource['type'];
  readonly access: WorkspaceResource['access'];
  readonly resolvedCommit: string | null;
  readonly sourceKey: string;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_TIMEOUT_MS = 120_000;

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'echo',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  return env;
}

export function createProcessGitRunner(timeoutMs = DEFAULT_TIMEOUT_MS): GitRunner {
  return (args, cwd) =>
    new Promise((resolve) => {
      execFile(
        'git',
        [...args],
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          env: sanitizedGitEnv(),
        },
        (error, stdout, stderr) => {
          const code = error && typeof (error as { code?: unknown }).code === 'number' ? Number((error as { code?: number }).code) : error ? 1 : 0;
          resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        },
      );
    });
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function assertCacheOutsideWorkspace(workspaceRoot: string, cacheRoot: string): void {
  const workspace = path.resolve(workspaceRoot);
  const cache = path.resolve(cacheRoot);
  if (isInside(workspace, cache) || isInside(cache, workspace)) {
    throw new ResourceMaterializationError('unsafe_path', 'Resource cache must be outside the workspace root.');
  }
}

function manifestFingerprint(manifest: ResourceManifest): string {
  const resources = manifest.resources.map((resource) => ({
    id: resource.id,
    type: resource.type,
    mountPath: resource.mountPath,
    access: resource.access,
    ...(resource.type === 'git'
      ? { url: resource.url, revision: resource.revision, credentialRef: resource.credentialRef ?? null, subdirectory: resource.subdirectory ?? null }
      : { sourcePath: resource.sourcePath }),
  }));
  return crypto.createHash('sha256').update(JSON.stringify({ version: manifest.version, resources })).digest('hex');
}

function validateGitUrl(url: string, allowLocal: boolean): 'remote' | 'local' {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ResourceMaterializationError('source_invalid', 'Git URL cannot be parsed.');
  }
  if (parsed.username || parsed.password) {
    throw new ResourceMaterializationError('source_invalid', 'Git URL must not contain embedded credentials.');
  }
  if (parsed.protocol === 'file:' || parsed.protocol === 'git:' || parsed.protocol === 'ssh:') {
    if (!allowLocal) {
      throw new ResourceMaterializationError('source_invalid', 'Only https Git URLs are allowed for external resources.');
    }
    return 'local';
  }
  if (parsed.protocol !== 'https:') {
    throw new ResourceMaterializationError('source_invalid', `Unsupported Git URL scheme "${parsed.protocol}".`);
  }
  return 'remote';
}

function repoKey(url: string): string {
  return crypto.createHash('sha256').update(url).digest('hex').slice(0, 32);
}

async function acquireLock(lockPath: string, staleMs: number, timeoutMs: number): Promise<() => Promise<void>> {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      const handle = await fsp.open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await handle.close();
      return async () => {
        try {
          await fsp.unlink(lockPath);
        } catch {
          // Lock already removed.
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      try {
        const stat = await fsp.stat(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          await fsp.unlink(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new ResourceMaterializationError('lock_timeout', 'Timed out waiting for the resource cache lock.');
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function runGit(runner: GitRunner, args: readonly string[], cwd: string | undefined, resourceId: string): Promise<string> {
  const result = await runner(args, cwd);
  if (result.code !== 0) {
    const detail = result.stderr.trim().split('\n').slice(-2).join(' ');
    throw new ResourceMaterializationError('git_failed', `Git command failed: ${detail || `exit ${result.code}`}`, resourceId);
  }
  return result.stdout.trim();
}

async function hashDirectory(root: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const walk = async (dir: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        throw new ResourceMaterializationError('source_invalid', `Symlink "${rel}" is not allowed in materialized resources.`);
      }
      if (entry.isDirectory()) {
        hash.update(`d:${rel}\n`);
        await walk(full);
      } else if (entry.isFile()) {
        const stat = await fsp.stat(full);
        hash.update(`f:${rel}:${stat.mode & 0o111 ? 'x' : '-'}:`);
        hash.update(await fsp.readFile(full));
        hash.update('\n');
      } else {
        throw new ResourceMaterializationError('source_invalid', `Unsupported file type at "${rel}".`);
      }
    }
  };
  await walk(root);
  return hash.digest('hex');
}

async function copyTree(source: string, destination: string): Promise<void> {
  await fsp.mkdir(destination, { recursive: true });
  const entries = await fsp.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) {
      throw new ResourceMaterializationError('source_invalid', `Symlink "${entry.name}" is not allowed in materialized resources.`);
    }
    if (entry.isDirectory()) {
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await fsp.copyFile(from, to);
      const stat = await fsp.stat(from);
      await fsp.chmod(to, stat.mode & 0o777);
    } else {
      throw new ResourceMaterializationError('source_invalid', `Unsupported file type at "${entry.name}".`);
    }
  }
}

async function makeReadOnly(root: string): Promise<void> {
  const entries = await fsp.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) await makeReadOnly(full);
    else if (entry.isFile()) await fsp.chmod(full, (await fsp.stat(full)).mode & 0o555);
  }
  await fsp.chmod(root, 0o555);
}

async function makeWritable(root: string): Promise<void> {
  try {
    await fsp.chmod(root, 0o755);
  } catch {
    // Directory may not exist.
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await makeWritable(full);
    } else if (entry.isFile()) {
      try {
        await fsp.chmod(full, 0o644);
      } catch {
        // Best effort before removal.
      }
    }
  }
}

async function readMarker(markerPath: string): Promise<ResourceMarker | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(markerPath, 'utf8')) as Partial<ResourceMarker>;
    if (
      typeof raw.resourceId === 'string' &&
      (raw.type === 'git' || raw.type === 'local') &&
      (raw.access === 'read-only' || raw.access === 'read-write') &&
      (typeof raw.resolvedCommit === 'string' || raw.resolvedCommit === null) &&
      typeof raw.sourceKey === 'string'
    ) {
      return raw as ResourceMarker;
    }
  } catch {
    // Missing or invalid marker: treat as no marker.
  }
  return null;
}

export async function materializeResources(options: MaterializeResourcesOptions): Promise<MaterializeResourcesResult> {
  let manifest: ResourceManifest;
  try {
    manifest = parseResourceManifest(options.manifest);
  } catch (error) {
    if (error instanceof ResourceManifestError) {
      throw new ResourceMaterializationError(
        error.code === 'overlap' || error.code === 'invalid' ? 'invalid_manifest' : 'unsafe_path',
        error.message,
      );
    }
    throw error;
  }
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const cacheRoot = path.resolve(options.cacheRoot);
  assertCacheOutsideWorkspace(workspaceRoot, cacheRoot);
  await fsp.mkdir(workspaceRoot, { recursive: true });
  await fsp.mkdir(cacheRoot, { recursive: true });
  const runner = options.runner ?? createProcessGitRunner(options.timeoutMs);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stateDir = path.join(cacheRoot, 'state', options.workspaceId);
  await fsp.mkdir(stateDir, { recursive: true });
  const results: MaterializedResource[] = [];
  const createdMounts: string[] = [];

  const emit = (event: ResourceProvenanceEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // Provenance hooks never abort materialization.
    }
  };

  try {
    for (const resource of manifest.resources) {
      const mountRel = normalizeMountPath(resource.mountPath);
      const mountPath = path.resolve(workspaceRoot, mountRel);
      if (!isInside(workspaceRoot, mountPath) || mountPath === workspaceRoot) {
        throw new ResourceMaterializationError('unsafe_path', `Mount path "${mountRel}" escapes the workspace.`, resource.id);
      }
      const markerPath = path.join(stateDir, `${resource.id}.json`);
      const existingMarker = await readMarker(markerPath);
      let mountExists = false;
      try {
        await fsp.lstat(mountPath);
        mountExists = true;
      } catch {
        mountExists = false;
      }
      if (mountExists && !existingMarker) {
        throw new ResourceMaterializationError('conflict', `Mount path "${mountRel}" already exists and is not managed by the materializer.`, resource.id);
      }

      if (resource.type === 'git') {
        validateGitUrl(resource.url, options.allowLocalGitUrls === true);
        const key = repoKey(resource.url);
        const cacheDir = path.join(cacheRoot, 'git', key);
        const lock = await acquireLock(path.join(cacheRoot, 'locks', `${key}.lock`), Math.max(timeoutMs, 300_000), timeoutMs);
        let resolvedCommit: string;
        try {
          try {
            await fsp.access(path.join(cacheDir, 'HEAD'));
          } catch {
            await fsp.rm(cacheDir, { recursive: true, force: true });
            await fsp.mkdir(path.dirname(cacheDir), { recursive: true });
            await runGit(runner, ['clone', '--mirror', '--quiet', resource.url, cacheDir], undefined, resource.id);
          }
          // Always fetch requested refs; a stale checkout is never reused for a new revision.
          await runGit(runner, ['fetch', '--prune', '--quiet', 'origin'], cacheDir, resource.id);
          try {
            resolvedCommit = await runGit(runner, ['rev-parse', '--verify', `${resource.revision}^{commit}`], cacheDir, resource.id);
          } catch {
            // The revision may be a branch or tag on the remote not yet fetched.
            const fetchAttempt = await runner(['fetch', '--quiet', 'origin', resource.revision], cacheDir);
            if (fetchAttempt.code !== 0) {
              throw new ResourceMaterializationError('revision_unresolved', `Revision "${resource.revision}" could not be obtained from the remote.`, resource.id);
            }
            try {
              resolvedCommit = await runGit(runner, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], cacheDir, resource.id);
            } catch {
              throw new ResourceMaterializationError('revision_unresolved', `Revision "${resource.revision}" did not resolve to a commit.`, resource.id);
            }
          }
          if (!/^[0-9a-f]{40}$/.test(resolvedCommit)) {
            throw new ResourceMaterializationError('revision_unresolved', 'Resolved revision is not a full commit SHA.', resource.id);
          }
        } finally {
          await lock();
        }
        if (existingMarker && existingMarker.type === 'git' && existingMarker.resolvedCommit === resolvedCommit && existingMarker.access === resource.access && mountExists) {
          const treeResult = await runner(['rev-parse', `${resolvedCommit}^{tree}`], cacheDir);
          results.push({
            id: resource.id,
            type: 'git',
            mountPath: mountRel,
            absolutePath: mountPath,
            access: resource.access,
            sourceUrl: resource.url,
            resolvedCommit,
            treeSha256: treeResult.code === 0 ? treeResult.stdout.trim() : null,
            reused: true,
            credentialRef: resource.credentialRef ?? null,
          });
          emit({ type: 'resource.reused', resourceId: resource.id, mountPath: mountRel, resolvedCommit });
          continue;
        }
        if (mountExists) {
          await makeWritable(mountPath);
          await fsp.rm(mountPath, { recursive: true, force: true });
        }
        const staging = path.join(workspaceRoot, `.resource-staging-${crypto.randomUUID()}`);
        const gitDir = path.join(staging, '.git');
        try {
          await runGit(runner, ['clone', '--quiet', '--no-checkout', '--no-hardlinks', cacheDir, staging], undefined, resource.id);
          await runGit(runner, ['checkout', '--quiet', '--detach', resolvedCommit], staging, resource.id);
          await fsp.rm(gitDir, { recursive: true, force: true });
          const contentRoot = resource.subdirectory ? path.join(staging, resource.subdirectory) : staging;
          if (!isInside(staging, contentRoot) || !fs.existsSync(contentRoot)) {
            throw new ResourceMaterializationError('source_invalid', `Subdirectory "${resource.subdirectory ?? ''}" does not exist in the resolved revision.`, resource.id);
          }
          let sourceToMove = contentRoot;
          if (resource.subdirectory) {
            const inner = path.join(staging, '.resource-content');
            await fsp.rename(contentRoot, inner);
            sourceToMove = inner;
          }
          await fsp.mkdir(path.dirname(mountPath), { recursive: true });
          await fsp.rename(sourceToMove, mountPath);
          createdMounts.push(mountPath);
          const treeSha256 = await hashDirectory(mountPath);
          const treeResult = await runner(['rev-parse', `${resolvedCommit}^{tree}`], cacheDir);
          if (resource.access === 'read-only') await makeReadOnly(mountPath);
          await fsp.writeFile(markerPath, JSON.stringify({ resourceId: resource.id, type: 'git', access: resource.access, resolvedCommit, sourceKey: resource.url } satisfies ResourceMarker));
          results.push({
            id: resource.id,
            type: 'git',
            mountPath: mountRel,
            absolutePath: mountPath,
            access: resource.access,
            sourceUrl: resource.url,
            resolvedCommit,
            treeSha256: treeResult.code === 0 ? treeResult.stdout.trim() : treeSha256,
            reused: false,
            credentialRef: resource.credentialRef ?? null,
          });
          emit({ type: 'resource.materialized', resourceId: resource.id, mountPath: mountRel, resolvedCommit });
        } finally {
          await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      } else {
        const sourcePath = path.resolve(resource.sourcePath);
        let stat: fs.Stats;
        try {
          stat = await fsp.lstat(sourcePath);
        } catch {
          throw new ResourceMaterializationError('source_invalid', `Local resource source "${sourcePath}" does not exist.`, resource.id);
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new ResourceMaterializationError('source_invalid', 'Local resource source must be a real directory.', resource.id);
        }
        const sourceKey = crypto.createHash('sha256').update(sourcePath).digest('hex');
        if (existingMarker && existingMarker.type === 'local' && existingMarker.sourceKey === sourceKey && existingMarker.access === resource.access && mountExists) {
          results.push({
            id: resource.id,
            type: 'local',
            mountPath: mountRel,
            absolutePath: mountPath,
            access: resource.access,
            sourceUrl: null,
            resolvedCommit: null,
            treeSha256: existingMarker.resolvedCommit,
            reused: true,
            credentialRef: null,
          });
          emit({ type: 'resource.reused', resourceId: resource.id, mountPath: mountRel });
          continue;
        }
        if (mountExists) {
          await makeWritable(mountPath);
          await fsp.rm(mountPath, { recursive: true, force: true });
        }
        const staging = path.join(workspaceRoot, `.resource-staging-${crypto.randomUUID()}`);
        try {
          await copyTree(sourcePath, staging);
          await fsp.mkdir(path.dirname(mountPath), { recursive: true });
          await fsp.rename(staging, mountPath);
          createdMounts.push(mountPath);
          const treeSha256 = await hashDirectory(mountPath);
          if (resource.access === 'read-only') await makeReadOnly(mountPath);
          await fsp.writeFile(
            markerPath,
            JSON.stringify({ resourceId: resource.id, type: 'local', access: resource.access, resolvedCommit: treeSha256, sourceKey } satisfies ResourceMarker),
          );
          results.push({
            id: resource.id,
            type: 'local',
            mountPath: mountRel,
            absolutePath: mountPath,
            access: resource.access,
            sourceUrl: null,
            resolvedCommit: null,
            treeSha256,
            reused: false,
            credentialRef: null,
          });
          emit({ type: 'resource.materialized', resourceId: resource.id, mountPath: mountRel });
        } finally {
          await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }
  } catch (error) {
    for (const mount of createdMounts.reverse()) {
      await makeWritable(mount).catch(() => undefined);
      await fsp.rm(mount, { recursive: true, force: true }).catch(() => undefined);
    }
    const resourceId = error instanceof ResourceMaterializationError ? error.resourceId : undefined;
    if (resourceId) emit({ type: 'resource.failed', resourceId, mountPath: '', detail: error instanceof Error ? error.message : 'Materialization failed.' });
    throw error;
  }

  return { resources: results, manifestFingerprint: manifestFingerprint(manifest) };
}
