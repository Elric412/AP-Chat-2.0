import JSZip from 'jszip';
import type { CustomSkill, SkillFileEntry, SkillResourceEntry } from '@/types/skills';
import {
  classifyResourceKind,
  detectMimeType,
  detectScriptRuntime,
  isExcludedDirectoryName,
  isExcludedFileName,
  isSensitiveResourcePath,
  makeResourceId,
  resolveResourceAvailability,
  summarizeSkillResources,
  toLegacySkillFileKind,
  type SkillResourceDescriptor,
  type SkillResourceSummary,
} from '@/builtins/resources';
import { saveLocalCustomSkill } from './custom-skills';
import { apiClient } from './api-client';

export interface UploadSkillResult {
  ok: boolean;
  skill: CustomSkill;
  fileCount: number;
  files: string[];
}

const ALLOWED_EXTS = ['.zip', '.skill', '.rar'];
const MAX_UPLOAD_BYTES = 48 * 1024 * 1024;
const MAX_INLINE_SINGLE_BYTES = 256 * 1024;
const MAX_INLINE_TOTAL_BYTES = 512 * 1024;
const MAX_DECODE_BYTES = 512 * 1024;

/**
 * Checks if the given file has an accepted skill package extension.
 */
export function isSupportedSkillArchive(filename: string): boolean {
  const lower = filename.toLowerCase();
  return ALLOWED_EXTS.some((ext) => lower.endsWith(ext));
}

function hasZipMagicBytes(header: Uint8Array): boolean {
  return (
    header.length >= 4 &&
    header[0] === 0x50 &&
    header[1] === 0x4b &&
    ((header[2] === 0x03 && header[3] === 0x04) ||
      (header[2] === 0x05 && header[3] === 0x06) ||
      (header[2] === 0x07 && header[3] === 0x08))
  );
}

/**
 * Normalize and validate a companion file path relative to the skill root.
 * Rejects empty paths, null bytes, Windows drive prefixes, absolute paths,
 * and `..` traversal segments.
 */
export function sanitizeSkillRelativePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    return null;
  }
  const stripped = normalized.replace(/^(\.\/)+/, '').replace(/\/+/g, '/');
  if (!stripped || stripped.endsWith('/')) return null;
  const segments = stripped.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  return segments.join('/');
}

/**
 * Build a SkillResourceSummary from a list of SkillFileEntry items.
 * Used by both browser imports and the in-app SkillEditor.
 */
