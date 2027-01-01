/**
 * Normalization of retrieved evidence.
 *
 * A retrieval service returns text and structured payloads that describe the
 * workspace. Both are untrusted: a path is re-resolved against the canonical
 * root, separators are normalized, a range is validated instead of trusted and
 * a malformed item is dropped with a note rather than repaired by guessing.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { McpToolCallResult } from '../../mcp/client';
import type { SemanticEvidence, SemanticSearchOutput } from './types';

const MAX_LINE_SPAN = 4_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function asPositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.trunc(value);
  return rounded > 0 ? rounded : null;
}

/**
 * Turn a returned path into a workspace-relative path that provably stays
 * inside the root. Absolute paths, UNC paths, drive letters and traversal are
 * all refused rather than normalized into something plausible.
 */
export function resolveEvidencePath(root: string, candidate: string): string | null {
  const raw = candidate.trim();
  if (!raw || raw.includes('\0')) return null;
  const unified = raw.replace(/\\/g, '/');
  if (unified.startsWith('//')) return null;
  if (/^[A-Za-z]:/.test(unified)) {
    const relative = path.win32.relative(root, unified).replace(/\\/g, '/');
    return validateRelative(root, relative);
  }
  if (path.isAbsolute(unified)) {
    const relative = path.relative(root, unified).replace(/\\/g, '/');
    return validateRelative(root, relative);
  }
  return validateRelative(root, unified);
}

