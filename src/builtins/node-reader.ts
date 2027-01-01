/**
 * Node-side source reader for built-in packages. Runs at build time for the
 * browser snapshot and at runtime on the server, so both read the same
 * directory layout and apply the same traversal and size rules.
 *
 * Nothing in this module executes package code. It only lists files, checks
 * that symlinks stay inside their allowed root, and reads text within budgets.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_BASE_DIR,
  BUILTIN_PACKAGE_REGISTRATIONS,
  BUILTIN_STANDALONE_ROOTS,
  builtinPackageIdFromFolderName,
  discoverBuiltinPackageRegistrations,
  isIgnoredBuiltinPluginDirectory,
  normalizeBuiltinRegistrations,
  normalizeRelativeBuiltinPath,
} from './registry';
import { normalizePackageResourcePath, MAX_PACKAGE_RESOURCE_BYTES } from './package-resources';
import { parseSkillFrontmatter } from './frontmatter';
import {
  BUILTIN_MAX_RAW_SKILL_BYTES,
  BUILTIN_MAX_RESOURCE_BYTES,
  BUILTIN_MAX_SKILL_DOCUMENT_BYTES,
  findDetailedSkillReferences,
  findSkillDirectoryReferences,
  isBuiltinDiagnosticPathSafe,
  isSkillExecutableName,
  isSkillTextFile,
} from './skill-scan';
import {
  isAllowedDotfile,
  isExcludedDirectoryName,
  isExcludedFileName,
  isSensitiveResourcePath,
} from './resources';
import type {
  BuiltinDiagnostic,
  BuiltinPackageRegistration,
  BuiltinPackageResourceLookup,
  BuiltinStandaloneSkillRootRegistration,
  RawBuiltinFile,
  RawBuiltinPackageEntry,
  RawBuiltinSkillRoot,
  RawBuiltinSkillSource,
  RawBuiltinSources,
  RawBuiltinStandaloneRoot,
} from './types';

function isIgnoredEntry(name: string): boolean {
  if (isExcludedDirectoryName(name) || isExcludedFileName(name)) return true;
  if (name === '.ssh' || name === '.aws' || name === '.gnupg') return true;
  if (name.startsWith('.') && !isAllowedDotfile(name)) return true;
  return false;
}

export interface ReadBuiltinSourcesOptions {
  /** Repository root used to compute logical paths. Defaults to the nearest package root. */
  repoRoot?: string;
  /** Absolute built-in base directory override, used by tests with fixtures. */
  baseDir?: string;
  /** Logical base path for repo-relative skill dirs; defaults to `src/builtins`. */
  logicalBase?: string;
  /** Explicit registrations (fixtures/tests). When omitted, immediate plugin directories are discovered. */
  registrations?: readonly BuiltinPackageRegistration[];
  standaloneRoots?: readonly BuiltinStandaloneSkillRootRegistration[];
  /** Force directory discovery even when registrations are supplied. */
  autoDiscover?: boolean;
  /**
   * Capture companion text contents into the raw sources. The production
   * browser snapshot turns this off so large packages stay out of the bundle;
   * metadata and instructions are still included and resources load on demand.
   */
  captureResourceContents?: boolean;
}

