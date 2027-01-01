/**
 * File inventory policy.
 *
 * An index is only as trustworthy as the set of files it read. This module
 * decides what is *never* read (secrets, dependency trees, build output,
 * binaries, oversized files) before any content is touched, so a credential
 * file cannot become a symbol just because it happened to match an extension.
 */

import type { FileKind } from './types';

export interface InventoryPolicy {
  maxFiles: number;
  maxFileBytes: number;
  includeHidden: boolean;
  /** Extra path prefixes to skip, relative to the workspace root. */
  exclude?: readonly string[];
}

export const DEFAULT_INVENTORY_POLICY: InventoryPolicy = {
  maxFiles: 20_000,
  maxFileBytes: 1_000_000,
  includeHidden: false,
  exclude: [],
};

/** Directories that are derived, vendored or version-control internals. */
export const EXCLUDED_DIRECTORIES = new Set([
  '.git',
  '.zvec-grep',
  '.apchat-index',
  '.hg',
  '.svn',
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

/**
 * Secrets are excluded by *name*, before an extension is considered. A file
 * called `.env` or `server.pem` never enters the index, whatever it contains.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.envrc$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)credentials(\.json)?$/i,
  /(^|\/)secrets?(\.|$)/i,
  /(^|\/)service[-_]?account[^/]*\.json$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)kubeconfig$/i,
];

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  rb: 'ruby',
  php: 'php',
  cs: 'csharp',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  h: 'cpp',
  hpp: 'cpp',
  c: 'c',
  swift: 'swift',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  sql: 'sql',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'html',
  vue: 'vue',
  svelte: 'svelte',
  json: 'json',
  jsonc: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  md: 'markdown',
  mdx: 'markdown',
  rst: 'markdown',
  xml: 'xml',
  gradle: 'groovy',
  lua: 'lua',
  dart: 'dart',
};

const MANIFEST_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'tsconfig.json',
  'tsconfig.app.json',
  'tsconfig.node.json',
  'vite.config.ts',
  'vitest.config.ts',
  'pyproject.toml',
  'requirements.txt',
  'poetry.lock',
  'Pipfile',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'Gemfile',
  'composer.json',
  'Dockerfile',
  'docker-compose.yml',
  'Makefile',
]);

const CONFIG_PATTERN = /(^|\/)([\w.-]+\.)?(config|rc)\.(js|ts|mjs|cjs|json|ya?ml|toml)$/i;

export interface InventoryDecision {
  action: 'include' | 'exclude';
  reason?: string;
}

/** Path-only decision. Content checks happen after this. */
export function decidePath(rawPath: string, policy: InventoryPolicy = DEFAULT_INVENTORY_POLICY): InventoryDecision {
  const path = normalizeWorkspacePath(rawPath);
  if (!path || path === '.' || path.startsWith('..')) return { action: 'exclude', reason: 'path escapes the workspace' };
  const segments = path.split('/');
  for (const segment of segments) {
    if (EXCLUDED_DIRECTORIES.has(segment)) return { action: 'exclude', reason: `directory ${segment} is derived or vendored` };
  }
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(path)) return { action: 'exclude', reason: 'credential or secret file' };
  }
  for (const excluded of policy.exclude ?? []) {
    const prefix = excluded.replace(/^\.?\//, '');
    if (prefix && (path === prefix || path.startsWith(`${prefix}/`))) {
      return { action: 'exclude', reason: `excluded by policy (${prefix})` };
    }
  }
  const basename = segments[segments.length - 1];
  if (basename.startsWith('.') && !policy.includeHidden) {
    return { action: 'exclude', reason: 'hidden file' };
  }
  return { action: 'include' };
}

export function normalizeWorkspacePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .trim();
}

export function languageOf(path: string): string {
  const basename = path.split('/').pop() ?? path;
  if (basename === 'Dockerfile') return 'dockerfile';
  if (basename === 'Makefile') return 'make';
  const extension = basename.includes('.') ? basename.split('.').pop()!.toLowerCase() : '';
  return LANGUAGE_BY_EXTENSION[extension] ?? 'unknown';
}

export function fileKindOf(path: string, language: string): FileKind {
  const basename = path.split('/').pop() ?? path;
  if (MANIFEST_FILES.has(basename)) return 'manifest';
  if (/(^|\/)(__tests__|tests?|specs?)\//i.test(path) || /\.(test|spec)\.[a-z]+$/i.test(basename) || /^test_.+\.py$/i.test(basename) || /_test\.(py|go)$/i.test(basename)) {
    return 'test';
  }
  if (language === 'markdown' || /\.(md|mdx|rst|txt)$/i.test(basename)) return 'documentation';
  if (language === 'json' || language === 'yaml' || language === 'toml' || CONFIG_PATTERN.test(path)) return 'config';
  if (['typescript', 'javascript', 'python', 'rust', 'go', 'java', 'kotlin', 'ruby', 'php', 'csharp', 'cpp', 'c', 'swift', 'vue', 'svelte', 'dart'].includes(language)) {
    return 'source';
  }
  return 'other';
}

/** Returns a reason when the file is not text, or null when it is indexable. */
export function rejectBinary(basename: string, content: string): string | null {
  if (content.includes('\0')) return 'binary content';
  if (/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|eot|mp[34]|mov|avi|wasm|so|dll|dylib|exe|class|jar|pyc)$/i.test(basename)) {
    return 'binary extension';
  }
  return null;
}

/** Bounded lexical terms: identifiers and words, never the source. */
export function indexTerms(content: string, limit = 400): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  const pattern = /[A-Za-z_][A-Za-z0-9_]{2,40}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null && terms.length < limit) {
    const term = match[0].toLowerCase();
    if (seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms;
}
