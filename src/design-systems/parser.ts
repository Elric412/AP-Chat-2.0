/**
 * Markdown parsing and metadata inference for bundled design documents.
 *
 * The source Markdown is immutable reference data. Parsing never rewrites it:
 * every section keeps its exact body, the frontmatter stays intact, and the
 * raw document remains available through `body`.
 */

import type {
  DesignSystem,
  DesignSystemSection,
  DesignSystemSectionOutline,
  DesignSystemSectionRole,
  DesignSystemSummary,
  MetadataQuality,
} from '../types/design-systems';

export interface FrontmatterMeta {
  [key: string]: string;
}

export interface ParsedDesignDocument {
  meta: FrontmatterMeta;
  body: string;
  raw: string;
}

const FRONTMATTER_END = /\n---[ \t]*(?:\n|$)/;

/** Normalize BOM and line endings without changing any other character. */
export function normalizeMarkdown(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Parse simple YAML frontmatter. Malformed frontmatter is treated as absent. */
export function parseFrontmatter(raw: string): ParsedDesignDocument {
  const text = normalizeMarkdown(raw);
  const start = text.match(/^[ \t]*---[ \t]*\n/);
  if (!start) return { meta: {}, body: text, raw: text };
  const rest = text.slice(start[0].length);
  const end = rest.match(FRONTMATTER_END);
  if (!end || end.index === undefined) return { meta: {}, body: text, raw: text };

  const header = rest.slice(0, end.index);
  const body = rest.slice(end.index + end[0].length).replace(/^\n/, '');
  const meta: FrontmatterMeta = {};

  let currentKey: string | null = null;
  let currentList: string[] = [];
  const flushList = () => {
    if (currentKey && currentList.length > 0) meta[currentKey] = currentList.join(', ');
    currentList = [];
  };

  for (const line of header.split('\n')) {
    const keyValue = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (keyValue) {
      flushList();
      currentKey = keyValue[1].toLowerCase();
      const value = cleanScalar(keyValue[2]);
      if (value !== '') meta[currentKey] = value;
      continue;
    }
    const item = line.match(/^\s*-\s+(.+)$/);
    if (item && currentKey) {
      currentList.push(cleanScalar(item[1]));
    }
  }
  flushList();

  return { meta, body, raw: text };
}

function cleanScalar(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((part) => cleanScalar(part))
      .filter(Boolean)
      .join(', ');
  }
  return trimmed.replace(/^["']|["']$/g, '').trim();
}

function listValue(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

/** Stable id from a source path: `linear.app/DESIGN.md` -> `linear-app`. */
export function designSystemIdFromPath(sourcePath: string): string {
  const dir = sourcePath
    .replace(/\\/g, '/')
    .replace(/\/?(design|DESIGN)\.md$/i, '')
    .replace(/^src\/assets\/design-system-library\//, '')
    .replace(/^\/+|\/+$/g, '');
  const last = dir.split('/').filter(Boolean).pop() ?? 'design-system';
  return (
    last
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'design-system'
  );
}

const ACRONYMS = new Set(['ai', 'ml', 'ui', 'ux', 'bmw', 'ibm', 'nvidia', 'x', 'ios', 'mac', 'api', 'sdk', 'vr', 'ar']);

function titleCaseWords(input: string): string {
  return input
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const clean = word.replace(/[^a-zA-Z0-9.]/g, '');
      if (!clean) return '';
      if (ACRONYMS.has(clean.toLowerCase())) return clean.toUpperCase();
      return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
    })
    .filter(Boolean)
    .join(' ');
}

/** Derive a brand-ish display name without inventing provenance. */
export function inferDisplayName(sourcePath: string, meta: FrontmatterMeta): string {
  const declared = (meta.brandname || meta.brand || meta.name || '').trim();
  if (declared) {
    const stripped = declared
      .replace(/[-_\s]+(design[-_\s]*analysis|brand[-_\s]*guidelines|design[-_\s]*system|design[-_\s]*language).*$/i, '')
      .replace(/\s+design\b.*$/i, '')
      .trim();
    if (stripped) return titleCaseWords(stripped);
  }
  const dir = sourcePath
    .replace(/\\/g, '/')
    .replace(/\/?(design|DESIGN)\.md$/i, '')
    .split('/')
    .filter(Boolean)
    .pop() ?? 'Design System';
  return titleCaseWords(dir.replace(/\.(app|ai|com|io|dev)$/i, ''));
}

/** First meaningful paragraph in the body, used when no description is declared. */
export function firstParagraph(body: string): string {
  const withoutFrontmatter = body.replace(/^\s*---[\s\S]*?\n---\s*/, '');
  const blocks = withoutFrontmatter.split(/\n{2,}/);
  for (const block of blocks) {
    const text = block
      .split('\n')
      .filter((line) => !line.trim().startsWith('#') && !line.trim().startsWith('|') && !line.trim().startsWith('---'))
      .join(' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`>#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length >= 24) return text;
  }
  return '';
}

export function headingTitles(body: string): string[] {
  const titles: string[] = [];
  let fence: string | null = null;
  for (const line of body.split('\n')) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const match = line.match(/^(#{1,6})\s+(.*)$/);
    if (match) titles.push(match[2].trim());
  }
  return titles;
}

export function hashContent(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) {
    h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16);
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

const ROLE_MATCHERS: ReadonlyArray<{ role: DesignSystemSectionRole; re: RegExp }> = [
  { role: 'anti_patterns', re: /\b(do'?s? (and|&) don'?ts?|don'?ts?|anti[- ]?patterns?|avoid|reject|mistakes|pitfalls)\b/i },
  { role: 'accessibility', re: /\b(accessibility|a11y|contrast|focus|keyboard|screen reader)\b/i },
  { role: 'responsive', re: /\b(responsive|breakpoints?|mobile|tablet|touch targets?)\b/i },
  { role: 'motion', re: /\b(motion|animation|transitions?|easing|springs?|reduced motion)\b/i },
  { role: 'surface_depth', re: /\b(elevation|depth|shadows?|surfaces?|layering)\b/i },
  { role: 'typography', re: /\b(typography|type ?scale|fonts?|type system)\b/i },
  { role: 'color', re: /\b(colou?rs?|palette|tints?|tokens?)\b/i },
  { role: 'components', re: /\b(components?|buttons?|inputs?|cards?|navigation|forms?|states?)\b/i },
  { role: 'layout', re: /\b(layout|spacing|grid|container|whitespace|density)\b/i },
  { role: 'interaction', re: /\b(interactions?|micro[- ]?interactions?|behaviou?r|gestures?)\b/i },
  { role: 'examples', re: /\b(examples?|usage|implementation|iteration|agent prompt|recipe)\b/i },
  { role: 'visual_language', re: /\b(visual (theme|language|identity)|atmosphere|aesthetic|brand context|design philosophy)\b/i },
  { role: 'overview', re: /\b(overview|introduction|principles|priority order|brand context|how to use)\b/i },
];

export function classifySectionRole(title: string, content = ''): DesignSystemSectionRole {
  const haystack = `${title}\n${content.slice(0, 600)}`;
  for (const matcher of ROLE_MATCHERS) {
    if (matcher.re.test(title)) return matcher.role;
  }
  for (const matcher of ROLE_MATCHERS) {
    if (matcher.re.test(haystack)) return matcher.role;
  }
  return 'other';
}

function slugTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  );
}

/**
 * Split Markdown into sections at ATX headings. Fenced code blocks are never
 * split. Repeated titles get stable `-2`, `-3` suffixes in source order.
 */
export function parseSections(body: string): DesignSystemSection[] {
  const lines = body.split('\n');
  const sections: DesignSystemSection[] = [];
  const headingPath: string[] = [];
  let current: { title: string; path: string[]; startLine: number; level: number } | null = null;
  let fence: string | null = null;
  let preamble: string[] = [];

  const flush = (endLine: number) => {
    if (!current) {
      const content = preamble.join('\n').trim();
      if (!content) return;
      sections.push({
        id: 'overview',
        title: 'Overview',
        headingPath: ['Overview'],
        role: 'overview',
        estimatedTokens: estimateTokens(content),
        content,
      });
      return;
    }
    const content = lines.slice(current.startLine + 1, endLine).join('\n').trim();
    if (!content && current.level === 1) return;
    const base = slugTitle(current.title);
    const existing = new Set(sections.map((section) => section.id));
    let id = base;
    let counter = 2;
    while (existing.has(id)) {
      id = `${base}-${counter}`;
      counter += 1;
    }
    sections.push({
      id,
      title: current.title,
      headingPath: [...current.path, current.title],
      role: classifySectionRole(current.title, content),
      estimatedTokens: estimateTokens(content),
      content,
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (!heading) continue;
    const level = heading[1].length;
    while (headingPath.length >= level) headingPath.pop();
    flush(index);
    current = { title: heading[2].trim(), path: [...headingPath], startLine: index, level };
    headingPath.push(heading[2].trim());
    preamble = [];
  }
  flush(lines.length);

  if (sections.length === 0) {
    const content = body.trim();
    if (content) {
      sections.push({
        id: 'overview',
        title: 'Overview',
        headingPath: ['Overview'],
        role: 'overview',
        estimatedTokens: estimateTokens(content),
        content,
      });
    }
  }
  return sections;
}

export function outlineOf(sections: DesignSystemSection[]): DesignSystemSectionOutline[] {
  return sections.map(({ content: _content, ...outline }) => outline);
}

const TAG_STOPWORDS = new Set([
  'design', 'system', 'language', 'analysis', 'brand', 'guidelines', 'style', 'website',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your',
]);

export function inferTags(meta: FrontmatterMeta, headings: string[], sections: DesignSystemSection[]): string[] {
  const tags = new Set<string>(listValue(meta.tags));
  for (const tag of listValue(meta.aliases)) {
    if (tag.includes('.')) tags.add(tag);
  }
  if (meta.category) tags.add(meta.category.toLowerCase());
  for (const role of new Set(sections.map((section) => section.role))) {
    if (role !== 'other' && role !== 'overview') tags.add(role.replace(/_/g, '-'));
  }
  if (headings.some((heading) => /dark mode|dark theme|dark canvas/i.test(heading))) tags.add('dark-mode');
  if (headings.some((heading) => /light mode|light theme/i.test(heading))) tags.add('light-mode');
  for (const heading of headings) {
    for (const word of heading.toLowerCase().split(/[^a-z0-9-]+/)) {
      if (word.length >= 4 && !TAG_STOPWORDS.has(word)) tags.add(word);
    }
  }
  return [...tags].slice(0, 14);
}

function qualityOf(meta: FrontmatterMeta): MetadataQuality {
  if (meta.name && meta.description) return 'declared';
  if (meta.name || meta.description || meta.category) return 'inferred';
  return 'minimal';
}

export function describeDesignSystemFromRaw(sourcePath: string, raw: string): DesignSystem {
  const { meta, body } = parseFrontmatter(raw);
  const sections = parseSections(body);
  const headings = headingTitles(body);
  const description = (meta.description || firstParagraph(body) || 'Bundled design reference document.').slice(0, 600);
  const id = designSystemIdFromPath(sourcePath);
  const dirBase = sourcePath.split('/').filter(Boolean).slice(-2, -1)[0] ?? '';
  const domainStem = dirBase.replace(/\.(app|ai|com|io|dev)$/i, '').replace(/[-_]/g, ' ');
  const displayName = inferDisplayName(sourcePath, meta);
  const aliases = [...new Set([
    ...listValue(meta.aliases),
    id,
    id.replace(/-/g, ''),
    domainStem,
    displayName.toLowerCase(),
  ].map((alias) => alias.trim().toLowerCase()).filter((alias) => alias.length >= 3))];
  return {
    id,
    name: displayName,
    description,
    source: 'bundled',
    sourcePath,
    ...(meta.sourceurl ? { sourceUrl: meta.sourceurl } : {}),
    ...(meta.attribution ? { attribution: meta.attribution } : {}),
    ...(meta.license ? { license: meta.license } : {}),
    ...(meta.version ? { version: meta.version } : {}),
    ...(meta.updatedat ? { updatedAt: meta.updatedat } : {}),
    ...(meta.category ? { category: meta.category.toLowerCase() } : {}),
    tags: inferTags(meta, headings, sections),
    aliases,
    brandName: displayName,
    summary: description.slice(0, 240),
    contentHash: hashContent(raw),
    metadataQuality: qualityOf(meta),
    sectionOutline: outlineOf(sections),
    sections,
  };
}

export function toSummary(ds: DesignSystem): DesignSystemSummary {
  const { sections: _sections, ...summary } = ds;
  return summary;
}
