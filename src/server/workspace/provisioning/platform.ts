export interface WorkspacePlatform {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}

export function platformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

export function isSupportedPlatform(platform: NodeJS.Platform, arch: string): boolean {
  if (!['linux', 'darwin', 'win32'].includes(platform)) return false;
  return ['x64', 'arm64', 'arm', 'armv7l', 'ia32', 'ppc64le', 's390x'].includes(arch);
}

export function nodePlatformName(platform: NodeJS.Platform, arch: string): { platform: string; arch: string; archive: 'tar.xz' | 'tar.gz' | 'zip' } | null {
  if (!isSupportedPlatform(platform, arch)) return null;
  if (platform === 'linux') {
    const archMap: Record<string, string> = { x64: 'x64', arm64: 'arm64', armv7l: 'armv7l', arm: 'armv7l', ppc64le: 'ppc64le', s390x: 's390x' };
    const mapped = archMap[arch];
    return mapped ? { platform: 'linux', arch: mapped, archive: 'tar.xz' } : null;
  }
  if (platform === 'darwin') {
    return arch === 'x64' || arch === 'arm64' ? { platform: 'darwin', arch, archive: 'tar.gz' } : null;
  }
  return (arch === 'x64' || arch === 'arm64') ? { platform: 'win', arch, archive: 'zip' } : null;
}

export function bunPlatformName(platform: NodeJS.Platform, arch: string): { os: string; arch: string } | null {
  if (platform === 'linux') {
    if (arch === 'x64') return { os: 'linux', arch: 'x64' };
    if (arch === 'arm64') return { os: 'linux', arch: 'aarch64' };
    if (arch === 'arm' || arch === 'armv7l') return { os: 'linux', arch: 'arm' };
  }
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) return { os: 'darwin', arch };
  if (platform === 'win32' && arch === 'x64') return { os: 'windows', arch: 'x64' };
  return null;
}

export function rustTriple(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'linux') {
    if (arch === 'x64') return 'x86_64-unknown-linux-gnu';
    if (arch === 'arm64') return 'aarch64-unknown-linux-gnu';
  }
  if (platform === 'darwin') {
    if (arch === 'x64') return 'x86_64-apple-darwin';
    if (arch === 'arm64') return 'aarch64-apple-darwin';
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'x86_64-pc-windows-msvc';
    if (arch === 'arm64') return 'aarch64-pc-windows-msvc';
  }
  return null;
}

export function uvAssetName(platform: NodeJS.Platform, arch: string): string | null {
  const triple = rustTriple(platform, arch);
  if (!triple) return null;
  const extension = platform === 'win32' ? 'zip' : 'tar.gz';
  return `uv-${triple}.${extension}`;
}

export function goPlatformName(platform: NodeJS.Platform, arch: string): { os: string; arch: string; archive: 'tar.gz' | 'zip' } | null {
  const osMap: Record<string, string> = { linux: 'linux', darwin: 'darwin', win32: 'windows' };
  const os = osMap[platform];
  if (!os) return null;
  const archMap: Record<string, string> = { x64: 'amd64', arm64: 'arm64', armv7l: 'armv6l', arm: 'armv6l', ia32: '386', ppc64le: 'ppc64le', s390x: 's390x' };
  const mapped = archMap[arch];
  if (!mapped) return null;
  return { os, arch: mapped, archive: platform === 'win32' ? 'zip' : 'tar.gz' };
}