function validateRelative(root: string, candidate: string): string | null {
  const stripped = candidate.replace(/^\.\//, '').replace(/\/+/g, '/');
  if (!stripped || stripped === '.' || stripped.endsWith('/')) return null;
  // A drive-letter or UNC form survived the relative conversion; refuse it
  // rather than let the host path join invent a file inside the root.
  if (/^[A-Za-z]:/.test(stripped) || stripped.startsWith('//')) return null;
  const segments = stripped.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  if (segments[0] === '..' || stripped.startsWith('/')) return null;
  const absolute = path.resolve(root, stripped);
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (absolute !== root && !absolute.startsWith(rootWithSep)) return null;
  try {
    const real = fs.realpathSync(absolute);
    const realRoot = fs.realpathSync(root);
    const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (real !== realRoot && !real.startsWith(realRootWithSep)) return null;
  } catch {
    // A file that does not exist cannot be verified; keep the lexical check
    // only when the path is inside the root by construction.
  }
  return stripped;
}

interface RawRange {
  startLine: number | null;
  endLine: number | null;
}

function parseRange(value: unknown): RawRange {
  const record = asRecord(value);
  if (record) {
    const start = asRecord(record.start);
    const end = asRecord(record.end);
    const startLine = asPositiveInt(start?.line) ?? asPositiveInt(record.startLine) ?? asPositiveInt(record.start);
    const endLine = asPositiveInt(end?.line) ?? asPositiveInt(record.endLine) ?? asPositiveInt(record.end);
    return { startLine, endLine };
  }
  if (Array.isArray(value) && value.length >= 2) {
    return { startLine: asPositiveInt(value[0]), endLine: asPositiveInt(value[1]) };
  }
  const numeric = asPositiveInt(value);
  return { startLine: numeric, endLine: numeric };
}

function sanitizeRange(range: RawRange, fallbackStart: number | null): { start: number; end: number } | null {
  const start = range.startLine ?? fallbackStart;
  if (start === null) return null;
  const end = Math.min(range.endLine ?? start, start + MAX_LINE_SPAN);
  if (end < start) return null;
  return { start, end };
}

function parseStructuredItem(raw: unknown, root: string, rank: number): { evidence: SemanticEvidence | null; note: string | null } {
  const record = asRecord(raw);
  if (!record) return { evidence: null, note: 'dropped a non-object result' };
  const file = asRecord(record.file);
  const candidate = asString(file?.relativePath) ?? asString(file?.absolutePath) ?? asString(file?.path) ?? asString(record.path);
  if (!candidate) return { evidence: null, note: 'dropped a result with no path' };
  const relative = resolveEvidencePath(root, candidate);
  if (!relative) return { evidence: null, note: 'dropped a result outside the workspace root' };
  const range = sanitizeRange(parseRange(record.range), asPositiveInt(record.line) ?? 1);
  if (!range) return { evidence: null, note: `dropped ${relative}: invalid line range` };
  const excerptRange = parseRange(record.excerptRange);
  const matchedStart = excerptRange.startLine ?? null;
  const metadata = asRecord(record.metadata);
  const symbol = asString(metadata?.symbolName) ?? asString(record.symbol);
  const content = asString(record.content) ?? asString(record.excerpt);
  return {
    evidence: {
      path: relative,
      startLine: range.start,
      endLine: range.end,
      matchedStartLine: matchedStart !== null && matchedStart >= range.start ? matchedStart : null,
      excerpt: content,
      score: typeof record.score === 'number' && Number.isFinite(record.score) ? record.score : null,
      rank: asPositiveInt(record.rank) ?? rank,
      matchedBy: asString(record.matchedBy) ?? 'unknown',
      symbol,
      freshness: record.status === 'possibly_stale' ? 'possibly_stale' : 'fresh',
      routes: ['semantic'],
    },
    note: null,
  };
}

/** Parse the compact text form the native agent toolset returns. */
export function parseSemanticText(text: string, root: string): SemanticSearchOutput {
  const lines = text.split(/\r?\n/);
  const hits: SemanticEvidence[] = [];
  const notes: string[] = [];
  let freshness: 'fresh' | 'possibly_stale' = 'fresh';
  let index = 0;
  let rank = 0;
  while (index < lines.length) {
    const line = lines[index].trim();
    const freshnessMatch = /^freshness:\s*(fresh|possibly_stale)$/.exec(line);
    if (freshnessMatch) {
      freshness = freshnessMatch[1] === 'possibly_stale' ? 'possibly_stale' : 'fresh';
      index += 1;
      continue;
    }
    const header = /^([^\s:][^:]*):(\d+)(?:-(\d+))?$/.exec(line);
    if (!header) {
      index += 1;
      continue;
    }
    const relative = resolveEvidencePath(root, header[1]);
    const start = Number(header[2]);
    const end = header[3] === undefined ? start : Number(header[3]);
    index += 1;
    let matchedStart: number | null = null;
    let excerpt: string | null = null;
    while (index < lines.length) {
      const inner = lines[index];
      const trimmed = inner.trim();
      const matched = /^matched:\s*(\d+)(?:-(\d+))?$/.exec(trimmed);
      if (matched) {
        matchedStart = Number(matched[1]);
        index += 1;
        continue;
      }
      if (trimmed === 'source:' || trimmed === 'outline:') {
        index += 1;
        const collected: string[] = [];
        while (index < lines.length) {
          const gutter = /^\s*(\d+)\s{2}(.*)$/.exec(lines[index]);
          if (!gutter) break;
          collected.push(gutter[2]);
          index += 1;
        }
        excerpt = collected.join('\n');
        continue;
      }
      break;
    }
    if (!relative) {
      notes.push('dropped a text result outside the workspace root');
      continue;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      notes.push(`dropped ${relative}: invalid line range`);
      continue;
    }
    rank += 1;
    hits.push({
      path: relative,
      startLine: start,
      endLine: Math.min(end, start + MAX_LINE_SPAN),
      matchedStartLine: matchedStart,
      excerpt,
      score: null,
      rank,
      matchedBy: 'index',
      symbol: null,
      freshness,
      routes: ['semantic'],
    });
  }
  return { hits, freshness, durationMs: 0, truncated: false, notes };
}

/** Parse either the structured payload or the compact text of a tool result. */
export function parseSemanticToolResult(result: McpToolCallResult, root: string): SemanticSearchOutput {
  const notes: string[] = [];
  if (result.isError) {
    const message = result.content.map((entry) => entry.text ?? '').join('\n').trim();
    throw new Error(message || 'the retrieval service reported an error');
  }
  const structured = result.structuredContent;
  if (structured) {
    const inner = asRecord(structured.result);
    const items = asArray(inner?.items ?? structured.items);
    const freshnessValue = structured.freshness ?? inner?.freshness;
    const freshness = freshnessValue === 'possibly_stale' ? 'possibly_stale' : 'fresh';
    if (items.length > 0) {
      const hits: SemanticEvidence[] = [];
      items.forEach((item, position) => {
        const parsed = parseStructuredItem(item, root, position + 1);
        if (parsed.evidence) hits.push(parsed.evidence);
        if (parsed.note) notes.push(parsed.note);
      });
      return { hits, freshness, durationMs: 0, truncated: false, notes };
    }
    if (inner || asArray(structured.items).length === 0) {
      return { hits: [], freshness, durationMs: 0, truncated: false, notes };
    }
  }
  const text = result.content
    .filter((entry) => entry.type === 'text' && typeof entry.text === 'string')
    .map((entry) => entry.text ?? '')
    .join('\n');
  if (!text.trim()) return { hits: [], freshness: 'fresh', durationMs: 0, truncated: false, notes };
  const parsed = parseSemanticText(text, root);
  return { ...parsed, notes: [...notes, ...parsed.notes] };
}
