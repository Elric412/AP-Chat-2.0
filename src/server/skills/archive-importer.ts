import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import { createExtractorFromData } from 'node-unrar-js';
import {
  parseFrontmatter,
  slugify,
  clearSkillCache,
  loadSkillLibrary,
  loadSkillDirectory,
  scanAllSkillFiles,
} from './loader';
import { durableStore } from '../storage/durable-store';
import { resolveWritableSkillsDir } from '../storage/paths';
import type { CustomSkill, SkillFileEntry, SkillResourceEntry } from '../../types/skills';

export interface ExtractedArchiveFile {
  path: string;
  isDirectory: boolean;
  getData: () => Promise<Buffer>;
}

export interface ImportSkillOptions {
  filename: string;
  buffer: Buffer;
  userId?: string;
  targetDirRoot?: string;
}

export interface ImportSkillResult {
  ok: true;
  skill: CustomSkill;
  slug: string;
  dir: string;
  fileCount: number;
  files: string[];
}

export class ArchiveImportError extends Error {
  public readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveImportError';
  }
}

const ALLOWED_EXTENSIONS = new Set(['.zip', '.skill', '.rar']);
const MAX_ARCHIVE_ENTRIES = 500;
const MAX_EXTRACTED_BYTES = 100 * 1024 * 1024;
const MAX_INLINE_RESOURCE_BYTES = 256 * 1024;
const MAX_INLINE_TOTAL_BYTES = 512 * 1024;

let cachedUnrarWasm: ArrayBuffer | undefined;
function getUnrarWasmBinary(): ArrayBuffer | undefined {
  if (cachedUnrarWasm) return cachedUnrarWasm;
  try {
    const req = createRequire(import.meta.url);
    const pkgEntry = req.resolve('node-unrar-js');
    const wasmPath = path.join(path.dirname(pkgEntry), 'js', 'unrar.wasm');
    if (fs.existsSync(wasmPath)) {
      const buf = fs.readFileSync(wasmPath);
      cachedUnrarWasm = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      return cachedUnrarWasm;
    }
  } catch {
    // Let node-unrar-js resolve its default WASM location
  }
  return undefined;
}

// node-unrar-js attaches the active extractor to a module-level singleton (`unrar.extractor`),
// so concurrent RAR extractions must run serially to avoid clobbering each other.
let rarQueue: Promise<void> = Promise.resolve();
function withRarLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = rarQueue.then(fn, fn);
  rarQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function detectContainerKind(buffer: Buffer, ext: string): 'zip' | 'rar' {
  if (buffer.length >= 4) {
    // ZIP signatures: PK\x03\x04 (local), PK\x05\x06 (empty), PK\x07\x08 (spanned)
    if (
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      ((buffer[2] === 0x03 && buffer[3] === 0x04) ||
        (buffer[2] === 0x05 && buffer[3] === 0x06) ||
        (buffer[2] === 0x07 && buffer[3] === 0x08))
    ) {
      return 'zip';
    }
    // RAR4 (Rar!\x1a\x07\x00) and RAR5 (Rar!\x1a\x07\x01\x00)
    if (
      buffer.length >= 6 &&
      buffer[0] === 0x52 &&
      buffer[1] === 0x61 &&
      buffer[2] === 0x72 &&
      buffer[3] === 0x21 &&
      buffer[4] === 0x1a &&
      buffer[5] === 0x07
    ) {
      return 'rar';
    }
    // GZIP (\x1f\x8b)
    if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
      throw new ArchiveImportError(
        'This file is gzip/tar.gz compressed, not a .zip or .rar archive. Please re-pack it as .zip, .skill, or .rar.'
      );
    }
    // 7z (7z\xbc\xaf\x27\x1c)
    if (
      buffer.length >= 6 &&
      buffer[0] === 0x37 &&
      buffer[1] === 0x7a &&
      buffer[2] === 0xbc &&
      buffer[3] === 0xaf &&
      buffer[4] === 0x27 &&
      buffer[5] === 0x1c
    ) {
      throw new ArchiveImportError(
        '7-Zip (.7z) archives are not supported even if renamed. Please re-pack as .zip, .skill, or .rar.'
      );
    }
  }

  return ext === '.rar' ? 'rar' : 'zip';
}

function validateAndNormalizeEntryPath(rawName: string): { normalized: string; isExplicitDir: boolean } {
  if (!rawName || rawName.includes('\0')) {
    throw new ArchiveImportError(`Security error: Archive entry "${rawName}" contains invalid characters.`);
  }
  const slashed = rawName.replace(/\\/g, '/');
  if (slashed === '/' || slashed === '.' || slashed === './') {
    return { normalized: '', isExplicitDir: true };
  }
  if (slashed.startsWith('/') || /^[A-Za-z]:\//.test(slashed)) {
    throw new ArchiveImportError(`Security error: Archive entry "${rawName}" attempts directory traversal.`);
  }
  const rawSegments = slashed.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    throw new ArchiveImportError(`Security error: Archive entry "${rawName}" attempts directory traversal.`);
  }

  const isExplicitDir = slashed.endsWith('/');
  const cleaned = slashed
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '');

  return { normalized: cleaned, isExplicitDir };
}

