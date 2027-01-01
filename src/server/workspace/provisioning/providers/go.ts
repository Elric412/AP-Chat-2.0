import fs from 'node:fs';
import path from 'node:path';
import { safeExtractArchive, findExtractedRoot } from './archive';
import {
  binName,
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
import { goPlatformName } from '../platform';
import { satisfiesVersion, selectHighestVersion, normalizeVersion } from '../version';

interface GoReleaseFile {
  readonly filename: string;
  readonly os: string;
  readonly arch: string;
  readonly version: string;
  readonly sha256: string;
  readonly kind: string;
}

interface GoRelease {
  readonly version: string;
  readonly stable: boolean;
  readonly files: readonly GoReleaseFile[];
}

function parseGoReleases(raw: unknown): GoRelease[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): GoRelease[] => {
    if (!item || typeof item !== 'object') return [];
    const record = item as { version?: unknown; stable?: unknown; files?: unknown };
    if (typeof record.version !== 'string' || !Array.isArray(record.files)) return [];
    const files = record.files.flatMap((file): GoReleaseFile[] => {
      if (!file || typeof file !== 'object') return [];
      const f = file as Record<string, unknown>;
      if (typeof f.filename !== 'string' || typeof f.os !== 'string' || typeof f.arch !== 'string' || typeof f.version !== 'string' || typeof f.sha256 !== 'string' || typeof f.kind !== 'string') return [];
      return [{ filename: f.filename, os: f.os, arch: f.arch, version: f.version, sha256: f.sha256, kind: f.kind }];
    });
    return [{ version: record.version, stable: record.stable === true, files }];
  });
}

async function goReleases(ctx: ProviderContext): Promise<GoRelease[]> {
  const raw = await fetchJson(ctx, 'https://go.dev/dl/?mode=json&include=all', 16 * 1024 * 1024);
  const releases = parseGoReleases(raw);
  if (releases.length === 0) throw new Error('Go release metadata did not contain any releases.');
  return releases;
}

export class GoProvider implements RuntimeProvider {
  readonly runtime = 'go' as const;
  readonly provides = ['go', 'gofmt'] as const;

  private descriptorAt(dest: string, ctx: ProviderContext): RuntimeDescriptor | null {
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dest, 'marker.json'), 'utf-8')) as { binaryPath?: unknown; version?: unknown; integrity?: unknown };
      if (typeof marker.binaryPath !== 'string' || typeof marker.version !== 'string') return null;
      const binary = path.isAbsolute(marker.binaryPath) ? marker.binaryPath : path.join(dest, marker.binaryPath);
      if (!fs.existsSync(binary)) return null;
      return {
        runtime: 'go',
        version: marker.version,
        platform: ctx.platform,
        arch: ctx.arch,
        binaryPath: binary,
        binDir: path.dirname(binary),
        provides: this.provides,
        integrity: typeof marker.integrity === 'string' ? marker.integrity : null,
        source: 'managed',
        installSource: 'https://go.dev/dl/',
      };
    } catch {
      return null;
    }
  }

  detectSystem(ctx: ProviderContext): RuntimeDescriptor | null {
    const binary = findExecutableOnPath(binName(ctx, 'go'));
    if (!binary) return null;
    const version = runVersion(binary, ['version']);
    return version ? systemDescriptor('go', binary, version, this.provides, ctx) : null;
  }

  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[] {
    const root = path.join(ctx.storeRoot, 'go');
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
    const exact = /^v?(\d+\.\d+(?:\.\d+)?)$/.exec(range.trim());
    if (exact && exact[1]!.split('.').length === 3) return exact[1]!;
    const releases = await goReleases(ctx);
    const stable = releases.filter((release) => release.stable).map((release) => normalizeVersion(release.version)).filter((version): version is string => version !== null && satisfiesVersion(version, range));
    if (stable.length === 0) throw new Error(`No Go release satisfies "${range}".`);
    const chosen = selectHighestVersion(stable, range);
    if (!chosen) throw new Error(`No Go release satisfies "${range}".`);
    return chosen;
  }

  async ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor> {
    const version = request.version;
    const dest = providerDir(ctx, 'go', version);
    const existing = this.descriptorAt(dest, ctx);
    if (existing) return existing;
    const mapped = goPlatformName(ctx.platform, ctx.arch);
    if (!mapped) throw new Error(`Go does not provide an official binary for ${ctx.platform}-${ctx.arch}.`);
    const releases = await goReleases(ctx);
    const release = releases.find((item) => normalizeVersion(item.version) === version);
    if (!release) throw new Error(`Go ${version} was not found in the official release index.`);
    const file = release.files.find((item) => item.os === mapped.os && item.arch === mapped.arch && item.kind === 'archive' && item.filename.endsWith(`.${mapped.archive}`));
    if (!file) throw new Error(`Go ${version} has no official ${mapped.os}/${mapped.arch} archive.`);
    const artifact = await ctx.cache.fetchArtifact(`go:${file.filename}`, {
      url: `https://dl.google.com/go/${file.filename}`,
      filename: file.filename,
      maxBytes: ctx.maxDownloadBytes,
      expectedSha256: file.sha256,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const staging = path.join(path.dirname(dest), `.stage-${process.pid}-${Date.now().toString(36)}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      safeExtractArchive(artifact.path, staging, { maxBytes: ctx.maxInstallBytes });
      const root = findExtractedRoot(staging, path.join('go', 'bin', binName(ctx, 'go')));
      const binary = path.join(root, 'go', 'bin', binName(ctx, 'go'));
      if (!fs.existsSync(binary)) throw new Error('Extracted Go archive is missing go/bin/go.');
      makeExecutable(binary);
      const actual = runVersion(binary, ['version']);
      if (!actual || !satisfiesVersion(actual, version)) throw new Error(`Go binary reports ${actual ?? 'no version'}, expected ${version}.`);
      writeMetadata(root, {
        version: actual,
        binary: path.relative(root, binary),
        binDir: path.dirname(path.relative(root, binary)),
        provides: this.provides,
        integrity: artifact.sha256,
        sourceUrl: `https://dl.google.com/go/${file.filename}`,
      });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      publishManagedDir(root, dest);
      const published = this.descriptorAt(dest, ctx);
      if (!published) throw new Error('Published Go runtime could not be verified.');
      // writeMetadata alone does not include a marker file; write it for discovery.
      fs.writeFileSync(path.join(dest, 'marker.json'), JSON.stringify({ binaryPath: published.binaryPath, version: published.version, integrity: published.integrity }), 'utf-8');
      return published;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  async verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult> {
    if (!fs.existsSync(descriptor.binaryPath)) {
      return verification([{ id: 'go.binary', ok: false, detail: `Go binary missing at ${descriptor.binaryPath}.` }]);
    }
    const actual = runVersion(descriptor.binaryPath, ['version'], descriptor.env);
    return verification([
      { id: 'go.binary', ok: true, detail: 'Go executable exists.' },
      { id: 'go.version', ok: actual === descriptor.version, detail: actual ? `go reports ${actual}.` : 'go did not report a version.' },
    ]);
  }
}