interface ResolvedBase {
  baseDir: string;
  logicalBase: string;
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function isInsideDir(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function findRepoRoot(start: string): string {
  let current = path.resolve(start);
  for (;;) {
    if (
      fs.existsSync(path.join(current, 'package.json')) &&
      (fs.existsSync(path.join(current, BUILTIN_BASE_DIR, 'registry.ts')) ||
        fs.existsSync(path.join(current, '.git')))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(start);
    current = parent;
  }
}

function moduleDirectory(): string | null {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return null;
  }
}

function packagedBaseCandidates(repoRoot: string): string[] {
  const modDir = moduleDirectory();
  const candidates: string[] = [];
  if (modDir) {
    candidates.push(
      path.join(modDir, 'builtins'),
      path.join(modDir, '..', 'dist', 'builtins'),
      path.join(modDir, '..', 'builtins'),
    );
  }
  candidates.push(
    path.join(repoRoot, 'dist', 'builtins'),
    path.join(process.cwd(), 'dist', 'builtins'),
    path.join(process.cwd(), 'builtins'),
  );
  return candidates;
}

function resolveBase(options: ReadBuiltinSourcesOptions, repoRoot: string): ResolvedBase {
  if (options.baseDir) {
    const baseDir = path.resolve(options.baseDir);
    let logicalBase = options.logicalBase;
    if (!logicalBase) {
      const relative = toPosix(path.relative(repoRoot, baseDir));
      logicalBase = relative && !relative.startsWith('..') ? relative : BUILTIN_BASE_DIR;
    }
    return { baseDir, logicalBase };
  }
  const sourceBase = path.join(repoRoot, BUILTIN_BASE_DIR);
  if (isDirectory(sourceBase)) return { baseDir: sourceBase, logicalBase: BUILTIN_BASE_DIR };
  for (const candidate of packagedBaseCandidates(repoRoot)) {
    if (isDirectory(candidate)) return { baseDir: candidate, logicalBase: BUILTIN_BASE_DIR };
  }
  return { baseDir: sourceBase, logicalBase: BUILTIN_BASE_DIR };
}

function safeRealpath(candidate: string): string | null {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

/** Resolve a logical built-in directory against explicit on-disk bases. */
export function resolveBuiltinDirectoryInBases(
  logicalDir: string,
  bases: readonly string[],
): string | null {
  const normalized = toPosix(logicalDir).replace(/^\/+/, '');
  if (!normalized.startsWith(`${BUILTIN_BASE_DIR}/`)) return null;
  const relative = normalized.slice(BUILTIN_BASE_DIR.length + 1);
  if (!isBuiltinDiagnosticPathSafe(relative)) return null;
  for (const base of bases) {
    if (!isDirectory(base)) continue;
    const baseReal = safeRealpath(base);
    if (!baseReal) continue;
    const candidate = path.resolve(baseReal, ...relative.split('/'));
    if (!isInsideDir(baseReal, candidate) || !isDirectory(candidate)) continue;
    const real = safeRealpath(candidate);
    if (real && isInsideDir(baseReal, real)) return real;
  }
  return null;
}

/** Resolve a logical built-in directory (e.g. `src/builtins/plugins/x`) to an on-disk path. */
export function resolveBuiltinResourceDirectory(logicalDir: string): string | null {
  const repoRoot = findRepoRoot(process.cwd());
  const bases = [path.join(repoRoot, BUILTIN_BASE_DIR), ...packagedBaseCandidates(repoRoot)];
  return resolveBuiltinDirectoryInBases(logicalDir, bases);
}

interface WalkedFile {
  relPath: string;
  absPath: string;
  bytes: number;
  isText: boolean;
  isExecutable: boolean;
}

function walkSkillFiles(
  skillRootReal: string,
  currentRel: string,
  skillLogicalDir: string,
  packageId: string | undefined,
  diagnostics: BuiltinDiagnostic[],
  visitedDirs: Set<string>,
  out: WalkedFile[],
): void {
  const absDir = currentRel
    ? path.join(skillRootReal, ...currentRel.split('/'))
    : skillRootReal;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (isIgnoredEntry(entry.name)) continue;
    const relPath = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    const absEntry = path.join(absDir, entry.name);
    let targetPath = absEntry;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absEntry);
      if (stat.isSymbolicLink()) {
        const real = safeRealpath(absEntry);
        if (!real || !isInsideDir(skillRootReal, real)) {
          diagnostics.push({
            severity: 'error',
            code: 'symlink-escape',
            subject: skillLogicalDir,
            ...(packageId ? { packageId } : {}),
            path: `${skillLogicalDir}/${relPath}`,
            message: `Symlink "${skillLogicalDir}/${relPath}" points outside the skill directory and was rejected.`,
          });
          continue;
        }
        targetPath = real;
        stat = fs.statSync(real);
      }
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      const realDir = safeRealpath(targetPath);
      if (!realDir || visitedDirs.has(realDir)) continue;
      visitedDirs.add(realDir);
      walkSkillFiles(skillRootReal, relPath, skillLogicalDir, packageId, diagnostics, visitedDirs, out);
    } else if (stat.isFile()) {
      out.push({
        relPath,
        absPath: targetPath,
        bytes: stat.size,
        isText: isSkillTextFile(entry.name),
        isExecutable: (stat.mode & 0o111) !== 0 || isSkillExecutableName(entry.name),
      });
    }
  }
}

function readTextFile(
  absPath: string,
  logicalPath: string,
  packageId: string | undefined,
  diagnostics: BuiltinDiagnostic[],
): string | undefined {
  try {
    return fs.readFileSync(absPath, 'utf-8');
  } catch (error) {
    diagnostics.push({
      severity: 'warning',
      code: 'skill-file-unreadable',
      subject: logicalPath,
      ...(packageId ? { packageId } : {}),
      path: logicalPath,
      message: `Could not read "${logicalPath}": ${error instanceof Error ? error.message : String(error)}`,
    });
    return undefined;
  }
}

