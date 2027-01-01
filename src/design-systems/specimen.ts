/**
 * On-demand extraction of truthful visual tokens and catalog metadata
 * from bundled DESIGN.md documents. Never invents values absent from source.
 */

import type { DesignSystem, DesignSystemSummary } from '../types/design-systems';
import { normalizeMarkdown } from './parser';

export interface SpecimenColorToken {
  name: string;
  value: string;
  group: 'accent' | 'surface' | 'ink' | 'semantic' | 'other';
}

export interface SpecimenTypographyToken {
  role: string;
  fontFamily: string;
  fontSize?: string;
  fontWeight?: string;
  lineHeight?: string;
  letterSpacing?: string;
}

export interface SpecimenRadiusToken {
  name: string;
  value: string;
}

export interface DesignSpecimen {
  sourceKind: 'structured-yaml' | 'markdown-extracted' | 'none';
  colors: SpecimenColorToken[];
  typography: SpecimenTypographyToken[];
  radii: SpecimenRadiusToken[];
  fonts: string[];
}

const HEX_COLOR_RE = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
const FONT_DECL_RE = /font(?:-family)?\s*[:=]\s*["']?([A-Za-z][A-Za-z0-9 _,'"-]{2,64})/gi;

const UNIVERSAL_TAGS = new Set([
  'color',
  'surface-depth',
  'typography',
  'layout',
  'components',
  'responsive',
  'anti-patterns',
  'overview',
  'colors',
  'surface',
  'examples',
]);

const DISTINCTIVE_TAG_PRIORITY = [
  'dark-mode',
  'light-mode',
  'motion',
  'accessibility',
  'visual-language',
  'interaction',
  'accent',
  'hairlines',
];

function cleanQuotes(val: string): string {
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

function classifyColorGroup(name: string): SpecimenColorToken['group'] {
  const lower = name.toLowerCase();
  if (/(primary|brand|accent|volt|crimson|indigo|amber|coral|emerald)/.test(lower)) return 'accent';
  if (/(canvas|surface|bg|background|panel|well|card|elevated)/.test(lower)) return 'surface';
  if (/(ink|text|fg|foreground|heading|body|muted|subtle|caption)/.test(lower)) return 'ink';
  if (/(success|error|warning|danger|info|semantic|destructive|alert)/.test(lower)) return 'semantic';
  return 'other';
}

function isValidCssColor(value: string): boolean {
  const v = value.trim();
  return (
    /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v) ||
    /^rgba?\([^)]+\)$/i.test(v) ||
    /^hsla?\([^)]+\)$/i.test(v)
  );
}

function extractFrontmatterBlock(raw: string): string | null {
  const text = normalizeMarkdown(raw);
  const start = text.match(/^[ \t]*---[ \t]*\n/);
  if (!start) return null;
  const rest = text.slice(start[0].length);
  const end = rest.match(/\n---[ \t]*(?:\n|$)/);
  if (!end || end.index === undefined) return null;
  return rest.slice(0, end.index);
}

