import fs from 'node:fs';
import path from 'node:path';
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
import { rustTriple } from '../platform';
import { satisfiesVersion, selectHighestVersion } from '../version';

function managedEnv(ctx: ProviderContext): Record<string, string> {
  return {
    RUSTUP_HOME: path.join(ctx.storeRoot, 'rust', 'rustup'),
    CARGO_HOME: path.join(ctx.storeRoot, 'rust', 'cargo'),
  };
}

function toolchainOf(range: string): string {
  const trimmed = range.trim();
  if (/^(stable|beta|nightly)(?:\s|$)/.test(trimmed)) return trimmed.split(/\s+/)[0]!;
  const numeric = /^(\d+\.\d+(?:\.\d+)?)/.exec(trimmed.replace(/^[>=^~]+/, ''));
  if (numeric) return numeric[1]!;
  return 'stable';
}

export class RustProvider implements RuntimeProvider {
  readonly runtime = 'rust' as const;
  readonly provides = ['rustc', 'cargo', 'rustup'] as const;

  detectSystem(ctx: ProviderContext): RuntimeDescriptor | null {
    const binary = findExecutableOnPath(binName(ctx, 'cargo'));
    if (!binary) return null;
    const version = runVersion(binary, ['--version']);
    return version ? systemDescriptor('rust', binary, version, this.provides.filter((name) => name !== 'rustup'), ctx) : null;
  }

  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[] {
    const root = path.join(ctx.storeRoot, 'rust', 'toolchains');
    let versions: string[] = [];
    try { versions = fs.readdirSync(root); } catch { return []; }
    const out: RuntimeDescriptor[] = [];
    for (const dir of versions) {
      if (!dir.startsWith('v')) continue;
      const desc = descriptorFromMetadata(path.join(root, dir, `${ctx.platform}-${ctx.arch}`), 'rust', ctx);
      if (desc && fs.existsSync(desc.binaryPath)) out.push(desc);
    }
    return out;
  }

  findManaged(range: string | null, ctx: ProviderContext): RuntimeDescriptor | null {
    const matching = this.listManaged(ctx).filter((desc) => satisfiesVersion(desc.version, range) || range === null || range === '*' || !/\d/.test(range));
    const chosen = selectHighestVersion(matching.map((item) => item.version), range);
    return matching.find((item) => item.version === chosen) ?? matching[0] ?? null;
  }

  async resolveVersion(range: string): Promise<string> {
    const toolchain = toolchainOf(range);
    return /^\d/.test(toolchain) ? toolchain : 'stable';
  }

