/**
 * Execution-scoped Agent Skills script runtime.
 *
 * Stages an immutable snapshot of the COMPLETE skill directory (scripts,
 * sibling modules, companion configs, references, data, assets) into a fresh
 * per-execution workspace:
 *
 *   <tmpdir>/apchat-skill-exec/<executionId>/
 *     ├── skill-input/   (read-only immutable skill snapshot; secrets/caches excluded)
 *     ├── user-input/    (optional caller-specified files from the conversation sandbox)
 *     ├── work/          (script cwd during execution)
 *     └── output/        (generated artifacts captured back to the conversation sandbox)
 *
 * Reuses AP-Chat's existing `prepareSandboxLaunch`, `runPreparedProcess`,
 * `PYTHON_AUDIT_GUARD`, and `probeSandbox` — never creates a second sandbox.
 *
 * Guarantees:
 *   - Original skill directories are never mutated.
 *   - Concurrent conversations / parallel Swarm agents never share execution dirs.
 *   - Host environment variables and credentials are never leaked.
 *   - `.sh`/`.bash`/`.zsh` and unsupported runtimes are honestly refused under policy.
 *   - OS isolation status (`os` vs `trusted-local` vs `vm-isolated`) is reported honestly.
 *   - Never auto-installs packages or enables unrestricted network access.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format as utilFormat, inspect as utilInspect, isDeepStrictEqual } from 'node:util';
import {
  detectScriptRuntime,
  getScriptRuntimePolicy,
  isAllowedDotfile,
  isExcludedDirectoryName,
  isExcludedFileName,
  isSensitiveResourcePath,
  type SkillScriptRuntime,
} from '../../builtins/resources';
import {
  detectPythonThirdPartyImports,
  type SkillDependencyReport,
} from '../../builtins/dependencies';
import {
  recordDependencyCheck,
  recordScriptExecution,
  recordScriptExecutionStarted,
  recordScriptPrepared,
  recordSkillArtifactCreated,
} from '../../builtins/telemetry';
import { PYTHON_AUDIT_GUARD } from '../../harness/python-audit-guard';
import { prepareSandboxLaunch, probeSandbox } from '../../harness/permissions';
import {
  ProcessCancelledError,
  ProcessTimeoutError,
  runPreparedProcess,
} from '../../harness/process-launcher';
import { serverSandbox } from '../sandbox/server-sandbox-manager';
import {
  loadSkillLibrary,
  resolveSkillScript,
  type LoadedSkill,
  type SkillLibrary,
} from './loader';
import type { BuiltinEnablementState, BuiltinPluginEnablementState } from '../../builtins/types';

const EXEC_BASE_DIR = path.join(os.tmpdir(), 'apchat-skill-exec');
const MAX_STAGED_FILES = 1_000;
const MAX_STAGED_BYTES = 64 * 1024 * 1024;
const MAX_OUTPUT_FILES = 200;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_SCRIPT_TIMEOUT_MS = 60_000;
const MAX_STDIO_BYTES = 2 * 1024 * 1024;

export interface SkillScriptOutputArtifact {
  /** Relative path inside output/ (and promoted sandbox path). */
  path: string;
  sandboxPath?: string;
  bytes: number;
  sha256?: string;
}

export interface SkillScriptExecutionRequest {
  skillRef: string;
  scriptPath: string;
  args?: readonly string[];
  /** Optional relative paths from the conversation sandbox copied into `user-input/`. */
  inputs?: readonly string[];
  /** Optional inline key->content map staged directly into `user-input/`. */
  inlineInputs?: Readonly<Record<string, string>>;
  conversationId?: string;
  executionId?: string;
  toolCallId?: string;
  runId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  cwd?: string;
  library?: SkillLibrary;
  pluginState?: BuiltinPluginEnablementState | BuiltinEnablementState;
  /** Skip promoting outputs back to serverSandbox (used by isolated unit tests). */
  skipSandboxPromotion?: boolean;
}

export interface SkillScriptExecutionResult {
  ok: boolean;
  executionId: string;
  skillId?: string;
  skillName?: string;
  ownerPluginId?: string;
  scriptPath: string;
  runtime?: SkillScriptRuntime;
  status: 'success' | 'error' | 'timeout' | 'cancelled' | 'unsupported';
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  isolation: 'os' | 'trusted-local' | 'vm-isolated' | 'none';
  sandboxAdapter?: string;
  sandboxEnforced: boolean;
  degradedReason?: string | null;
  outputs: SkillScriptOutputArtifact[];
  stagedFileCount: number;
  stagedBytes: number;
  missingDependency?: string;
  error?: string;
  errorKind?:
    | 'permission_denied'
    | 'unsupported_policy'
    | 'unsupported_runtime'
    | 'runtime_missing'
    | 'missing_dependency'
    | 'timeout'
    | 'cancelled'
    | 'non_zero_exit'
    | 'staging_failed'
    | 'not_found'
    | 'execution_error';
}

function safeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || randomUUID();
}

