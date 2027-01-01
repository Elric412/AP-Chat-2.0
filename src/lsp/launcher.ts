import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerDefinition } from './registry';
import { isSecretEnvName } from './configuration';

export interface LaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  definitionId: string;
  cwdUri(): string;
}

export class LaunchError extends Error {
  readonly kind: 'missing_binary' | 'forbidden' | 'spawn_failed';
  constructor(message: string, kind: LaunchError['kind']) {
    super(message);
    this.name = 'LaunchError';
    this.kind = kind;
  }
}

const BASE_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'NODE_ENV', 'LSP_FAKE_MODE'];

export function buildChildEnv(definition: ServerDefinition, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of BASE_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  if (baseEnv.PATHEXT !== undefined) env.PATHEXT = baseEnv.PATHEXT;
  for (const [key, value] of Object.entries(definition.envDefaults ?? {})) {
    if (isSecretEnvName(key)) continue;
    env[key] = value;
  }
  return env;
}

export function resolveExecutable(definition: ServerDefinition, projectRoot: string): string | null {
  if (definition.projectLocalBinary) {
    const candidate = path.join(projectRoot, definition.projectLocalBinary);
    if (fs.existsSync(candidate)) return candidate;
  }
  const command = definition.command[0] ?? '';
  if (!command) return null;
  if (command.includes('/') || command.includes('\\')) {
    const resolved = path.isAbsolute(command) ? command : path.join(projectRoot, command);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const pathValue = process.env.PATH ?? '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
    const plain = path.join(dir, command);
    if (fs.existsSync(plain)) return plain;
  }
  return null;
}

export function executableOnPath(command: string): boolean {
  if (command.includes('/') || command.includes('\\')) return fs.existsSync(command);
  const pathValue = process.env.PATH ?? '';
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    if (fs.existsSync(path.join(dir, command))) return true;
  }
  return false;
}

export function assertCustomCommandAllowed(command: readonly string[], options: { ownerTrusted: boolean; allowCustom: boolean }): void {
  if (!options.allowCustom) {
    throw new LaunchError('custom language-server commands are disabled on this host', 'forbidden');
  }
  if (!options.ownerTrusted) {
    throw new LaunchError('custom language-server commands need a trusted workspace', 'forbidden');
  }
  const head = command[0] ?? '';
  if (!head || head.includes('\n') || head.includes('\0')) {
    throw new LaunchError('invalid language-server command', 'forbidden');
  }
}

export function spawnServer(spec: LaunchSpec): ChildProcess {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return child;
}

export function terminateProcessTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid !== undefined) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true }).unref();
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      return;
    }
  }
}
