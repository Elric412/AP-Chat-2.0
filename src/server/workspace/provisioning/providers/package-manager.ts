/**
 * pnpm and Yarn providers.
 *
 * The package tarball is fetched from the npm registry, checked against the
 * registry's integrity value, extracted with the bounded extractor, and
 * exposed through a small wrapper that runs the package's own CLI with the
 * selected Node.js binary. Corepack is never assumed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { safeExtractArchive } from './archive';
import {
  binName,
  descriptorFromMetadata,
  fetchJson,
  makeExecutable,
  providerDir,
  publishManagedDir,
  verification,
  writeMetadata,
} from './util';
import type { ProviderContext, ProviderInstallRequest, RuntimeProvider } from './types';
import type { RuntimeDescriptor, VerificationResult } from '../types';
import { satisfiesVersion, selectHighestVersion, compareVersions } from '../version';

interface PackumentVersion {
  readonly version: string;
  readonly tarball: string;
  readonly integrity: string | null;
  readonly nodeEngine: string | null;
  readonly bin: Readonly<Record<string, string>>;
}

interface Packument {
  readonly versions: readonly PackumentVersion[];
  readonly latest: string | null;
}

function parseVersionRecord(raw: unknown): PackumentVersion | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as { version?: unknown; dist?: unknown; engines?: unknown; bin?: unknown };
  if (typeof record.version !== 'string') return null;
  const dist = record.dist && typeof record.dist === 'object' ? record.dist as { tarball?: unknown; integrity?: unknown } : {};
  if (typeof dist.tarball !== 'string') return null;
  const engines = record.engines && typeof record.engines === 'object' ? record.engines as { node?: unknown } : {};
  const bin: Record<string, string> = {};
  if (typeof record.bin === 'string') bin[record.version] = record.bin;
  else if (record.bin && typeof record.bin === 'object') {
    for (const [name, value] of Object.entries(record.bin as Record<string, unknown>)) {
      if (typeof value === 'string') bin[name] = value;
    }
  }
  return {
    version: record.version,
    tarball: dist.tarball,
    integrity: typeof dist.integrity === 'string' ? dist.integrity : null,
    nodeEngine: typeof engines.node === 'string' ? engines.node : null,
    bin,
  };
}

async function packument(ctx: ProviderContext, packageName: string): Promise<Packument> {
  const key = `npm-packument:${packageName}`;
  const cached = ctx.cache.lookup(key);
  if (cached) {
    try {
      const raw = JSON.parse(fs.readFileSync(ctx.cache.entryPath(cached), 'utf-8'));
      const parsed = parsePackument(raw);
      if (parsed) return parsed;
    } catch { /* refetch */ }
  }
  // Packuments for large packages are several MB. Download through the cache so
  // repeated resolution does not hit the registry.
  const artifact = await ctx.cache.fetchArtifact(key, {
    url: `https://registry.npmjs.org/${encodeURIComponent(packageName).replace('%40', '@')}`,
    filename: 'packument.json',
    maxBytes: 32 * 1024 * 1024,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  }, ctx.fetchImpl);
  const raw = JSON.parse(fs.readFileSync(artifact.path, 'utf-8')) as unknown;
  const parsed = parsePackument(raw);
  if (!parsed) throw new Error(`Registry metadata for ${packageName} was malformed.`);
  return parsed;
}

function parsePackument(raw: unknown): Packument | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as { versions?: unknown; 'dist-tags'?: unknown };
  const versionsRecord = record.versions && typeof record.versions === 'object' ? record.versions as Record<string, unknown> : {};
  const versions = Object.values(versionsRecord).map(parseVersionRecord).filter((item): item is PackumentVersion => item !== null);
  if (versions.length === 0) return null;
  const tags = record['dist-tags'] && typeof record['dist-tags'] === 'object' ? record['dist-tags'] as { latest?: unknown } : {};
  return { versions, latest: typeof tags.latest === 'string' ? tags.latest : null };
}