function formatUnrarError(err: unknown): ArchiveImportError {
  const reason = (err as { reason?: string })?.reason;
  const msg = err instanceof Error ? err.message : String(err);

  if (reason === 'ERAR_MISSING_PASSWORD' || reason === 'ERAR_BAD_PASSWORD' || /password/i.test(msg)) {
    return new ArchiveImportError(
      'This RAR archive is password-protected or encrypted. Please upload an unencrypted archive.'
    );
  }
  if (reason === 'ERAR_BAD_ARCHIVE' || reason === 'ERAR_UNKNOWN_FORMAT') {
    return new ArchiveImportError(
      'This file is not a valid RAR archive (it may be corrupted or in another format).'
    );
  }
  if (reason === 'ERAR_BAD_DATA' || reason === 'ERAR_EREAD') {
    return new ArchiveImportError(
      'The RAR archive appears damaged or truncated. Please re-create the archive and try again.'
    );
  }
  return new ArchiveImportError(`Failed to read RAR archive: ${msg}`);
}

async function extractRarEntries(buffer: Buffer): Promise<ExtractedArchiveFile[]> {
  return withRarLock(async () => {
    const arrayBuffer = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength,
    ) as ArrayBuffer;

    let extractor;
    try {
      const wasmBinary = getUnrarWasmBinary();
      extractor = await createExtractorFromData({
        ...(wasmBinary ? { wasmBinary } : {}),
        data: arrayBuffer,
      });
    } catch (err) {
      throw formatUnrarError(err);
    }

    const rawEntries: ExtractedArchiveFile[] = [];
    let iterator: Iterator<{
      fileHeader: {
        name: string;
        unpSize: number;
        flags: { directory: boolean; encrypted: boolean };
      };
      extraction?: Uint8Array;
    }> | null = null;

    let totalUnpacked = 0;

    try {
      const extracted = extractor.extract();
      iterator = extracted.files[Symbol.iterator]();

      while (true) {
        const step = iterator.next();
        if (step.done) break;
        const item = step.value;

        if (item.fileHeader.flags?.encrypted) {
          throw new ArchiveImportError(
            `Archive entry "${item.fileHeader.name}" is encrypted. Please upload an unencrypted archive.`
          );
        }

        const { normalized, isExplicitDir } = validateAndNormalizeEntryPath(item.fileHeader.name);
        if (!normalized) continue;

        const isDir = Boolean(item.fileHeader.flags?.directory) || isExplicitDir;
        const dataBytes = item.extraction ? Buffer.from(item.extraction) : Buffer.alloc(0);

        if (!isDir) {
          totalUnpacked += dataBytes.length;
          if (totalUnpacked > MAX_EXTRACTED_BYTES) {
            throw new ArchiveImportError('Archive extracted size exceeds the 100 MB safety limit.');
          }
        }

        rawEntries.push({
          path: normalized,
          isDirectory: isDir,
          getData: async () => dataBytes,
        });

        if (rawEntries.length > MAX_ARCHIVE_ENTRIES) {
          throw new ArchiveImportError(`Archive contains too many entries (limit ${MAX_ARCHIVE_ENTRIES}).`);
        }
      }
    } catch (err) {
      if (err instanceof ArchiveImportError) throw err;
      throw formatUnrarError(err);
    } finally {
      try {
        iterator?.return?.();
      } catch {
        // ignore generator cleanup errors
      }
    }

    return rawEntries;
  });
}

