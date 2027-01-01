/**
 * Extractor: HTML (or plain text) → normalized markdown + metadata + chunks.
 *
 * Extraction quality quietly bounds everything downstream, so this module is
 * deliberately conservative: it removes chrome (scripts, nav, ads, forms),
 * prefers the document's own <article>/<main> region, and records exactly
 * which extractor version produced a document. Cache keys and citations are
 * tied to that version, so changing extraction never silently rewrites the
 * meaning of an existing citation.
 */

import type { Chunk } from './types';

/** Bump whenever extraction output changes shape or normalization. */
export const EXTRACTOR_VERSION = 'web-extract/1';
const MAX_MARKDOWN_CHARS = 80_000;
const DEFAULT_CHUNK_CHARS = 1_800;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  middot: '·',
  bull: '•',
  eacute: 'é',
  egrave: 'è',
  uuml: 'ü',
  ouml: 'ö',
  auml: 'ä',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  euro: '€',
  pound: '£',
  times: '×',
  divide: '÷',
};

export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => {
      const value = NAMED_ENTITIES[name.toLowerCase()];
      return value === undefined ? match : value;
    });
}

function collapseSpace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

/** Remove inline tags and collapse whitespace (used for link labels/titles). */
export function htmlToText(input: string): string {
  return collapseSpace(decodeEntities(input.replace(/<[^>]*>/g, ' ')));
}

/**
 * Stable content id. `crypto.subtle` is async, and a hash that sometimes needs
 * an await would complicate every call site; two FNV-1a passes over the
 * normalized text are synchronous, deterministic, and collision-resistant
 * enough for a cache key scoped to this app.
 */
export function stableHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function stripRemovedElements(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed|form|button|select|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(script|style|link|meta|base)\b[^>]*\/?>/gi, ' ')
    .replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

function pickMainRegion(html: string): string {
  const candidates: string[] = [];
  const article = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
  let match: RegExpExecArray | null;
  while ((match = article.exec(html)) !== null) candidates.push(match[1]);
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/gi;
  while ((match = main.exec(html)) !== null) candidates.push(match[1]);
  const roleMain = /<div\b[^>]*role\s*=\s*["']main["'][^>]*>([\s\S]*?)<\/div>/gi;
  while ((match = roleMain.exec(html)) !== null) candidates.push(match[1]);

  if (candidates.length > 0) {
    // Longest wins: a page often has many small <article> teasers around one body.
    return candidates.reduce((best, candidate) => (candidate.length > best.length ? candidate : best), '');
  }
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  return body ? body[1] : html;
}

function extractMeta(html: string, key: string): string | undefined {
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)\\s*=\\s*["']${key}["'][^>]*content\\s*=\\s*["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content\\s*=\\s*["']([^"']*)["'][^>]*(?:property|name)\\s*=\\s*["']${key}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1]) return decodeEntities(match[1]).trim();
  }
  return undefined;
}

function extractPublishedAt(html: string): string | undefined {
  const meta = extractMeta(html, 'article:published_time')
    ?? extractMeta(html, 'datePublished')
    ?? extractMeta(html, 'og:published_time')
    ?? extractMeta(html, 'pubdate');
  if (meta) {
    const parsed = Date.parse(meta);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const time = /<time\b[^>]*datetime\s*=\s*["']([^"']+)["']/i.exec(html);
  if (time) {
    const parsed = Date.parse(time[1]);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const ld = /"datePublished"\s*:\s*"([^"]+)"/i.exec(html);
  if (ld) {
    const parsed = Date.parse(ld[1]);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

/** Convert one HTML region to markdown. Never throws on malformed markup. */
export function htmlToMarkdown(region: string, baseUrl = ''): string {
  const preBlocks: string[] = [];
  let html = region.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
    const code = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+$/, '');
    preBlocks.push(code);
    return `\n\n@@PRE${preBlocks.length - 1}@@\n\n`;
  });

  // Anchors first so their labels are not stripped with the tag.
  html = html.replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
    const label = htmlToText(inner);
    if (!label) return ' ';
    let absolute = '';
    try {
      absolute = new URL(decodeEntities(href), baseUrl || undefined).toString();
    } catch {
      absolute = '';
    }
    if (!/^https?:/i.test(absolute)) return label;
    return `[${label}](${absolute})`;
  });

  html = html
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
      const text = htmlToText(inner);
      return text ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : '\n\n';
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner: string) => `\n- ${htmlToText(inner)}`)
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner: string) => {
      const text = htmlToText(inner);
      return text ? `\n\n> ${text}\n\n` : '\n\n';
    })
    .replace(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi, (_, inner: string) => ` ${htmlToText(inner)} |`)
    .replace(/<tr\b[^>]*>/gi, '\n|')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n')
    .replace(/<(h[1-6]|p|div|section|article|main|ul|ol|table|figure|figcaption|details|summary)\b[^>]*>/gi, '\n\n')
    .replace(/<\/(h[1-6]|p|div|section|article|main|ul|ol|table|figure|figcaption|details|summary)\s*>/gi, '\n\n')
    .replace(/<[^>]*>/g, ' ');

  html = decodeEntities(html);

  for (let i = 0; i < preBlocks.length; i++) {
    html = html.replace(`@@PRE${i}@@`, `\n\n\`\`\`\n${preBlocks[i]}\n\`\`\`\n\n`);
  }

  const boilerplate = /^(advertisement|skip to (main )?content|menu|search|share( this)?|subscribe|sign in|log in|cookie(s)?( policy| settings)?|accept all|back to top)$/i;

  const lines = html
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').replace(/\s+$/g, '').trim())
    .filter((line, index, all) => {
      if (!line) return true;
      if (boilerplate.test(line)) return false;
      return index === 0 || line !== all[index - 1];
    });

  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+|\s+$/g, '');
}

