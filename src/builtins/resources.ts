/**
 * Core Agent Skills resource descriptor model, MIME/signature detection,
 * policy classification, and bounded preview helpers.
 *
 * Pure, browser-safe module shared identically by build-time snapshots,
 * server-side discovery, API routes, tool executors, and tests.
 */

import type { SkillFileKind } from '../types/skills';

export type SkillResourceKind =
  | 'reference'
  | 'rule'
  | 'script'
  | 'asset'
  | 'template'
  | 'data'
  | 'configuration'
  | 'documentation'
  | 'example'
  | 'other';

export type SkillResourceAvailability =
  | 'inline'
  | 'readable'
  | 'executable'
  | 'metadata-only'
  | 'unsupported'
  | 'missing'
  | 'blocked';

export type SkillResourceSource =
  | 'builtin-plugin'
  | 'builtin-standalone'
  | 'plugin-shared'
  | 'imported-archive'
  | 'repo-skill'
  | 'custom';

export type SkillScriptRuntime =
  | 'python'
  | 'javascript'
  | 'typescript'
  | 'shell'
  | 'r'
  | 'ruby'
  | 'perl'
  | 'powershell'
  | 'unknown';

export type SkillScriptSupportStatus =
  | 'supported'
  | 'unsupported-policy'
  | 'unsupported-runtime';

export interface SkillResourceDescriptor {
  /** Stable deterministic id scoped to the owning skill and relative path. */
  id: string;
  skillId: string;
  /** Owning built-in plugin id when the skill or resource belongs to a plugin. */
  ownerPluginId?: string;
  /** POSIX path relative to the skill directory (or plugin root for `plugin-shared`). */
  relativePath: string;
  /** Logical repo-relative source path when known. Never an absolute host path. */
  sourcePath?: string;
  name: string;
  extension: string;
  kind: SkillResourceKind;
  mimeType: string;
  size: number;
  isText: boolean;
  isExecutable: boolean;
  runtime?: SkillScriptRuntime;
  hash?: string;
  source: SkillResourceSource;
  availability: SkillResourceAvailability;
  warnings?: string[];
  /** Optional safe structural metadata (e.g. signature label, image dims, row counts). */
  metadata?: Record<string, unknown>;
  /** True when explicitly linked from SKILL.md. */
  referencedBySkill?: boolean;
}

export interface SkillResourceSummary {
  totalFiles: number;
  totalBytes: number;
  countsByKind: Partial<Record<SkillResourceKind, number>>;
  executableCount: number;
  binaryCount: number;
  missingCount: number;
  blockedCount: number;
  manifestFiles: string[];
  runtimes: SkillScriptRuntime[];
}

export const EXCLUDED_DIR_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  '__macosx',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.cache',
  '.venv',
  'venv',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'target',
  'tmp',
  'temp',
  '.next',
  '.turbo',
]);

export const EXCLUDED_FILE_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
]);

export function isExcludedDirectoryName(name: string): boolean {
  if (!name) return true;
  if (name === '_template') return true;
  return EXCLUDED_DIR_NAMES.has(name.toLowerCase());
}

export function isExcludedFileName(name: string): boolean {
  if (!name) return true;
  return EXCLUDED_FILE_NAMES.has(name.toLowerCase());
}

const SAFE_DOTFILE_RE =
  /^\.(?:editorconfig|prettierrc(?:\.[a-z0-9]+)?|prettierignore|eslintrc(?:\.[a-z0-9]+)?|eslintignore|gitignore|gitattributes|stylelintrc(?:\.[a-z0-9]+)?|flake8|python-version|nvmrc|node-version|tool-versions|browserslistrc|dockerignore|env\.(?:example|sample|template))$/i;

const SENSITIVE_NAME_RE =
  /^(?:\.env(?:\.(?!example$|sample$|template$).+)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|id_ecdsa(?:\..*)?|credentials\.json|service-account.*\.json|secrets?\.(?:json|ya?ml|toml|env|txt|ini))$/i;

const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i;

/**
 * Protect obvious credential/secret files without blindly hiding legitimate
 * configuration dotfiles such as `.editorconfig` or `.prettierrc`.
 */