export function buildResourceSummaryFromFiles(
  files: readonly SkillFileEntry[],
  skillId = 'custom-skill',
): SkillResourceSummary {
  const descriptors: SkillResourceDescriptor[] = files.map((file) => {
    const mime = detectMimeType(file.path);
    const runtime = detectScriptRuntime(file.path);
    const kind = classifyResourceKind(file.path, mime.mimeType);
    const blocked = isSensitiveResourcePath(file.path);
    const { availability, warnings } = resolveResourceAvailability({
      relativePath: file.path,
      mimeType: mime.mimeType,
      isText: file.isText,
      runtime,
      blocked,
    });
    const baseName = file.path.split('/').pop() ?? file.path;
    const dotIdx = baseName.lastIndexOf('.');
    return {
      id: makeResourceId(skillId, file.path, 'custom'),
      skillId,
      relativePath: file.path,
      name: baseName,
      extension: dotIdx > 0 ? baseName.slice(dotIdx).toLowerCase() : '',
      kind,
      mimeType: mime.mimeType,
      size: file.bytes,
      isText: file.isText,
      isExecutable: Boolean(file.isExecutable || availability === 'executable'),
      ...(runtime ? { runtime } : {}),
      source: 'custom',
      availability,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  });
  return summarizeSkillResources(descriptors);
}

/**
 * Classify a companion file entry using shared pure resource detection helpers.
 */
export function classifySkillFileEntry(
  relPath: string,
  bytes: number,
  isText: boolean,
  headerBytes?: Uint8Array,
): { entry: SkillFileEntry; blocked: boolean } {
  const mime = detectMimeType(relPath, headerBytes);
  const runtime = detectScriptRuntime(relPath);
  const resourceKind = classifyResourceKind(relPath, mime.mimeType);
  const kind = toLegacySkillFileKind(resourceKind, mime.mimeType);
  const blocked = isSensitiveResourcePath(relPath);
  const { availability } = resolveResourceAvailability({
    relativePath: relPath,
    mimeType: mime.mimeType,
    isText,
    runtime,
    blocked,
  });
  return {
    entry: {
      path: relPath,
      bytes,
      isText,
      isExecutable: availability === 'executable',
      kind,
    },
    blocked,
  };
}

/**
 * Uploads a skill archive (.zip, .skill, .rar) from the device.
 * Validates extension & header, inspects zip packages for mandatory SKILL.md,
 * and transfers raw binary to the server to extract and load.
 */
export async function uploadSkillArchive(file: File): Promise<UploadSkillResult> {
  if (!isSupportedSkillArchive(file.name)) {
    throw new Error(
      `Unsupported file format "${file.name}". Please upload an Agent Skill archive (.zip, .skill, or .rar).`
    );
  }

  if (file.size === 0) {
    throw new Error(`"${file.name}" is empty (0 bytes).`);
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(
      `"${file.name}" is too large (${(file.size / (1024 * 1024)).toFixed(1)} MB). Maximum upload size is 48 MB.`
    );
  }

  const lowerName = file.name.toLowerCase();

  // Client-side preflight check only when the archive actually has ZIP magic bytes
  // (so misnamed RAR files or other containers fall through to server magic-byte handling)
  if (lowerName.endsWith('.zip') || lowerName.endsWith('.skill')) {
    try {
      const headBuf = new Uint8Array(await file.slice(0, 8).arrayBuffer());
      if (hasZipMagicBytes(headBuf)) {
        const zip = await JSZip.loadAsync(file);
        const hasSkillMd = Object.entries(zip.files).some(([p, entry]) => {
          if (entry.dir) return false;
          const base = p.split(/[/\\]/).filter(Boolean).pop()?.toLowerCase();
          return base === 'skill.md';
        });

        if (!hasSkillMd) {
          throw new Error(
            'Invalid skill archive: SKILL.md is missing. An Agent Skill must contain a SKILL.md file.'
          );
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('SKILL.md is missing')) {
        throw err;
      }
      // If JSZip fails to parse (e.g. corrupted archive), let the server return the definitive error
    }
  }

  const response = await fetch('/api/skills/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Skill-Filename': encodeURIComponent(file.name),
      ...apiClient.getAuthHeaders(),
    },
    body: file,
  });

  const rawText = await response.text().catch(() => '');

  if (response.status === 413) {
    throw new Error('Archive exceeds the server upload size limit.');
  }

  // A host without the run server answers /api/* with its HTML 404 page. The
  // archive can still be imported in the browser, so the upload is not a dead
  // end: parse the package locally and register it in the skills store.
  const looksHtml =
    rawText.trim().startsWith('<!') ||
    rawText.trim().toLowerCase().startsWith('<html') ||
    rawText.includes('NOT_FOUND');
  // Only a genuinely absent route is recoverable. A 5xx HTML page is a broken
  // server, and silently importing locally would hide that outage.
  const endpointMissing = response.status === 404 || (looksHtml && response.status < 500);
  if (endpointMissing) {
    return importSkillArchiveInBrowser(file);
  }

  let parsed: Partial<UploadSkillResult> & { error?: string } | null = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as Partial<UploadSkillResult> & { error?: string };
    } catch {
      const trimmed = rawText.trim();
      if (trimmed.startsWith('<!') || trimmed.startsWith('<html')) {
        throw new Error(`Upload failed (${response.status}): server returned an HTML error page.`);
      }
      throw new Error(trimmed.slice(0, 200) || `Upload failed with status ${response.status}`);
    }
  }

  if (!response.ok || !parsed?.ok || !parsed.skill) {
    throw new Error(parsed?.error || `Upload failed with status ${response.status}`);
  }

  return parsed as UploadSkillResult;
}

export interface ParsedSkillFrontmatter {
  meta: Record<string, string>;
  lists: Record<string, string[]>;
  body: string;
}

function unquoteYamlValue(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '').trim();
}

export function parseSkillFrontmatter(text: string): ParsedSkillFrontmatter {
  const meta: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!match) return { meta, lists, body: text };

  let activeListKey: string | null = null;
  for (const rawLine of match[1].split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Multiline YAML list item: "  - value"
    const listItem = /^\s*-\s+(.+)$/.exec(rawLine);
    if (listItem && activeListKey) {
      const item = unquoteYamlValue(listItem[1]);
      if (item) {
        lists[activeListKey] = [...(lists[activeListKey] ?? []), item];
      }
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) {
      activeListKey = null;
      continue;
    }
    const key = kv[1].toLowerCase();
    const rawVal = kv[2].trim();

    if (!rawVal) {
      // Potentially followed by multiline list items
      activeListKey = key;
      continue;
    }

    activeListKey = null;
    // Inline YAML list: [a, b, c]
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const inner = rawVal.slice(1, -1).trim();
      lists[key] = inner
        ? inner.split(',').map(unquoteYamlValue).filter(Boolean)
        : [];
      meta[key] = lists[key].join(', ');
    } else {
      meta[key] = unquoteYamlValue(rawVal);
    }
  }

  return { meta, lists, body: text.slice(match[0].length) };
}

function describeBody(body: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/^[#>*_`-]+\s*/, '').replace(/\s+/g, ' ').trim();
    if (line.length >= 8) return line.slice(0, 240);
  }
  return undefined;
}

function slugifySkillName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'uploaded-skill';
}

const PRIORITY_COMPANION_DIRS = ['references', 'rules', 'docs', 'examples', 'templates', 'scripts'];

function companionInlinePriority(relPath: string, instructions: string): number {
  if (instructions.includes(relPath)) return 0;
  const top = relPath.split('/')[0]?.toLowerCase() ?? '';
  const dirIdx = PRIORITY_COMPANION_DIRS.indexOf(top);
  if (dirIdx >= 0) return dirIdx + 1;
  return PRIORITY_COMPANION_DIRS.length + 1;
}

