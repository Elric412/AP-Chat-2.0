/**
 * Normalization helpers shared by every channel.
 *
 * Content is cleaned, never rewritten: the text an author wrote is kept, minus
 * control characters and excess blank lines. URLs keep their original form in
 * `url`; `dedupeKey` is a separate canonical form used only for identity.
 */

import type { SourceAttempt, SourceEnvelope, SourceItem, SourceMeta, SourcePlatform } from './types';

export function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

export function cleanLine(value: unknown): string | undefined {
  const text = cleanText(value).replace(/\s+/g, ' ');
  return text || undefined;
}

export function truncate(text: string, maxChars: number): { text: string; truncated: boolean; fullTextLength: number } {
  if (text.length <= maxChars) return { text, truncated: false, fullTextLength: text.length };
  const cut = text.slice(0, maxChars);
  const boundary = Math.max(cut.lastIndexOf('\n\n'), cut.lastIndexOf('. '), cut.lastIndexOf(' '));
  const kept = boundary > maxChars * 0.6 ? cut.slice(0, boundary) : cut;
  return { text: `${kept.trimEnd()}\n\n[truncated: ${text.length} characters total]`, truncated: true, fullTextLength: text.length };
}

export function excerpt(text: string, maxChars = 320): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

export function emptyMeta(): SourceMeta {
  return { failed: [], rejected: [], truncated: null, notes: [], attempts: [], cacheHits: 0 };
}

export function envelope(
  platform: SourcePlatform,
  action: string,
  input: Record<string, unknown>,
  backend: string,
  items: SourceItem[] = [],
  options: { meta?: Partial<SourceMeta>; error?: SourceEnvelope['error']; warning?: string } = {},
): SourceEnvelope {
  const meta: SourceMeta = { ...emptyMeta(), ...(options.meta ?? {}) };
  return {
    ok: !options.error,
    ...(options.warning ? { warning: options.warning } : {}),
    platform,
    action,
    input,
    backend,
    items,
    meta,
    error: options.error ?? null,
  };
}

export function attempt(
  backend: string,
  outcome: SourceAttempt['outcome'],
  requests?: number,
  ms?: number,
): SourceAttempt {
  return { backend, outcome, ...(requests !== undefined ? { requests } : {}), ...(ms !== undefined ? { ms } : {}) };
}

/** A stable identity for an item: platform host + path, without tracking query. */
export function dedupeKey(item: Pick<SourceItem, 'platform' | 'url' | 'id'>): string {
  if (item.platform === 'hackernews') {
    const id = /id=(\d+)/.exec(item.url)?.[1] ?? item.id;
    return `hackernews:${id}`;
  }
  if (item.platform === 'x') return `x:${item.id}`;
  if (item.platform === 'reddit') return `reddit:${item.id}`;
  if (item.platform === 'appstore') return `appstore:${item.id}`;
  return `article:${canonicalUrl(item.url)}`;
}

export function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(utm_|ref|source|fbclid|gclid|si)$/i.test(key)) parsed.searchParams.delete(key);
    }
    const path = parsed.pathname.replace(/\/+$/, '') || '/';
    const query = parsed.searchParams.toString();
    return `${parsed.protocol}//${parsed.hostname}${path}${query ? `?${query}` : ''}`;
  } catch {
    return url;
  }
}

/** Deduplicate while preserving the first occurrence (and its order). */
export function dedupe<T>(items: T[], key: (item: T) => string): { items: T[]; removed: number } {
  const seen = new Set<string>();
  const out: T[] = [];
  let removed = 0;
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) {
      removed += 1;
      continue;
    }
    seen.add(k);
    out.push(item);
  }
  return { items: out, removed };
}

/** A cheap content fingerprint, used to spot the same text syndicated twice. */
export function contentFingerprint(text: string): string {
  const normalized = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  let hash = 5381;
  for (let index = 0; index < normalized.length; index += 1) {
    hash = ((hash << 5) + hash + normalized.charCodeAt(index)) | 0;
  }
  return `${normalized.length}:${(hash >>> 0).toString(36)}`;
}

/** Bounded-concurrency map; preserves input order in the result. */
export async function mapLimit<T, R>(
  inputs: readonly T[],
  limit: number,
  work: (input: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(inputs.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, inputs.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= inputs.length) return;
      results[index] = await work(inputs[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function parseDay(value: string | undefined, end: boolean): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.floor((end ? parsed + 86_400_000 : parsed) / 1000);
}
