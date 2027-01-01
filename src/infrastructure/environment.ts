/**
 * Reproducible environment manifest and fingerprinting.
 *
 * The manifest declares runtimes, package manager, lockfiles, packages,
 * credential references (never literal secret values), network policy, limits
 * and required backend capabilities. The fingerprint combines the declared
 * values with observed facts — lockfile hashes and tool versions — so two
 * workspaces that claim the same environment but resolve differently get
 * different fingerprints. `reproducible` is false whenever the manifest is
 * unpinned, a lockfile is missing, or the backend cannot enforce a declared
 * capability.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resourceManifestSchema, parseResourceManifest } from './resources';

const safeRelativePath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((value) => !value.startsWith('/') && !value.includes('\\') && !value.includes('\0'), 'path must be relative')
  .refine((value) => value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..'), 'path must not traverse');

const pinnedVersion = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^v?\d+(\.\d+){0,2}([-+][A-Za-z0-9.-]+)?$/, 'runtime versions must be pinned, for example 22.13.0');

const credentialRef = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'environment variables accept credential references only');

export const environmentLimitsSchema = z
  .object({
    timeoutMs: z.number().int().min(1_000).max(86_400_000).optional(),
    maxOutputBytes: z.number().int().min(1_024).max(1024 * 1024 * 1024).optional(),
    maxFileBytes: z.number().int().min(1_024).max(1024 * 1024 * 1024).optional(),
    maxDiskBytes: z.number().int().min(1_024).max(1024 * 1024 * 1024 * 1024).optional(),
    maxProcesses: z.number().int().min(1).max(1024).optional(),
    memoryBytes: z.number().int().min(64 * 1024 * 1024).max(1024 * 1024 * 1024 * 1024).optional(),
    cpuSeconds: z.number().int().min(1).max(86_400).optional(),
  })
  .strict();

export const environmentManifestSchema = z
  .object({
    version: z.literal(1),
    os: z.enum(['linux', 'darwin', 'windows']).optional(),
    runtimes: z
      .object({
        node: pinnedVersion.optional(),
        python: pinnedVersion.optional(),
      })
      .strict()
      .optional(),
    packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv']).optional(),
    lockfiles: z.array(safeRelativePath).max(16).optional(),
    packages: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
    buildTools: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
    /** Environment variable name -> credential reference; literal secrets are rejected by the schema. */
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,80}$/), z.object({ credentialRef }).strict()).optional(),
    resources: resourceManifestSchema.optional(),
    networkPolicy: z
      .object({
        mode: z.enum(['none', 'restricted', 'open']),
        allowedHosts: z.array(z.string().trim().min(1).max(253)).max(64),
      })
      .strict()
      .optional(),
    executionProfile: z.enum(['isolated', 'trusted-local']).optional(),
    limits: environmentLimitsSchema.optional(),
    capabilities: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
  })
  .strict();
export type EnvironmentManifest = z.infer<typeof environmentManifestSchema>;

export interface EnvironmentObservation {
  /** SHA-256 of each declared lockfile, null when the file does not exist. */
  readonly lockfileHashes: Readonly<Record<string, string | null>>;
  readonly runtimeVersions: Readonly<Record<string, string | null>>;
  readonly packageManagerVersion: string | null;
  /** Capability names the backend actually enforces, when checked. */
  readonly enforcedCapabilities?: readonly string[];
}

export interface EnvironmentFingerprint {
  readonly fingerprint: string;
  readonly reproducible: boolean;
  readonly issues: readonly string[];
}

export class EnvironmentManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentManifestError';
  }
}