function isInsideDir(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

function findPythonBinary(): string | null {
  for (const candidate of ['python3', 'python']) {
    const check = spawnSync(candidate, ['--version'], {
      stdio: 'pipe',
      timeout: 3_000,
      encoding: 'utf-8',
    });
    if (check.status === 0 && /Python\s+3\./i.test(`${check.stdout} ${check.stderr}`)) {
      return candidate;
    }
  }
  return null;
}

function stageSkillSnapshot(
  sourceRoot: string,
  destRoot: string,
): { fileCount: number; totalBytes: number; skippedSensitive: number; skippedLinks: number } {
  const sourceReal = fs.realpathSync(sourceRoot);
  fs.mkdirSync(destRoot, { recursive: true });
  let fileCount = 0;
  let totalBytes = 0;
  let skippedSensitive = 0;
  let skippedLinks = 0;
  const visitedDirs = new Set<string>([sourceReal]);

  const copyDir = (relDir: string, depth: number): void => {
    if (depth > 16 || fileCount >= MAX_STAGED_FILES || totalBytes >= MAX_STAGED_BYTES) return;
    const absSrc = relDir ? path.join(sourceReal, ...relDir.split('/')) : sourceReal;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absSrc, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (fileCount >= MAX_STAGED_FILES || totalBytes >= MAX_STAGED_BYTES) break;
      if (isExcludedDirectoryName(entry.name) || isExcludedFileName(entry.name)) continue;
      if (entry.name.startsWith('.') && !isAllowedDotfile(entry.name)) continue;

      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isSensitiveResourcePath(relPath)) {
        skippedSensitive += 1;
        continue;
      }

      const absEntry = path.join(absSrc, entry.name);
      let stat: fs.Stats;
      let targetPath = absEntry;
      try {
        stat = fs.lstatSync(absEntry);
        if (stat.isSymbolicLink()) {
          const real = fs.realpathSync(absEntry);
          if (!isInsideDir(sourceReal, real)) {
            skippedLinks += 1;
            continue;
          }
          targetPath = real;
          stat = fs.statSync(real);
        }
      } catch {
        continue;
      }

      const destPath = path.join(destRoot, ...relPath.split('/'));
      if (stat.isDirectory()) {
        let realDir: string;
        try {
          realDir = fs.realpathSync(targetPath);
        } catch {
          continue;
        }
        if (visitedDirs.has(realDir)) continue;
        visitedDirs.add(realDir);
        fs.mkdirSync(destPath, { recursive: true });
        copyDir(relPath, depth + 1);
      } else if (stat.isFile()) {
        if (totalBytes + stat.size > MAX_STAGED_BYTES) continue;
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(targetPath, destPath);
        try {
          fs.chmodSync(destPath, 0o444);
        } catch {
          // best-effort read-only on platforms that support POSIX modes
        }
        fileCount += 1;
        totalBytes += stat.size;
      }
    }
  };

  copyDir('', 0);
  return { fileCount, totalBytes, skippedSensitive, skippedLinks };
}