function readSkillSources(params: {
  skillDirReal: string;
  dirName: string;
  logicalDir: string;
  skillRoot: string;
  packageId?: string;
  diagnostics: BuiltinDiagnostic[];
  watchedFiles: string[];
  captureResourceContents: boolean;
}): RawBuiltinSkillSource {
  const { skillDirReal, dirName, logicalDir, skillRoot, packageId, diagnostics, watchedFiles, captureResourceContents } = params;

  const walked: WalkedFile[] = [];
  const visitedDirs = new Set<string>([skillDirReal]);
  walkSkillFiles(skillDirReal, '', logicalDir, packageId, diagnostics, visitedDirs, walked);

  const captured = new Map<string, string>();
  const manifestFile = walked.find((file) => file.relPath.toLowerCase() === 'skill.md');
  if (manifestFile && manifestFile.bytes <= BUILTIN_MAX_SKILL_DOCUMENT_BYTES) {
    watchedFiles.push(manifestFile.absPath);
    const content = readTextFile(manifestFile.absPath, `${logicalDir}/${manifestFile.relPath}`, packageId, diagnostics);
    if (content !== undefined) captured.set(manifestFile.relPath, content);
  }

  const manifestContent = manifestFile ? captured.get(manifestFile.relPath) : undefined;
  const explicitRefs = new Set<string>();
  if (manifestContent !== undefined) {
    const body = parseSkillFrontmatter(manifestContent).body;
    for (const ref of findDetailedSkillReferences(body)) {
      if (!ref.isExternal && !ref.isPluginShared && ref.path) explicitRefs.add(ref.path);
    }
    for (const dirRef of findSkillDirectoryReferences(body)) {
      for (const file of walked) {
        if (file.isText && file.relPath.startsWith(`${dirRef}/`)) explicitRefs.add(file.relPath);
      }
    }
  }

  const companionPriority = (file: WalkedFile): [number, number, string] => [
    explicitRefs.has(file.relPath) ? 0 : 1,
    /^(references|rules|scripts|docs|resources|examples|templates|data)\//i.test(file.relPath) ? 0 : 1,
    file.relPath,
  ];

  let capturedBytes = manifestContent !== undefined ? Buffer.byteLength(manifestContent, 'utf-8') : 0;
  const companions = walked
    .filter((file) => file !== manifestFile)
    .sort((a, b) => {
      const pa = companionPriority(a);
      const pb = companionPriority(b);
      if (pa[0] !== pb[0]) return pa[0] - pb[0];
      if (pa[1] !== pb[1]) return pa[1] - pb[1];
      return pa[2].localeCompare(pb[2]);
    });

  if (captureResourceContents) {
    for (const file of companions) {
      if (!file.isText) continue;
      if (isSensitiveResourcePath(file.relPath)) continue;
      if (file.bytes > BUILTIN_MAX_RESOURCE_BYTES) continue;
      if (capturedBytes + file.bytes > BUILTIN_MAX_RAW_SKILL_BYTES) continue;
      watchedFiles.push(file.absPath);
      const content = readTextFile(file.absPath, `${logicalDir}/${file.relPath}`, packageId, diagnostics);
      if (content === undefined) continue;
      captured.set(file.relPath, content);
      capturedBytes += file.bytes;
    }
  }

  const files: RawBuiltinFile[] = walked
    .slice()
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .map((file) => {
      const content = captured.get(file.relPath);
      return {
        path: file.relPath,
        bytes: file.bytes,
        isText: file.isText,
        isExecutable: file.isExecutable,
        ...(content !== undefined ? { content } : {}),
      };
    });

  return { dirName, relativeDir: logicalDir, skillRoot, files };
}