async function extractZipEntries(buffer: Buffer): Promise<ExtractedArchiveFile[]> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/encrypted/i.test(msg)) {
      throw new ArchiveImportError(
        'This ZIP archive is password-protected or encrypted. Please upload an unencrypted archive.'
      );
    }
    throw new ArchiveImportError(
      `Invalid or corrupted ZIP archive: ${msg}. Please verify the file is a valid .zip or .skill package.`
    );
  }

  const rawEntries: ExtractedArchiveFile[] = [];
  let totalUnpacked = 0;

  for (const [rawPath, zipEntry] of Object.entries(zip.files)) {
    const unsafeName =
      (zipEntry as unknown as { unsafeOriginalName?: string }).unsafeOriginalName || rawPath;

    const { normalized, isExplicitDir } = validateAndNormalizeEntryPath(unsafeName);
    if (!normalized) continue;

    const isDir = Boolean(zipEntry.dir) || isExplicitDir;

    if (!isDir) {
      let dataBuf: Buffer;
      try {
        const u8 = await zipEntry.async('uint8array');
        dataBuf = Buffer.from(u8);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/encrypted|password/i.test(msg)) {
          throw new ArchiveImportError(
            `Archive entry "${normalized}" is password-protected. Please upload an unencrypted archive.`
          );
        }
        throw new ArchiveImportError(`Failed to extract "${normalized}" from ZIP archive: ${msg}`);
      }

      totalUnpacked += dataBuf.length;
      if (totalUnpacked > MAX_EXTRACTED_BYTES) {
        throw new ArchiveImportError('Archive extracted size exceeds the 100 MB safety limit.');
      }

      rawEntries.push({
        path: normalized,
        isDirectory: false,
        getData: async () => dataBuf,
      });
    } else {
      rawEntries.push({
        path: normalized,
        isDirectory: true,
        getData: async () => Buffer.alloc(0),
      });
    }

    if (rawEntries.length > MAX_ARCHIVE_ENTRIES) {
      throw new ArchiveImportError(`Archive contains too many entries (limit ${MAX_ARCHIVE_ENTRIES}).`);
    }
  }

  return rawEntries;
}

