/** Deterministic fingerprints and durable environment manifests. */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EnvironmentManifest, RuntimeDescriptor } from './types';
import type { WorkspacePlatform } from './platform';

export interface FingerprintInput {
  readonly backend: string;
  readonly platform: string;
  readonly arch: string;
  readonly runtimes: readonly RuntimeDescriptor[];
  readonly packageManager: { readonly name: string; readonly version: string | null } | null;
  readonly lockfileHashes: Readonly<Record<string, string>>;
  readonly manifestHashes: Readonly<Record<string, string>>;
  readonly pathConfiguration: readonly string[];
}

function stableObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableObject);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, stableObject(entry)]),
    );
  }
  return value;
}

export function computeEnvironmentFingerprint(input: FingerprintInput): string {
  const runtimes = [...input.runtimes]
    .map((runtime) => ({ runtime: runtime.runtime, version: runtime.version, platform: runtime.platform, arch: runtime.arch }))
    .sort((a, b) => `${a.runtime}:${a.version}`.localeCompare(`${b.runtime}:${b.version}`));
  const canonical = stableObject({
    version: 1,
    backend: input.backend,
    platform: input.platform,
    arch: input.arch,
    runtimes,
    packageManager: input.packageManager,
    lockfileHashes: input.lockfileHashes,
    manifestHashes: input.manifestHashes,
    pathConfiguration: input.pathConfiguration,
  });
  return `env_${createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32)}`;
}

export function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function manifestFilePath(workspaceControlDir: string): string {
  return path.join(path.resolve(workspaceControlDir), 'environment-manifest.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDescriptor(raw: unknown): RuntimeDescriptor | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.runtime !== 'string' || typeof raw.version !== 'string' || typeof raw.binaryPath !== 'string' || typeof raw.binDir !== 'string') return null;
  if (typeof raw.platform !== 'string' || typeof raw.arch !== 'string') return null;
  const provides = Array.isArray(raw.provides) ? raw.provides.filter((item): item is string => typeof item === 'string') : [];
  const source = raw.source === 'system' || raw.source === 'managed' || raw.source === 'cache' ? raw.source : null;
  if (!source) return null;
  return {
    runtime: raw.runtime as RuntimeDescriptor['runtime'],
    version: raw.version,
    platform: raw.platform,
    arch: raw.arch,
    binaryPath: raw.binaryPath,
    binDir: raw.binDir,
    provides,
    integrity: typeof raw.integrity === 'string' ? raw.integrity : null,
    source,
    installSource: typeof raw.installSource === 'string' ? raw.installSource : 'persisted',
    ...(isRecord(raw.env) ? { env: Object.fromEntries(Object.entries(raw.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) } : {}),
  };
}

/** Parse and bound an on-disk manifest; anything malformed is ignored, not trusted. */
export function parseEnvironmentManifest(raw: unknown, expectedWorkspaceId?: string): EnvironmentManifest | null {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || typeof raw.workspaceId !== 'string') return null;
  if (expectedWorkspaceId && raw.workspaceId !== expectedWorkspaceId) return null;
  if (typeof raw.environmentFingerprint !== 'string' || typeof raw.platform !== 'string' || typeof raw.arch !== 'string') return null;
  if (!Array.isArray(raw.runtimes) || raw.runtimes.length > 64) return null;
  const runtimes = raw.runtimes.map(parseDescriptor).filter((item): item is RuntimeDescriptor => item !== null);
  if (runtimes.length !== raw.runtimes.length) return null;
  if (!Array.isArray(raw.packageManagers) || !Array.isArray(raw.environmentReferences) || !Array.isArray(raw.pathConfiguration)) return null;
  if (!isRecord(raw.verification) || typeof raw.verification.ok !== 'boolean') return null;
  const dependencies = isRecord(raw.dependencies) ? raw.dependencies : {};
  const lockfileHashes = isRecord(raw.lockfileHashes)
    ? Object.fromEntries(Object.entries(raw.lockfileHashes).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : {};
  const manifestHashes = isRecord(raw.manifestHashes)
    ? Object.fromEntries(Object.entries(raw.manifestHashes).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : {};
  return {
    schemaVersion: 1,
    workspaceId: raw.workspaceId,
    backend: typeof raw.backend === 'string' ? raw.backend : 'local',
    platform: raw.platform,
    arch: raw.arch,
    runtimes,
    packageManagers: raw.packageManagers
      .filter(isRecord)
      .map((entry) => ({
        name: entry.name as WorkspacePackageManagerName,
        version: typeof entry.version === 'string' ? entry.version : null,
        path: typeof entry.path === 'string' ? entry.path : null,
      }))
      .filter((entry) => typeof entry.name === 'string'),
    dependencies: {
      installRequired: dependencies.installRequired === true,
      lockfile: typeof dependencies.lockfile === 'string' ? dependencies.lockfile : null,
      hasInstalledTree: dependencies.hasInstalledTree === true,
      packages: Array.isArray(dependencies.packages) ? dependencies.packages.filter((item): item is string => typeof item === 'string') : [],
      pythonVenv: typeof dependencies.pythonVenv === 'string' ? dependencies.pythonVenv : null,
    },
    lockfileHashes,
    manifestHashes,
    environmentReferences: raw.environmentReferences.filter((item): item is string => typeof item === 'string'),
    pathConfiguration: raw.pathConfiguration.filter((item): item is string => typeof item === 'string'),
    environmentFingerprint: raw.environmentFingerprint,
    verification: {
      ok: raw.verification.ok,
      checkedAt: typeof raw.verification.checkedAt === 'number' ? raw.verification.checkedAt : 0,
      checks: Array.isArray(raw.verification.checks)
        ? raw.verification.checks
          .filter(isRecord)
          .filter((check) => typeof check.id === 'string' && typeof check.ok === 'boolean' && typeof check.detail === 'string')
          .map((check) => ({ id: check.id as string, ok: check.ok as boolean, detail: check.detail as string }))
        : [],
    },
    creationTime: typeof raw.creationTime === 'number' ? raw.creationTime : Date.now(),
    updateTime: typeof raw.updateTime === 'number' ? raw.updateTime : Date.now(),
  };
}

type WorkspacePackageManagerName = EnvironmentManifest['packageManagers'][number]['name'];

export function loadEnvironmentManifest(workspaceControlDir: string, workspaceId: string): EnvironmentManifest | null {
  try {
    const raw = fs.readFileSync(manifestFilePath(workspaceControlDir), 'utf-8');
    return parseEnvironmentManifest(JSON.parse(raw), workspaceId);
  } catch {
    return null;
  }
}

/** Write to a staged file, fsync, then rename so a crash cannot leave a torn manifest. */
export function saveEnvironmentManifest(workspaceControlDir: string, manifest: EnvironmentManifest): void {
  const dir = path.resolve(workspaceControlDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = manifestFilePath(dir);
  const temp = path.join(dir, `.environment-manifest-${process.pid}-${Date.now().toString(36)}.tmp`);
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, body, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
  try {
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    // Directory fsync is not supported on every platform.
  }
}

export function currentPlatform(): WorkspacePlatform {
  return { platform: process.platform, arch: process.arch };
}
