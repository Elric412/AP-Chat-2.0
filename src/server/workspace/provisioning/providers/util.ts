import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { ProviderContext, ProviderMetadata } from './types';
import type { ProvisioningRuntimeName, RuntimeDescriptor, VerificationResult } from '../types';
import { normalizeVersion } from '../version';
import { platformKey } from '../platform';

export const METADATA_FILE = 'provider.json';

export function safeVersion(version: string): string {
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(version)) {
    throw new Error(`Invalid runtime version "${version.slice(0, 80)}".`);
  }
  return version;
}

export function providerDir(ctx: ProviderContext, runtime: ProvisioningRuntimeName, version: string): string {
  return path.join(ctx.storeRoot, runtime, `v${safeVersion(version)}`, platformKey(ctx.platform, ctx.arch));
}

export function binName(ctx: ProviderContext, name: string): string {
  return ctx.platform === 'win32' ? `${name}.exe` : name;
}

export function findExecutableOnPath(name: string, envPath = process.env.PATH ?? ''): string | null {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = path.join(dir, name + extension);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Keep scanning.
      }
    }
  }
  return null;
}

export function runVersion(binaryPath: string, args: readonly string[], env?: Readonly<Record<string, string>>): string | null {
  try {
    const result = spawnSync(binaryPath, [...args], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    if (result.error) return null;
    const output = `${result.stdout ?? ''} ${result.stderr ?? ''}`.trim();
    const match = /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/.exec(output);
    return match ? normalizeVersion(match[0]) : null;
  } catch {
    return null;
  }
}

export function runCommand(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: Readonly<Record<string, string>>; timeoutMs?: number; input?: string } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    cwd: options.cwd,
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? result.error?.message ?? '',
  };
}

export function writeMetadata(dest: string, metadata: ProviderMetadata): void {
  fs.writeFileSync(path.join(dest, METADATA_FILE), `${JSON.stringify(metadata, null, 2)}\n`, 'utf-8');
}

export function readMetadata(dest: string): ProviderMetadata | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dest, METADATA_FILE), 'utf-8')) as Partial<ProviderMetadata>;
    if (typeof raw.version !== 'string' || typeof raw.binary !== 'string' || typeof raw.binDir !== 'string') return null;
    return {
      version: raw.version,
      binary: raw.binary,
      binDir: raw.binDir,
      provides: Array.isArray(raw.provides) ? raw.provides.filter((item): item is string => typeof item === 'string') : [],
      integrity: typeof raw.integrity === 'string' ? raw.integrity : null,
      sourceUrl: typeof raw.sourceUrl === 'string' ? raw.sourceUrl : 'managed',
      ...(raw.env && typeof raw.env === 'object' ? { env: Object.fromEntries(Object.entries(raw.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) } : {}),
    };
  } catch {
    return null;
  }
}

export function descriptorFromMetadata(dest: string, runtime: ProvisioningRuntimeName, ctx: ProviderContext): RuntimeDescriptor | null {
  const metadata = readMetadata(dest);
  if (!metadata) return null;
  const binaryPath = path.isAbsolute(metadata.binary) ? metadata.binary : path.join(dest, metadata.binary);
  const binDir = path.isAbsolute(metadata.binDir) ? metadata.binDir : path.join(dest, metadata.binDir);
  if (!fs.existsSync(binaryPath) || !fs.existsSync(binDir)) return null;
  return {
    runtime,
    version: metadata.version,
    platform: ctx.platform,
    arch: ctx.arch,
    binaryPath,
    binDir,
    provides: [...metadata.provides],
    integrity: metadata.integrity,
    source: 'managed',
    installSource: metadata.sourceUrl,
    ...(metadata.env ? { env: metadata.env } : {}),
  };
}

/** Publish a staged directory atomically; a pre-existing verified directory wins. */
export function publishManagedDir(stagingRoot: string, destination: string): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fs.renameSync(stagingRoot, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EEXIST' || code === 'ENOTEMPTY') {
      // Another caller published first. Keep the existing verified install.
      fs.rmSync(stagingRoot, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

export async function fetchJson(ctx: ProviderContext, url: string, maxBytes = 8 * 1024 * 1024): Promise<unknown> {
  if (!/^https:\/\//i.test(url)) throw new Error('Refusing non-HTTPS metadata URL.');
  const response = await ctx.fetchImpl(url, {
    redirect: 'follow',
    signal: ctx.signal ?? AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'user-agent': 'ap-chat-environment-provisioner/1' },
  });
  if (!response.ok) throw new Error(`Metadata request failed: HTTP ${response.status}.`);
  const body = await response.text();
  if (body.length > maxBytes) throw new Error('Metadata response exceeds the size limit.');
  return JSON.parse(body) as unknown;
}

export function sha256OfFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function verification(checks: readonly { id: string; ok: boolean; detail: string }[]): VerificationResult {
  return { ok: checks.every((check) => check.ok), checks, checkedAt: Date.now() };
}

export function systemDescriptor(
  runtime: ProvisioningRuntimeName,
  binaryPath: string,
  version: string,
  provides: readonly string[],
  ctx: ProviderContext,
  env?: Readonly<Record<string, string>>,
): RuntimeDescriptor {
  return {
    runtime,
    version,
    platform: ctx.platform,
    arch: ctx.arch,
    binaryPath,
    binDir: path.dirname(binaryPath),
    provides: [...provides],
    integrity: null,
    source: 'system',
    installSource: 'existing host PATH',
    ...(env ? { env } : {}),
  };
}

export function makeExecutable(file: string): void {
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
}