function findManifestFileInDir(
  absSkillDir: string,
  skillRootReal: string,
  logicalDir: string,
  packageId: string | undefined,
  diagnostics: BuiltinDiagnostic[],
): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absSkillDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.name.toLowerCase() !== 'skill.md') continue;
    const absEntry = path.join(absSkillDir, entry.name);
    try {
      const stat = fs.lstatSync(absEntry);
      if (stat.isSymbolicLink()) {
        const real = safeRealpath(absEntry);
        if (!real || !isInsideDir(skillRootReal, real)) {
          diagnostics.push({
            severity: 'error',
            code: 'symlink-escape',
            subject: logicalDir,
            ...(packageId ? { packageId } : {}),
            path: `${logicalDir}/${entry.name}`,
            message: `Symlink "${logicalDir}/${entry.name}" points outside the skill root and was rejected.`,
          });
          return null;
        }
        if (fs.statSync(real).isFile()) return real;
      } else if (stat.isFile()) {
        return absEntry;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function collectSkillsRecursive(params: {
  currentReal: string;
  currentRel: string;
  realRoot: string;
  logicalRoot: string;
  root: string;
  packageId?: string;
  diagnostics: BuiltinDiagnostic[];
  watchedFiles: string[];
  captureResourceContents: boolean;
  visited: Set<string>;
  out: RawBuiltinSkillSource[];
}): void {
  const {
    currentReal,
    currentRel,
    realRoot,
    logicalRoot,
    root,
    packageId,
    diagnostics,
    watchedFiles,
    captureResourceContents,
    visited,
    out,
  } = params;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentReal, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (isIgnoredEntry(entry.name)) continue;
    const absEntry = path.join(currentReal, entry.name);
    const relPath = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    const logicalDir = `${logicalRoot}/${relPath}`;
    let dirReal: string | null = null;
    try {
      const stat = fs.lstatSync(absEntry);
      if (stat.isSymbolicLink()) {
        const real = safeRealpath(absEntry);
        if (!real || !isInsideDir(realRoot, real)) {
          diagnostics.push({
            severity: 'error',
            code: 'symlink-escape',
            subject: logicalDir,
            ...(packageId ? { packageId } : {}),
            path: logicalDir,
            message: `Skill directory symlink "${logicalDir}" points outside the skill root and was rejected.`,
          });
          continue;
        }
        if (fs.statSync(real).isDirectory()) dirReal = real;
      } else if (stat.isDirectory()) {
        dirReal = absEntry;
      }
    } catch {
      continue;
    }
    if (!dirReal) continue;

    const manifestFile = findManifestFileInDir(dirReal, realRoot, logicalDir, packageId, diagnostics);
    if (manifestFile) {
      // A directory with SKILL.md is a skill; its companions are scanned as
      // files, not treated as nested skills.
      out.push(
        readSkillSources({
          skillDirReal: dirReal,
          dirName: relPath,
          logicalDir,
          skillRoot: root,
          ...(packageId ? { packageId } : {}),
          diagnostics,
          watchedFiles,
          captureResourceContents,
        }),
      );
      continue;
    }

    const realDir = safeRealpath(dirReal);
    if (!realDir || visited.has(realDir)) continue;
    visited.add(realDir);
    collectSkillsRecursive({
      currentReal: realDir,
      currentRel: relPath,
      realRoot,
      logicalRoot,
      root,
      ...(packageId ? { packageId } : {}),
      diagnostics,
      watchedFiles,
      captureResourceContents,
      visited,
      out,
    });
  }
}

function readSkillRoot(params: {
  absRoot: string;
  logicalRoot: string;
  packageRootReal: string;
  root: string;
  declared: boolean;
  packageId?: string;
  diagnostics: BuiltinDiagnostic[];
  watchedFiles: string[];
  captureResourceContents: boolean;
}): RawBuiltinSkillRoot {
  const { absRoot, logicalRoot, packageRootReal, root, declared, packageId, diagnostics, watchedFiles, captureResourceContents } = params;
  if (!isDirectory(absRoot)) {
    return { root, declared, exists: false, skills: [] };
  }
  const realRoot = safeRealpath(absRoot);
  if (!realRoot || !isInsideDir(packageRootReal, realRoot)) {
    diagnostics.push({
      severity: 'error',
      code: 'symlink-escape',
      subject: packageId ?? root,
      ...(packageId ? { packageId } : {}),
      path: logicalRoot,
      message: `Skill root "${logicalRoot}" resolves outside its package directory and was rejected.`,
    });
    return { root, declared, exists: false, skills: [] };
  }

  const skills: RawBuiltinSkillSource[] = [];
  collectSkillsRecursive({
    currentReal: realRoot,
    currentRel: '',
    realRoot,
    logicalRoot,
    root,
    ...(packageId ? { packageId } : {}),
    diagnostics,
    watchedFiles,
    captureResourceContents,
    visited: new Set([realRoot]),
    out: skills,
  });
  return { root, declared, exists: true, skills };
}

/**
 * Find skill roots inside a package with an arbitrary layout.
 *
 * `skills/` stays the fast path so large upstream packs do not need a second
 * recursive scan. A package without `skills/` is scanned at the package root,
 * where any nested directory containing SKILL.md becomes a discovered skill.
 */
function detectPackageSkillRoots(packageRootReal: string): string[] {
  if (isDirectory(path.join(packageRootReal, 'skills'))) return ['skills'];
  return ['.'];
}

/** Collect package-level file metadata outside skill directories. */
function collectPackageFiles(
  packageRootReal: string,
  logicalRoot: string,
  diagnostics: BuiltinDiagnostic[],
): RawBuiltinFile[] {
  const out: RawBuiltinFile[] = [];
  const walk = (absDir: string, relDir: string, depth: number): void => {
    if (depth > 12) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const isSkillDir = entries.some(
      (entry) => entry.isFile() && entry.name.toLowerCase() === 'skill.md',
    );
    if (isSkillDir && depth > 0) return;
    for (const entry of entries) {
      if (isIgnoredEntry(entry.name)) continue;
      const absEntry = path.join(absDir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      try {
        const stat = fs.lstatSync(absEntry);
        if (stat.isSymbolicLink()) {
          const real = safeRealpath(absEntry);
          if (!real || !isInsideDir(packageRootReal, real)) {
            diagnostics.push({
              severity: 'error',
              code: 'symlink-escape',
              subject: `${logicalRoot}/${relPath}`,
              path: `${logicalRoot}/${relPath}`,
              message: `Package resource symlink "${logicalRoot}/${relPath}" points outside the package directory and was rejected.`,
            });
          }
          continue;
        }
        if (stat.isDirectory()) {
          walk(absEntry, relPath, depth + 1);
        } else if (stat.isFile()) {
          out.push({
            path: relPath,
            bytes: stat.size,
            isText: isSkillTextFile(entry.name),
            isExecutable: (stat.mode & 0o111) !== 0 || isSkillExecutableName(entry.name),
          });
        }
      } catch {
        continue;
      }
    }
  };
  walk(packageRootReal, '', 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Read dependency requirements from package metadata files without executing anything. */
function readPackageRequirements(packageRootReal: string): string[] {
  const requirements = new Set<string>();
  const pkgJson = path.join(packageRootReal, 'package.json');
  try {
    if (fs.existsSync(pkgJson) && fs.statSync(pkgJson).size <= 256 * 1024) {
      const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf-8')) as Record<string, unknown>;
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        const bucket = parsed[field];
        if (bucket && typeof bucket === 'object' && !Array.isArray(bucket)) {
          for (const [name, version] of Object.entries(bucket as Record<string, unknown>)) {
            if (name.trim()) requirements.add(`${name}${typeof version === 'string' && version.trim() ? ` ${version.trim()}` : ''}`);
          }
        }
      }
    }
  } catch {
    // Malformed package metadata is reported by the catalog; never fail discovery on it.
  }
  const reqTxt = path.join(packageRootReal, 'requirements.txt');
  try {
    if (fs.existsSync(reqTxt) && fs.statSync(reqTxt).size <= 256 * 1024) {
      for (const line of fs.readFileSync(reqTxt, 'utf-8').split(/\r?\n/)) {
        const clean = line.replace(/#.*$/, '').trim();
        if (clean) requirements.add(clean);
      }
    }
  } catch {
    // ignore unreadable requirements
  }
  const pyproject = path.join(packageRootReal, 'pyproject.toml');
  try {
    if (fs.existsSync(pyproject) && fs.statSync(pyproject).size <= 256 * 1024) {
      const text = fs.readFileSync(pyproject, 'utf-8');
      const depsMatch = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(text);
      if (depsMatch) {
        for (const match of depsMatch[1].matchAll(/["']([^"']+)["']/g)) {
          if (match[1].trim()) requirements.add(match[1].trim());
        }
      }
    }
  } catch {
    // ignore unreadable pyproject
  }
  return [...requirements].sort((a, b) => a.localeCompare(b));
}

function validateIntegrationFiles(params: {
  registration: { id: string; workspacePlugins: readonly string[]; apxManifests: readonly string[] };
  packageRootReal: string;
  logicalRoot: string;
  diagnostics: BuiltinDiagnostic[];
  watchedFiles: string[];
}): void {
  const { registration, packageRootReal, logicalRoot, diagnostics, watchedFiles } = params;
  const paths = [
    ...registration.workspacePlugins.map((rel) => ({ rel, kind: 'WorkspacePlugin manifest' })),
    ...registration.apxManifests.map((rel) => ({ rel, kind: 'APX manifest' })),
  ];
  for (const { rel, kind } of paths) {
    const candidate = path.resolve(packageRootReal, ...rel.split('/'));
    const logical = `${logicalRoot}/${rel}`;
    if (!isInsideDir(packageRootReal, candidate)) {
      diagnostics.push({
        severity: 'error',
        code: 'integration-path-invalid',
        subject: registration.id,
        packageId: registration.id,
        path: logical,
        message: `Package "${registration.id}" ${kind} path "${rel}" escapes the package directory.`,
      });
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch {
      diagnostics.push({
        severity: 'error',
        code: 'integration-path-missing',
        subject: registration.id,
        packageId: registration.id,
        path: logical,
        message: `Package "${registration.id}" declares ${kind} "${rel}", but "${logical}" does not exist.`,
      });
      continue;
    }
    if (stat.isSymbolicLink()) {
      const real = safeRealpath(candidate);
      if (!real || !isInsideDir(packageRootReal, real)) {
        diagnostics.push({
          severity: 'error',
          code: 'symlink-escape',
          subject: registration.id,
          packageId: registration.id,
          path: logical,
          message: `${kind} "${logical}" is a symlink outside the package and was rejected.`,
        });
        continue;
      }
    }
    stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      diagnostics.push({
        severity: 'error',
        code: 'integration-path-missing',
        subject: registration.id,
        packageId: registration.id,
        path: logical,
        message: `Package "${registration.id}" ${kind} "${rel}" is not a file.`,
      });
      continue;
    }
    watchedFiles.push(candidate);
  }
}

function discoverPluginFolderNames(baseDir: string, baseReal: string | null, diagnostics: BuiltinDiagnostic[]): string[] {
  const pluginsDir = path.join(baseDir, 'plugins');
  if (!isDirectory(pluginsDir)) return [];
  const pluginsReal = safeRealpath(pluginsDir);
  if (!pluginsReal || (baseReal && !isInsideDir(baseReal, pluginsReal))) {
    diagnostics.push({
      severity: 'error',
      code: 'symlink-escape',
      subject: 'plugins',
      path: `${BUILTIN_BASE_DIR}/plugins`,
      message: 'Built-in plugins directory resolves outside the built-in source tree and was rejected.',
    });
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pluginsReal, { withFileTypes: true });
  } catch {
    return [];
  }
  const folders: string[] = [];
  for (const entry of entries) {
    if (isIgnoredBuiltinPluginDirectory(entry.name)) continue;
    const absEntry = path.join(pluginsReal, entry.name);
    try {
      const stat = fs.lstatSync(absEntry);
      if (stat.isSymbolicLink()) {
        const real = safeRealpath(absEntry);
        if (!real || !isInsideDir(pluginsReal, real) || !fs.statSync(real).isDirectory()) {
          diagnostics.push({
            severity: 'error',
            code: 'symlink-escape',
            subject: entry.name,
            path: `${BUILTIN_BASE_DIR}/plugins/${entry.name}`,
            message: `Plugin directory "${entry.name}" is a symlink outside the built-in plugins tree and was ignored.`,
          });
          continue;
        }
        folders.push(entry.name);
      } else if (stat.isDirectory()) {
        folders.push(entry.name);
      }
    } catch {
      continue;
    }
  }
  return folders.sort((a, b) => a.localeCompare(b));
}

export function readBuiltinSourcesFromDisk(options: ReadBuiltinSourcesOptions = {}): RawBuiltinSources {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : findRepoRoot(process.cwd());
  const { baseDir, logicalBase } = resolveBase(options, repoRoot);
  const diagnostics: BuiltinDiagnostic[] = [];
  const watchedFiles: string[] = [];

  const baseReal = isDirectory(baseDir) ? safeRealpath(baseDir) : null;
  const autoDiscover = options.autoDiscover === true || options.registrations === undefined;
  let registrations = options.registrations ?? BUILTIN_PACKAGE_REGISTRATIONS;
  if (autoDiscover) {
    const folderNames = discoverPluginFolderNames(baseDir, baseReal, diagnostics);
    const discovered = discoverBuiltinPackageRegistrations(folderNames, options.registrations ?? BUILTIN_PACKAGE_REGISTRATIONS);
    diagnostics.push(...discovered.diagnostics);
    registrations = discovered.registrations;
  }

  const normalized = normalizeBuiltinRegistrations({
    registrations,
    standaloneRoots: options.standaloneRoots ?? BUILTIN_STANDALONE_ROOTS,
  });
  diagnostics.push(...normalized.diagnostics);

  const packages: RawBuiltinPackageEntry[] = [];
  for (const registration of normalized.packages) {
    const logicalRoot = `${logicalBase}/${registration.root}`.replace(/\/+/g, '/');
    const absPackageRoot = path.resolve(baseDir, ...registration.root.split('/'));
    if (baseReal && !isInsideDir(baseReal, absPackageRoot)) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-package-root',
        subject: registration.id,
        packageId: registration.id,
        path: logicalRoot,
        message: `Package "${registration.id}" root "${logicalRoot}" escapes ${logicalBase}.`,
      });
      continue;
    }
    if (!isDirectory(absPackageRoot)) {
      packages.push({
        registration,
        logicalRoot,
        rootExists: false,
        skillRoots: registration.skillRoots.map((root) => ({ root, declared: true, exists: false, skills: [] })),
      });
      continue;
    }
    const packageRootReal = safeRealpath(absPackageRoot);
    if (!packageRootReal || (baseReal && !isInsideDir(baseReal, packageRootReal))) {
      diagnostics.push({
        severity: 'error',
        code: 'symlink-escape',
        subject: registration.id,
        packageId: registration.id,
        path: logicalRoot,
        message: `Package "${registration.id}" directory "${logicalRoot}" resolves outside ${logicalBase} and was rejected.`,
      });
      continue;
    }

    let manifestRaw: string | undefined;
    let manifestError: string | undefined;
    const manifestCandidate = path.join(packageRootReal, 'plugin.json');
    try {
      const manifestStat = fs.lstatSync(manifestCandidate);
      const manifestPath = manifestStat.isSymbolicLink() ? safeRealpath(manifestCandidate) : manifestCandidate;
      if (!manifestPath || !isInsideDir(packageRootReal, manifestPath)) {
        manifestError = 'plugin.json is a symlink outside the package directory.';
      } else {
        manifestRaw = fs.readFileSync(manifestPath, 'utf-8');
        watchedFiles.push(manifestPath);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') manifestError = error instanceof Error ? error.message : String(error);
    }

    validateIntegrationFiles({
      registration,
      packageRootReal,
      logicalRoot,
      diagnostics,
      watchedFiles,
    });

    const skillRootsToRead = autoDiscover && !registration.skillRootsDeclared
      ? detectPackageSkillRoots(packageRootReal)
      : registration.skillRoots;
    const skillRoots: RawBuiltinSkillRoot[] = [];
    if (registration.enabled) {
      for (const root of skillRootsToRead) {
        const declared = registration.skillRootsDeclared
          && (root !== 'skills' || registration.skillRoots.length > 1);
        const isPackageRootScan = root === '.';
        skillRoots.push(
          readSkillRoot({
            absRoot: isPackageRootScan
              ? packageRootReal
              : path.resolve(packageRootReal, ...root.split('/')),
            logicalRoot: isPackageRootScan ? logicalRoot : `${logicalRoot}/${root}`,
            packageRootReal,
            root,
            declared,
            packageId: registration.id,
            diagnostics,
            watchedFiles,
            captureResourceContents: options.captureResourceContents !== false,
          }),
        );
      }
    }

    const packageFiles = collectPackageFiles(packageRootReal, logicalRoot, diagnostics);
    const packageRequirements = readPackageRequirements(packageRootReal);
    packages.push({
      registration,
      logicalRoot,
      rootExists: true,
      ...(manifestRaw !== undefined ? { manifestRaw } : {}),
      ...(manifestError ? { manifestError } : {}),
      skillRoots,
      packageFiles,
      packageRequirements,
    });
  }

  const standalone: RawBuiltinStandaloneRoot[] = [];
  for (const registration of normalized.standalone) {
    const logicalRoot = `${logicalBase}/${registration.root}`.replace(/\/+/g, '/');
    const absRoot = path.resolve(baseDir, ...registration.root.split('/'));
    if (baseReal && !isInsideDir(baseReal, absRoot)) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-skill-root',
        subject: registration.id,
        path: logicalRoot,
        message: `Standalone skill root "${registration.id}" escapes ${logicalBase}.`,
      });
      continue;
    }
    if (!isDirectory(absRoot)) {
      standalone.push({ registration, logicalRoot, rootExists: false, skills: [] });
      continue;
    }
    const absRootReal = safeRealpath(absRoot);
    if (!absRootReal || (baseReal && !isInsideDir(baseReal, absRootReal))) {
      diagnostics.push({
        severity: 'error',
        code: 'symlink-escape',
        subject: registration.id,
        path: logicalRoot,
        message: `Standalone skill root "${registration.id}" resolves outside ${logicalBase} and was rejected.`,
      });
      continue;
    }
    const scanned = readSkillRoot({
      absRoot: absRootReal,
      logicalRoot,
      packageRootReal: absRootReal,
      root: registration.root,
      declared: true,
      diagnostics,
      watchedFiles,
      captureResourceContents: options.captureResourceContents !== false,
    });
    standalone.push({
      registration,
      logicalRoot,
      rootExists: true,
      skills: scanned.skills,
    });
  }

  return { packages, standalone, diagnostics, watchedFiles };
}

