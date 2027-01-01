import fs from 'node:fs';
import os from 'node:os';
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
import { nodePlatformName } from '../platform';
import { parseVersion, satisfiesVersion, selectHighestVersion } from '../version';

interface NodeIndexEntry {
  readonly version: string;
  readonly lts: string | false;
}

function normalizeIndex(raw: unknown): NodeIndexEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): NodeIndexEntry[] => {
    if (!entry || typeof entry !== 'object') return [];
    const record = entry as { version?: unknown; lts?: unknown };
    if (typeof record.version !== 'string') return [];
    return [{ version: record.version, lts: typeof record.lts === 'string' ? record.lts : false }];
  });
}

async function nodeIndex(ctx: ProviderContext): Promise<NodeIndexEntry[]> {
  const cached = ctx.cache.lookup('node:index');
  if (cached) {
    try { return normalizeIndex(JSON.parse(fs.readFileSync(ctx.cache.entryPath(cached), 'utf-8'))); } catch { /* refetch */ }
  }
  const raw = await fetchJson(ctx, 'https://nodejs.org/dist/index.json');
  const entries = normalizeIndex(raw);
  if (entries.length === 0) throw new Error('Node.js release index did not contain any versions.');
  return entries;
}

async function checksumFor(ctx: ProviderContext, version: string, filename: string): Promise<string> {
  const url = `https://nodejs.org/dist/v${version}/SHASUMS256.txt`;
  const artifact = await ctx.cache.fetchArtifact(`node:shasums:${version}`, {
    url,
    filename: 'SHASUMS256.txt',
    maxBytes: 2 * 1024 * 1024,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  }, ctx.fetchImpl);
  const body = fs.readFileSync(artifact.path, 'utf-8');
  for (const line of body.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && match[2] === filename) return match[1]!.toLowerCase();
  }
  throw new Error(`No official SHA-256 checksum found for ${filename}.`);
}

function locateNodeBinary(root: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? path.join(root, 'node.exe') : path.join(root, 'bin', 'node');
}

export class NodeProvider implements RuntimeProvider {
  readonly runtime = 'node' as const;
  readonly provides = ['node', 'npm', 'npx'] as const;

  private descriptorAt(dest: string, ctx: ProviderContext): RuntimeDescriptor | null {
    const desc = descriptorFromMetadata(dest, 'node', ctx);
    if (!desc) return null;
    if (!fs.existsSync(desc.binaryPath)) return null;
    return desc;
  }

  detectSystem(ctx: ProviderContext): RuntimeDescriptor | null {
    const binary = findExecutableOnPath('node');
    if (!binary) return null;
    const version = runVersion(binary, ['--version']);
    if (!version) return null;
    return systemDescriptor('node', binary, version, this.provides, ctx);
  }

  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[] {
    const runtimeRoot = path.join(ctx.storeRoot, 'node');
    let versions: string[] = [];
    try { versions = fs.readdirSync(runtimeRoot); } catch { return []; }
    const out: RuntimeDescriptor[] = [];
    for (const dir of versions) {
      if (!dir.startsWith('v')) continue;
      const desc = this.descriptorAt(path.join(runtimeRoot, dir, `${ctx.platform}-${ctx.arch}`), ctx);
      if (desc) out.push(desc);
    }
    return out;
  }

  findManaged(range: string | null, ctx: ProviderContext): RuntimeDescriptor | null {
    const managed = this.listManaged(ctx).filter((desc) => satisfiesVersion(desc.version, range));
    managed.sort((a, b) => selectHighestVersion([a.version, b.version], range) === a.version ? -1 : 1);
    return managed[0] ?? null;
  }