function makeWritableRecursive(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        try {
          fs.chmodSync(full, 0o755);
        } catch {
          // ignore
        }
        makeWritableRecursive(full);
      } else if (stat.isFile()) {
        try {
          fs.chmodSync(full, 0o644);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
}

function cleanupExecWorkspace(execRoot: string): void {
  try {
    makeWritableRecursive(execRoot);
    fs.rmSync(execRoot, { recursive: true, force: true });
  } catch {
    // Never fail caller result on temp cleanup error
  }
}

function stageUserInputs(params: {
  userInputDir: string;
  conversationId?: string;
  inputs?: readonly string[];
  inlineInputs?: Readonly<Record<string, string>>;
}): { count: number; error?: string } {
  const { userInputDir, conversationId, inputs, inlineInputs } = params;
  fs.mkdirSync(userInputDir, { recursive: true });
  let count = 0;

  if (inlineInputs) {
    for (const [relName, content] of Object.entries(inlineInputs)) {
      const norm = relName.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
      if (!norm || norm.startsWith('/') || norm.split('/').some((seg) => seg === '..')) {
        return { count, error: `Invalid inline input path "${relName}".` };
      }
      if (isSensitiveResourcePath(norm)) {
        return { count, error: `Inline input "${relName}" is blocked by secret protection policy.` };
      }
      const target = path.join(userInputDir, ...norm.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf-8');
      count += 1;
    }
  }

  if (inputs && inputs.length > 0 && conversationId) {
    const session = serverSandbox.getOrCreateSession(conversationId);
    const sandboxReal = fs.realpathSync(session.sandboxDir);
    for (const rawInput of inputs) {
      const norm = rawInput.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
      if (!norm || norm.startsWith('/') || norm.split('/').some((seg) => seg === '..')) {
        return { count, error: `Input path "${rawInput}" escapes the conversation sandbox.` };
      }
      if (isSensitiveResourcePath(norm)) {
        return { count, error: `Input path "${rawInput}" is blocked by secret protection policy.` };
      }
      const absSrc = path.resolve(sandboxReal, ...norm.split('/'));
      if (!isInsideDir(sandboxReal, absSrc) || !fs.existsSync(absSrc)) {
        return { count, error: `Input file "${rawInput}" does not exist in the conversation sandbox.` };
      }
      const realSrc = fs.realpathSync(absSrc);
      if (!isInsideDir(sandboxReal, realSrc) || !fs.statSync(realSrc).isFile()) {
        return { count, error: `Input path "${rawInput}" is not a safe file inside the conversation sandbox.` };
      }
      const dest = path.join(userInputDir, ...norm.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(realSrc, dest);
      count += 1;
    }
  }

  return { count };
}

function captureOutputs(
  outputDir: string,
  conversationId: string | undefined,
  skipPromotion: boolean,
  runId?: string,
): SkillScriptOutputArtifact[] {
  const artifacts: SkillScriptOutputArtifact[] = [];
  if (!fs.existsSync(outputDir)) return artifacts;
  const outputReal = fs.realpathSync(outputDir);
  let totalBytes = 0;

  const walk = (relDir: string): void => {
    if (artifacts.length >= MAX_OUTPUT_FILES || totalBytes >= MAX_OUTPUT_BYTES) return;
    const absDir = relDir ? path.join(outputReal, ...relDir.split('/')) : outputReal;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (artifacts.length >= MAX_OUTPUT_FILES || totalBytes >= MAX_OUTPUT_BYTES) break;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(abs);
        if (stat.isSymbolicLink()) continue; // never follow symlinks out of output/
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(rel);
      } else if (stat.isFile()) {
        if (totalBytes + stat.size > MAX_OUTPUT_BYTES) continue;
        totalBytes += stat.size;
        let sandboxPath: string | undefined;
        let sha256: string | undefined;
        try {
          const rawBytes = fs.readFileSync(abs);
          sha256 = createHash('sha256').update(rawBytes).digest('hex');
          if (conversationId && !skipPromotion) {
            const session = serverSandbox.getOrCreateSession(conversationId);
            const targetPath = path.join(session.sandboxDir, ...rel.split('/'));
            const sessionReal = fs.realpathSync(session.sandboxDir);
            if (isInsideDir(sessionReal, path.resolve(targetPath))) {
              fs.mkdirSync(path.dirname(targetPath), { recursive: true });
              fs.copyFileSync(abs, targetPath);
              const isText = !rawBytes.includes(0x00);
              if (isText) {
                serverSandbox.writeFile(conversationId, rel, rawBytes.toString('utf-8'), runId);
              }
              sandboxPath = rel;
            }
          }
        } catch {
          // Keep artifact entry even if hashing or sandbox promotion fails
        }
        artifacts.push({
          path: rel,
          ...(sandboxPath ? { sandboxPath } : {}),
          bytes: stat.size,
          ...(sha256 ? { sha256 } : {}),
        });
      }
    }
  };

  walk('');
  return artifacts;
}

function buildPythonBootstrap(params: {
  skillInputDir: string;
  userInputDir: string;
  workDir: string;
  outputDir: string;
  scriptAbs: string;
  scriptRel: string;
  argv: readonly string[];
  executionId: string;
}): string {
  const scriptDir = path.posix.dirname(params.scriptRel);
  const literal = (v: unknown) => JSON.stringify(v);
  return [
    PYTHON_AUDIT_GUARD,
    'import os, sys, runpy',
    `_skill_root = ${literal(params.skillInputDir)}`,
    `_input_dir = ${literal(params.userInputDir)}`,
    `_work_dir = ${literal(params.workDir)}`,
    `_output_dir = ${literal(params.outputDir)}`,
    `_script_path = ${literal(params.scriptAbs)}`,
    `_script_rel = ${literal(params.scriptRel)}`,
    `_script_dir = ${literal(scriptDir === '.' ? params.skillInputDir : path.join(params.skillInputDir, ...scriptDir.split('/')))}`,
    `_exec_id = ${literal(params.executionId)}`,
    'os.environ["SKILL_ROOT"] = _skill_root',
    'os.environ["SCRIPT_PATH"] = _script_path',
    'os.environ["WORK_DIR"] = _work_dir',
    'os.environ["INPUT_DIR"] = _input_dir',
    'os.environ["OUTPUT_DIR"] = _output_dir',
    'os.environ["EXECUTION_ID"] = _exec_id',
    'os.environ["PYTHONDONTWRITEBYTECODE"] = "1"',
    'for _p in (_script_dir, os.path.join(_skill_root, "scripts"), _skill_root):',
    '    if _p not in sys.path and os.path.isdir(_p):',
    '        sys.path.insert(0, _p)',
    `sys.argv = ${literal([params.scriptRel, ...params.argv])}`,
    'os.chdir(_work_dir)',
    'runpy.run_path(_script_path, run_name="__main__")',
  ].join('\n');
}

function executeJavaScriptInWorkspace(params: {
  skillInputDir: string;
  userInputDir: string;
  workDir: string;
  outputDir: string;
  scriptAbs: string;
  scriptRel: string;
  isTypeScript: boolean;
  argv: readonly string[];
  executionId: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): { ok: boolean; stdout: string; stderr: string; exitCode: number; error?: string; errorKind?: SkillScriptExecutionResult['errorKind'] } {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const execRoot = path.dirname(params.skillInputDir);
  const execReal = fs.realpathSync(execRoot);
  const skillReal = fs.realpathSync(params.skillInputDir);
  const writeRoots = [fs.realpathSync(params.workDir), fs.realpathSync(params.outputDir)];

  const resolveConfined = (rawPath: string, forWrite: boolean, followFinalSymlink = true): string => {
    const base = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(params.workDir, rawPath);
    if (!isInsideDir(execReal, base)) {
      throw new Error(`sandbox: path "${rawPath}" escapes execution workspace`);
    }
    if (forWrite && !writeRoots.some((wr) => isInsideDir(wr, base))) {
      throw new Error(`sandbox: write to "${rawPath}" is only permitted inside WORK_DIR or OUTPUT_DIR`);
    }
    const pathExistsLstat = (p: string): boolean => {
      try {
        fs.lstatSync(p);
        return true;
      } catch {
        return false;
      }
    };
    // Check nearest existing ancestor (or the target itself, including dangling symlinks) against escapes.
    let probe = base;
    while (!pathExistsLstat(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (pathExistsLstat(probe)) {
      const stat = fs.lstatSync(probe);
      const isTarget = probe === base;
      const checkTarget = isTarget && !followFinalSymlink ? path.dirname(probe) : probe;
      if (stat.isSymbolicLink() && isTarget && followFinalSymlink) {
        let resolvedLink: string;
        try {
          resolvedLink = fs.realpathSync(probe);
        } catch {
          // Dangling symlink: resolve link target relative to its directory and reject escapes.
          const linkTarget = fs.readlinkSync(probe);
          resolvedLink = path.isAbsolute(linkTarget)
            ? path.resolve(linkTarget)
            : path.resolve(path.dirname(probe), linkTarget);
        }
        if (!isInsideDir(execReal, resolvedLink)) {
          throw new Error(`sandbox: symlink escape detected for "${rawPath}"`);
        }
        if (forWrite && !writeRoots.some((wr) => isInsideDir(wr, resolvedLink))) {
          throw new Error(`sandbox: symlink write target for "${rawPath}" is outside WORK_DIR or OUTPUT_DIR`);
        }
      } else {
        const realProbe = fs.realpathSync(checkTarget);
        if (!isInsideDir(execReal, realProbe)) {
          throw new Error(`sandbox: symlink escape detected for "${rawPath}"`);
        }
        if (forWrite && !writeRoots.some((wr) => isInsideDir(wr, realProbe))) {
          throw new Error(`sandbox: symlink write target for "${rawPath}" is outside WORK_DIR or OUTPUT_DIR`);
        }
      }
    }
    return base;
  };

  const fsShim = {
    readFileSync: (filePath: string, encoding?: BufferEncoding) => {
      const target = resolveConfined(String(filePath), false);
      return encoding ? fs.readFileSync(target, encoding) : fs.readFileSync(target);
    },
    writeFileSync: (filePath: string, data: string | Uint8Array, encoding?: BufferEncoding) => {
      const target = resolveConfined(String(filePath), true);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (typeof data === 'string') {
        fs.writeFileSync(target, data, encoding ?? 'utf-8');
      } else {
        fs.writeFileSync(target, data);
      }
    },
    appendFileSync: (filePath: string, data: string | Uint8Array, encoding?: BufferEncoding) => {
      const target = resolveConfined(String(filePath), true);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (typeof data === 'string') {
        fs.appendFileSync(target, data, encoding ?? 'utf-8');
      } else {
        fs.appendFileSync(target, data);
      }
    },
    existsSync: (filePath: string) => {
      try {
        return fs.existsSync(resolveConfined(String(filePath), false));
      } catch {
        return false;
      }
    },
    statSync: (filePath: string) => fs.statSync(resolveConfined(String(filePath), false)),
    lstatSync: (filePath: string) => fs.lstatSync(resolveConfined(String(filePath), false, false)),
    readdirSync: (dirPath: string, opts?: { withFileTypes?: boolean }) => {
      const target = resolveConfined(String(dirPath), false);
      return opts?.withFileTypes ? fs.readdirSync(target, { withFileTypes: true }) : fs.readdirSync(target);
    },
    mkdirSync: (dirPath: string, opts?: { recursive?: boolean }) => {
      const target = resolveConfined(String(dirPath), true);
      fs.mkdirSync(target, { recursive: Boolean(opts?.recursive) });
    },
    unlinkSync: (filePath: string) => {
      const target = resolveConfined(String(filePath), true, false);
      fs.unlinkSync(target);
    },
    renameSync: (oldPath: string, newPath: string) => {
      const src = resolveConfined(String(oldPath), true, false);
      const dst = resolveConfined(String(newPath), true);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
    },
    copyFileSync: (srcPath: string, destPath: string) => {
      const src = resolveConfined(String(srcPath), false);
      const dst = resolveConfined(String(destPath), true);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    },
    rmSync: (targetPath: string, opts?: { recursive?: boolean; force?: boolean }) => {
      const target = resolveConfined(String(targetPath), true, false);
      if (target === execReal || writeRoots.includes(target)) {
        throw new Error(`sandbox: cannot remove execution root directory "${targetPath}"`);
      }
      fs.rmSync(target, { recursive: Boolean(opts?.recursive), force: Boolean(opts?.force) });
    },
  };

  const pathShim = {
    join: path.join,
    resolve: path.resolve,
    relative: path.relative,
    isAbsolute: path.isAbsolute,
    normalize: path.normalize,
    parse: path.parse,
    format: path.format,
    dirname: path.dirname,
    basename: path.basename,
    extname: path.extname,
    posix: path.posix,
    sep: path.sep,
  };

  const cryptoShim = {
    createHash,
    randomUUID,
    randomBytes,
    timingSafeEqual,
  };

  const urlShim = {
    URL,
    URLSearchParams,
    fileURLToPath,
    pathToFileURL,
  };

  const utilShim = {
    format: utilFormat,
    inspect: utilInspect,
    isDeepStrictEqual,
  };

  // Safe subset only: never expose homedir, userInfo, hostname, tmpdir, or networkInterfaces.
  const osShim = {
    EOL: os.EOL,
    platform: os.platform,
    arch: os.arch,
    endianness: os.endianness,
  };

  const formatArg = (value: unknown): string => {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };

  const moduleCache = new Map<string, { exports: unknown }>();
  const compileAndRun = (absFile: string, isTs: boolean): { exports: unknown } => {
    const cached = moduleCache.get(absFile);
    if (cached) return cached;
    let source = fs.readFileSync(absFile, 'utf-8');
    if (isTs) {
      source = stripTypeScriptTypes(source, { mode: 'strip' });
    }
    const mod = { exports: {} as Record<string, unknown> };
    moduleCache.set(absFile, mod);

    const localRequire = (specifier: string): unknown => {
      if (specifier === 'fs' || specifier === 'node:fs') return fsShim;
      if (specifier === 'path' || specifier === 'node:path') return pathShim;
      if (specifier === 'crypto' || specifier === 'node:crypto') return cryptoShim;
      if (specifier === 'url' || specifier === 'node:url') return urlShim;
      if (specifier === 'util' || specifier === 'node:util') return utilShim;
      if (specifier === 'os' || specifier === 'node:os') return osShim;
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const base = path.resolve(path.dirname(absFile), specifier);
        const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.ts`, path.join(base, 'index.js'), path.join(base, 'index.ts')];
        for (const candidate of candidates) {
          if (!isInsideDir(skillReal, candidate)) {
            throw new Error(`sandbox: require "${specifier}" escapes skill-input`);
          }
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const real = fs.realpathSync(candidate);
            if (!isInsideDir(skillReal, real)) {
              throw new Error(`sandbox: symlink escape in require "${specifier}"`);
            }
            if (candidate.endsWith('.json')) {
              return JSON.parse(fs.readFileSync(real, 'utf-8'));
            }
            return compileAndRun(real, /\.(?:ts|mts|cts)$/i.test(real)).exports;
          }
        }
        throw new Error(`Cannot find module "${specifier}" inside skill snapshot.`);
      }
      throw new Error(`sandbox: module "${specifier}" is not permitted in VM-isolated skill script runtime.`);
    };

    const env = {
      SKILL_ROOT: params.skillInputDir,
      SCRIPT_PATH: params.scriptAbs,
      WORK_DIR: params.workDir,
      INPUT_DIR: params.userInputDir,
      OUTPUT_DIR: params.outputDir,
      EXECUTION_ID: params.executionId,
    };

    const sandbox = vm.createContext({
      console: {
        log: (...args: unknown[]) => stdoutLines.push(args.map(formatArg).join(' ')),
        info: (...args: unknown[]) => stdoutLines.push(args.map(formatArg).join(' ')),
        warn: (...args: unknown[]) => stderrLines.push(args.map(formatArg).join(' ')),
        error: (...args: unknown[]) => stderrLines.push(args.map(formatArg).join(' ')),
      },
      process: {
        argv: ['node', params.scriptRel, ...params.argv],
        env,
        cwd: () => params.workDir,
      },
      require: localRequire,
      module: mod,
      exports: mod.exports,
      __filename: absFile,
      __dirname: path.dirname(absFile),
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      structuredClone,
      atob,
      btoa,
      queueMicrotask,
      JSON,
      Math,
      Date,
      RegExp,
      Array,
      Object,
      Map,
      Set,
      Promise,
    });

    const wrapped = `(function(exports, require, module, __filename, __dirname) {\n${source}\n})(exports, require, module, __filename, __dirname);`;
    const script = new vm.Script(wrapped, { filename: path.relative(skillReal, absFile) });
    script.runInContext(sandbox, { timeout: Math.min(params.timeoutMs, 30_000) });
    return mod;
  };

  if (params.signal?.aborted) {
    return {
      ok: false,
      stdout: '',
      stderr: 'Script cancelled before execution.',
      exitCode: null as unknown as number,
      error: 'Script cancelled.',
      errorKind: 'cancelled',
    };
  }

  try {
    compileAndRun(params.scriptAbs, params.isTypeScript);
    return {
      ok: true,
      stdout: stdoutLines.join('\n').trim(),
      stderr: stderrLines.join('\n').trim(),
      exitCode: 0,
    };
  } catch (err) {
    let msg = err instanceof Error ? err.message : String(err);
    if (/Cannot use import statement outside a module|Unexpected token 'export'/i.test(msg)) {
      msg = `${msg} (VM-isolated skill scripts run as CommonJS: use require() and module.exports instead of ESM import/export.)`;
    }
    const isTimeout = /timed out/i.test(msg);
    const isPerm = /sandbox:/i.test(msg);
    return {
      ok: false,
      stdout: stdoutLines.join('\n').trim(),
      stderr: [...stderrLines, msg].filter(Boolean).join('\n').trim(),
      exitCode: 1,
      error: msg,
      errorKind: isTimeout ? 'timeout' : isPerm ? 'permission_denied' : 'non_zero_exit',
    };
  }
}

export async function runSkillScriptInWorkspace(
  req: SkillScriptExecutionRequest,
): Promise<SkillScriptExecutionResult> {
  const startTime = Date.now();
  const executionId = safeId(req.executionId ?? randomUUID());
  const timeoutMs = Math.max(1_000, Math.min(Math.round(req.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS), 120_000));

  const runtime = detectScriptRuntime(req.scriptPath);
  if (runtime) {
    const policy = getScriptRuntimePolicy(runtime);
    if (policy.status === 'unsupported-policy' || policy.status === 'unsupported-runtime') {
      const result: SkillScriptExecutionResult = {
        ok: false,
        executionId,
        scriptPath: req.scriptPath,
        runtime,
        status: 'unsupported',
        stdout: '',
        stderr: policy.reason,
        exitCode: null,
        durationMs: Date.now() - startTime,
        isolation: 'none',
        sandboxEnforced: false,
        outputs: [],
        stagedFileCount: 0,
        stagedBytes: 0,
        error: policy.reason,
        errorKind: policy.status === 'unsupported-policy' ? 'unsupported_policy' : 'unsupported_runtime',
      };
      recordScriptExecution(
        { skillId: req.skillRef, conversationId: req.conversationId, executionId, toolCallId: req.toolCallId },
        false,
        { script: req.scriptPath, runtime, status: result.status, errorKind: result.errorKind },
      );
      return result;
    }
  }

  const library = req.library ?? loadSkillLibrary();
  const resolved = resolveSkillScript(req.skillRef, req.scriptPath, {
    cwd: req.cwd,
    library,
    pluginState: req.pluginState,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      executionId,
      scriptPath: req.scriptPath,
      runtime,
      status: 'error',
      stdout: '',
      stderr: resolved.error,
      exitCode: null,
      durationMs: Date.now() - startTime,
      isolation: 'none',
      sandboxEnforced: false,
      outputs: [],
      stagedFileCount: 0,
      stagedBytes: 0,
      error: resolved.error,
      errorKind: /escapes/i.test(resolved.error) ? 'permission_denied' : /not executable/i.test(resolved.error) ? 'unsupported_runtime' : 'not_found',
    };
  }

  const skillObj = library.skills.find((s) => s.id === resolved.skillId);
  const ownerPluginId = skillObj?.ownerPluginId ?? resolved.packageId;
  const skillRoot = path.dirname(resolved.absolutePath);
  // Derive skill root accurately from resolved.path (handles nested scripts like scripts/sub/run.py).
  const relDepth = resolved.path.split('/').length - 1;
  let actualSkillRoot = skillRoot;
  for (let i = 0; i < relDepth; i += 1) {
    actualSkillRoot = path.dirname(actualSkillRoot);
  }

  const telemetrySubject = {
    skillId: resolved.skillId,
    pluginId: ownerPluginId,
    packageId: resolved.packageId,
    conversationId: req.conversationId,
    executionId,
    toolCallId: req.toolCallId,
  };

  const execRoot = path.join(EXEC_BASE_DIR, `exec-${executionId}`);
  const skillInputDir = path.join(execRoot, 'skill-input');
  const userInputDir = path.join(execRoot, 'user-input');
  const workDir = path.join(execRoot, 'work');
  const outputDir = path.join(execRoot, 'output');

  let staged = { fileCount: 0, totalBytes: 0, skippedSensitive: 0, skippedLinks: 0 };

  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    staged = stageSkillSnapshot(actualSkillRoot, skillInputDir);
    const inputStage = stageUserInputs({
      userInputDir,
      conversationId: req.conversationId,
      inputs: req.inputs,
      inlineInputs: req.inlineInputs,
    });
    if (inputStage.error) {
      return {
        ok: false,
        executionId,
        skillId: resolved.skillId,
        skillName: resolved.skillName,
        ownerPluginId,
        scriptPath: resolved.path,
        runtime: resolved.language,
        status: 'error',
        stdout: '',
        stderr: inputStage.error,
        exitCode: null,
        durationMs: Date.now() - startTime,
        isolation: 'none',
        sandboxEnforced: false,
        outputs: [],
        stagedFileCount: staged.fileCount,
        stagedBytes: staged.totalBytes,
        error: inputStage.error,
        errorKind: 'permission_denied',
      };
    }

    recordScriptPrepared(telemetrySubject, {
      detail: {
        script: resolved.path,
        runtime: resolved.language,
        stagedFiles: staged.fileCount,
        stagedBytes: staged.totalBytes,
        skippedSensitive: staged.skippedSensitive,
        skippedLinks: staged.skippedLinks,
        userInputs: inputStage.count,
      },
    });

    const stagedScriptAbs = path.join(skillInputDir, ...resolved.path.split('/'));
    if (!fs.existsSync(stagedScriptAbs)) {
      return {
        ok: false,
        executionId,
        skillId: resolved.skillId,
        skillName: resolved.skillName,
        ownerPluginId,
        scriptPath: resolved.path,
        runtime: resolved.language,
        status: 'error',
        stdout: '',
        stderr: `Staged script "${resolved.path}" is missing from the immutable snapshot.`,
        exitCode: null,
        durationMs: Date.now() - startTime,
        isolation: 'none',
        sandboxEnforced: false,
        outputs: [],
        stagedFileCount: staged.fileCount,
        stagedBytes: staged.totalBytes,
        error: 'Script staging failed.',
        errorKind: 'staging_failed',
      };
    }

    recordScriptExecutionStarted(telemetrySubject, {
      detail: { script: resolved.path, runtime: resolved.language, timeoutMs },
    });

    const effectiveRuntime = detectScriptRuntime(resolved.path) ?? resolved.language;
    if (effectiveRuntime === 'javascript' || effectiveRuntime === 'typescript') {
      const vmResult = executeJavaScriptInWorkspace({
        skillInputDir,
        userInputDir,
        workDir,
        outputDir,
        scriptAbs: stagedScriptAbs,
        scriptRel: resolved.path,
        isTypeScript: effectiveRuntime === 'typescript',
        argv: req.args ?? [],
        executionId,
        timeoutMs,
        signal: req.signal,
      });
      const outputs = captureOutputs(outputDir, req.conversationId, Boolean(req.skipSandboxPromotion), req.runId);
      for (const art of outputs) {
        recordSkillArtifactCreated(telemetrySubject, { path: art.path, bytes: art.bytes });
      }
      recordScriptExecution(telemetrySubject, vmResult.ok, {
        script: resolved.path,
        runtime: effectiveRuntime,
        isolation: 'vm-isolated',
        durationMs: Date.now() - startTime,
        outputs: outputs.length,
        errorKind: vmResult.errorKind,
      });
      return {
        ok: vmResult.ok,
        executionId,
        skillId: resolved.skillId,
        skillName: resolved.skillName,
        ownerPluginId,
        scriptPath: resolved.path,
        runtime: effectiveRuntime,
        status: vmResult.errorKind === 'timeout' ? 'timeout' : vmResult.errorKind === 'cancelled' ? 'cancelled' : vmResult.ok ? 'success' : 'error',
        stdout: vmResult.stdout,
        stderr: vmResult.stderr,
        exitCode: vmResult.exitCode,
        durationMs: Date.now() - startTime,
        isolation: 'vm-isolated',
        sandboxAdapter: 'node-vm',
        sandboxEnforced: false,
        degradedReason: 'Executed in Node VM isolation without OS kernel containment.',
        outputs,
        stagedFileCount: staged.fileCount,
        stagedBytes: staged.totalBytes,
        ...(vmResult.error ? { error: vmResult.error } : {}),
        ...(vmResult.errorKind ? { errorKind: vmResult.errorKind } : {}),
      };
    }

    // Python execution via existing prepareSandboxLaunch + runPreparedProcess + PYTHON_AUDIT_GUARD.
    const pythonBin = findPythonBinary();
    if (!pythonBin) {
      const msg = 'Python 3 interpreter is not available on this host.';
      recordScriptExecution(telemetrySubject, false, { script: resolved.path, errorKind: 'runtime_missing' });
      return {
        ok: false,
        executionId,
        skillId: resolved.skillId,
        skillName: resolved.skillName,
        ownerPluginId,
        scriptPath: resolved.path,
        runtime: 'python',
        status: 'error',
        stdout: '',
        stderr: msg,
        exitCode: null,
        durationMs: Date.now() - startTime,
        isolation: 'none',
        sandboxEnforced: false,
        outputs: [],
        stagedFileCount: staged.fileCount,
        stagedBytes: staged.totalBytes,
        error: msg,
        errorKind: 'runtime_missing',
      };
    }

    const bootstrapCode = buildPythonBootstrap({
      skillInputDir,
      userInputDir,
      workDir,
      outputDir,
      scriptAbs: stagedScriptAbs,
      scriptRel: resolved.path,
      argv: req.args ?? [],
      executionId,
    });
    const bootstrapFile = path.join(execRoot, '_apchat_bootstrap.py');
    fs.writeFileSync(bootstrapFile, bootstrapCode, 'utf-8');

    const launch = prepareSandboxLaunch({
      profile: 'workspace-write',
      command: pythonBin,
      args: ['-I', '-B', bootstrapFile],
      cwd: execRoot,
      workspaceRoot: execRoot,
      networkAllowed: false,
      allowInterpreter: true,
      timeoutMs,
    });

    try {
      const proc = await runPreparedProcess(launch, {
        signal: req.signal,
        timeoutMs,
        maxOutputBytes: MAX_STDIO_BYTES,
      });
      const outputs = captureOutputs(outputDir, req.conversationId, Boolean(req.skipSandboxPromotion), req.runId);
      for (const art of outputs) {
        recordSkillArtifactCreated(telemetrySubject, { path: art.path, bytes: art.bytes });
      }
      const success = proc.exitCode === 0;
      const combinedErr = (proc.stderr || '').trim();
      const missingDepMatch = !success
        ? combinedErr.match(/(?:ModuleNotFoundError|ImportError):\s*No module named\s+['"]?([A-Za-z0-9_.-]+)['"]?/i)
        : null;
      const missingDependency = missingDepMatch?.[1];

      recordScriptExecution(telemetrySubject, success, {
        script: resolved.path,
        runtime: 'python',
        isolation: launch.isolation,
        exitCode: proc.exitCode,
        durationMs: Date.now() - startTime,
        outputs: outputs.length,
        ...(missingDependency ? { missingDependency } : {}),
      });

      return {
        ok: success,
        executionId,
        skillId: resolved.skillId,
        skillName: resolved.skillName,
        ownerPluginId,
        scriptPath: resolved.path,
        runtime: 'python',
        status: success ? 'success' : 'error',
        stdout: proc.stdout.trim(),
        stderr: combinedErr,
        exitCode: proc.exitCode,
        durationMs: Date.now() - startTime,
        isolation: launch.isolation,
        sandboxAdapter: launch.sandboxAdapter,
        sandboxEnforced: launch.isolation === 'os',
        degradedReason: launch.degradedReason,
        outputs,
        stagedFileCount: staged.fileCount,
        stagedBytes: staged.totalBytes,
        ...(missingDependency ? { missingDependency } : {}),
        ...(!success ? { error: combinedErr || `Exited with code ${proc.exitCode ?? 'signal'}` } : {}),
        ...(!success ? { errorKind: missingDependency ? 'missing_dependency' : 'non_zero_exit' } : {}),
      };
    } catch (err) {
      const outputs = captureOutputs(outputDir, req.conversationId, Boolean(req.skipSandboxPromotion), req.runId);
      const isCancelled = err instanceof ProcessCancelledError;
      const isTimeout = err instanceof ProcessTimeoutError;
      const errObj = err as { stdout?: string; stderr?: string; message?: string };
      const message = isCancelled
        ? 'Script execution cancelled.'
        : isTimeout
          ? err.message
          : (errObj.stderr || errObj.message || 'Script execution failed');
      const errorKind: SkillScriptExecutionResult['errorKind'] = isCancelled
        ? 'cancelled'
        : isTimeout
          ? 'timeout'
          : 'execution_error';

      recordScriptExecution(telemetrySubject, false, {
        script: resolved.path,
        runtime: 'python',
        isolation: launch.isolation,
        durationMs: Date.now() - startTime,
        errorKind,
      });

      return {
        ok: false,
        executionId,
        skillId: resolved.skillId,
        skillName: resolved.skillName,
        ownerPluginId,
        scriptPath: resolved.path,
        runtime: 'python',
        status: isCancelled ? 'cancelled' : isTimeout ? 'timeout' : 'error',
        stdout: (errObj.stdout || '').trim(),
        stderr: message.trim(),
        exitCode: null,
        durationMs: Date.now() - startTime,
        isolation: launch.isolation,
        sandboxAdapter: launch.sandboxAdapter,
        sandboxEnforced: launch.isolation === 'os',
        degradedReason: launch.degradedReason,
        outputs,
        stagedFileCount: staged.fileCount,
        stagedBytes: staged.totalBytes,
        error: message.trim(),
        errorKind,
      };
    }
  } finally {
    cleanupExecWorkspace(execRoot);
  }
}

export interface SkillRuntimeProbeResult {
  skillId: string;
  skillName: string;
  ownerPluginId?: string;
  sandbox: ReturnType<typeof probeSandbox>;
  runtimes: {
    python: { available: boolean; version?: string };
    node: { available: boolean; version: string; stripTypeScriptTypes: boolean };
    shell: { available: boolean; reason: string };
  };
  scripts: Array<{
    path: string;
    runtime: SkillScriptRuntime;
    policyStatus: string;
    reason: string;
    detectedPythonImports?: string[];
  }>;
  dependencies?: SkillDependencyReport;
  missingPythonModules: string[];
  availablePythonModules: string[];
  networkPolicy: 'denied-by-default';
  autoInstall: false;
}

/**
 * Probe host runtime availability and declared dependencies for a skill.
 * Read-only — never installs packages and never executes skill scripts.
 */
export function probeSkillRuntime(
  skillRef: string,
  options: { library?: SkillLibrary; cwd?: string } = {},
): SkillRuntimeProbeResult | null {
  const library = options.library ?? loadSkillLibrary();
  const needle = skillRef.trim().toLowerCase();
  const skill: LoadedSkill | undefined = library.skills.find(
    (s) =>
      s.id.toLowerCase() === needle ||
      s.name.toLowerCase() === needle ||
      path.basename(s.dir).toLowerCase() === needle,
  );
  if (!skill) return null;

  const pythonBin = findPythonBinary();
  let pythonVersion: string | undefined;
  if (pythonBin) {
    const out = spawnSync(pythonBin, ['--version'], { stdio: 'pipe', timeout: 3_000, encoding: 'utf-8' });
    pythonVersion = `${out.stdout} ${out.stderr}`.trim() || undefined;
  }

  const detectedImports = new Set<string>();
  const scripts = (skill.files ?? [])
    .filter((file) => detectScriptRuntime(file.path) !== undefined)
    .map((file) => {
      const runtime = detectScriptRuntime(file.path) ?? 'unknown';
      const policy = getScriptRuntimePolicy(runtime);
      let fileImports: string[] | undefined;
      if (runtime === 'python') {
        const res = skill.resources.find((r) => r.path === file.path);
        if (res) {
          fileImports = detectPythonThirdPartyImports(res.content);
          for (const mod of fileImports) detectedImports.add(mod);
        }
      }
      return {
        path: file.path,
        runtime,
        policyStatus: policy.status,
        reason: policy.reason,
        ...(fileImports && fileImports.length > 0 ? { detectedPythonImports: fileImports } : {}),
      };
    });

  // Check declared Python package names + detected third-party imports read-only.
  const pythonModulesToCheck = new Set<string>(detectedImports);
  for (const pkg of skill.dependencyReport?.pythonPackages ?? []) {
    const guess = pkg.replace(/-/g, '_').trim();
    if (guess) pythonModulesToCheck.add(guess);
  }

  const availablePythonModules: string[] = [];
  const missingPythonModules: string[] = [];
  if (pythonBin && pythonModulesToCheck.size > 0) {
    const modList = [...pythonModulesToCheck].filter((m) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(m)).slice(0, 60);
    if (modList.length > 0) {
      const probePy = `import importlib.util, json\nmods = ${JSON.stringify(modList)}\nprint(json.dumps({m: bool(importlib.util.find_spec(m)) for m in mods}))`;
      const probe = spawnSync(pythonBin, ['-I', '-c', probePy], {
        stdio: 'pipe',
        timeout: 4_000,
        encoding: 'utf-8',
      });
      if (probe.status === 0 && probe.stdout.trim()) {
        try {
          const parsed = JSON.parse(probe.stdout.trim()) as Record<string, boolean>;
          for (const [mod, ok] of Object.entries(parsed)) {
            if (ok) availablePythonModules.push(mod);
            else missingPythonModules.push(mod);
          }
        } catch {
          // ignore malformed probe output
        }
      }
    }
  }

  recordDependencyCheck(
    { skillId: skill.id, pluginId: skill.ownerPluginId, packageId: skill.packageId },
    {
      detail: {
        pythonAvailable: Boolean(pythonBin),
        availableModules: availablePythonModules.length,
        missingModules: missingPythonModules.length,
      },
    },
  );

  return {
    skillId: skill.id,
    skillName: skill.name,
    ...(skill.ownerPluginId ? { ownerPluginId: skill.ownerPluginId } : {}),
    sandbox: probeSandbox(),
    runtimes: {
      python: { available: Boolean(pythonBin), ...(pythonVersion ? { version: pythonVersion } : {}) },
      node: {
        available: true,
        version: process.version,
        stripTypeScriptTypes: typeof stripTypeScriptTypes === 'function',
      },
      shell: {
        available: false,
        reason: 'Arbitrary shell scripts are blocked by AP-Chat execution policy.',
      },
    },
    scripts,
    ...(skill.dependencyReport ? { dependencies: skill.dependencyReport } : {}),
    missingPythonModules: missingPythonModules.sort(),
    availablePythonModules: availablePythonModules.sort(),
    networkPolicy: 'denied-by-default',
    autoInstall: false,
  };
}
