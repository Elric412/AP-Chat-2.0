import fs from 'node:fs';
import path from 'node:path';
import { safeExtractArchive, findExtractedRoot } from './archive';
import {
  binName,
  descriptorFromMetadata,
  fetchJson,
  findExecutableOnPath,
  makeExecutable,
  providerDir,
  publishManagedDir,
  runVersion,
  systemDescriptor,
  verification,
  writeMetadata,
} from './util';
import type { ProviderContext, ProviderInstallRequest, RuntimeProvider } from './types';
import type { RuntimeDescriptor, VerificationResult } from '../types';
import { bunPlatformName } from '../platform';
import { satisfiesVersion, selectHighestVersion } from '../version';

interface GithubRelease {
  readonly tag_name: string;
  readonly assets: readonly { readonly name: string; readonly browser_download_url: string }[];
}

function parseRelease(raw: unknown): GithubRelease | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as { tag_name?: unknown; assets?: unknown };
  if (typeof record.tag_name !== 'string' || !Array.isArray(record.assets)) return null;
  const assets = record.assets.flatMap((asset): { name: string; browser_download_url: string }[] => {
    if (!asset || typeof asset !== 'object') return [];
    const a = asset as { name?: unknown; browser_download_url?: unknown };
    return typeof a.name === 'string' && typeof a.browser_download_url === 'string'
      ? [{ name: a.name, browser_download_url: a.browser_download_url }]
      : [];
  });
  return { tag_name: record.tag_name, assets };
}

async function latestRelease(ctx: ProviderContext, repo: string): Promise<GithubRelease> {
  const raw = await fetchJson(ctx, `https://api.github.com/repos/${repo}/releases/latest`);
  const release = parseRelease(raw);
  if (!release) throw new Error(`Release metadata for ${repo} was malformed.`);
  return release;
}

export class BunProvider implements RuntimeProvider {
  readonly runtime = 'bun' as const;
  readonly provides = ['bun', 'bunx'] as const;

  private descriptorAt(dest: string, ctx: ProviderContext): RuntimeDescriptor | null {
    const desc = descriptorFromMetadata(dest, 'bun', ctx);
    return desc && fs.existsSync(desc.binaryPath) ? desc : null;
  }

  detectSystem(ctx: ProviderContext): RuntimeDescriptor | null {
    const binary = findExecutableOnPath(binName(ctx, 'bun'));
    if (!binary) return null;
    const version = runVersion(binary, ['--version']);
    return version ? systemDescriptor('bun', binary, version, this.provides, ctx) : null;
  }

  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[] {
    const root = path.join(ctx.storeRoot, 'bun');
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

  async resolveVersion(range: string, ctx: ProviderContext): Promise<string> {
    const exact = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(range.trim());
    if (exact) return exact[1]!;
    const release = await latestRelease(ctx, 'oven-sh/bun');
    const version = release.tag_name.replace(/^bun-v?/i, '');
    if (!satisfiesVersion(version, range)) throw new Error(`Latest Bun release ${version} does not satisfy "${range}".`);
    return version;
  }

  async ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor> {
    const version = request.version;
    const dest = providerDir(ctx, 'bun', version);
    const existing = this.descriptorAt(dest, ctx);
    if (existing) return existing;
    const mapped = bunPlatformName(ctx.platform, ctx.arch);
    if (!mapped) throw new Error(`Bun does not provide an official binary for ${ctx.platform}-${ctx.arch}.`);
    const asset = `bun-${mapped.os}-${mapped.arch}.zip`;
    const release = await latestRelease(ctx, 'oven-sh/bun');
    const baseUrl = `https://github.com/oven-sh/bun/releases/download/bun-v${version}`;
    const checksumArtifact = await ctx.cache.fetchArtifact(`bun:shasums:${version}`, {
      url: `${baseUrl}/SHASUMS256.txt`,
      filename: 'SHASUMS256.txt',
      maxBytes: 2 * 1024 * 1024,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const body = fs.readFileSync(checksumArtifact.path, 'utf-8');
    let sha256: string | null = null;
    for (const line of body.split(/\r?\n/)) {
      const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
      if (match && (match[2] === asset || match[2] === `bun-${mapped.os}-${mapped.arch}/${binName(ctx, 'bun')}`)) sha256 = match[1]!.toLowerCase();
    }
    if (!sha256) throw new Error(`No official SHA-256 checksum found for Bun asset ${asset}.`);
    void release;
    const artifact = await ctx.cache.fetchArtifact(`bun:${asset}:${version}`, {
      url: `${baseUrl}/${asset}`,
      filename: asset,
      maxBytes: ctx.maxDownloadBytes,
      expectedSha256: sha256,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const staging = path.join(path.dirname(dest), `.stage-${process.pid}-${Date.now().toString(36)}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      safeExtractArchive(artifact.path, staging, { maxBytes: ctx.maxInstallBytes });
      const root = findExtractedRoot(staging, path.join(mapped.os === 'windows' ? '' : 'bun-' + mapped.os + '-' + mapped.arch, binName(ctx, 'bun')));
      const binary = path.join(root, binName(ctx, 'bun'));
      if (!fs.existsSync(binary)) throw new Error('Extracted Bun archive is missing the bun executable.');
      makeExecutable(binary);
      const actual = runVersion(binary, ['--version']);
      if (!actual || !satisfiesVersion(actual, version)) throw new Error(`Bun binary reports ${actual ?? 'no version'}, expected ${version}.`);
      writeMetadata(root, {
        version: actual,
        binary: path.relative(root, binary),
        binDir: path.dirname(path.relative(root, binary)) || '.',
        provides: this.provides,
        integrity: artifact.sha256,
        sourceUrl: `${baseUrl}/${asset}`,
      });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      publishManagedDir(root, dest);
      const published = this.descriptorAt(dest, ctx);
      if (!published) throw new Error('Published Bun runtime could not be verified.');
      return published;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  async verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult> {
    if (!fs.existsSync(descriptor.binaryPath)) {
      return verification([{ id: 'bun.binary', ok: false, detail: `Bun binary missing at ${descriptor.binaryPath}.` }]);
    }
    const actual = runVersion(descriptor.binaryPath, ['--version'], descriptor.env);
    return verification([
      { id: 'bun.binary', ok: true, detail: 'Bun executable exists.' },
      { id: 'bun.version', ok: actual === descriptor.version, detail: actual ? `bun reports ${actual}.` : 'bun did not report a version.' },
    ]);
  }
}