export function isSensitiveResourcePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  const base = segments[segments.length - 1] ?? '';
  if (!base) return false;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if (SENSITIVE_NAME_RE.test(base)) return true;
  if (segments.some((seg) => seg === '.ssh' || seg === '.aws' || seg === '.gnupg')) return true;
  return false;
}

export function isAllowedDotfile(name: string): boolean {
  return SAFE_DOTFILE_RE.test(name);
}

export const DEPENDENCY_MANIFEST_RE =
  /^(?:requirements(?:-[a-z0-9._-]+)?\.txt|pyproject\.toml|uv\.lock|pipfile(?:\.lock)?|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|environment\.ya?ml|conda\.ya?ml|cargo\.toml|go\.mod)$/i;

export function isDependencyManifestFile(relativePath: string): boolean {
  const base = relativePath.replace(/\\/g, '/').split('/').pop() ?? '';
  return DEPENDENCY_MANIFEST_RE.test(base);
}

export function getExtension(filename: string): string {
  const base = filename.replace(/\\/g, '/').split('/').pop() ?? '';
  const lower = base.toLowerCase();
  if (lower.endsWith('.env.example') || lower.endsWith('.env.sample') || lower.endsWith('.env.template')) {
    return '.env.example';
  }
  const idx = lower.lastIndexOf('.');
  if (idx <= 0 || idx === lower.length - 1) return '';
  return lower.slice(idx);
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.md': 'text/markdown',
  '.mdx': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.rst': 'text/x-rst',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.ipynb': 'application/x-ipynb+json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.less': 'text/x-less',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/jsx',
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.mts': 'text/typescript',
  '.cts': 'text/typescript',
  '.py': 'text/x-python',
  '.pyi': 'text/x-python',
  '.sh': 'application/x-sh',
  '.bash': 'application/x-sh',
  '.zsh': 'application/x-sh',
  '.ps1': 'application/x-powershell',
  '.rb': 'text/x-ruby',
  '.pl': 'text/x-perl',
  '.r': 'text/x-r',
  '.sql': 'application/sql',
  '.graphql': 'application/graphql',
  '.gql': 'application/graphql',
  '.ini': 'text/plain',
  '.cfg': 'text/plain',
  '.conf': 'text/plain',
  '.env.example': 'text/plain',
  '.tex': 'application/x-tex',
  '.bib': 'application/x-bibtex',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.sqlite': 'application/x-sqlite3',
  '.db': 'application/x-sqlite3',
  '.parquet': 'application/vnd.apache.parquet',
  '.feather': 'application/octet-stream',
  '.npy': 'application/octet-stream',
  '.npz': 'application/zip',
  '.wasm': 'application/wasm',
};

const TEXT_MIME_PREFIXES = ['text/'];
const TEXT_MIME_EXACT = new Set([
  'application/json',
  'application/x-ndjson',
  'application/x-ipynb+json',
  'application/yaml',
  'application/toml',
  'application/xml',
  'application/sql',
  'application/graphql',
  'application/x-sh',
  'application/x-powershell',
  'application/x-tex',
  'application/x-bibtex',
  'image/svg+xml',
]);