/**
 * Import a .zip/.skill package entirely in the browser, for hosts without the
 * run server. RAR needs the server's WASM extractor and fails with a clear
 * message instead of a pages-long stack trace.
 */
export async function importSkillArchiveInBrowser(file: File): Promise<UploadSkillResult> {
  if (file.name.toLowerCase().endsWith('.rar')) {
    throw new Error(
      'RAR skill packages need the app server, which is not available on this host. Re-pack the skill as .zip or .skill and upload it again.',
    );
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch (err) {
    throw new Error(
      `Invalid or corrupted ZIP archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const entries = Object.entries(zip.files).filter(([entryPath, entry]) => {
    if (entry.dir) return false;
    const normalized = entryPath.replace(/\\/g, '/');
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some((seg) => isExcludedDirectoryName(seg))) return false;
    const base = segments[segments.length - 1] ?? '';
    return Boolean(base) && !isExcludedFileName(base);
  });

  const candidates = entries
    .filter(([entryPath]) => {
      const normalized = entryPath.replace(/\\/g, '/');
      return (normalized.split('/').pop() || '').toLowerCase() === 'skill.md';
    })
    .sort((a, b) => a[0].replace(/\\/g, '/').split('/').length - b[0].replace(/\\/g, '/').split('/').length);
  if (candidates.length === 0) {
    throw new Error(
      'Invalid skill archive: SKILL.md is missing. An Agent Skill must contain a SKILL.md file.',
    );
  }

  const [skillMdPath, skillMdEntry] = candidates[0];
  const normSkillMdPath = skillMdPath.replace(/\\/g, '/');
  const prefix = normSkillMdPath.includes('/')
    ? normSkillMdPath.slice(0, normSkillMdPath.lastIndexOf('/') + 1)
    : '';
  const rawText = (await skillMdEntry.async('string')).replace(/^\uFEFF/, '');
  const { meta, lists, body } = parseSkillFrontmatter(rawText);
  const instructions = body.trim() || rawText.trim();
  if (!instructions) {
    throw new Error('Invalid skill archive: SKILL.md has no content.');
  }

  const fallbackName = prefix
    ? prefix.replace(/\/$/, '').split('/').pop() || 'uploaded-skill'
    : file.name.replace(/\.(zip|skill)$/i, '');
  const name = (meta.name || '').trim() || fallbackName;
  const description = (meta.description || '').trim() || describeBody(body);

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const files: SkillFileEntry[] = [];
  const candidateResources: SkillResourceEntry[] = [];
  const written: string[] = [];

  for (const [entryPath, entry] of entries) {
    const normalizedEntry = entryPath.replace(/\\/g, '/');
    if (prefix && !normalizedEntry.startsWith(prefix)) continue;
    const rawRelPath = prefix ? normalizedEntry.slice(prefix.length) : normalizedEntry;
    const relPath = sanitizeSkillRelativePath(rawRelPath);
    if (!relPath || relPath.toLowerCase() === 'skill.md') continue;

    const data = await entry.async('uint8array');
    const bytes = data.byteLength;
    const header = data.subarray(0, Math.min(64, bytes));
    const mimeInfo = detectMimeType(relPath, header);
    const decoded = !mimeInfo.isBinarySignature && bytes <= MAX_DECODE_BYTES ? decoder.decode(data) : null;
    const isText = decoded !== null && !decoded.includes('\uFFFD');

    const { entry: fileEntry, blocked } = classifySkillFileEntry(relPath, bytes, isText, header);
    files.push(fileEntry);
    written.push(relPath);

    if (!blocked && decoded !== null && isText && bytes <= MAX_INLINE_SINGLE_BYTES) {
      candidateResources.push({ path: relPath, bytes, content: decoded });
    }
  }

  // Prioritize files referenced in SKILL.md and standard companion directories
  candidateResources.sort((a, b) => {
    const prioDiff = companionInlinePriority(a.path, instructions) - companionInlinePriority(b.path, instructions);
    if (prioDiff !== 0) return prioDiff;
    return a.path.localeCompare(b.path);
  });

  const resources: SkillResourceEntry[] = [];
  let inlineBytes = 0;
  for (const resource of candidateResources) {
    if (inlineBytes + resource.bytes > MAX_INLINE_TOTAL_BYTES && resources.length > 0) continue;
    resources.push(resource);
    inlineBytes += resource.bytes;
  }

  const now = Date.now();
  const slug = slugifySkillName(name);
  const skillId = `skill-${slug}`;
  const resourceSummary = files.length > 0 ? buildResourceSummaryFromFiles(files, skillId) : undefined;
  const activation = lists.activation ?? (meta.activation ? meta.activation.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

  const skill: CustomSkill = {
    id: skillId,
    name,
    ...(description ? { description } : {}),
    instructions,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    files,
    resources,
    ...(resourceSummary ? { resourceSummary } : {}),
    ...(activation && activation.length > 0 ? { composition: { activation } } : {}),
  };

  saveLocalCustomSkill(skill);

  return {
    ok: true,
    skill,
    fileCount: written.length,
    files: written,
  };
}
