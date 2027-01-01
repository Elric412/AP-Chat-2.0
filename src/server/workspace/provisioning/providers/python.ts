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
  runCommand,
  runVersion,
  systemDescriptor,
  verification,
  writeMetadata,
} from './util';
import type { ProviderContext, ProviderInstallRequest, RuntimeProvider } from './types';
import type { RuntimeDescriptor, VerificationResult } from '../types';
import { uvAssetName } from '../platform';
import { parseVersion, satisfiesVersion, selectHighestVersion } from '../version';

function numericRequest(range: string): string {
  const trimmed = range.trim().replace(/^[>=^~]+/, '');
  const match = /^(\d+\.\d+(?:\.\d+)?)/.exec(trimmed);
  if (match) return match[1]!;
  const major = /^(\d+)$/.exec(trimmed);
  if (major) return major[1]!;
  return '3.12';
}

function uvEnv(ctx: ProviderContext, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    UV_PYTHON_INSTALL_DIR: path.join(ctx.storeRoot, 'python', 'installations'),
    UV_CACHE_DIR: path.join(ctx.storeRoot, '..', 'cache', 'uv'),
    ...extra,
  };
}

export class UvProvider implements RuntimeProvider {
  readonly runtime = 'uv' as const;
  readonly provides = ['uv', 'uvx'] as const;

  private descriptorAt(dest: string, ctx: ProviderContext): RuntimeDescriptor | null {
    const desc = descriptorFromMetadata(dest, 'uv', ctx);
    return desc && fs.existsSync(desc.binaryPath) ? desc : null;
  }

  detectSystem(ctx: ProviderContext): RuntimeDescriptor | null {
    const binary = findExecutableOnPath(binName(ctx, 'uv'));
    if (!binary) return null;
    const version = runVersion(binary, ['--version']);
    return version ? systemDescriptor('uv', binary, version, this.provides, ctx) : null;
  }

  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[] {
    const root = path.join(ctx.storeRoot, 'uv');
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
    const raw = await fetchJson(ctx, 'https://api.github.com/repos/astral-sh/uv/releases/latest');
    const tag = raw && typeof raw === 'object' && typeof (raw as { tag_name?: unknown }).tag_name === 'string'
      ? (raw as { tag_name: string }).tag_name.replace(/^v/, '')
      : null;
    if (!tag) throw new Error('Could not resolve the latest uv release.');
    if (!satisfiesVersion(tag, range)) throw new Error(`Latest uv release ${tag} does not satisfy "${range}".`);
    return tag;
  }

