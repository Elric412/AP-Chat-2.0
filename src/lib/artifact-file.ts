/**
 * Artifact file classification
 *
 * One table decides what a produced path *is* (type, language, MIME, binary or
 * not), and one rule decides whether it is a deliverable the user asked for or
 * an internal by-product. The browser sandbox, the server sandbox and the
 * artifact cards all read these same answers, so a file cannot be an image in
 * one place and unknown in another.
 */

import type { ArtifactType } from '../types/artifacts';

export interface ArtifactFileInfo {
  type: ArtifactType;
  language?: string;
  mimeType: string;
  /** Binary files are stored base64; text files as-is. */
  binary: boolean;
}

type TextSpec = { type: ArtifactType; language?: string; mimeType: string };

const TEXT_TYPES: Record<string, TextSpec> = {
  html: { type: 'html', language: 'html', mimeType: 'text/html' },
  htm: { type: 'html', language: 'html', mimeType: 'text/html' },
  svg: { type: 'svg', mimeType: 'image/svg+xml' },
  md: { type: 'markdown', language: 'markdown', mimeType: 'text/markdown' },
  markdown: { type: 'markdown', language: 'markdown', mimeType: 'text/markdown' },
  js: { type: 'code', language: 'javascript', mimeType: 'text/javascript' },
  mjs: { type: 'code', language: 'javascript', mimeType: 'text/javascript' },
  cjs: { type: 'code', language: 'javascript', mimeType: 'text/javascript' },
  jsx: { type: 'code', language: 'jsx', mimeType: 'text/javascript' },
  ts: { type: 'code', language: 'typescript', mimeType: 'text/typescript' },
  tsx: { type: 'code', language: 'tsx', mimeType: 'text/typescript' },
  py: { type: 'code', language: 'python', mimeType: 'text/x-python' },
  css: { type: 'code', language: 'css', mimeType: 'text/css' },
  scss: { type: 'code', language: 'scss', mimeType: 'text/x-scss' },
  json: { type: 'code', language: 'json', mimeType: 'application/json' },
  yaml: { type: 'code', language: 'yaml', mimeType: 'application/yaml' },
  yml: { type: 'code', language: 'yaml', mimeType: 'application/yaml' },
  toml: { type: 'code', language: 'toml', mimeType: 'application/toml' },
  xml: { type: 'code', language: 'xml', mimeType: 'application/xml' },
  sql: { type: 'code', language: 'sql', mimeType: 'application/sql' },
  sh: { type: 'code', language: 'bash', mimeType: 'text/x-shellscript' },
  go: { type: 'code', language: 'go', mimeType: 'text/x-go' },
  rs: { type: 'code', language: 'rust', mimeType: 'text/x-rust' },
  java: { type: 'code', language: 'java', mimeType: 'text/x-java' },
  rb: { type: 'code', language: 'ruby', mimeType: 'text/x-ruby' },
  php: { type: 'code', language: 'php', mimeType: 'application/x-httpd-php' },
  c: { type: 'code', language: 'c', mimeType: 'text/x-c' },
  h: { type: 'code', language: 'c', mimeType: 'text/x-c' },
  cpp: { type: 'code', language: 'cpp', mimeType: 'text/x-c++' },
  txt: { type: 'code', language: 'text', mimeType: 'text/plain' },
  csv: { type: 'table', language: 'csv', mimeType: 'text/csv' },
  tsv: { type: 'table', language: 'tsv', mimeType: 'text/tab-separated-values' },
  log: { type: 'code', language: 'text', mimeType: 'text/plain' },
};

const BINARY_TYPES: Record<string, ArtifactFileInfo> = {
  png: { type: 'image', mimeType: 'image/png', binary: true },
  jpg: { type: 'image', mimeType: 'image/jpeg', binary: true },
  jpeg: { type: 'image', mimeType: 'image/jpeg', binary: true },
  gif: { type: 'image', mimeType: 'image/gif', binary: true },
  webp: { type: 'image', mimeType: 'image/webp', binary: true },
  avif: { type: 'image', mimeType: 'image/avif', binary: true },
  bmp: { type: 'image', mimeType: 'image/bmp', binary: true },
  ico: { type: 'image', mimeType: 'image/x-icon', binary: true },
  pdf: { type: 'pdf', mimeType: 'application/pdf', binary: true },
  zip: { type: 'archive', mimeType: 'application/zip', binary: true },
  gz: { type: 'archive', mimeType: 'application/gzip', binary: true },
  tar: { type: 'archive', mimeType: 'application/x-tar', binary: true },
};

/** MIME types for downloads, including formats we never surface as artifacts. */
export const MIME_BY_EXT: Record<string, string> = {
  ...Object.fromEntries(Object.entries(TEXT_TYPES).map(([ext, spec]) => [ext, spec.mimeType])),
  ...Object.fromEntries(Object.entries(BINARY_TYPES).map(([ext, spec]) => [ext, spec.mimeType])),
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
};

/** Directories whose contents are tooling by-products, never a deliverable. */
const INTERNAL_SEGMENTS = new Set([
  'node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv', 'env',
  '.next', '.nuxt', '.cache', '.turbo', '.parcel-cache', '.pytest_cache',
  'dist', 'build', 'out', 'target', 'coverage', '.idea', '.vscode', 'tmp', 'temp',
  'logs', '.config', '.local', 'vendor', '.gradle', '.mypy_cache', '.ruff_cache',
]);

