/**
 * Language detection and code-aware tokenization.
 *
 * Identifier tokens are emitted in two forms:
 *   - normalized conceptual terms (camelCase, snake_case and kebab-case split)
 *   - the original identifier spelling, preserved for exact-name matching
 *
 * Normalization never removes the original form: an exact search for
 * `calculateMemoryRetentionPolicy` is matched against the preserved spelling.
 */

import type { FileKind, LanguageId } from './types';

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, LanguageId>> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  json: 'json',
  jsonc: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
};

const MANIFEST_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'tsconfig.json',
  'pyproject.toml',
  'cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'requirements.txt',
]);

const CONFIG_EXTENSIONS: ReadonlySet<string> = new Set(['json', 'yaml', 'yml', 'toml']);
const DOC_HINTS: readonly RegExp[] = [/\.(md|mdx|markdown|rst|txt)$/i, /(^|\/)(readme|changelog|docs?)(\/|\.|$)/i];

export function extensionOf(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  const slash = filePath.lastIndexOf('/');
  return dot > slash ? filePath.slice(dot + 1).toLowerCase() : '';
}

export function detectLanguage(filePath: string): LanguageId {
  return LANGUAGE_BY_EXTENSION[extensionOf(filePath)] ?? 'unknown';
}

export function isTestPath(filePath: string): boolean {
  return (
    /(^|\/)(__tests__|tests?|spec|specs)\//i.test(filePath) ||
    /\.(test|spec)\.[a-z0-9]+$/i.test(filePath) ||
    /(^|\/)test_[^/]+\.py$/i.test(filePath) ||
    /_test\.(go|rs)$/i.test(filePath)
  );
}

export function fileKindOf(filePath: string, language: LanguageId = detectLanguage(filePath)): FileKind {
  const basename = filePath.slice(filePath.lastIndexOf('/') + 1);
  if (isTestPath(filePath)) return 'test';
  if (MANIFEST_FILES.has(basename.toLowerCase())) return 'manifest';
  if (DOC_HINTS.some((pattern) => pattern.test(filePath))) return 'documentation';
  if (language === 'json' || language === 'yaml' || language === 'toml') return 'config';
  if (language !== 'unknown') return 'source';
  if (CONFIG_EXTENSIONS.has(extensionOf(filePath))) return 'config';
  return 'other';
}

export function isCodeLanguage(language: LanguageId): boolean {
  return language === 'typescript' || language === 'javascript' || language === 'python' || language === 'rust' || language === 'go' || language === 'java' || language === 'c' || language === 'cpp';
}

export interface TokenizedText {
  /** Normalized terms, with repetition preserved for term frequency. */
  terms: string[];
  /** Original identifier spellings, case preserved. */
  exactIdentifiers: string[];
}

export function splitSourceLines(content: string): string[] {
  return content.length === 0 ? [] : content.split(/\r?\n/);
}

const IDENTIFIER_SCAN = /[\p{L}\p{N}_$]+/gu;

function splitIdentifier(raw: string): string[] {
  const parts: string[] = [];
  for (const snakePart of raw.split('_')) {
    if (!snakePart) continue;
    // Split on lower→upper and acronym→word boundaries.
    const camel = snakePart
      .replace(/([a-z0-9])([A-Z])/g, '$1\u0000$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1\u0000$2');
    for (const piece of camel.split('\u0000')) {
      if (piece) parts.push(piece);
    }
  }
  return parts;
}

/** Lowercase and split a single identifier into conceptual terms. */
export function identifierTerms(identifier: string): string[] {
  const terms = new Set<string>();
  const add = (raw: string): void => {
    const lowered = raw.toLowerCase();
    if (!lowered) return;
    terms.add(lowered);
    for (const part of splitIdentifier(raw)) {
      const value = part.toLowerCase();
      if (value.length >= 2) terms.add(value);
    }
  };
  add(identifier);
  for (const piece of identifier.split(/[-./\\\s]+/)) {
    if (piece && piece !== identifier) add(piece);
  }
  return [...terms];
}

export function tokenizeCode(text: string): TokenizedText {
  const terms: string[] = [];
  const exactIdentifiers: string[] = [];
  if (!text) return { terms, exactIdentifiers };
  IDENTIFIER_SCAN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IDENTIFIER_SCAN.exec(text)) !== null) {
    const raw = match[0];
    if (!raw) continue;
    if (/[A-Za-z]/.test(raw) || /[\p{L}]/u.test(raw)) {
      exactIdentifiers.push(raw);
      terms.push(raw.toLowerCase());
      if (/[A-Z]/.test(raw) || raw.includes('_') || raw.includes('$')) {
        for (const part of splitIdentifier(raw)) {
          const lowered = part.toLowerCase();
          if (lowered.length >= 2) terms.push(lowered);
        }
      }
    } else if (raw.length >= 2 && /^\d+$/.test(raw)) {
      terms.push(raw);
    }
  }
  return { terms, exactIdentifiers };
}

export const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'where', 'which', 'what', 'how',
  'does', 'do', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'a', 'an', 'of', 'to', 'in',
  'on', 'at', 'by', 'or', 'as', 'it', 'its', 'we', 'i', 'you', 'they', 'our', 'their', 'there',
  'here', 'can', 'could', 'should', 'would', 'will', 'not', 'no', 'but', 'if', 'then', 'than',
  'about', 'please', 'find', 'show', 'give', 'tell', 'me', 'my', 'code', 'file', 'files',
]);

export function isIdentifierLike(term: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(term) && (/[A-Z]/.test(term.slice(1)) || term.includes('_') || term.includes('$') || /^[a-z][a-z0-9]*$/.test(term));
}

export function isExactIdentifierShape(term: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(term) && (/[A-Z]/.test(term.slice(1)) || term.includes('_') || /^[A-Z][a-z0-9]+$/.test(term));
}