  private async rustupInit(ctx: ProviderContext): Promise<string> {
    const system = findExecutableOnPath(binName(ctx, 'rustup'));
    if (system) return system;
    const triple = rustTriple(ctx.platform, ctx.arch);
    if (!triple) throw new Error(`Rust is not supported on ${ctx.platform}-${ctx.arch} by this provisioner.`);
    const exe = ctx.platform === 'win32' ? 'rustup-init.exe' : 'rustup-init';
    const base = `https://static.rust-lang.org/rustup/dist/${triple}`;
    const shaArtifact = await ctx.cache.fetchArtifact(`rustup:sha:${triple}`, {
      url: `${base}/${exe}.sha256`,
      filename: `${exe}.sha256`,
      maxBytes: 64 * 1024,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const sha = fs.readFileSync(shaArtifact.path, 'utf-8').trim().split(/\s+/)[0] ?? '';
    if (!/^[a-f0-9]{64}$/i.test(sha)) throw new Error('rustup-init checksum file was malformed.');
    const artifact = await ctx.cache.fetchArtifact(`rustup-init:${triple}`, {
      url: `${base}/${exe}`,
      filename: exe,
      maxBytes: ctx.maxDownloadBytes,
      expectedSha256: sha,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }, ctx.fetchImpl);
    const dest = path.join(ctx.storeRoot, 'rust', 'bootstrap', triple);
    fs.mkdirSync(dest, { recursive: true });
    const target = path.join(dest, exe);
    if (!fs.existsSync(target)) {
      const temp = `${target}.${process.pid}.tmp`;
      fs.copyFileSync(artifact.path, temp);
      makeExecutable(temp);
      fs.renameSync(temp, target);
    }
    return target;
  }

  async ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor> {
    const toolchain = toolchainOf(request.range);
    const rustup = await this.rustupInit(ctx);
    const env = managedEnv(ctx);
    const versionWord = /^\d/.test(toolchain) ? toolchain : toolchain;
    const init = runCommand(rustup, ['toolchain', 'install', versionWord, '--profile', 'minimal', '--no-self-update'], {
      env,
      timeoutMs: 600_000,
    });
    if (init.status !== 0 && !/already installed|up to date/i.test(`${init.stderr}\n${init.stdout}`)) {
      throw new Error(`Rust toolchain installation failed: ${(init.stderr || init.stdout).trim().slice(0, 400)}`);
    }
    const whichCargo = runCommand(rustup, ['which', 'cargo', '--toolchain', versionWord], { env, timeoutMs: 30_000 });
    const cargo = whichCargo.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    if (whichCargo.status !== 0 || !cargo || !fs.existsSync(cargo)) {
      throw new Error('Rust toolchain installed but cargo could not be located.');
    }
    const rustc = path.join(path.dirname(cargo), binName(ctx, 'rustc'));
    const version = runVersion(cargo, ['--version'], env) ?? versionWord;
    const dest = providerDir(ctx, 'rust', version);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    writeMetadata(dest, {
      version,
      binary: path.relative(dest, cargo) || path.basename(cargo),
      binDir: path.dirname(path.relative(dest, cargo)) || '.',
      provides: this.provides.filter((name) => name !== 'rustup'),
      integrity: null,
      sourceUrl: `rustup toolchain install ${versionWord}`,
      env: { RUSTUP_HOME: env.RUSTUP_HOME ?? '', CARGO_HOME: env.CARGO_HOME ?? '' },
    });
    // Managed toolchains live in RUSTUP_HOME; metadata points at their real
    // binaries, and the activation environment carries the managed roots.
    const descriptor: RuntimeDescriptor = {
      runtime: 'rust',
      version,
      platform: ctx.platform,
      arch: ctx.arch,
      binaryPath: cargo,
      binDir: path.dirname(cargo),
      provides: this.provides.filter((name) => name !== 'rustup'),
      integrity: null,
      source: 'managed',
      installSource: `rustup toolchain install ${versionWord}`,
      env: { RUSTUP_HOME: env.RUSTUP_HOME ?? '', CARGO_HOME: env.CARGO_HOME ?? '' },
    };
    if (!fs.existsSync(rustc)) throw new Error('Rust toolchain is missing rustc next to cargo.');
    // Publish a small marker directory for listManaged discovery.
    fs.writeFileSync(path.join(dest, 'marker.json'), JSON.stringify({ binaryPath: cargo, version }), 'utf-8');
    return descriptor;
  }

  async verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult> {
    if (!fs.existsSync(descriptor.binaryPath)) {
      return verification([{ id: 'rust.binary', ok: false, detail: `Cargo binary missing at ${descriptor.binaryPath}.` }]);
    }
    const cargoVersion = runVersion(descriptor.binaryPath, ['--version'], descriptor.env);
    const rustc = path.join(path.dirname(descriptor.binaryPath), binName(ctx, 'rustc'));
    const rustcVersion = fs.existsSync(rustc) ? runVersion(rustc, ['--version'], descriptor.env) : null;
    return verification([
      { id: 'rust.cargo', ok: Boolean(cargoVersion), detail: cargoVersion ? `cargo reports ${cargoVersion}.` : 'cargo did not report a version.' },
      { id: 'rust.rustc', ok: Boolean(rustcVersion), detail: rustcVersion ? `rustc reports ${rustcVersion}.` : 'rustc is missing next to cargo.' },
    ]);
  }
}

/** Select a Rust toolchain without putting rustup state in the user's home. */
export function rustManagedRoots(ctx: ProviderContext): { RUSTUP_HOME: string; CARGO_HOME: string } {
  return managedEnv(ctx) as { RUSTUP_HOME: string; CARGO_HOME: string };
}

export async function resolveRustToolchain(range: string): Promise<string> {
  return toolchainOf(range);
}

export type { ProviderInstallRequest };
export { fetchJson };