  async resolveVersion(range: string, ctx: ProviderContext): Promise<string> {
    const exact = /^v?(\d+\.\d+\.\d+)$/.exec(range.trim());
    if (exact) return exact[1]!;
    const entries = await nodeIndex(ctx);
    const versions = entries.map((entry) => entry.version.replace(/^v/, ''));
    const matching = versions.filter((version) => satisfiesVersion(version, range));
    if (matching.length === 0) throw new Error(`No Node.js release satisfies "${range}".`);
    const lts = entries.filter((entry) => entry.lts !== false).map((entry) => entry.version.replace(/^v/, '')).filter((version) => satisfiesVersion(version, range));
    const chosen = selectHighestVersion(lts.length > 0 ? lts : matching, range) ?? selectHighestVersion(matching, range);
    if (!chosen) throw new Error(`No Node.js release satisfies "${range}".`);
    return chosen;
  }

  async ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor> {
    const version = request.version;
    const dest = providerDir(ctx, 'node', version);
    const existing = this.descriptorAt(dest, ctx);
    if (existing) return existing;
    const mapped = nodePlatformName(ctx.platform, ctx.arch);
    if (!mapped) throw new Error(`Node.js does not provide an official binary for ${ctx.platform}-${ctx.arch}.`);
    const filename = `node-v${version}-${mapped.platform}-${mapped.arch}.${mapped.archive}`;
    const sha256 = await checksumFor(ctx, version, filename);
    const artifact = await ctx.cache.fetchArtifact(`node:${filename}`, {
      url: `https://nodejs.org/dist/v${version}/${filename}`,
      filename,
      maxBytes: ctx.maxDownloadBytes,
      expectedSha256: sha256,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const staging = path.join(path.dirname(dest), `.stage-${process.pid}-${Date.now().toString(36)}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      safeExtractArchive(artifact.path, staging, { maxBytes: ctx.maxInstallBytes });
      const extractedRoot = findExtractedRoot(staging, ctx.platform === 'win32' ? 'node.exe' : path.join('bin', 'node'));
      const binary = locateNodeBinary(extractedRoot, ctx.platform);
      if (!fs.existsSync(binary)) throw new Error('Extracted Node.js archive is missing the node binary.');
      makeExecutable(binary);
      const actual = runVersion(binary, ['--version']);
      const expectedBase = parseVersion(version);
      if (!actual || !expectedBase || !satisfiesVersion(actual, version)) {
        throw new Error(`Installed Node.js binary reports ${actual ?? 'no version'}, expected ${version}.`);
      }
      writeMetadata(extractedRoot, {
        version: actual,
        binary: path.relative(extractedRoot, binary),
        binDir: path.dirname(path.relative(extractedRoot, binary)) || '.',
        provides: this.provides,
        integrity: artifact.sha256,
        sourceUrl: `https://nodejs.org/dist/v${version}/${filename}`,
      });
      publishManagedDir(extractedRoot, dest);
      const published = this.descriptorAt(dest, ctx);
      if (!published) throw new Error('Published Node.js runtime could not be verified.');
      return published;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  async verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult> {
    const checks: { id: string; ok: boolean; detail: string }[] = [];
    if (!fs.existsSync(descriptor.binaryPath)) {
      return verification([{ id: 'node.binary', ok: false, detail: `Node binary missing at ${descriptor.binaryPath}.` }]);
    }
    const actual = runVersion(descriptor.binaryPath, ['--version'], descriptor.env);
    checks.push({ id: 'node.version', ok: actual === descriptor.version, detail: actual ? `node reports ${actual}.` : 'node did not report a version.' });
    const binDir = descriptor.binDir;
    const npmName = binName(ctx, 'npm');
    const npxName = binName(ctx, 'npx');
    checks.push({ id: 'node.npm', ok: fs.existsSync(path.join(binDir, npmName)), detail: 'npm is expected alongside the selected Node.js installation.' });
    checks.push({ id: 'node.npx', ok: fs.existsSync(path.join(binDir, npxName)), detail: 'npx is expected alongside the selected Node.js installation.' });
    return verification(checks);
  }
}

/** Select the Node.js release set without putting temp files in the workspace. */
export function temporaryDownloadDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-provision-'));
}