function argvToken(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

export interface NpmPackageProviderOptions {
  readonly runtime: 'pnpm' | 'yarn';
  readonly defaultVersion: string;
  readonly packageNameForVersion: (version: string, yarnGeneration?: 'classic' | 'modern') => string;
  readonly executableName: string;
}

export class NpmPackageProvider implements RuntimeProvider {
  readonly runtime: 'pnpm' | 'yarn';
  readonly provides: readonly string[];
  private readonly options: NpmPackageProviderOptions;

  constructor(options: NpmPackageProviderOptions) {
    this.options = options;
    this.runtime = options.runtime;
    this.provides = [options.executableName];
  }

  detectSystem(): RuntimeDescriptor | null {
    return null;
  }

  private descriptorAt(dest: string, ctx: ProviderContext): RuntimeDescriptor | null {
    const desc = descriptorFromMetadata(dest, this.runtime, ctx);
    return desc && fs.existsSync(desc.binaryPath) ? desc : null;
  }

  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[] {
    const root = path.join(ctx.storeRoot, this.runtime);
    let versions: string[] = [];
    try { versions = fs.readdirSync(root); } catch { return []; }
    const out: RuntimeDescriptor[] = [];
    for (const dir of versions) {
      if (!dir.startsWith('v')) continue;
      const desc = this.descriptorAt(path.join(root, dir, `${ctx.platform}-${ctx.arch}`), ctx);
      if (desc) out.push(desc);
    }
    return out;
  }

  findManaged(range: string | null, ctx: ProviderContext): RuntimeDescriptor | null {
    const matching = this.listManaged(ctx).filter((desc) => satisfiesVersion(desc.version, range));
    const chosen = selectHighestVersion(matching.map((item) => item.version), range);
    return matching.find((item) => item.version === chosen) ?? null;
  }

  async resolveVersion(range: string, ctx: ProviderContext, yarnGeneration?: 'classic' | 'modern'): Promise<string> {
    const exact = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(range.trim());
    if (exact) return exact[1]!;
    const packageName = this.options.packageNameForVersion(this.options.defaultVersion, yarnGeneration);
    const meta = await packument(ctx, packageName);
    const matching = meta.versions.filter((item) => satisfiesVersion(item.version, range)).map((item) => item.version);
    if (matching.length === 0) throw new Error(`No ${this.runtime} release satisfies "${range}".`);
    const chosen = selectHighestVersion(matching, range);
    if (!chosen) throw new Error(`No ${this.runtime} release satisfies "${range}".`);
    return chosen;
  }

  async ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor> {
    const node = request.dependencies.node;
    if (!node) throw new Error(`${this.runtime} requires a selected Node.js runtime before installation.`);
    const version = request.version;
    const dest = providerDir(ctx, this.runtime, version);
    const existing = this.descriptorAt(dest, ctx);
    if (existing) return existing;
    const yarnGeneration = this.runtime === 'yarn' ? (Number.parseInt(version, 10) >= 2 ? 'modern' : 'classic') : undefined;
    const packageName = this.options.packageNameForVersion(version, yarnGeneration);
    const meta = await packument(ctx, packageName);
    const record = meta.versions.find((item) => item.version === version);
    if (!record) throw new Error(`${packageName}@${version} was not found in the npm registry.`);
    if (record.nodeEngine && !satisfiesVersion(node.version, record.nodeEngine)) {
      throw new Error(`${this.runtime}@${version} requires node ${record.nodeEngine}; selected node is ${node.version}.`);
    }
    const artifact = await ctx.cache.fetchArtifact(`${this.runtime}:${packageName}@${version}`, {
      url: record.tarball,
      filename: `${this.runtime}-${version}.tgz`,
      maxBytes: ctx.maxDownloadBytes,
      integrity: record.integrity,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const staging = path.join(path.dirname(dest), `.stage-${process.pid}-${Date.now().toString(36)}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      safeExtractArchive(artifact.path, staging, { maxBytes: ctx.maxInstallBytes });
      const packageRoot = path.join(staging, 'package');
      if (!fs.existsSync(path.join(packageRoot, 'package.json'))) throw new Error(`${packageName}@${version} archive has no package.json.`);
      const pkg: unknown = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf-8'));
      const parsed = parseVersionRecord({ ...(typeof pkg === 'object' && pkg ? pkg : {}), version, dist: { tarball: record.tarball, integrity: record.integrity } });
      const bins = parsed?.bin ?? {};
      const binKey = Object.keys(bins).find((name) => name === this.options.executableName) ?? Object.keys(bins)[0];
      if (!binKey) throw new Error(`${packageName}@${version} does not declare a CLI entry point.`);
      const entryRelative = bins[binKey]!;
      const entry = path.resolve(packageRoot, entryRelative);
      if (!entry.startsWith(`${packageRoot}${path.sep}`) || !fs.existsSync(entry)) {
        throw new Error(`${packageName}@${version} has an invalid CLI entry path.`);
      }
      const publishedRoot = path.join(staging, 'runtime');
      const binDir = path.join(publishedRoot, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.renameSync(packageRoot, path.join(publishedRoot, 'package'));
      const finalEntry = path.join(publishedRoot, 'package', path.relative(packageRoot, entry));
      const wrapperBase = this.options.executableName;
      if (ctx.platform === 'win32') {
        const wrapper = path.join(binDir, `${wrapperBase}.cmd`);
        fs.writeFileSync(wrapper, `@echo off\r\n"${node.binaryPath}" "${finalEntry}" %*\r\n`, 'utf-8');
      } else {
        const wrapper = path.join(binDir, wrapperBase);
        fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${argvToken(node.binaryPath)} ${argvToken(finalEntry)} "$@"\n`, 'utf-8');
        makeExecutable(wrapper);
      }
      writeMetadata(publishedRoot, {
        version,
        binary: path.join('bin', ctx.platform === 'win32' ? `${wrapperBase}.cmd` : wrapperBase),
        binDir: 'bin',
        provides: this.provides,
        integrity: artifact.sha256,
        sourceUrl: record.tarball,
      });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      publishManagedDir(publishedRoot, dest);
      const published = this.descriptorAt(dest, ctx);
      if (!published) throw new Error(`Published ${this.runtime} runtime could not be verified.`);
      return published;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  async verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult> {
    if (!fs.existsSync(descriptor.binaryPath)) {
      return verification([{ id: `${this.runtime}.binary`, ok: false, detail: `${this.runtime} executable missing at ${descriptor.binaryPath}.` }]);
    }
    if (ctx.platform !== 'win32') fs.accessSync(descriptor.binaryPath, fs.constants.X_OK);
    return verification([
      { id: `${this.runtime}.binary`, ok: true, detail: `${this.runtime} wrapper exists.` },
      { id: `${this.runtime}.version`, ok: Boolean(descriptor.version), detail: `declared version ${descriptor.version}.` },
    ]);
  }
}

export const PNPM_DEFAULT_VERSION = '10.15.0';
export const YARN_CLASSIC_DEFAULT_VERSION = '1.22.22';
export const YARN_MODERN_DEFAULT_VERSION = '4.9.2';

export function createPnpmProvider(): NpmPackageProvider {
  return new NpmPackageProvider({
    runtime: 'pnpm',
    defaultVersion: PNPM_DEFAULT_VERSION,
    packageNameForVersion: () => 'pnpm',
    executableName: 'pnpm',
  });
}

export function createYarnProvider(): NpmPackageProvider {
  return new NpmPackageProvider({
    runtime: 'yarn',
    defaultVersion: YARN_CLASSIC_DEFAULT_VERSION,
    packageNameForVersion: (version, generation) => {
      const modern = generation === 'modern' || (generation === undefined && Number.parseInt(version, 10) >= 2);
      return modern ? '@yarnpkg/cli-dist' : 'yarn';
    },
    executableName: 'yarn',
  });
}

/** Used by tests to sort versions deterministically. */
export function comparePackageVersions(a: string, b: string): number {
  return compareVersions(a, b);
}

export type { binName };