function deriveDescriptionFromBody(body: string): string | undefined {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('```') || line === '---') {
      continue;
    }
    const clean = line.replace(/[*_`>#-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (clean.length >= 4) {
      return clean.slice(0, 240);
    }
  }
  return undefined;
}

function makeSafeSlug(name: string): string {
  const base = slugify(name);
  if (base !== 'skill' || /^skill$/i.test(name.trim())) {
    return base;
  }
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `skill-${(h >>> 0).toString(36)}`;
}

function loadFallbackResources(dir: string, files: SkillFileEntry[]): SkillResourceEntry[] {
  const resources: SkillResourceEntry[] = [];
  let totalBytes = 0;

  const sorted = [...files].sort((a, b) => {
    const aStd = /^(references|rules|scripts|docs|resources|examples|templates)\//i.test(a.path) ? 1 : 0;
    const bStd = /^(references|rules|scripts|docs|resources|examples|templates)\//i.test(b.path) ? 1 : 0;
    if (aStd !== bStd) return bStd - aStd;
    return a.path.localeCompare(b.path);
  });

  for (const file of sorted) {
    if (!file.isText || file.bytes > MAX_INLINE_RESOURCE_BYTES) continue;
    if (totalBytes + file.bytes > MAX_INLINE_TOTAL_BYTES) continue;
    try {
      const content = fs.readFileSync(path.join(dir, file.path), 'utf-8');
      totalBytes += file.bytes;
      resources.push({
        path: file.path,
        bytes: file.bytes,
        content,
      });
    } catch {
      // ignore unreadable fallback file
    }
  }

  return resources;
}

/**
 * Validates and imports a skill package from an uploaded archive (.zip, .skill, or .rar).
 *
 * Rules:
 * 1. File must be .zip, .skill, or .rar format.
 * 2. SKILL.md is required. If not present, the archive is rejected without loading.
 * 3. After verification, extracts the full skill (SKILL.md + references, scripts, rules, assets).
 */
export async function importSkillArchive(options: ImportSkillOptions): Promise<ImportSkillResult> {
  const { filename, buffer, userId } = options;
  const ext = path.extname(filename).toLowerCase();

  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new ArchiveImportError(
      `Unsupported archive format "${ext || filename}". Please upload a .zip, .skill, or .rar file.`
    );
  }

  if (!buffer || buffer.length === 0) {
    throw new ArchiveImportError('Uploaded archive is empty.');
  }

  const containerKind = detectContainerKind(buffer, ext);
  const rawEntries =
    containerKind === 'rar'
      ? await extractRarEntries(buffer)
      : await extractZipEntries(buffer);

  // Filter out OS artifacts (__MACOSX, .DS_Store, Thumbs.db, desktop.ini)
  const entries = rawEntries.filter((entry) => {
    const p = entry.path;
    if (!p) return false;
    if (p === '__MACOSX' || p.startsWith('__MACOSX/') || p.includes('/__MACOSX/')) return false;
    const base = path.posix.basename(p);
    if (base === '.DS_Store' || base === 'Thumbs.db' || base === 'desktop.ini') return false;
    return true;
  });

  // Search for SKILL.md (case-insensitive filename), preferring the shallowest entry in the tree
  const skillMdCandidates = entries.filter((entry) => {
    if (entry.isDirectory) return false;
    const base = path.posix.basename(entry.path);
    return base.toLowerCase() === 'skill.md';
  });

  if (skillMdCandidates.length === 0) {
    throw new ArchiveImportError(
      'Invalid skill archive: SKILL.md is missing. An Agent Skill must contain a SKILL.md file.'
    );
  }

  skillMdCandidates.sort((a, b) => {
    const depthDiff = a.path.split('/').length - b.path.split('/').length;
    if (depthDiff !== 0) return depthDiff;
    const aExact = path.posix.basename(a.path) === 'SKILL.md' ? 0 : 1;
    const bExact = path.posix.basename(b.path) === 'SKILL.md' ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    return a.path.localeCompare(b.path);
  });

  const skillMdEntry = skillMdCandidates[0];

  // Determine base prefix:
  // e.g. "my-skill/SKILL.md" -> basePrefix = "my-skill/"
  // e.g. "SKILL.md" -> basePrefix = ""
  const skillMdDir = path.posix.dirname(skillMdEntry.path);
  const basePrefix = skillMdDir === '.' ? '' : `${skillMdDir}/`;

  // Read and parse SKILL.md content
  const skillMdBuffer = await skillMdEntry.getData();
  const skillMdText = skillMdBuffer.toString('utf-8').replace(/^\uFEFF/, '');
  const { meta, body } = parseFrontmatter(skillMdText);

  const fallbackName = basePrefix
    ? basePrefix.replace(/\/+$/, '').split('/').pop() || 'uploaded-skill'
    : path.basename(filename, ext);

  const name = (meta.name || '').trim() || fallbackName;
  const description = (meta.description || '').trim() || deriveDescriptionFromBody(body);
  const instructions = body.trim() || skillMdText.trim();

  if (!instructions) {
    throw new ArchiveImportError('Invalid skill archive: SKILL.md has no content.');
  }

  const slug = makeSafeSlug(name);
  const rootDir = options.targetDirRoot ?? resolveWritableSkillsDir();
  const destDir = path.join(rootDir, slug);

  // Stage extracted target paths and validate zip-slip before modifying destDir
  const resolvedDestRoot = path.resolve(destDir);
  const plannedOps: Array<{
    relPath: string;
    targetPath: string;
    isDirectory: boolean;
    entry: ExtractedArchiveFile;
  }> = [];

  for (const entry of entries) {
    if (basePrefix && !entry.path.startsWith(basePrefix)) {
      continue;
    }

    let relPath = basePrefix ? entry.path.slice(basePrefix.length) : entry.path;
    if (!relPath || relPath === '.') continue;

    // Canonicalize the root SKILL.md filename on disk so Linux case-sensitive lookups always succeed
    if (!entry.isDirectory && relPath.toLowerCase() === 'skill.md') {
      relPath = 'SKILL.md';
    }

    const targetPath = path.resolve(destDir, relPath);
    if (!targetPath.startsWith(resolvedDestRoot + path.sep) && targetPath !== resolvedDestRoot) {
      throw new ArchiveImportError(
        `Security error: Archive entry "${entry.path}" attempts to write outside target directory.`
      );
    }

    plannedOps.push({ relPath, targetPath, isDirectory: entry.isDirectory, entry });
  }

  // Clean previous extraction in destDir so updated skills don't keep stale files
  if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  fs.mkdirSync(destDir, { recursive: true });

  const writtenFiles: string[] = [];

  for (const op of plannedOps) {
    if (op.isDirectory) {
      if (!fs.existsSync(op.targetPath)) {
        fs.mkdirSync(op.targetPath, { recursive: true });
      }
      continue;
    }

    const parent = path.dirname(op.targetPath);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }

    const data = await op.entry.getData();
    fs.writeFileSync(op.targetPath, data);

    if (op.relPath.startsWith('scripts/') || /\.(sh|py|bash)$/i.test(op.relPath)) {
      try {
        fs.chmodSync(op.targetPath, 0o755);
      } catch {
        // ignore chmod failure on restricted filesystems
      }
    }

    writtenFiles.push(op.relPath);
  }

  // Clear loader cache so the new skill is discovered immediately
  clearSkillCache();
  let loadedSkill = null;
  try {
    loadedSkill = loadSkillDirectory(destDir);
    loadSkillLibrary({ force: true });
  } catch {
    // Skill directory is written; fall back to scanning companion files directly below
  }

  const files = loadedSkill?.files ?? scanAllSkillFiles(destDir);
  const resources = loadedSkill?.resources ?? loadFallbackResources(destDir, files);

  const skillId = `skill-${slug}`;
  const now = Date.now();
  const customSkill: CustomSkill = {
    id: skillId,
    userId: userId || 'default-user',
    name,
    description,
    instructions: loadedSkill?.instructions || instructions,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    dir: destDir,
    files,
    resources,
  };

  durableStore.putCustomSkill(customSkill);

  return {
    ok: true,
    skill: customSkill,
    slug,
    dir: destDir,
    fileCount: writtenFiles.length,
    files: writtenFiles,
  };
}
