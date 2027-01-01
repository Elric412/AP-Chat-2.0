import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createProcessGitRunner,
  materializeResources,
  ResourceMaterializationError,
  type GitRunner,
  type ResourceProvenanceEvent,
} from '../server/workspace/resource-materializer';
import { parseResourceManifest, ResourceManifestError } from '../infrastructure/resources';
import {
  computeEnvironmentFingerprint,
  EnvironmentManifestError,
  observeEnvironment,
  parseEnvironmentManifest,
} from '../infrastructure/environment';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    makeWritable(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeWritable(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(target, 0o755);
    } catch {
      // ignore
    }
    for (const entry of fs.readdirSync(target)) makeWritable(path.join(target, entry));
  } else if (stat.isFile()) {
    try {
      fs.chmodSync(target, 0o644);
    } catch {
      // ignore
    }
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeGitRepo(): { dir: string; first: string; second: string } {
  const dir = tempDir('ap-resource-repo-');
  git(dir, ['init', '--quiet', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'version one\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'first']);
  const first = git(dir, ['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const version = 2;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'second']);
  const second = git(dir, ['rev-parse', 'HEAD']);
  return { dir, first, second };
}

describe('resource manifest validation', () => {
  it('accepts valid manifests and rejects traversal, overlap, duplicates and embedded credentials', () => {
    const manifest = parseResourceManifest({
      version: 1,
      resources: [
        { id: 'app', type: 'git', url: 'https://github.com/example/app', revision: 'a'.repeat(40), mountPath: 'project', access: 'read-write' },
        { id: 'data', type: 'git', url: 'https://github.com/example/data', revision: 'b'.repeat(40), mountPath: 'data', access: 'read-only' },
      ],
    });
    expect(manifest.resources).toHaveLength(2);

    expect(() =>
      parseResourceManifest({
        version: 1,
        resources: [{ id: 'bad', type: 'git', url: 'https://example.com/repo', revision: 'main', mountPath: '../escape', access: 'read-write' }],
      }),
    ).toThrow(ResourceManifestError);

    expect(() =>
      parseResourceManifest({
        version: 1,
        resources: [{ id: 'bad', type: 'git', url: 'https://user:pass@example.com/repo', revision: 'main', mountPath: 'repo', access: 'read-write' }],
      }),
    ).toThrow(ResourceManifestError);

    expect(() =>
      parseResourceManifest({
        version: 1,
        resources: [
          { id: 'a', type: 'git', url: 'https://example.com/a', revision: 'main', mountPath: 'project', access: 'read-write' },
          { id: 'b', type: 'git', url: 'https://example.com/b', revision: 'main', mountPath: 'project/sub', access: 'read-only' },
        ],
      }),
    ).toThrow(/overlap/);

    expect(() =>
      parseResourceManifest({
        version: 1,
        resources: [
          { id: 'a', type: 'local', sourcePath: '/tmp/a', mountPath: 'a', access: 'read-only' },
          { id: 'a', type: 'local', sourcePath: '/tmp/b', mountPath: 'b', access: 'read-only' },
        ],
      }),
    ).toThrow(/Duplicate/);
  });
});

describe('git and local resource materialization', () => {
  it('pins revisions from a shared cache, refreshes new commits and isolates workspace copies', async () => {
    const repo = makeGitRepo();
    const base = tempDir('ap-resource-run-');
    const workspace = path.join(base, 'ws1');
    const cacheRoot = path.join(base, 'cache');
    const events: ResourceProvenanceEvent[] = [];
    const url = pathToFileURL(repo.dir).href;

    const first = await materializeResources({
      workspaceId: 'ws1',
      workspaceRoot: workspace,
      cacheRoot,
      allowLocalGitUrls: true,
      onEvent: (event) => events.push(event),
      manifest: {
        version: 1,
        resources: [{ id: 'app', type: 'git', url, revision: repo.first, mountPath: 'project', access: 'read-write' }],
      },
    });
    expect(first.resources).toHaveLength(1);
    const resource = first.resources[0]!;
    expect(resource.resolvedCommit).toBe(repo.first);
    expect(resource.reused).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'project', 'README.md'), 'utf8')).toBe('version one\n');
    expect(fs.existsSync(path.join(workspace, 'project', '.git'))).toBe(false);
    expect(events.map((event) => event.type)).toContain('resource.materialized');

    // A new workspace requesting the newer commit fetches it into the cache.
    const workspace2 = path.join(base, 'ws2');
    const second = await materializeResources({
      workspaceId: 'ws2',
      workspaceRoot: workspace2,
      cacheRoot,
      allowLocalGitUrls: true,
      manifest: {
        version: 1,
        resources: [{ id: 'app', type: 'git', url, revision: repo.second, mountPath: 'project', access: 'read-only' }],
      },
    });
    expect(second.resources[0]!.resolvedCommit).toBe(repo.second);
    expect(fs.readFileSync(path.join(workspace2, 'project', 'src', 'index.ts'), 'utf8')).toContain('version = 2');
    const readOnlyDir = fs.statSync(path.join(workspace2, 'project'));
    expect(readOnlyDir.mode & 0o222).toBe(0);

    // The first workspace remains at its pinned revision.
    expect(fs.readFileSync(path.join(workspace, 'project', 'README.md'), 'utf8')).toBe('version one\n');
    expect(fs.existsSync(path.join(workspace, 'project', 'src'))).toBe(false);

    // Reusing the same workspace keeps local edits and reports reuse.
    fs.writeFileSync(path.join(workspace, 'project', 'local-note.txt'), 'keep me');
    const reuse = await materializeResources({
      workspaceId: 'ws1',
      workspaceRoot: workspace,
      cacheRoot,
      allowLocalGitUrls: true,
      onEvent: (event) => events.push(event),
      manifest: {
        version: 1,
        resources: [{ id: 'app', type: 'git', url, revision: repo.first, mountPath: 'project', access: 'read-write' }],
      },
    });
    expect(reuse.resources[0]!.reused).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'project', 'local-note.txt'), 'utf8')).toBe('keep me');
    expect(events.some((event) => event.type === 'resource.reused')).toBe(true);
  });

  it('serializes concurrent cache updates and resolves a branch to the latest remote commit', async () => {
    const repo = makeGitRepo();
    const base = tempDir('ap-resource-concurrent-');
    const cacheRoot = path.join(base, 'cache');
    const url = pathToFileURL(repo.dir).href;
    const realRunner = createProcessGitRunner();
    let activeFetches = 0;
    let maxActiveFetches = 0;
    const runner: GitRunner = async (args, cwd) => {
      const isFetch = args[0] === 'fetch';
      if (isFetch) {
        activeFetches += 1;
        maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        return await realRunner(args, cwd);
      } finally {
        if (isFetch) activeFetches -= 1;
      }
    };

    const [a, b] = await Promise.all([
      materializeResources({
        workspaceId: 'ws-a',
        workspaceRoot: path.join(base, 'ws-a'),
        cacheRoot,
        runner,
        allowLocalGitUrls: true,
        manifest: { version: 1, resources: [{ id: 'app', type: 'git', url, revision: 'main', mountPath: 'app', access: 'read-write' }] },
      }),
      materializeResources({
        workspaceId: 'ws-b',
        workspaceRoot: path.join(base, 'ws-b'),
        cacheRoot,
        runner,
        allowLocalGitUrls: true,
        manifest: { version: 1, resources: [{ id: 'app', type: 'git', url, revision: 'main', mountPath: 'app', access: 'read-write' }] },
      }),
    ]);
    expect(a.resources[0]!.resolvedCommit).toBe(repo.second);
    expect(b.resources[0]!.resolvedCommit).toBe(repo.second);
    expect(maxActiveFetches).toBe(1);
  });

  it('fails atomically before execution when a revision cannot be obtained', async () => {
    const repo = makeGitRepo();
    const base = tempDir('ap-resource-fail-');
    const source = path.join(base, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'data.txt'), 'ok');
    const workspace = path.join(base, 'ws');
    await expect(
      materializeResources({
        workspaceId: 'ws',
        workspaceRoot: workspace,
        cacheRoot: path.join(base, 'cache'),
        allowLocalGitUrls: true,
        manifest: {
          version: 1,
          resources: [
            { id: 'data', type: 'local', sourcePath: source, mountPath: 'data', access: 'read-only' },
            {
              id: 'app',
              type: 'git',
              url: pathToFileURL(repo.dir).href,
              revision: 'f'.repeat(40),
              mountPath: 'app',
              access: 'read-write',
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: 'revision_unresolved' });
    expect(fs.existsSync(path.join(workspace, 'data'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'app'))).toBe(false);
  });

  it('copies local resources safely and rejects symlink escapes, unsafe mounts and conflicting paths', async () => {
    const base = tempDir('ap-resource-local-');
    const source = path.join(base, 'source');
    fs.mkdirSync(path.join(source, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(source, 'nested', 'file.txt'), 'content');
    const outside = path.join(base, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    const workspace = path.join(base, 'ws');

    const prepared = await materializeResources({
      workspaceId: 'ws',
      workspaceRoot: workspace,
      cacheRoot: path.join(base, 'cache'),
      manifest: {
        version: 1,
        resources: [{ id: 'data', type: 'local', sourcePath: source, mountPath: 'data', access: 'read-only' }],
      },
    });
    expect(prepared.resources[0]!.type).toBe('local');
    expect(fs.readFileSync(path.join(workspace, 'data', 'nested', 'file.txt'), 'utf8')).toBe('content');
    expect(fs.statSync(path.join(workspace, 'data')).mode & 0o222).toBe(0);

    // A symlink anywhere in a local resource is rejected.
    const linkedSource = path.join(base, 'linked-source');
    fs.mkdirSync(linkedSource);
    fs.symlinkSync(outside, path.join(linkedSource, 'escape.txt'));
    const linkedWorkspace = path.join(base, 'ws-linked');
    await expect(
      materializeResources({
        workspaceId: 'ws-linked',
        workspaceRoot: linkedWorkspace,
        cacheRoot: path.join(base, 'cache2'),
        manifest: {
          version: 1,
          resources: [{ id: 'data', type: 'local', sourcePath: linkedSource, mountPath: 'data', access: 'read-write' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'source_invalid' });
    expect(fs.existsSync(path.join(linkedWorkspace, 'data'))).toBe(false);

    // Cache inside the workspace is refused.
    await expect(
      materializeResources({
        workspaceId: 'ws',
        workspaceRoot: workspace,
        cacheRoot: path.join(workspace, 'cache-inside'),
        manifest: { version: 1, resources: [] },
      }),
    ).rejects.toMatchObject({ code: 'unsafe_path' });

    // An unmanaged existing mount is never overwritten.
    const conflictWorkspace = path.join(base, 'ws-conflict');
    fs.mkdirSync(path.join(conflictWorkspace, 'data'), { recursive: true });
    fs.writeFileSync(path.join(conflictWorkspace, 'data', 'user.txt'), 'mine');
    await expect(
      materializeResources({
        workspaceId: 'ws-conflict',
        workspaceRoot: conflictWorkspace,
        cacheRoot: path.join(base, 'cache3'),
        manifest: {
          version: 1,
          resources: [{ id: 'data', type: 'local', sourcePath: source, mountPath: 'data', access: 'read-write' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(fs.readFileSync(path.join(conflictWorkspace, 'data', 'user.txt'), 'utf8')).toBe('mine');

    // Path traversal manifests are rejected during parse.
    await expect(
      materializeResources({
        workspaceId: 'ws',
        workspaceRoot: workspace,
        cacheRoot: path.join(base, 'cache4'),
        manifest: {
          version: 1,
          resources: [{ id: 'data', type: 'local', sourcePath: source, mountPath: '../outside', access: 'read-only' }],
        },
      }),
    ).rejects.toBeInstanceOf(ResourceMaterializationError);

    // file:// git remotes are refused unless local URLs are explicitly enabled.
    const repo = makeGitRepo();
    await expect(
      materializeResources({
        workspaceId: 'ws-git',
        workspaceRoot: path.join(base, 'ws-git'),
        cacheRoot: path.join(base, 'cache5'),
        manifest: {
          version: 1,
          resources: [{ id: 'app', type: 'git', url: pathToFileURL(repo.dir).href, revision: repo.first, mountPath: 'app', access: 'read-only' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'source_invalid' });
  });
});

describe('environment manifests and fingerprints', () => {
  const manifest = {
    version: 1,
    os: 'linux',
    runtimes: { node: '22.13.0' },
    packageManager: 'npm',
    lockfiles: ['package-lock.json'],
    packages: ['zod@3.25.0'],
    env: { GITHUB_TOKEN: { credentialRef: 'github-token' } },
  };

  it('validates versions and rejects literal secrets or overlapping resources', () => {
    expect(parseEnvironmentManifest(manifest).runtimes?.node).toBe('22.13.0');
    expect(() => parseEnvironmentManifest({ ...manifest, env: { GITHUB_TOKEN: 'ghp_literal_secret_value' } })).toThrow(
      EnvironmentManifestError,
    );
    expect(() => parseEnvironmentManifest({ ...manifest, runtimes: { node: '>=22' } })).toThrow(EnvironmentManifestError);
    expect(() =>
      parseEnvironmentManifest({
        ...manifest,
        resources: {
          version: 1,
          resources: [
            { id: 'a', type: 'local', sourcePath: '/tmp/a', mountPath: 'data', access: 'read-only' },
            { id: 'b', type: 'local', sourcePath: '/tmp/b', mountPath: 'data', access: 'read-only' },
          ],
        },
      }),
    ).toThrow(/overlap/);
  });

  it('changes the fingerprint with observed lockfile and runtime facts and never claims false reproducibility', () => {
    const parsed = parseEnvironmentManifest(manifest);
    const observation = {
      lockfileHashes: { 'package-lock.json': 'a'.repeat(64) },
      runtimeVersions: { node: 'v22.13.0' },
      packageManagerVersion: '10.9.2',
    };
    const first = computeEnvironmentFingerprint(parsed, observation);
    expect(first.reproducible).toBe(true);
    expect(first.issues).toEqual([]);
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const reordered = computeEnvironmentFingerprint(parsed, {
      packageManagerVersion: '10.9.2',
      runtimeVersions: { node: '22.13.0' },
      lockfileHashes: { 'package-lock.json': 'a'.repeat(64) },
    });
    expect(reordered.fingerprint).toBe(first.fingerprint);

    const changedLock = computeEnvironmentFingerprint(parsed, {
      ...observation,
      lockfileHashes: { 'package-lock.json': 'b'.repeat(64) },
    });
    expect(changedLock.fingerprint).not.toBe(first.fingerprint);
    expect(changedLock.reproducible).toBe(true);

    const wrongRuntime = computeEnvironmentFingerprint(parsed, { ...observation, runtimeVersions: { node: '22.12.0' } });
    expect(wrongRuntime.reproducible).toBe(false);
    expect(wrongRuntime.issues.join(' ')).toContain('22.12.0');

    const missingLock = computeEnvironmentFingerprint(parsed, { ...observation, lockfileHashes: { 'package-lock.json': null } });
    expect(missingLock.reproducible).toBe(false);
    expect(missingLock.issues.join(' ')).toContain('missing');

    const unpinnedPackages = computeEnvironmentFingerprint(
      parseEnvironmentManifest({ ...manifest, lockfiles: [] }),
      { ...observation, lockfileHashes: {} },
    );
    expect(unpinnedPackages.reproducible).toBe(false);
    expect(unpinnedPackages.issues.join(' ')).toContain('without a lockfile');

    const missingCapability = computeEnvironmentFingerprint(
      parseEnvironmentManifest({ ...manifest, capabilities: ['perHostNetworkPolicy'], executionProfile: 'isolated' }),
      { ...observation, enforcedCapabilities: [] },
    );
    expect(missingCapability.reproducible).toBe(false);
    expect(missingCapability.issues.join(' ')).toContain('perHostNetworkPolicy');
    expect(missingCapability.issues.join(' ')).toContain('filesystem isolation');
  });

  it('observes only the supplied facts and leaves unknown observations unknown', async () => {
    const parsed = parseEnvironmentManifest(manifest);
    const observed = await observeEnvironment(
      { workspaceRoot: '/workspace', manifest: parsed },
      {
        readLockfileHash: async () => 'c'.repeat(64),
        runtimeVersion: async () => '22.13.0',
        packageManagerVersion: async () => '10.9.2',
        enforcedCapabilities: () => ['filesystemIsolation'],
      },
    );
    expect(observed.fingerprint.reproducible).toBe(true);
    expect(observed.observation.runtimeVersions.node).toBe('22.13.0');
    expect(observed.fingerprint.fingerprint).toBe(
      computeEnvironmentFingerprint(parsed, observed.observation).fingerprint,
    );

    const unknown = await observeEnvironment({ workspaceRoot: '/workspace', manifest: parsed });
    expect(unknown.fingerprint.reproducible).toBe(false);
    expect(unknown.observation.runtimeVersions.node).toBeNull();
    expect(unknown.observation.lockfileHashes['package-lock.json']).toBeNull();
  });
});
