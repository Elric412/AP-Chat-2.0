/**
 * Structured design knowledge derived from a parsed DESIGN.md document.
 *
 * Extraction is deterministic and purely mechanical: it reads only what the
 * document states. Missing data stays empty rather than being invented, and
 * the source document is never modified.
 */

import type { DesignKnowledge, DesignSystem, DesignSystemSection } from '../types/design-systems';

const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
const FONT_DECL_RE = /font(?:-family|Family)\s*:\s*([^\n;{}]+)/g;
const FONT_BULLET_RE = /^\s*[-*]\s+\*\*([^*]{2,48})\*\*\s*(?:—|-|:)\s+/;

/** Canonical lowercase hex; 3-digit values expand to 6 digits. */
export function normalizeHex(value: string): string {
  const raw = value.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
  }
  return raw;
}

function uniqueCapitalized(values: Iterable<string>, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

function uniqBy(items: string[], normalizer: (value: string) => string, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = item.trim();
    if (!clean) continue;
    const key = normalizer(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function stripMarkdownLine(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/\*\*|__/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sectionsOfRole(source: DesignSystem | DesignSystemSection[], roles: readonly string[]): DesignSystemSection[] {
  const sections = Array.isArray(source) ? source : source.sections;
  return sections.filter((section) => roles.includes(section.role));
}

function extractPalette(sections: DesignSystemSection[]): string[] {
  const counts = new Map<string, { count: number; first: number }>();
  let order = 0;
  for (const section of sections) {
    for (const match of section.content.matchAll(HEX_RE)) {
      const hex = normalizeHex(match[0]);
      const entry = counts.get(hex);
      if (entry) entry.count += 1;
      else counts.set(hex, { count: 1, first: order });
      order += 1;
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
    .map(([hex]) => hex)
    .slice(0, 24);
}

function extractFonts(sections: DesignSystemSection[], raw: string): string[] {
  const fonts: string[] = [];
  for (const match of raw.matchAll(FONT_DECL_RE)) {
    const first = match[1].split(',')[0]?.trim().replace(/^["']|["']$/g, '');
    if (first && !/^(inherit|initial|unset|none|sans-serif|serif|monospace)$/i.test(first)) fonts.push(first);
  }
  for (const section of sectionsOfRole(sections, ['typography'])) {
    for (const line of section.content.split('\n')) {
      const bullet = line.match(FONT_BULLET_RE);
      if (bullet) fonts.push(bullet[1].trim());
    }
  }
  return uniqueCapitalized(fonts, 8);
}

function extractFromSections(
  sections: DesignSystemSection[],
  pattern: RegExp,
  max: number,
  roles?: readonly string[],
): string[] {
  const scope = roles ? sections.filter((section) => roles.includes(section.role)) : sections;
  const values: string[] = [];
  for (const section of scope) {
    for (const match of section.content.matchAll(pattern)) {
      const value = match[1] ?? match[0];
      if (value) values.push(value.trim());
    }
  }
  return uniqBy(values, (value) => value.toLowerCase(), max);
}

interface ForbiddenExtraction {
  patterns: string[];
  colors: string[];
}

const DONT_HEADING = /^(?:#{1,6}\s*)?(?:don'?ts?|avoid|never|do not|what not to do)\b/i;
const DO_HEADING = /^(?:#{1,6}\s*)?(?:do\b|do's|dos|use\b|always\b)/i;
const NEGATIVE_LINE = /\b(don'?t|do not|never|avoid|not\s+use|reject)\b/i;

function extractForbidden(ds: DesignSystem): ForbiddenExtraction {
  const patterns: string[] = [];
  const colors: string[] = [];
  const antiSections = sectionsOfRole(ds, ['anti_patterns']);
  const scanLines = (lines: string[], honourHeadingState: boolean) => {
    let inDontSection = !honourHeadingState;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (honourHeadingState && /^#{1,6}\s+/.test(trimmed)) {
        if (DONT_HEADING.test(trimmed) && !/\bdo'?s?\b.*\bdon'?ts?\b/i.test(trimmed)) inDontSection = true;
        else if (DO_HEADING.test(trimmed)) inDontSection = false;
        continue;
      }
      if (!/^[-*+]\s+/.test(trimmed)) continue;
      const text = stripMarkdownLine(trimmed);
      if (!text) continue;
      if (inDontSection || NEGATIVE_LINE.test(text)) {
        if (text.length >= 8) patterns.push(text.slice(0, 160));
        for (const match of text.matchAll(HEX_RE)) colors.push(normalizeHex(match[0]));
      }
    }
  };
  if (antiSections.length > 0) {
    for (const section of antiSections) scanLines(section.content.split('\n'), true);
  } else {
    for (const section of ds.sections) scanLines(section.content.split('\n'), false);
  }
  return {
    patterns: uniqBy(patterns, (value) => value.toLowerCase(), 12),
    colors: uniqBy(colors, (value) => value, 12),
  };
}

function extractBullets(sections: DesignSystemSection[], roles: readonly string[], max: number): string[] {
  const bullets: string[] = [];
  for (const section of sectionsOfRole(sections, roles)) {
    for (const line of section.content.split('\n')) {
      if (!/^\s*[-*+]\s+/.test(line)) continue;
      const text = stripMarkdownLine(line);
      if (text.length >= 6) bullets.push(text.slice(0, 160));
    }
  }
  return uniqBy(bullets, (value) => value.toLowerCase(), max);
}

export function extractDesignKnowledge(ds: DesignSystem): DesignKnowledge {
  const sections = ds.sections;
  const raw = sections.map((section) => section.content).join('\n');
  const forbidden = extractForbidden(ds);
  const palette = extractPalette(sections);
  const breakpointMatches = extractFromSections(
    sections,
    /(?:min-width|max-width|breakpoint|below|above|mobile|tablet|desktop)[^\n]{0,30}?(\d{3,4}px)/gi,
    8,
    ['responsive'],
  );
  const breakpointFallback = extractFromSections(sections, /\b(\d{3,4}px)\b/g, 8, ['responsive']);
  const motionDurations = extractFromSections(
    sections,
    /\b(\d+(?:\.\d+)?m?s)\b/g,
    8,
    ['motion', 'interaction'],
  );
  const motionEasings = extractFromSections(
    sections,
    /(cubic-bezier\([^)]+\))/gi,
    4,
    ['motion', 'interaction'],
  );
  return {
    palette,
    forbiddenColors: forbidden.colors,
    fonts: extractFonts(sections, raw),
    typeSizes: extractFromSections(sections, /\b(\d+(?:\.\d+)?(?:px|rem))\b/g, 12, ['typography']),
    radii: extractFromSections(
      sections,
      /(?:rounded?|radius)[^.\n]{0,32}?(\d+(?:\.\d+)?(?:px|rem))/gi,
      10,
    ),
    spacing: extractFromSections(
      sections,
      /(?:padding|gap|spacing|margin|base unit)[^.\n]{0,48}?(\d+(?:\.\d+)?(?:px|rem))/gi,
      12,
      ['layout', 'overview'],
    ),
    breakpoints: breakpointMatches.length > 0 ? breakpointMatches : breakpointFallback,
    motion: uniqBy([...motionDurations, ...motionEasings], (value) => value.toLowerCase(), 8),
    forbiddenPatterns: forbidden.patterns,
    accessibilityRules: extractBullets(sections, ['accessibility'], 10),
    principles: extractBullets(sections, ['overview', 'visual_language'], 8),
  };
}