  async ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor> {
    const version = request.version;
    const dest = providerDir(ctx, 'uv', version);
    const existing = this.descriptorAt(dest, ctx);
    if (existing) return existing;
    const asset = uvAssetName(ctx.platform, ctx.arch);
    if (!asset) throw new Error(`uv does not provide a binary for ${ctx.platform}-${ctx.arch}.`);
    const baseUrl = `https://github.com/astral-sh/uv/releases/download/${version}`;
    const shaArtifact = await ctx.cache.fetchArtifact(`uv:sha:${asset}:${version}`, {
      url: `${baseUrl}/${asset}.sha256`,
      filename: `${asset}.sha256`,
      maxBytes: 64 * 1024,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const shaLine = fs.readFileSync(shaArtifact.path, 'utf-8').trim().split(/\s+/)[0] ?? '';
    if (!/^[a-f0-9]{64}$/i.test(shaLine)) throw new Error('uv checksum file was malformed.');
    const artifact = await ctx.cache.fetchArtifact(`uv:${asset}:${version}`, {
      url: `${baseUrl}/${asset}`,
      filename: asset,
      maxBytes: ctx.maxDownloadBytes,
      expectedSha256: shaLine,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const staging = path.join(path.dirname(dest), `.stage-${process.pid}-${Date.now().toString(36)}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      safeExtractArchive(artifact.path, staging, { maxBytes: ctx.maxInstallBytes });
      const root = findExtractedRoot(staging, binName(ctx, 'uv'));
      const binary = path.join(root, binName(ctx, 'uv'));
      if (!fs.existsSync(binary)) throw new Error('Extracted uv archive is missing the uv executable.');
      makeExecutable(binary);
      const actual = runVersion(binary, ['--version']);
      if (!actual || !satisfiesVersion(actual, version)) throw new Error(`uv binary reports ${actual ?? 'no version'}, expected ${version}.`);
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
      if (!published) throw new Error('Published uv runtime could not be verified.');
      return published;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  async verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult> {
    if (!fs.existsSync(descriptor.binaryPath)) {
      return verification([{ id: 'uv.binary', ok: false, detail: `uv binary missing at ${descriptor.binaryPath}.` }]);
    }
    const actual = runVersion(descriptor.binaryPath, ['--version'], descriptor.env);
    return verification([
      { id: 'uv.binary', ok: true, detail: 'uv executable exists.' },
      { id: 'uv.version', ok: actual === descriptor.version, detail: actual ? `uv reports ${actual}.` : 'uv did not report a version.' },
    ]);
  }
}

export class PythonProvider implements RuntimeProvider {
  readonly runtime = 'python' as const;
  readonly provides = ['python3', 'python', 'pip', 'pip3'] as const;

  detectSystem(ctx: ProviderContext): RuntimeDescriptor | null {
    const binary = findExecutableOnPath('python3') ?? findExecutableOnPath('python');
    if (!binary) return null;
    const version = runVersion(binary, ['--version']);
    return version ? systemDescriptor('python', binary, version, this.provides, ctx) : null;
  }

  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[] {
    const root = path.join(ctx.storeRoot, 'python', 'managed');
    let versions: string[] = [];
    try { versions = fs.readdirSync(root); } catch { return []; }
    const out: RuntimeDescriptor[] = [];
    for (const dir of versions) {
      if (!dir.startsWith('v')) continue;
      const desc = descriptorFromMetadata(path.join(root, dir, `${ctx.platform}-${ctx.arch}`), 'python', ctx);
      if (desc && fs.existsSync(desc.binaryPath)) out.push(desc);
    }
    return out;
  }

  findManaged(range: string | null, ctx: ProviderContext): RuntimeDescriptor | null {
    const matching = this.listManaged(ctx).filter((desc) => satisfiesVersion(desc.version, range));
    const chosen = selectHighestVersion(matching.map((item) => item.version), range);
    return matching.find((item) => item.version === chosen) ?? null;
  }

  async resolveVersion(range: string, ctx: ProviderContext): Promise<string> {
    return numericRequest(range);
  }

  async ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor> {
    const uv = request.dependencies.uv ?? this.uvDescriptor(ctx);
    if (!uv) throw new Error('Managed Python installation requires uv, but uv is not available and could not be acquired.');
    const wanted = numericRequest(request.range);
    const env = uvEnv(ctx);
    const installed = runCommand(uv.binaryPath, ['python', 'install', wanted], { env, timeoutMs: 300_000 });
    if (installed.status !== 0) {
      const detail = (installed.stderr || installed.stdout).trim().slice(0, 400);
      throw new Error(`uv could not install Python ${wanted}: ${detail || 'command failed'}.`);
    }
    const found = runCommand(uv.binaryPath, ['python', 'find', wanted], { env, timeoutMs: 30_000 });
    const binary = found.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    if (found.status !== 0 || !binary || !fs.existsSync(binary)) {
      throw new Error(`uv installed Python ${wanted} but did not report a usable interpreter path.`);
    }
    const version = runVersion(binary, ['--version']);
    if (!version) throw new Error('Managed Python interpreter did not report a version.');
    return {
      runtime: 'python',
      version,
      platform: ctx.platform,
      arch: ctx.arch,
      binaryPath: binary,
      binDir: path.dirname(binary),
      provides: this.provides,
      integrity: null,
      source: 'managed',
      installSource: `uv python install ${wanted}`,
      env: { UV_PYTHON_INSTALL_DIR: env.UV_PYTHON_INSTALL_DIR ?? '' },
    };
  }

  private uvDescriptor(ctx: ProviderContext): RuntimeDescriptor | null {
    const system = new UvProvider().detectSystem(ctx);
    if (system) return system;
    const managed = new UvProvider().findManaged('*', ctx);
    return managed;
  }

  async verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult> {
    if (!fs.existsSync(descriptor.binaryPath)) {
      return verification([{ id: 'python.binary', ok: false, detail: `Python binary missing at ${descriptor.binaryPath}.` }]);
    }
    const actual = runVersion(descriptor.binaryPath, ['--version'], descriptor.env ?? undefined);
    const pip = runCommand(descriptor.binaryPath, ['-m', 'pip', '--version'], { env: descriptor.env ?? undefined, timeoutMs: 15_000 });
    return verification([
      { id: 'python.binary', ok: true, detail: 'Python executable exists.' },
      { id: 'python.version', ok: Boolean(actual) && parseVersion(actual ?? '') !== null, detail: actual ? `python reports ${actual}.` : 'python did not report a version.' },
      { id: 'python.pip', ok: pip.status === 0, detail: pip.status === 0 ? 'python -m pip is available.' : 'python -m pip is not available; uv can still manage dependencies.' },
    ]);
  }
}