export function isTextMimeType(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  if (TEXT_MIME_EXACT.has(lower)) return true;
  return TEXT_MIME_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export interface DetectedMimeInfo {
  mimeType: string;
  isBinarySignature: boolean;
  signatureLabel?: string;
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, start: number, len: number): string {
  if (bytes.length < start + len) return '';
  let out = '';
  for (let i = start; i < start + len; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/**
 * Detect MIME type using file signature (magic bytes) first, falling back to
 * filename extension. Never trusts an extension alone when magic bytes show
 * binary or a different format.
 */
export function detectMimeType(filename: string, headerBytes?: Uint8Array): DetectedMimeInfo {
  const ext = getExtension(filename);
  const extMime = MIME_BY_EXTENSION[ext];

  if (headerBytes && headerBytes.length > 0) {
    if (startsWithBytes(headerBytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
      return { mimeType: 'image/png', isBinarySignature: true, signatureLabel: 'PNG image' };
    }
    if (startsWithBytes(headerBytes, [0xff, 0xd8, 0xff])) {
      return { mimeType: 'image/jpeg', isBinarySignature: true, signatureLabel: 'JPEG image' };
    }
    if (asciiAt(headerBytes, 0, 6) === 'GIF87a' || asciiAt(headerBytes, 0, 6) === 'GIF89a') {
      return { mimeType: 'image/gif', isBinarySignature: true, signatureLabel: 'GIF image' };
    }
    if (asciiAt(headerBytes, 0, 4) === 'RIFF' && asciiAt(headerBytes, 8, 4) === 'WEBP') {
      return { mimeType: 'image/webp', isBinarySignature: true, signatureLabel: 'WebP image' };
    }
    if (asciiAt(headerBytes, 0, 4) === 'RIFF' && asciiAt(headerBytes, 8, 4) === 'WAVE') {
      return { mimeType: 'audio/wav', isBinarySignature: true, signatureLabel: 'WAV audio' };
    }
    if (asciiAt(headerBytes, 0, 5) === '%PDF-') {
      return { mimeType: 'application/pdf', isBinarySignature: true, signatureLabel: 'PDF document' };
    }
    if (startsWithBytes(headerBytes, [0x50, 0x4b, 0x03, 0x04])) {
      if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx' || ext === '.odt' || ext === '.ods' || ext === '.npz') {
        return {
          mimeType: extMime ?? 'application/zip',
          isBinarySignature: true,
          signatureLabel: `ZIP-based ${ext.slice(1).toUpperCase()} package`,
        };
      }
      return { mimeType: 'application/zip', isBinarySignature: true, signatureLabel: 'ZIP archive' };
    }
    if (startsWithBytes(headerBytes, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
      return { mimeType: 'application/vnd.rar', isBinarySignature: true, signatureLabel: 'RAR archive' };
    }
    if (startsWithBytes(headerBytes, [0x1f, 0x8b])) {
      return { mimeType: 'application/gzip', isBinarySignature: true, signatureLabel: 'GZIP archive' };
    }
    if (startsWithBytes(headerBytes, [0x00, 0x61, 0x73, 0x6d])) {
      return { mimeType: 'application/wasm', isBinarySignature: true, signatureLabel: 'WebAssembly binary' };
    }
    if (asciiAt(headerBytes, 0, 15) === 'SQLite format 3') {
      return { mimeType: 'application/x-sqlite3', isBinarySignature: true, signatureLabel: 'SQLite database' };
    }
    if (asciiAt(headerBytes, 0, 4) === 'PAR1') {
      return { mimeType: 'application/vnd.apache.parquet', isBinarySignature: true, signatureLabel: 'Apache Parquet' };
    }
    if (startsWithBytes(headerBytes, [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59])) {
      return { mimeType: 'application/octet-stream', isBinarySignature: true, signatureLabel: 'NumPy array' };
    }
    if (startsWithBytes(headerBytes, [0x77, 0x4f, 0x46, 0x32])) {
      return { mimeType: 'font/woff2', isBinarySignature: true, signatureLabel: 'WOFF2 font' };
    }
    if (startsWithBytes(headerBytes, [0x77, 0x4f, 0x46, 0x46])) {
      return { mimeType: 'font/woff', isBinarySignature: true, signatureLabel: 'WOFF font' };
    }
    if (startsWithBytes(headerBytes, [0x7f, 0x45, 0x4c, 0x46])) {
      return { mimeType: 'application/x-elf', isBinarySignature: true, signatureLabel: 'ELF executable' };
    }
    if (startsWithBytes(headerBytes, [0x4d, 0x5a])) {
      return { mimeType: 'application/x-dosexec', isBinarySignature: true, signatureLabel: 'PE executable' };
    }
    if (startsWithBytes(headerBytes, [0x49, 0x44, 0x33]) || startsWithBytes(headerBytes, [0xff, 0xfb])) {
      return { mimeType: 'audio/mpeg', isBinarySignature: true, signatureLabel: 'MP3 audio' };
    }
    if (asciiAt(headerBytes, 4, 4) === 'ftyp') {
      return { mimeType: extMime ?? 'video/mp4', isBinarySignature: true, signatureLabel: 'ISO BMFF media' };
    }
    if (startsWithBytes(headerBytes, [0xd0, 0xcf, 0x11, 0xe0])) {
      return { mimeType: extMime ?? 'application/octet-stream', isBinarySignature: true, signatureLabel: 'OLE2 Office document' };
    }
    // Check for null byte in non-UTF16 sample -> binary content regardless of extension.
    const isUtf16Bom =
      startsWithBytes(headerBytes, [0xff, 0xfe]) || startsWithBytes(headerBytes, [0xfe, 0xff]);
    if (!isUtf16Bom && headerBytes.includes(0x00)) {
      return {
        mimeType: extMime && !isTextMimeType(extMime) ? extMime : 'application/octet-stream',
        isBinarySignature: true,
        signatureLabel: 'Binary data',
      };
    }
  }

  if (extMime) {
    return {
      mimeType: extMime,
      isBinarySignature: !isTextMimeType(extMime),
    };
  }

  const base = (filename.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase();
  if (
    base === 'license' ||
    base === 'readme' ||
    base === 'makefile' ||
    base === 'dockerfile' ||
    base === 'notice' ||
    isAllowedDotfile(base)
  ) {
    return { mimeType: 'text/plain', isBinarySignature: false };
  }

  return { mimeType: 'application/octet-stream', isBinarySignature: headerBytes ? headerBytes.includes(0x00) : false };
}

export function detectScriptRuntime(relativePath: string): SkillScriptRuntime | undefined {
  const ext = getExtension(relativePath);
  switch (ext) {
    case '.py':
      return 'python';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.ts':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'shell';
    case '.r':
      return 'r';
    case '.rb':
      return 'ruby';
    case '.pl':
      return 'perl';
    case '.ps1':
      return 'powershell';
    default:
      return undefined;
  }
}

export interface ScriptRuntimePolicyInfo {
  runtime: SkillScriptRuntime;
  status: SkillScriptSupportStatus;
  reason: string;
}

export function getScriptRuntimePolicy(runtime: SkillScriptRuntime): ScriptRuntimePolicyInfo {
  switch (runtime) {
    case 'python':
      return { runtime, status: 'supported', reason: 'Runs via sandboxed Python runtime with audit guard.' };
    case 'javascript':
      return { runtime, status: 'supported', reason: 'Runs via isolated JavaScript execution runtime.' };
    case 'typescript':
      return { runtime, status: 'supported', reason: 'Runs after type-stripping via Node stripTypeScriptTypes.' };
    case 'shell':
      return {
        runtime,
        status: 'unsupported-policy',
        reason: 'Shell scripts (.sh/.bash/.zsh) are blocked by AP-Chat execution policy because arbitrary shells are disallowed.',
      };
    case 'r':
    case 'ruby':
    case 'perl':
    case 'powershell':
      return {
        runtime,
        status: 'unsupported-runtime',
        reason: `${runtime} script runtime is not integrated in the AP-Chat sandbox.`,
      };
    default:
      return {
        runtime: 'unknown',
        status: 'unsupported-runtime',
        reason: 'Unrecognized script runtime.',
      };
  }
}

export function classifyResourceKind(relativePath: string, mimeType?: string): SkillResourceKind {
  const lower = relativePath.replace(/\\/g, '/').toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  const segments = lower.split('/');
  const top = segments[0] ?? '';

  if (top === 'rules' || /(?:^|[-_/])rules?\.(?:md|mdx|txt|ya?ml|json)$/.test(lower)) {
    return 'rule';
  }
  if (top === 'scripts' || top === 'bin' || detectScriptRuntime(relativePath) !== undefined) {
    return 'script';
  }
  if (top === 'references' || top === 'ref' || top === 'refs') {
    return 'reference';
  }
  if (top === 'templates' || top === 'template') {
    return 'template';
  }
  if (top === 'examples' || top === 'example' || top === 'samples') {
    return 'example';
  }
  if (top === 'data' || top === 'datasets' || /\.(?:csv|tsv|jsonl|parquet|sqlite|db|npy|npz|hdf5|h5)$/.test(lower)) {
    return 'data';
  }
  if (
    isDependencyManifestFile(base) ||
    isAllowedDotfile(base) ||
    /(?:^|\/)(?:config|configuration|settings|schema)\.(?:json|ya?ml|toml|ini|cfg|conf)$/.test(lower) ||
    /\.(?:toml|ini|cfg|conf|env\.example)$/.test(lower)
  ) {
    return 'configuration';
  }
  if (
    top === 'assets' ||
    top === 'media' ||
    top === 'images' ||
    top === 'img' ||
    (mimeType && (mimeType.startsWith('image/') || mimeType.startsWith('audio/') || mimeType.startsWith('video/') || mimeType.startsWith('font/')))
  ) {
    return 'asset';
  }
  if (
    top === 'docs' ||
    top === 'documentation' ||
    /^(?:readme|changelog|contributing|license|notice|cheatsheet|guide)/.test(base) ||
    /\.(?:md|mdx|markdown|rst|txt|pdf|docx?|odt)$/.test(lower)
  ) {
    return 'documentation';
  }
  if (/\.(?:json|ya?ml)$/.test(lower)) {
    return 'configuration';
  }
  return 'other';
}

export function toLegacySkillFileKind(kind: SkillResourceKind, mimeType?: string): SkillFileKind {
  if (mimeType?.startsWith('image/')) return 'image';
  switch (kind) {
    case 'rule':
    case 'reference':
      return 'reference';
    case 'script':
      return 'script';
    case 'template':
    case 'example':
      return 'template';
    case 'documentation':
      return 'document';
    case 'asset':
    case 'data':
    case 'configuration':
      return 'asset';
    default:
      return 'other';
  }
}

export function makeResourceId(skillId: string, relativePath: string, source: SkillResourceSource): string {
  const prefix = source === 'plugin-shared' ? 'shared' : 'res';
  return `${skillId}::${prefix}:${relativePath.replace(/\\/g, '/')}`;
}

export function resolveResourceAvailability(params: {
  relativePath: string;
  mimeType: string;
  isText: boolean;
  runtime?: SkillScriptRuntime;
  blocked?: boolean;
  missing?: boolean;
}): { availability: SkillResourceAvailability; warnings: string[] } {
  const warnings: string[] = [];
  if (params.missing) {
    warnings.push('Referenced resource file is missing from the skill directory.');
    return { availability: 'missing', warnings };
  }
  if (params.blocked || isSensitiveResourcePath(params.relativePath)) {
    warnings.push('Blocked by secret/credential protection policy.');
    return { availability: 'blocked', warnings };
  }
  if (params.runtime) {
    const policy = getScriptRuntimePolicy(params.runtime);
    if (policy.status === 'supported') {
      return { availability: 'executable', warnings };
    }
    warnings.push(policy.reason);
    return { availability: params.isText ? 'readable' : 'unsupported', warnings };
  }
  if (params.isText) {
    return { availability: 'readable', warnings };
  }
  const mime = params.mimeType.toLowerCase();
  if (mime === 'application/pdf') {
    return { availability: 'readable', warnings };
  }
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ) {
    warnings.push('Office binary format: structural text inspection is limited; use a sandboxed script for full parsing.');
    return { availability: 'metadata-only', warnings };
  }
  if (mime.startsWith('image/')) {
    warnings.push('Binary image asset: inspect metadata or pass to a multimodal-capable model.');
    return { availability: 'metadata-only', warnings };
  }
  return { availability: 'metadata-only', warnings };
}

export function summarizeSkillResources(descriptors: readonly SkillResourceDescriptor[]): SkillResourceSummary {
  const countsByKind: Partial<Record<SkillResourceKind, number>> = {};
  let totalBytes = 0;
  let executableCount = 0;
  let binaryCount = 0;
  let missingCount = 0;
  let blockedCount = 0;
  const manifestFiles: string[] = [];
  const runtimeSet = new Set<SkillScriptRuntime>();

  for (const res of descriptors) {
    countsByKind[res.kind] = (countsByKind[res.kind] ?? 0) + 1;
    totalBytes += res.size;
    if (res.availability === 'executable') executableCount += 1;
    if (!res.isText) binaryCount += 1;
    if (res.availability === 'missing') missingCount += 1;
    if (res.availability === 'blocked') blockedCount += 1;
    if (isDependencyManifestFile(res.relativePath)) manifestFiles.push(res.relativePath);
    if (res.runtime && res.runtime !== 'unknown') runtimeSet.add(res.runtime);
  }

  return {
    totalFiles: descriptors.length,
    totalBytes,
    countsByKind,
    executableCount,
    binaryCount,
    missingCount,
    blockedCount,
    manifestFiles: manifestFiles.sort(),
    runtimes: [...runtimeSet].sort(),
  };
}

// ─── Bounded structured & paginated inspection helpers ──────────────────────

export interface SlicedTextResult {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  bytesReturned: number;
}

export function sliceTextByLines(
  text: string,
  options: { startLine?: number; endLine?: number; maxBytes?: number } = {},
): SlicedTextResult {
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Math.max(1, Math.min(totalLines || 1, Math.floor(options.startLine ?? 1)));
  const requestedEnd = options.endLine !== undefined ? Math.floor(options.endLine) : totalLines;
  const endLimit = Math.max(startLine, Math.min(totalLines || 1, requestedEnd));
  const maxBytes = options.maxBytes ?? 64 * 1024;

  const slice = lines.slice(startLine - 1, endLimit);
  let output = '';
  let lastLine = startLine - 1;
  let byteCount = 0;
  let truncated = false;

  for (let i = 0; i < slice.length; i += 1) {
    const line = i === 0 ? slice[i] : `\n${slice[i]}`;
    const lineBytes = new TextEncoder().encode(line).length;
    if (byteCount + lineBytes > maxBytes && i > 0) {
      truncated = true;
      break;
    }
    output += line;
    byteCount += lineBytes;
    lastLine = startLine + i;
  }

  if (lastLine < totalLines) truncated = true;

  return {
    content: output,
    startLine,
    endLine: Math.max(startLine, lastLine),
    totalLines,
    truncated,
    bytesReturned: byteCount,
  };
}

export interface CsvPreviewResult {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

function parseDelimitedLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

export function inspectCsvPreview(
  content: string,
  options: { delimiter?: ',' | '\t'; maxRows?: number } = {},
): CsvPreviewResult {
  const delimiter = options.delimiter ?? ',';
  const maxRows = options.maxRows ?? 20;
  const nonEmptyLines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length === 0) {
    return { headers: [], rows: [], totalRows: 0, truncated: false };
  }
  const headers = parseDelimitedLine(nonEmptyLines[0], delimiter);
  const dataLines = nonEmptyLines.slice(1);
  const rows = dataLines.slice(0, maxRows).map((line) => parseDelimitedLine(line, delimiter));
  return {
    headers,
    rows,
    totalRows: dataLines.length,
    truncated: dataLines.length > maxRows,
  };
}

export interface JsonPreviewResult {
  valid: boolean;
  rootType: string;
  topLevelKeys?: string[];
  arrayLength?: number;
  preview: string;
  truncated: boolean;
  error?: string;
}

export function inspectJsonPreview(content: string, maxChars = 4_000): JsonPreviewResult {
  try {
    const parsed: unknown = JSON.parse(content);
    const rootType = Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed;
    const pretty = JSON.stringify(parsed, null, 2);
    const truncated = pretty.length > maxChars;
    return {
      valid: true,
      rootType,
      ...(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? { topLevelKeys: Object.keys(parsed as Record<string, unknown>).slice(0, 50) }
        : {}),
      ...(Array.isArray(parsed) ? { arrayLength: parsed.length } : {}),
      preview: truncated ? `${pretty.slice(0, maxChars)}\n... (truncated)` : pretty,
      truncated,
    };
  } catch (err) {
    return {
      valid: false,
      rootType: 'invalid',
      preview: content.slice(0, maxChars),
      truncated: content.length > maxChars,
      error: err instanceof Error ? err.message : 'Invalid JSON',
    };
  }
}

/**
 * Format PNG/JPEG/GIF/WebP dimensions from header bytes when present.
 * Pure byte inspection — zero native dependencies.
 */
export function extractImageMetadataFromBytes(
  bytes: Uint8Array,
  mimeType: string,
): { width?: number; height?: number; format: string } | undefined {
  if (mimeType === 'image/png' && bytes.length >= 24) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false), format: 'png' };
  }
  if (mimeType === 'image/gif' && bytes.length >= 10) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint16(6, true), height: view.getUint16(8, true), format: 'gif' };
  }
  if (mimeType === 'image/jpeg' && bytes.length >= 4) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return {
          height: view.getUint16(offset + 5, false),
          width: view.getUint16(offset + 7, false),
          format: 'jpeg',
        };
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const length = view.getUint16(offset + 2, false);
      if (length < 2) break;
      offset += 2 + length;
    }
    return { format: 'jpeg' };
  }
  if (mimeType === 'image/webp' && bytes.length >= 30) {
    return { format: 'webp' };
  }
  return undefined;
}