export function parseEnvironmentManifest(raw: unknown): EnvironmentManifest {
  const parsed = environmentManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EnvironmentManifestError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || 'environment'}: ${issue.message}`).join('; '),
    );
  }
  if (parsed.data.resources) {
    // Validate duplicate ids, overlapping mounts and traversal with the same
    // rules the materializer uses.
    parseResourceManifest(parsed.data.resources);
  }
  return parsed.data;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

function normalizeVersion(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.trim().replace(/^v/i, '').split(/\s+/)[0] ?? null;
}

export function computeEnvironmentFingerprint(
  manifest: EnvironmentManifest,
  observation: EnvironmentObservation,
): EnvironmentFingerprint {
  const issues: string[] = [];
  const lockfileHashes: Record<string, string | null> = {};
  for (const lockfile of manifest.lockfiles ?? []) {
    const hash = observation.lockfileHashes[lockfile] ?? null;
    lockfileHashes[lockfile] = hash;
    if (!hash) issues.push(`Lockfile "${lockfile}" is missing; dependency resolution is not reproducible.`);
  }
  if ((manifest.packages?.length ?? 0) > 0 && (manifest.lockfiles?.length ?? 0) === 0) {
    issues.push('Packages are declared without a lockfile; exact resolved versions are unknown.');
  }
  const runtimeVersions: Record<string, string | null> = {};
  for (const [name, declared] of Object.entries(manifest.runtimes ?? {})) {
    const observed = normalizeVersion(observation.runtimeVersions[name] ?? null);
    const expected = normalizeVersion(declared);
    runtimeVersions[name] = observed;
    if (!observed) issues.push(`Runtime "${name}" version could not be observed.`);
    else if (observed !== expected) issues.push(`Runtime "${name}" is ${observed}, manifest pins ${expected}.`);
  }
  const packageManagerVersion = normalizeVersion(observation.packageManagerVersion);
  if (manifest.packageManager && !packageManagerVersion) {
    issues.push(`Package manager "${manifest.packageManager}" version could not be observed.`);
  }
  if (manifest.executionProfile === 'isolated' && observation.enforcedCapabilities) {
    if (!observation.enforcedCapabilities.includes('filesystemIsolation')) {
      issues.push('Manifest requires isolated execution but the backend does not enforce filesystem isolation.');
    }
  }
  for (const capability of manifest.capabilities ?? []) {
    if (observation.enforcedCapabilities && !observation.enforcedCapabilities.includes(capability)) {
      issues.push(`Required capability "${capability}" is not enforced by the backend.`);
    }
  }
  const payload = canonicalize({
    manifest,
    lockfileHashes,
    runtimeVersions: Object.fromEntries(Object.entries(runtimeVersions).sort(([a], [b]) => a.localeCompare(b))),
    packageManagerVersion,
    capabilities: [...(observation.enforcedCapabilities ?? [])].sort(),
  });
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { fingerprint, reproducible: issues.length === 0, issues };
}

export interface EnvironmentProbeRequest {
  readonly workspaceRoot: string;
  readonly manifest: EnvironmentManifest;
}

/** Probe dependency hooks so tests and different hosts can supply observed facts. */
export interface EnvironmentProbe {
  readonly readLockfileHash?: (workspaceRoot: string, relativePath: string) => Promise<string | null>;
  readonly runtimeVersion?: (runtime: string) => Promise<string | null>;
  readonly packageManagerVersion?: (manager: string) => Promise<string | null>;
  readonly enforcedCapabilities?: () => readonly string[] | undefined;
}

/**
 * Observe the workspace and compute its fingerprint. Missing facts become null
 * and mark the environment non-reproducible; they are never guessed.
 */
export async function observeEnvironment(
  request: EnvironmentProbeRequest,
  probe: EnvironmentProbe = {},
): Promise<{ fingerprint: EnvironmentFingerprint; observation: EnvironmentObservation }> {
  const lockfileHashes: Record<string, string | null> = {};
  for (const lockfile of request.manifest.lockfiles ?? []) {
    lockfileHashes[lockfile] = probe.readLockfileHash
      ? await probe.readLockfileHash(request.workspaceRoot, lockfile)
      : null;
  }
  const runtimeVersions: Record<string, string | null> = {};
  for (const runtime of Object.keys(request.manifest.runtimes ?? {})) {
    runtimeVersions[runtime] = probe.runtimeVersion ? await probe.runtimeVersion(runtime) : null;
  }
  const packageManagerVersion = request.manifest.packageManager && probe.packageManagerVersion
    ? await probe.packageManagerVersion(request.manifest.packageManager)
    : null;
  const enforcedCapabilities = probe.enforcedCapabilities?.();
  const observation: EnvironmentObservation = {
    lockfileHashes,
    runtimeVersions,
    packageManagerVersion,
    ...(enforcedCapabilities ? { enforcedCapabilities } : {}),
  };
  return { fingerprint: computeEnvironmentFingerprint(request.manifest, observation), observation };
}
