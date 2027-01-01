/**
 * Empirical host environment probes for the Capability Fabric.
 *
 * Every field comes from a real OS/CLI probe or Node's os/fs APIs. Missing
 * tools are reported as absent, never inferred. Probes use fixed argv arrays
 * (no shell interpolation), short timeouts, and cached results. Secret values
 * are never read into the snapshot: only boolean presence for a fixed set of
 * credential names is recorded, and global Python site-packages are never
 * treated as a prepared capsule environment.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeSandbox } from '../../harness/permissions';
import type {
  DetectedEnvironment,
  DetectedHardware,
  DetectedRuntime,
  SandboxSummary,
} from '../../capability-fabric/types';

interface ProbeEntry {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const CACHE_TTL_MS = 20_000;
let cached: { at: number; environment: DetectedEnvironment } | null = null;

const CREDENTIAL_NAMES = [
  'HF_TOKEN',
  'HUGGING_FACE_HUB_TOKEN',
  'WANDB_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'NEPTUNE_API_TOKEN',
] as const;

function runProbe(command: string, args: readonly string[], timeoutMs = 1500): { ok: boolean; stdout: string; stderr: string; detail: string } {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      detail: code === 'ENOENT' ? 'not installed' : `probe error: ${result.error.message}`,
    };
  }
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    detail: result.status === 0 ? 'ok' : `exit ${String(result.status)}`,
  };
}

function firstVersion(output: string): string | undefined {
  const match = /\d+\.\d+(?:\.\d+)?/.exec(output);
  return match?.[0];
}

function probeVersion(probes: ProbeEntry[], command: string, args: readonly string[] = ['--version']): string | undefined {
  const result = runProbe(command, args);
  const output = `${result.stdout}\n${result.stderr}`;
  const version = firstVersion(output);
  if (result.ok && version) {
    probes.push({ name: `${command} ${args.join(' ')}`.trim(), ok: true, detail: version });
    return version;
  }
  probes.push({
    name: `${command} ${args.join(' ')}`.trim(),
    ok: false,
    detail: result.ok ? 'output did not contain a version' : result.detail,
  });
  return undefined;
}

function readOsRelease(): string | undefined {
  try {
    if (fs.existsSync('/etc/os-release')) {
      const text = fs.readFileSync('/etc/os-release', 'utf8');
      const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(text);
      if (pretty) return pretty[1];
    }
  } catch {
    // ignore
  }
  return undefined;
}

function readLibc(probes: ProbeEntry[]): string | undefined {
  const getconf = runProbe('getconf', ['GNU_LIBC_VERSION']);
  if (getconf.ok && getconf.stdout.trim()) {
    const detail = getconf.stdout.trim();
    probes.push({ name: 'libc', ok: true, detail });
    return detail;
  }
  if (process.platform === 'linux') {
    const ldd = runProbe('ldd', ['--version']);
    const first = `${ldd.stdout}\n${ldd.stderr}`.split(/\r?\n/).find((line) => /libc|musl|GLIBC/i.test(line));
    if (first) {
      const detail = first.trim();
      probes.push({ name: 'libc', ok: true, detail });
      return detail;
    }
  }
  probes.push({ name: 'libc', ok: false, detail: 'not probed on this platform' });
  return undefined;
}

function readDiskFreeMb(): number | undefined {
  try {
    // Node 18.15+ exposes statfsSync; guard for older runtimes and platforms.
    const statfs = (fs as typeof fs & { statfsSync?: (path: string) => { bavail: number | bigint; bsize: number | bigint } }).statfsSync;
    if (!statfs) return undefined;
    const stats = statfs(process.cwd());
    return Math.round((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
  } catch {
    return undefined;
  }
}

function detectShell(): string | undefined {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || process.env.COMSPEC;
    return comspec ? path.basename(comspec) : 'cmd.exe';
  }
  for (const shell of ['bash', 'zsh', 'fish', 'sh']) {
    for (const dir of ['/bin', '/usr/bin', '/usr/local/bin']) {
      if (fs.existsSync(path.join(dir, shell))) return shell;
    }
  }
  return process.env.SHELL ? path.basename(process.env.SHELL) : undefined;
}

function probePython(probes: ProbeEntry[]): DetectedRuntime[] {
  const candidates = ['python3.13', 'python3.12', 'python3.11', 'python3.10', 'python3.9', 'python3', 'python'];
  const seenVersions = new Set<string>();
  const runtimes: DetectedRuntime[] = [];
  for (const candidate of candidates) {
    const result = runProbe(candidate, ['--version']);
    const version = firstVersion(`${result.stdout}\n${result.stderr}`);
    if (!result.ok || !version) {
      probes.push({ name: `${candidate} --version`, ok: false, detail: result.ok ? 'no version output' : result.detail });
      continue;
    }
    probes.push({ name: `${candidate} --version`, ok: true, detail: version });
    if (seenVersions.has(version)) continue;
    seenVersions.add(version);
    runtimes.push({ name: 'python', version, path: candidate, variant: candidate });
  }
  return runtimes;
}

function runtime(
  probes: ProbeEntry[],
  name: string,
  command: string,
  args: readonly string[] = ['--version'],
): DetectedRuntime | undefined {
  const version = probeVersion(probes, command, args);
  return version ? { name, version, path: command } : undefined;
}

function probeGpus(probes: ProbeEntry[]): DetectedHardware['gpus'] {
  const gpus: Array<DetectedHardware['gpus'][number]> = [];
  const nvidia = runProbe('nvidia-smi', [
    '--query-gpu=name,memory.total,driver_version,compute_cap',
    '--format=csv,noheader,nounits',
  ], 2500);
  if (!nvidia.ok) {
    probes.push({ name: 'nvidia-smi', ok: false, detail: nvidia.detail });
    return gpus;
  }
  probes.push({ name: 'nvidia-smi', ok: true, detail: 'query succeeded' });
  for (const line of nvidia.stdout.split(/\r?\n/)) {
    const parts = line.split(',').map((part) => part.trim());
    if (parts.length < 4 || !parts[0]) continue;
    const memory = Number(parts[1]);
    gpus.push({
      vendor: 'nvidia',
      model: parts[0],
      ...(Number.isFinite(memory) && memory > 0 ? { memoryMb: Math.round(memory) } : {}),
      ...(parts[2] ? { driverVersion: parts[2] } : {}),
      ...(parts[3] ? { computeCapability: parts[3] } : {}),
    });
  }
  return gpus;
}

function sandboxSummary(): SandboxSummary {
  const sandbox = probeSandbox();
  return {
    adapter: sandbox.adapter,
    enforced: sandbox.enforced,
    filesystemIsolation: sandbox.filesystemIsolation,
    networkIsolation: sandbox.networkIsolation,
    processContainment: sandbox.processContainment,
    detail: sandbox.detail,
  };
}

export function probeEnvironment(options: { force?: boolean } = {}): DetectedEnvironment {
  if (!options.force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.environment;
  }
  const probes: ProbeEntry[] = [];

  const runtimes: DetectedRuntime[] = [...probePython(probes)];
  const runtimeSpecs: Array<[name: string, command: string, args?: readonly string[]]> = [
    ['node', 'node', ['--version']],
    ['bun', 'bun', ['--version']],
    ['deno', 'deno', ['--version']],
    ['ruby', 'ruby', ['--version']],
    ['r', 'Rscript', ['--version']],
    ['go', 'go', ['version']],
    ['rust', 'rustc', ['--version']],
    ['java', 'java', ['-version']],
    ['gcc', 'gcc', ['--version']],
    ['g++', 'g++', ['--version']],
    ['clang', 'clang', ['--version']],
    ['cmake', 'cmake', ['--version']],
    ['make', 'make', ['--version']],
    ['ninja', 'ninja', ['--version']],
    ['nvcc', 'nvcc', ['--version']],
    ['ffmpeg', 'ffmpeg', ['-version']],
    ['docker', 'docker', ['--version']],
    ['podman', 'podman', ['--version']],
    ['bubblewrap', 'bwrap', ['--version']],
  ];
  for (const [name, command, args] of runtimeSpecs) {
    const entry = runtime(probes, name, command, args ?? ['--version']);
    if (entry) runtimes.push(entry);
  }
  const perl = runtime(probes, 'perl', 'perl', ['-e', 'print $^V']);
  if (perl) runtimes.push(perl);
  const powershell = process.platform === 'win32'
    ? runtime(probes, 'powershell', 'powershell', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'])
    : runtime(probes, 'powershell', 'pwsh', ['--version']);
  if (powershell) runtimes.push(powershell);

  const packageManagers: DetectedRuntime[] = [];
  const addPackageManager = (name: string, command: string, args: readonly string[] = ['--version']): void => {
    const entry = runtime(probes, name, command, args);
    if (entry) packageManagers.push({ ...entry, name });
  };
  addPackageManager('uv', 'uv', ['--version']);
  addPackageManager('conda', 'conda', ['--version']);
  addPackageManager('mamba', 'mamba', ['--version']);
  addPackageManager('pixi', 'pixi', ['--version']);
  addPackageManager('npm', 'npm', ['--version']);
  addPackageManager('pnpm', 'pnpm', ['--version']);
  addPackageManager('yarn', 'yarn', ['--version']);
  addPackageManager('cargo', 'cargo', ['--version']);
  const bunRuntime = runtimes.find((entry) => entry.name === 'bun');
  if (bunRuntime) packageManagers.push({ ...bunRuntime, name: 'bun' });
  if (runtimes.some((entry) => entry.name === 'python')) {
    const pipProbe = runProbe('python3', ['-m', 'pip', '--version']);
    const version = firstVersion(`${pipProbe.stdout}\n${pipProbe.stderr}`);
    if (pipProbe.ok && version) {
      probes.push({ name: 'python3 -m pip --version', ok: true, detail: version });
      packageManagers.push({ name: 'pip', version, path: 'python3 -m pip' });
    } else {
      probes.push({ name: 'python3 -m pip --version', ok: false, detail: pipProbe.ok ? 'no version output' : pipProbe.detail });
    }
  }

  const runtimesDeduped: DetectedRuntime[] = [];
  const runtimeKeys = new Set<string>();
  for (const entry of runtimes) {
    const key = `${entry.name}@${entry.version}`;
    if (runtimeKeys.has(key)) continue;
    runtimeKeys.add(key);
    runtimesDeduped.push(entry);
  }

  const cpus = os.cpus();
  const gpus = probeGpus(probes);
  const memoryTotalMb = Math.round(os.totalmem() / (1024 * 1024));
  const memoryAvailableMb = Math.round(os.freemem() / (1024 * 1024));
  const diskFreeMb = readDiskFreeMb();
  const hardware: DetectedHardware = {
    cpuArch: process.arch === 'x64' ? 'x64' : process.arch,
    ...(cpus[0]?.model ? { cpuModel: cpus[0].model.trim() } : {}),
    cpuCount: cpus.length || os.availableParallelism?.() || 1,
    memoryTotalMb,
    memoryAvailableMb,
    ...(diskFreeMb !== undefined ? { diskFreeMb } : {}),
    gpus,
  };

  const interfaces = Object.keys(os.networkInterfaces());
  const credentialsPresent = CREDENTIAL_NAMES.filter((name) => Boolean(process.env[name]));
  const libc = readLibc(probes);
  const environment: DetectedEnvironment = {
    platform: process.platform,
    arch: process.arch,
    ...(readOsRelease() ? { osRelease: readOsRelease() } : {}),
    ...(libc ? { libc } : {}),
    ...(detectShell() ? { shell: detectShell() } : {}),
    hardware,
    runtimes: runtimesDeduped,
    packageManagers,
    installedPackages: {},
    credentialsPresent,
    sandbox: sandboxSummary(),
    network: { interfaces, egressVerified: false },
    probes,
    probedAt: new Date().toISOString(),
  };
  cached = { at: Date.now(), environment };
  return environment;
}

export function clearEnvironmentProbeCache(): void {
  cached = null;
}