const INTERNAL_BASENAMES = new Set([
  '.ds_store', '.gitignore', '.dockerignore', '.npmrc', '.nvmrc', 'thumbs.db',
  'package-lock.json', 'bun.lock', 'bun.lockb', 'yarn.lock', 'pnpm-lock.yaml',
  'pipfile.lock', 'poetry.lock', 'cargo.lock', 'composer.lock', 'go.sum',
]);

const INTERNAL_SUFFIXES = ['.log', '.tmp', '.temp', '.pyc', '.pyo', '.map', '.lock', '.swp', '.bak'];

export function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * A display name is a basename. Absolute host paths must never reach the UI,
 * so `/home/agent/out/index.html` and `out/index.html` both become
 * `index.html`.
 */
export function fileNameOf(path: string): string {
  const cleaned = normalizeArtifactPath(path);
  return cleaned.split('/').pop() || 'artifact';
}

/** Strip absolute prefixes, drive letters, `./` and backslashes from a path. */
export function normalizeArtifactPath(path: string): string {
  if (typeof path !== 'string') return '';
  let value = path.replace(/\\/g, '/').trim();
  value = value.replace(/^[a-zA-Z]:\//, '');
  value = value.replace(/^\/+/, '');
  // Drop a leading sandbox/workspace root, which is an implementation detail.
  // A relative `tmp/` or `home/` directory is NOT a root: stripping it would
  // turn `tmp/scratch.py` into a deliverable.
  value = value.replace(/^(?:sandbox|workspace)\//i, '');
  const segments = value.split('/').filter((segment) => segment && segment !== '.');
  return segments.join('/').slice(0, 512);
}

export function classifyArtifactFile(path: string): ArtifactFileInfo | null {
  const ext = extensionOf(path);
  if (!ext) return null;
  const binary = BINARY_TYPES[ext];
  if (binary) return { ...binary };
  const text = TEXT_TYPES[ext];
  if (!text) return null;
  return { ...text, binary: false };
}

/**
 * Is this path something the user asked for, rather than scaffolding the agent
 * needed to get there? Logs, lockfiles, caches, builds, temporary files,
 * dependencies and editor/host files are excluded — a card for `npm-debug.log`
 * is noise, not delivery.
 */
export function isDeliverableFile(path: string): boolean {
  const cleaned = normalizeArtifactPath(path);
  if (!cleaned) return false;
  const segments = cleaned.split('/');
  const base = segments[segments.length - 1]!.toLowerCase();
  if (segments.slice(0, -1).some((segment) => INTERNAL_SEGMENTS.has(segment.toLowerCase()) || segment.startsWith('.'))) {
    return false;
  }
  if (INTERNAL_SEGMENTS.has(base) || base.startsWith('_run_')) return false;
  if (INTERNAL_BASENAMES.has(base)) return false;
  if (base.startsWith('.') || base.startsWith('~')) return false;
  if (base.startsWith('.env')) return false;
  if (INTERNAL_SUFFIXES.some((suffix) => base.endsWith(suffix))) return false;
  if (/^[0-9a-f]{8,}\./.test(base)) return false;
  return classifyArtifactFile(cleaned) !== null;
}

/** Entry points first: the file a user would open is the file we lead with. */
export function rankDeliverable(path: string): number {
  const cleaned = normalizeArtifactPath(path).toLowerCase();
  const base = cleaned.split('/').pop() ?? cleaned;
  if (base === 'index.html') return 100;
  if (cleaned.endsWith('.html') || cleaned.endsWith('.htm')) return 90;
  if (/\.(png|jpe?g|gif|webp|avif|svg)$/.test(cleaned)) return 80;
  if (cleaned.endsWith('.pdf')) return 70;
  if (cleaned.endsWith('.md') || cleaned.endsWith('.markdown')) return 60;
  if (cleaned.endsWith('.zip')) return 50;
  if (cleaned.endsWith('.csv') || cleaned.endsWith('.tsv')) return 40;
  // Shallow files before deep ones: a root-level entrypoint beats a nested util.
  return 30 - Math.min(9, cleaned.split('/').length - 1);
}

/** Filter to deliverables (path order preserved, first occurrence of each path). */
export function selectDeliverables(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const path = normalizeArtifactPath(raw);
    if (!path || seen.has(path)) continue;
    if (!isDeliverableFile(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out.sort((a, b) => rankDeliverable(b) - rankDeliverable(a));
}

export function artifactByteLength(content: string, encoding: 'utf8' | 'base64' = 'utf8'): number {
  if (encoding === 'base64') {
    const clean = content.replace(/\s+/g, '');
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  }
  return new TextEncoder().encode(content).length;
}

export function base64ToBytes(content: string): Uint8Array {
  const clean = content.replace(/^data:[^,]+,/, '').replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return new TextEncoder().encode(clean);
}

/** `data:` URL for an artifact whose bytes are stored as base64. */
export function artifactDataUrl(content: string, mimeType: string): string {
  if (content.startsWith('data:')) return content;
  return `data:${mimeType};base64,${content.replace(/\s+/g, '')}`;
}

/** Human size for a card meta line. Unknown sizes stay unstated, not "0 B". */
export function formatFileSize(bytes: number | undefined | null): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}