function parseYamlSpecimenBlocks(yaml: string): {
  colors: SpecimenColorToken[];
  typography: SpecimenTypographyToken[];
  radii: SpecimenRadiusToken[];
} {
  const colors: SpecimenColorToken[] = [];
  const typography: SpecimenTypographyToken[] = [];
  const radii: SpecimenRadiusToken[] = [];

  const lines = yaml.split('\n');
  let section: 'colors' | 'typography' | 'rounded' | null = null;
  let currentType: Partial<SpecimenTypographyToken> | null = null;

  const flushType = () => {
    if (currentType && currentType.role && currentType.fontFamily) {
      typography.push({
        role: currentType.role,
        fontFamily: currentType.fontFamily,
        fontSize: currentType.fontSize,
        fontWeight: currentType.fontWeight,
        lineHeight: currentType.lineHeight,
        letterSpacing: currentType.letterSpacing,
      });
    }
    currentType = null;
  };

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;

    // Top-level YAML key (no leading whitespace)
    const topMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (topMatch) {
      flushType();
      const key = topMatch[1].toLowerCase();
      if (key === 'colors' || key === 'typography' || key === 'rounded') {
        section = key;
      } else {
        section = null;
      }
      continue;
    }

    if (!section) continue;

    if (section === 'colors') {
      const m = line.match(/^\s{2}([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
      if (m) {
        const val = cleanQuotes(m[2]);
        if (isValidCssColor(val)) {
          colors.push({
            name: m[1],
            value: val,
            group: classifyColorGroup(m[1]),
          });
        }
      }
    } else if (section === 'rounded') {
      const m = line.match(/^\s{2}([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
      if (m) {
        const val = cleanQuotes(m[2]);
        if (val) radii.push({ name: m[1], value: val });
      }
    } else if (section === 'typography') {
      const roleMatch = line.match(/^\s{2}([A-Za-z0-9_.-]+)\s*:\s*$/);
      if (roleMatch) {
        flushType();
        currentType = { role: roleMatch[1] };
        continue;
      }
      if (currentType) {
        const propMatch = line.match(/^\s{4}([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
        if (propMatch) {
          const prop = propMatch[1];
          const val = cleanQuotes(propMatch[2]);
          if (prop === 'fontFamily') currentType.fontFamily = val;
          else if (prop === 'fontSize') currentType.fontSize = val;
          else if (prop === 'fontWeight') currentType.fontWeight = val;
          else if (prop === 'lineHeight') currentType.lineHeight = val;
          else if (prop === 'letterSpacing') currentType.letterSpacing = val;
        }
      }
    }
  }
  flushType();

  return { colors, typography, radii };
}

export function extractDesignSpecimen(ds: DesignSystem | null, raw: string | null): DesignSpecimen {
  if (!ds) {
    return { sourceKind: 'none', colors: [], typography: [], radii: [], fonts: [] };
  }

  const frontmatter = raw ? extractFrontmatterBlock(raw) : null;
  if (frontmatter) {
    const parsed = parseYamlSpecimenBlocks(frontmatter);
    if (parsed.colors.length > 0 || parsed.typography.length > 0 || parsed.radii.length > 0) {
      const fontSet = new Set<string>();
      for (const t of parsed.typography) {
        const primary = t.fontFamily.split(',')[0]?.trim().replace(/^["']|["']$/g, '');
        if (primary) fontSet.add(primary);
      }
      return {
        sourceKind: 'structured-yaml',
        colors: parsed.colors.slice(0, 24),
        typography: parsed.typography.slice(0, 8),
        radii: parsed.radii.slice(0, 10),
        fonts: [...fontSet].slice(0, 6),
      };
    }
  }

  const seenColors = new Set<string>();
  const colors: SpecimenColorToken[] = [];
  const fonts = new Set<string>();

  for (const section of ds.sections) {
    for (const match of section.content.matchAll(HEX_COLOR_RE)) {
      const hex = match[0].toLowerCase();
      if (!seenColors.has(hex)) {
        seenColors.add(hex);
        colors.push({ name: hex, value: hex, group: 'other' });
      }
    }
    for (const match of section.content.matchAll(FONT_DECL_RE)) {
      const font = match[1].split(',')[0]?.trim().replace(/^["']|["']$/g, '');
      if (font && !/^(inherit|initial|unset|none|system-ui|sans-serif|monospace)$/i.test(font)) {
        fonts.add(font);
      }
    }
  }

  if (colors.length === 0 && fonts.size === 0) {
    return { sourceKind: 'none', colors: [], typography: [], radii: [], fonts: [] };
  }

  return {
    sourceKind: 'markdown-extracted',
    colors: colors.slice(0, 18),
    typography: [],
    radii: [],
    fonts: [...fonts].slice(0, 6),
  };
}

export function getTotalEstimatedTokens(ds: DesignSystemSummary): number {
  return ds.sectionOutline.reduce((sum, s) => sum + s.estimatedTokens, 0);
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(tokens);
}

export function getSourceStem(sourcePath: string): string {
  const dir = sourcePath
    .replace(/\\/g, '/')
    .replace(/\/?(design|DESIGN)\.md$/i, '')
    .split('/')
    .filter(Boolean)
    .pop();
  return dir ?? sourcePath;
}

/**
 * Surfaces tags that differentiate systems first, falling back to remaining tags
 * only when no distinctive tags are present.
 */
export function getDistinctiveTags(ds: DesignSystemSummary, max = 3): string[] {
  const distinctive: string[] = [];
  for (const preferred of DISTINCTIVE_TAG_PRIORITY) {
    if (ds.tags.includes(preferred) && !distinctive.includes(preferred)) {
      distinctive.push(preferred);
    }
  }
  for (const tag of ds.tags) {
    if (!UNIVERSAL_TAGS.has(tag) && !distinctive.includes(tag) && tag.length >= 3) {
      distinctive.push(tag);
    }
  }
  if (distinctive.length < max) {
    for (const tag of ds.tags) {
      if (!distinctive.includes(tag)) distinctive.push(tag);
      if (distinctive.length >= max) break;
    }
  }
  return distinctive.slice(0, max);
}