function findDiscoveredPackageRoot(packageId: string, options: ReadBuiltinSourcesOptions = {}): { folderName: string; rootReal: string } | null {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : findRepoRoot(process.cwd());
  const { baseDir } = resolveBase(options, repoRoot);
  const pluginsDir = path.join(baseDir, 'plugins');
  if (!isDirectory(pluginsDir)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (isIgnoredBuiltinPluginDirectory(entry.name)) continue;
    if (builtinPackageIdFromFolderName(entry.name) !== packageId) continue;
    const abs = path.join(pluginsDir, entry.name);
    if (!isDirectory(abs)) continue;
    const real = safeRealpath(abs);
    if (real) return { folderName: entry.name, rootReal: real };
  }
  return null;
}

/** Resolve the on-disk directory for a discovered plugin package id. */
export function resolveBuiltinPackageRootDirectory(
  packageId: string,
  options: ReadBuiltinSourcesOptions = {},
): string | null {
  return findDiscoveredPackageRoot(packageId, options)?.rootReal ?? null;
}

/**
 * Read one resource owned by a built-in plugin package.
 *
 * `relativePath` is validated against traversal before resolution; the real
 * file path must stay inside the package root, including through symlinks.
 * Nothing is copied into a global skill directory.
 */
export function readBuiltinPackageResource(
  packageId: string,
  relativePath: string,
  options: ReadBuiltinSourcesOptions = {},
): BuiltinPackageResourceLookup {
  const normalized = normalizePackageResourcePath(relativePath);
  if (!normalized) {
    return {
      ok: false,
      code: 'invalid-resource-path',
      error: `Resource path "${relativePath}" must be a relative path inside package "${packageId}".`,
    };
  }
  if (isSensitiveResourcePath(normalized)) {
    return {
      ok: false,
      code: 'invalid-resource-path',
      error: `Resource path "${relativePath}" is blocked by secret/credential protection policy.`,
    };
  }
  const found = findDiscoveredPackageRoot(packageId, options);
  if (!found) {
    return { ok: false, code: 'unknown-package', error: `Unknown built-in plugin package "${packageId}".` };
  }
  const resolved = path.resolve(found.rootReal, ...normalized.split('/'));
  if (resolved !== found.rootReal && !resolved.startsWith(found.rootReal + path.sep)) {
    return { ok: false, code: 'invalid-resource-path', error: `Resource path "${relativePath}" escapes package "${packageId}".` };
  }
  let real: string | null;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return { ok: false, error: `Resource "${relativePath}" does not exist in package "${packageId}".` };
  }
  if (!real || !isInsideDir(found.rootReal, real)) {
    return {
      ok: false,
      code: 'invalid-resource-path',
      error: `Resource path "${relativePath}" escapes package "${packageId}" through a symlink.`,
    };
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(real);
  } catch {
    return { ok: false, error: `Resource "${relativePath}" does not exist in package "${packageId}".` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: `Resource "${relativePath}" is not a file.` };
  }
  if (stat.size > MAX_PACKAGE_RESOURCE_BYTES) {
    return {
      ok: false,
      error: `Resource "${relativePath}" is ${stat.size} bytes (limit ${MAX_PACKAGE_RESOURCE_BYTES}).`,
    };
  }
  const baseName = path.basename(real);
  const isText = isSkillTextFile(baseName);
  const isExecutable = (stat.mode & 0o111) !== 0 || isSkillExecutableName(baseName);
  const content = isText ? fs.readFileSync(real, 'utf-8') : fs.readFileSync(real).toString('base64');
  return {
    ok: true,
    packageId,
    ownerPluginId: packageId,
    ownerPluginDisplayName: found.folderName,
    packageRelativePath: normalized,
    sourcePath: `${BUILTIN_BASE_DIR}/plugins/${found.folderName}/${normalized}`,
    bytes: stat.size,
    isText,
    isExecutable,
    content,
  };
}
