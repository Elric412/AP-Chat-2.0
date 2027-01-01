/**
 * Pure package-manager command selection. Lockfile-preserving installation is
 * preferred whenever the project already has a matching lockfile.
 */

export interface DependencyCommandInput {
  readonly manager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'uv';
  readonly packages?: readonly string[];
  readonly lockfile?: string | null;
  readonly yarnGeneration?: 'classic' | 'modern';
  readonly pythonLockfile?: string | null;
  readonly pythonVenv?: string | null;
}

export interface DependencyCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly preservesLockfile: boolean;
  readonly lockfilePreserved: boolean;
  readonly reason: string;
  readonly requiresNetwork: boolean;
}

export function resolveDependencyCommand(input: DependencyCommandInput): DependencyCommand {
  const packages = input.packages ?? [];
  const add = packages.length > 0;
  switch (input.manager) {
    case 'npm': {
      if (!add && input.lockfile === 'package-lock.json') {
        return { executable: 'npm', args: ['ci'], preservesLockfile: true, lockfilePreserved: true, reason: 'package-lock.json exists; npm ci installs the locked tree.', requiresNetwork: true };
      }
      if (!add && input.lockfile === 'npm-shrinkwrap.json') {
        return { executable: 'npm', args: ['ci'], preservesLockfile: true, lockfilePreserved: true, reason: 'npm-shrinkwrap.json exists; npm ci installs the locked tree.', requiresNetwork: true };
      }
      return {
        executable: 'npm',
        args: add ? ['install', ...packages] : ['install'],
        preservesLockfile: true,
        lockfilePreserved: false,
        reason: add ? 'Install requested packages without changing existing flags.' : 'No compatible npm lockfile exists; npm install records the resolved tree.',
        requiresNetwork: true,
      };
    }
    case 'pnpm': {
      if (!add && input.lockfile === 'pnpm-lock.yaml') {
        return { executable: 'pnpm', args: ['install', '--frozen-lockfile'], preservesLockfile: true, lockfilePreserved: true, reason: 'pnpm-lock.yaml exists; --frozen-lockfile rejects lockfile edits.', requiresNetwork: true };
      }
      return { executable: 'pnpm', args: add ? ['add', ...packages] : ['install'], preservesLockfile: true, lockfilePreserved: false, reason: add ? 'Add requested packages.' : 'No pnpm lockfile exists; install records the resolved tree.', requiresNetwork: true };
    }
    case 'yarn': {
      if (input.yarnGeneration === 'modern') {
        if (!add && input.lockfile === 'yarn.lock') {
          return { executable: 'yarn', args: ['install', '--immutable'], preservesLockfile: true, lockfilePreserved: true, reason: 'Modern Yarn lockfile exists; --immutable rejects lockfile edits.', requiresNetwork: true };
        }
        return { executable: 'yarn', args: add ? ['add', ...packages] : ['install'], preservesLockfile: true, lockfilePreserved: false, reason: add ? 'Add requested packages with modern Yarn.' : 'Modern Yarn install; generation is preserved from project configuration.', requiresNetwork: true };
      }
      if (!add && input.lockfile === 'yarn.lock') {
        return { executable: 'yarn', args: ['install', '--frozen-lockfile'], preservesLockfile: true, lockfilePreserved: true, reason: 'Yarn Classic lockfile exists; --frozen-lockfile rejects lockfile edits.', requiresNetwork: true };
      }
      return { executable: 'yarn', args: add ? ['add', ...packages] : ['install'], preservesLockfile: true, lockfilePreserved: false, reason: add ? 'Add requested packages with Yarn Classic.' : 'Yarn Classic install; generation is preserved from project configuration.', requiresNetwork: true };
    }
    case 'bun': {
      if (!add && (input.lockfile === 'bun.lock' || input.lockfile === 'bun.lockb')) {
        return { executable: 'bun', args: ['install', '--frozen-lockfile'], preservesLockfile: true, lockfilePreserved: true, reason: 'Bun lockfile exists; --frozen-lockfile rejects lockfile edits.', requiresNetwork: true };
      }
      return { executable: 'bun', args: add ? ['add', ...packages] : ['install'], preservesLockfile: true, lockfilePreserved: false, reason: add ? 'Add requested packages with Bun.' : 'Bun install records the resolved tree.', requiresNetwork: true };
    }
    case 'uv': {
      if (add) {
        return { executable: 'uv', args: ['pip', 'install', ...packages], preservesLockfile: false, lockfilePreserved: false, reason: 'Install explicitly requested Python packages.', requiresNetwork: true };
      }
      if (input.pythonLockfile === 'uv.lock') {
        return { executable: 'uv', args: ['sync', '--frozen'], preservesLockfile: true, lockfilePreserved: true, reason: 'uv.lock exists; uv sync --frozen preserves the lockfile.', requiresNetwork: true };
      }
      if (input.pythonLockfile === 'requirements.txt') {
        return {
          executable: 'uv',
          args: ['pip', 'install', ...(input.pythonVenv ? ['--python', `${input.pythonVenv}/bin/python`] : []), '-r', 'requirements.txt'],
          preservesLockfile: true,
          lockfilePreserved: false,
          reason: 'Install requirements.txt into the project environment.',
          requiresNetwork: true,
        };
      }
      return {
        executable: 'uv',
        args: input.pythonLockfile ? ['sync', '--frozen'] : ['sync'],
        preservesLockfile: Boolean(input.pythonLockfile),
        lockfilePreserved: Boolean(input.pythonLockfile),
        reason: 'Synchronize the Python project environment with uv.',
        requiresNetwork: true,
      };
    }
    case 'pip': {
      if (add) {
        return { executable: 'pip', args: ['install', ...packages], preservesLockfile: false, lockfilePreserved: false, reason: 'Install explicitly requested Python packages.', requiresNetwork: true };
      }
      return {
        executable: 'pip',
        args: ['install', '-r', 'requirements.txt'],
        preservesLockfile: true,
        lockfilePreserved: false,
        reason: 'Install requirements.txt with pip.',
        requiresNetwork: true,
      };
    }
  }
}

/** True when a command may download remote code at execution time. */
export function isRemotePackageExecution(executable: string, args: readonly string[]): boolean {
  const base = executable.toLowerCase().replace(/\.(?:cmd|exe)$/, '');
  if (base === 'npx' || base === 'bunx') return true;
  if (base === 'npm' && args[0] === 'exec') return true;
  if (base === 'pnpm' && args[0] === 'dlx') return true;
  if (base === 'yarn' && args[0] === 'dlx') return true;
  return false;
}
