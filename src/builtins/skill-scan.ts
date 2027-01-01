/**
 * Pure companion-file helpers shared by the built-in catalog builder and the
 * server skill loader.
 */

import { isAllowedDotfile } from './resources';

export const SKILL_TEXT_FILE_RE =
  /\.(md|mdx|markdown|txt|rst|adoc|json|jsonl|ipynb|ya?ml|toml|ini|cfg|conf|csv|tsv|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|sh|bash|zsh|ps1|rb|pl|r|sql|graphql|gql|html|htm|css|scss|less|xml|svg|tex|bib|env\.(?:example|sample|template))$/i;

export const SKILL_EXECUTABLE_FILE_RE = /\.(py|sh|bash|zsh|m?js|cjs|ts|mts|cts|ps1|rb|pl|r)$/i;

export const BUILTIN_MAX_RESOURCE_BYTES = 256 * 1024;
export const BUILTIN_MAX_TOTAL_RESOURCE_BYTES = 512 * 1024;
export const BUILTIN_MAX_SKILL_DOCUMENT_BYTES = 1024 * 1024;
/** Upper bound on companion text captured for one skill before server startup. */
export const BUILTIN_MAX_RAW_SKILL_BYTES = 2 * 1024 * 1024;

const EXTENSIONLESS_TEXT_NAMES = new Set([
  'license',
  'readme',
  'makefile',
  'dockerfile',
  'notice',
  'changelog',
  'contributing',
]);

export function isSkillTextFile(filePath: string): boolean {
  if (SKILL_TEXT_FILE_RE.test(filePath)) return true;
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  if (isAllowedDotfile(base)) return true;
  return EXTENSIONLESS_TEXT_NAMES.has(base.toLowerCase());
}

export function isSkillExecutableName(filePath: string): boolean {
  return SKILL_EXECUTABLE_FILE_RE.test(filePath);
}

export interface DetailedSkillReference {
  raw: string;
  /** Decoded path with fragment/leading `./` stripped (for `plugin:` keeps prefix). */
  normalized: string;
  /** Path relative to the owning skill root (or plugin root when `isPluginShared`). */
  path: string;
  fragment?: string;
  isImage: boolean;
  isPluginShared: boolean;
  isExternal: boolean;
}

const EXTERNAL_SCHEME_RE = /^(?:https?:|ftp:|mailto:|data:|javascript:|blob:)/i;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseLinkTarget(rawTarget: string, isImage: boolean): DetailedSkillReference | null {
  let target = rawTarget.trim();
  if (!target) return null;
  if (target.startsWith('<') && target.endsWith('>')) {
    target = target.slice(1, -1).trim();
  }
  if (!target || target.startsWith('#') || EXTERNAL_SCHEME_RE.test(target)) {
    return null;
  }

  const titleMatch = target.match(/^(.+?)\s+["'][^"']*["']$/);
  if (titleMatch) target = titleMatch[1].trim();

  const hashIdx = target.indexOf('#');
  const fragment = hashIdx >= 0 ? target.slice(hashIdx + 1) : undefined;
  const withoutHash = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
  const queryIdx = withoutHash.indexOf('?');
  const withoutQuery = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const decoded = safeDecodeURIComponent(withoutQuery).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!decoded) return null;

  const isPluginShared = decoded.toLowerCase().startsWith('plugin:');
  const relPath = isPluginShared ? decoded.slice('plugin:'.length).replace(/^\/+/, '') : decoded;
  const normalized = isPluginShared ? `plugin:${relPath}` : relPath;

  return {
    raw: rawTarget,
    normalized,
    path: relPath,
    ...(fragment ? { fragment } : {}),
    isImage,
    isPluginShared,
    isExternal: false,
  };
}

/**
 * Parse detailed Markdown links, angle-bracket links (spaces), URL-encoded
 * paths, fragments, image references, `plugin:` shared refs, and backtick
 * companion-directory paths from a SKILL.md body. External URLs are ignored.
 */
export function findDetailedSkillReferences(body: string): DetailedSkillReference[] {
  const results: DetailedSkillReference[] = [];
  const seen = new Set<string>();

  const pushRef = (ref: DetailedSkillReference | null): void => {
    if (!ref) return;
    const key = `${ref.isImage ? 'img' : 'lnk'}:${ref.normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(ref);
  };

  const linkRe = /(!)?\[[^\]]*\]\((<[^>]+>|[^)\s]+(?:\s+["'][^"']*["'])?)\)/g;
  for (const match of body.matchAll(linkRe)) {
    const isImage = Boolean(match[1]);
    pushRef(parseLinkTarget(match[2], isImage));
  }

  const codeRe = /`((?:references|scripts|assets|rules|docs|resources|examples|templates|data)\/[^`\s]+)`/g;
  for (const match of body.matchAll(codeRe)) {
    pushRef(parseLinkTarget(match[1], false));
  }

  return results;
}

/** Markdown links and explicitly referenced resource paths in a skill body. */
export function findSkillResourceReferences(body: string): string[] {
  const refs = new Set<string>();
  for (const ref of findDetailedSkillReferences(body)) {
    if (!ref.isExternal && !ref.isPluginShared && ref.path) {
      refs.add(ref.path);
    }
  }
  return [...refs];
}

/** Standard companion directories a skill body may mention without linking files. */
export function findSkillDirectoryReferences(body: string): string[] {
  const dirs: string[] = [];
  for (const dir of ['references', 'scripts', 'assets', 'rules', 'docs', 'resources', 'examples', 'templates', 'data']) {
    if (new RegExp(`\\b${dir}/`).test(body)) dirs.push(dir);
  }
  return dirs;
}

/** JSON-stable hash for cache invalidation without adding a dependency. */
export type SkillResourceKind = 'reference' | 'script' | 'template' | 'image' | 'document' | 'asset' | 'other';

const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|tiff?|avif)$/i;
const DOCUMENT_FILE_RE = /\.(md|mdx|txt|rst|adoc|pdf)$/i;

/** Coarse resource classification from a companion file path. */
export function classifySkillFile(filePath: string): SkillResourceKind {
  const lower = filePath.toLowerCase();
  if (/^(scripts?|tools?)\//.test(lower) || /\.(py|sh|bash|zsh|m?js|cjs|ts|mts|cts)$/i.test(lower)) return 'script';
  if (/^(templates?)\/|(^|\/)(template|templates)\b/.test(lower)) return 'template';
  if (/^(assets?|images?|icons?)\//.test(lower) || IMAGE_FILE_RE.test(lower)) return 'image';
  if (/^(references?|rules|docs?|resources)\//.test(lower)) {
    return IMAGE_FILE_RE.test(lower) ? 'image' : 'reference';
  }
  if (DOCUMENT_FILE_RE.test(lower)) return 'document';
  if (/^(examples?|data|config)/.test(lower)) return 'asset';
  return 'other';
}

export function hashSkillContent(parts: readonly string[]): string {
  let h = 5381;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      h = ((h << 5) + h + part.charCodeAt(i)) | 0;
    }
  }
  return (h >>> 0).toString(16);
}

export function isBuiltinDiagnosticPathSafe(relativePath: string): boolean {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) return false;
  if (relativePath.startsWith('/') || /^[A-Za-z]:\//.test(relativePath)) return false;
  return relativePath.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}