/** Paragraph ranges, used for chunking without losing character offsets. */
function paragraphRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    const start = i;
    let newlines = 0;
    while (i < text.length) {
      if (text[i] === '\n') {
        newlines += 1;
        if (newlines >= 2) break;
      } else {
        newlines = 0;
      }
      i += 1;
    }
    ranges.push([start, i]);
  }
  return ranges;
}

function trimRange(text: string, start: number, end: number): [number, number] {
  let from = start;
  let to = end;
  while (from < to && /\s/.test(text[from])) from += 1;
  while (to > from && /\s/.test(text[to - 1])) to -= 1;
  return [from, Math.max(from + 1, to)];
}

/** Split markdown into heading/paragraph chunks with exact char ranges. */
export function chunkMarkdown(markdown: string, maxChars = DEFAULT_CHUNK_CHARS): Chunk[] {
  const chunks: Chunk[] = [];
  const ranges = paragraphRanges(markdown);
  let current: [number, number] | null = null;

  const flush = () => {
    if (!current) return;
    const [start, end] = trimRange(markdown, current[0], current[1]);
    chunks.push({
      id: `c_${chunks.length}`,
      ordinal: chunks.length,
      charRange: [start, end],
      text: markdown.slice(start, end),
    });
    current = null;
  };

  for (const [start, end] of ranges) {
    if (end - start > maxChars) {
      flush();
      for (let offset = start; offset < end; offset += maxChars) {
        const sliceEnd = Math.min(end, offset + maxChars);
        const [from, to] = trimRange(markdown, offset, sliceEnd);
        chunks.push({
          id: `c_${chunks.length}`,
          ordinal: chunks.length,
          charRange: [from, to],
          text: markdown.slice(from, to),
        });
      }
      continue;
    }
    if (!current) {
      current = [start, end];
    } else if (end - current[0] <= maxChars) {
      current[1] = end;
    } else {
      flush();
      current = [start, end];
    }
  }
  flush();
  return chunks;
}

export interface ExtractedDocument {
  title: string;
  description: string;
  publishedAt?: string;
  markdown: string;
  chunks: Chunk[];
  hash: string;
  truncated: boolean;
}

/** Extract a document from HTML. `url` resolves relative links. */
export function extractFromHtml(html: string, url: string): ExtractedDocument {
  const withoutChrome = stripRemovedElements(html);
  const region = pickMainRegion(withoutChrome);
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = collapseSpace(
    extractMeta(html, 'og:title')
      ?? (titleTag ? htmlToText(titleTag[1]) : '')
      ?? '',
  ) || url;
  const description = collapseSpace(extractMeta(html, 'description') ?? extractMeta(html, 'og:description') ?? '');

  let markdown = htmlToMarkdown(region, url);
  if (markdown.length < 40) {
    // Some sites put the useful text outside <article>/<main>; fall back to
    // the whole body rather than returning an empty document.
    markdown = htmlToMarkdown(withoutChrome, url);
  }
  if (markdown.length < 20) {
    markdown = description || title;
  }

  const truncated = markdown.length > MAX_MARKDOWN_CHARS;
  if (truncated) markdown = markdown.slice(0, MAX_MARKDOWN_CHARS);

  return {
    title: title.slice(0, 300),
    description: description.slice(0, 500),
    publishedAt: extractPublishedAt(html),
    markdown,
    chunks: chunkMarkdown(markdown),
    hash: stableHash(`${EXTRACTOR_VERSION}\n${markdown}`),
    truncated,
  };
}

/** Plain-text documents (markdown, JSON, feed XML) still get versions/chunks. */
export function extractFromText(text: string, url: string): ExtractedDocument {
  const markdown = text.length > MAX_MARKDOWN_CHARS ? text.slice(0, MAX_MARKDOWN_CHARS) : text;
  // Markdown-negotiated responses carry their own title as a leading heading.
  const heading = /^#\s+(.+)$/m.exec(markdown);
  return {
    title: heading ? heading[1].trim().slice(0, 300) : url,
    description: '',
    markdown,
    chunks: chunkMarkdown(markdown),
    hash: stableHash(`${EXTRACTOR_VERSION}\ntext\n${markdown}`),
    truncated: text.length > MAX_MARKDOWN_CHARS,
  };
}

/** First meaningful sentences of a page, used for search-result previews. */
export function summarizeMarkdown(markdown: string, maxChars = 280): string {
  const text = markdown.replace(/[#*_>`[\]()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const sentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return sentenceEnd > maxChars * 0.5 ? cut.slice(0, sentenceEnd + 1) : `${cut.slice(0, maxChars - 1)}…`;
}
