/**
 * Traversal filters: ignore rules, globs, extension and hidden-file policy.
 *
 * `.gitignore` support is intentionally line-oriented and layered per
 * directory, which is how git applies it. Security exclusions live in
 * `workspace.ts` and are checked before any rule in this file.
 */

import picomatch from 'picomatch';
import { SECURITY_EXCLUDED_DIRECTORIES, isSensitivePath, normalizeRelativePath } from './workspace';

/** Derived, vendored and cache directories skipped by default. */
export const DEFAULT_EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set([
  ...SECURITY_EXCLUDED_DIRECTORIES,
  'node_modules',
  'bower_components',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.idea',
  '.vscode',
  '.terraform',
  '.gradle',
  '.mvn',
]);

export interface FilterOptions {
  includeGlobs?: readonly string[];
  excludeGlobs?: readonly string[];
  extensions?: readonly string[];
  includePaths?: readonly string[];
  excludePaths?: readonly string[];
  includeHidden?: boolean;
  useGitignore?: boolean;
  /** Extra explicit exclusions applied after globs. */
  extraExcludedDirectories?: readonly string[];
}

export interface IgnoreRule {
  pattern: string;
  negated: boolean;
  directoryOnly: boolean;
  anchored: boolean;
}

export interface IgnoreLayer {
  /** Directory the .gitignore was loaded from, relative to the workspace root. */
  base: string;
  rules: readonly IgnoreRule[];
  matchers: readonly IgnoreRuleMatcher[];
}

interface IgnoreRuleMatcher {
  rule: IgnoreRule;
  match: (value: string) => boolean;
}

export interface PathFilter {
  allowsFile(relativePath: string): boolean;
  allowsDirectory(relativePath: string): boolean;
  isIgnoredByGitignore(relativePath: string, isDirectory: boolean, layers: readonly IgnoreLayer[]): boolean;
}

export function parseGitignore(content: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let pattern = line;
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    }
    if (pattern.startsWith('\\#')) pattern = pattern.slice(1);
    if (pattern.startsWith('\\!')) pattern = pattern.slice(1);
    let directoryOnly = false;
    if (pattern.endsWith('/')) {
      directoryOnly = true;
      pattern = pattern.slice(0, -1);
    }
    let anchored = false;
    if (pattern.startsWith('/')) {
      anchored = true;
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;
    rules.push({ pattern, negated, directoryOnly, anchored });
  }
  return rules;
}

function compileIgnoreRule(rule: IgnoreRule): IgnoreRuleMatcher {
  // A pattern without a slash matches at any depth; with a slash it is relative
  // to the .gitignore directory.
  const hasSlash = rule.pattern.includes('/');
  const pattern = rule.anchored || hasSlash ? rule.pattern : `**/${rule.pattern}`;
  const matcher = picomatch(pattern, { dot: true, nocase: false, bash: false });
  return { rule, match: (value: string) => matcher(value) };
}

export function createIgnoreLayer(base: string, content: string): IgnoreLayer {
  const rules = parseGitignore(content);
  return { base, rules, matchers: rules.map(compileIgnoreRule) };
}

export function isIgnoredByLayers(relativePath: string, isDirectory: boolean, layers: readonly IgnoreLayer[]): boolean {
  let ignored = false;
  for (const layer of layers) {
    const scoped =
      layer.base === ''
        ? relativePath
        : relativePath.startsWith(`${layer.base}/`)
          ? relativePath.slice(layer.base.length + 1)
          : null;
    if (scoped === null) continue;
    for (const matcher of layer.matchers) {
      const rule = matcher.rule;
      if (rule.directoryOnly && !isDirectory) continue;
      if (matcher.match(scoped)) ignored = !rule.negated;
    }
  }
  return ignored;
}

export function createPathFilter(options: FilterOptions): PathFilter {
  const includes = (options.includeGlobs ?? []).map((glob) => picomatch(glob, { dot: true }));
  const excludes = (options.excludeGlobs ?? []).map((glob) => picomatch(glob, { dot: true }));
  const extensionSet = options.extensions && options.extensions.length > 0
    ? new Set(options.extensions.map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`)))
    : null;
  const includePaths = (options.includePaths ?? []).map(normalizeRelativePath).filter(Boolean);
  const excludePaths = (options.excludePaths ?? []).map(normalizeRelativePath).filter(Boolean);
  const extraExcluded = new Set(
    (options.extraExcludedDirectories ?? []).flatMap((entry) => entry.split('/').filter(Boolean)),
  );
  const includeHidden = options.includeHidden === true;

  const matchAny = (matchers: ReadonlyArray<(value: string) => boolean>, value: string): boolean =>
    matchers.some((matcher) => matcher(value));

  const underPath = (value: string, prefix: string): boolean =>
    value === prefix || value.startsWith(`${prefix}/`);

  const allowsFile = (relativePath: string): boolean => {
    if (isSensitivePath(relativePath)) return false;
    if (includePaths.length > 0 && !includePaths.some((prefix) => underPath(relativePath, prefix))) return false;
    if (excludePaths.some((prefix) => underPath(relativePath, prefix))) return false;
    if (!includeHidden && relativePath.split('/').some((segment) => segment.startsWith('.'))) return false;
    if (extensionSet) {
      const dot = relativePath.lastIndexOf('.');
      const slash = relativePath.lastIndexOf('/');
      if (dot <= slash) return false;
      if (!extensionSet.has(relativePath.slice(dot).toLowerCase())) return false;
    }
    if (excludes.length > 0 && matchAny(excludes, relativePath)) return false;
    if (includes.length > 0 && !matchAny(includes, relativePath)) return false;
    return true;
  };

  const allowsDirectory = (relativePath: string): boolean => {
    if (!relativePath) return true;
    const segments = relativePath.split('/');
    if (segments.some((segment) => SECURITY_EXCLUDED_DIRECTORIES.has(segment))) return false;
    if (segments.some((segment) => DEFAULT_EXCLUDED_DIRECTORIES.has(segment))) return false;
    if (segments.some((segment) => extraExcluded.has(segment))) return false;
    if (!includeHidden && segments.some((segment) => segment.startsWith('.'))) return false;
    if (excludePaths.some((prefix) => underPath(relativePath, prefix))) return false;
    if (excludes.length > 0 && matchAny(excludes, relativePath)) return false;
    if (includePaths.length > 0) {
      // Keep a directory when it is an ancestor of an included path or contains it.
      const keep = includePaths.some((prefix) => underPath(prefix, relativePath) || underPath(relativePath, prefix));
      if (!keep) return false;
    }
    if (includes.length > 0) {
      // Include globs are applied to files; directories stay open so a match
      // below them can still be discovered.
      return true;
    }
    return true;
  };

  return {
    allowsFile,
    allowsDirectory,
    isIgnoredByGitignore: isIgnoredByLayers,
  };
}
