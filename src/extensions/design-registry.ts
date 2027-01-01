/**
 * Design-system registry (shared infrastructure for Router B).
 *
 * A design system is visual constraint data, not a skill. The registry is a
 * pre-indexed view over the existing `design.md` library: identity, aliases,
 * filenames, provenance and what the system actually provides. The original
 * design document stays authoritative; this module never rewrites it and works
 * with plain `design.md` files that carry no extra metadata.
 */

import type {
  DesignCapabilityKind,
  DesignExplicitReference,
  DesignRegistryEntry,
} from '../types/extensions';
import type {
  DesignSystem,
  DesignSystemSummary,
} from '../types/design-systems';

const CAPABILITY_ROLE_MAP: Readonly<Record<string, DesignCapabilityKind>> = {
  overview: 'visual-language',
  visual_language: 'visual-language',
  color: 'typography-color',
  typography: 'typography-color',
  layout: 'layout',
  components: 'component-specs',
  interaction: 'motion',
  motion: 'motion',
  surface_depth: 'tokens',
  responsive: 'layout',
  accessibility: 'accessibility',
  anti_patterns: 'visual-language',
  examples: 'implementation-examples',
  other: 'visual-language',
};

const CODE_COMPONENT_RE = /\b(?:react|jsx|tsx|vue|svelte|shadcn|component\s+library|code\s+components?|tailwind\s+component|import\s+\{)\b/i;

function normalizeName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 .:/_-]+/g, '')
    .trim();
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Every name a user might type for this system, normalized where needed. */
export function designSystemAliases(ds: DesignSystemSummary): string[] {
  const dir = ds.sourcePath.replace(/\\/g, '/').split('/').filter(Boolean);
  const dirName = dir.length >= 2 ? dir[dir.length - 2] ?? '' : '';
  const file = dir[dir.length - 1] ?? 'DESIGN.md';
  const stem = dirName.replace(/\.(app|ai|com|io|dev)$/i, '');
  const raw = [
    ds.id,
    ds.name,
    ds.brandName ?? '',
    ...ds.aliases,
    dirName,
    stem,
    stem.replace(/[-_]/g, ' '),
    `${stem} design`,
    `${ds.name} design`,
    `${ds.id.replace(/-/g, ' ')} design`,
  ];
  const out = new Set<string>();
  for (const value of raw) {
    const normalized = normalizeName(value);
    if (normalized.length >= 2) out.add(normalized);
  }
  // Filenames are matched separately, but keep the path forms as aliases too.
  if (dirName) {
    for (const name of ['design.md', 'DESIGN.md', 'Design.md']) {
      out.add(normalizeName(`${dirName}/${name}`));
    }
  }
  void file;
  return [...out];
}

/** Classify what a system actually provides. Never claims components that are absent. */
export function classifyDesignCapabilities(
  ds: DesignSystemSummary,
  document?: DesignSystem,
): DesignCapabilityKind[] {
  const capabilities = new Set<DesignCapabilityKind>();
  const roles = new Set(ds.sectionOutline.map((section) => section.role));
  for (const role of roles) {
    const mapped = CAPABILITY_ROLE_MAP[role];
    if (mapped) capabilities.add(mapped);
  }
  const tagHay = `${ds.category ?? ''} ${ds.tags.join(' ')} ${ds.description} ${ds.summary}`.toLowerCase();
  if (/\b(?:token|variable|css custom propert)/.test(tagHay)) capabilities.add('tokens');
  if (/\b(?:font|typeface|typography|color|colour|palette)/.test(tagHay)) capabilities.add('typography-color');
  if (/\b(?:component|button|card|input|form)/.test(tagHay)) capabilities.add('component-specs');
  if (/\b(?:motion|animation|transition|easing)/.test(tagHay)) capabilities.add('motion');
  if (/\b(?:icon|logo|font file|asset)/.test(tagHay)) capabilities.add('assets-fonts-icons');
  if (/\b(?:accessib|wcag|contrast|a11y)/.test(tagHay)) capabilities.add('accessibility');
  if (document) {
    const content = document.sections.map((section) => section.content).join('\n');
    if (CODE_COMPONENT_RE.test(content) && roles.has('components')) capabilities.add('code-components');
    if (/\b```(?:css|scss|html)?\b/.test(content)) capabilities.add('implementation-examples');
  }
  return [...capabilities];
}

function providesCodeComponents(ds: DesignSystemSummary, capabilities: readonly DesignCapabilityKind[]): boolean {
  if (capabilities.includes('code-components')) return true;
  const hay = `${ds.description} ${ds.summary} ${(ds.tags ?? []).join(' ')}`.toLowerCase();
  return /\b(?:code components?|component library|react components?|shadcn|tailwind components?)\b/.test(hay);
}

function intendedProducts(ds: DesignSystemSummary): string[] {
  const hay = `${ds.category ?? ''} ${(ds.tags ?? []).join(' ')} ${ds.description}`.toLowerCase();
  const products: string[] = [];
  if (/\b(?:saas|dashboard|console|developer|dev\s*tool|product)\b/.test(hay)) products.push('product');
  if (/\b(?:marketing|landing|brand|portfolio)\b/.test(hay)) products.push('marketing');
  if (/\b(?:docs|documentation)\b/.test(hay)) products.push('docs');
  if (/\b(?:e-?commerce|shop|retail)\b/.test(hay)) products.push('ecommerce');
  if (/\b(?:mobile|ios|android)\b/.test(hay)) products.push('mobile');
  return products;
}

function frameworksFrom(ds: DesignSystemSummary, capabilities: readonly DesignCapabilityKind[]): string[] {
  const hay = `${ds.description} ${ds.summary} ${(ds.tags ?? []).join(' ')}`.toLowerCase();
  const frameworks: string[] = [];
  for (const framework of ['react', 'vue', 'svelte', 'tailwind', 'html', 'css']) {
    if (new RegExp(`\\b${framework}\\b`).test(hay)) frameworks.push(framework);
  }
  if (capabilities.includes('visual-language') && frameworks.length === 0) frameworks.push('framework-independent');
  return frameworks;
}

/** Build a searchable entry for one design system summary. */
export function buildDesignRegistryEntry(
  ds: DesignSystemSummary,
  document?: DesignSystem,
): DesignRegistryEntry {
  const capabilities = classifyDesignCapabilities(ds, document);
  const filenames = [
    ds.sourcePath,
    ds.sourcePath.toLowerCase(),
    `${ds.id}/DESIGN.md`,
    `${ds.id}/design.md`,
    'design.md',
    'DESIGN.md',
  ];
  return {
    id: ds.id,
    name: ds.name,
    aliases: designSystemAliases(ds),
    filenames: [...new Set(filenames)],
    sourcePath: ds.sourcePath,
    description: ds.description,
    philosophy: ds.summary,
    ...(ds.category ? { category: ds.category } : {}),
    tags: [...ds.tags],
    ...(ds.version ? { version: ds.version } : {}),
    provenance: {
      source: ds.source,
      contentHash: ds.contentHash,
      metadataQuality: ds.metadataQuality,
    },
    capabilities,
    providesCodeComponents: providesCodeComponents(ds, capabilities),
    intendedProducts: intendedProducts(ds),
    frameworks: frameworksFrom(ds, capabilities),
  };
}

/** Pre-index the whole catalog. */
export function buildDesignRegistry(
  catalog: readonly DesignSystemSummary[],
  documents?: ReadonlyMap<string, DesignSystem>,
): DesignRegistryEntry[] {
  return catalog.map((ds) => buildDesignRegistryEntry(ds, documents?.get(ds.id)));
}

interface AliasIndexEntry {
  alias: string;
  designSystemId: string;
  canonicalAlias: string;
  matchedBy: 'id' | 'alias' | 'filename';
}

function buildAliasIndex(registry: readonly DesignRegistryEntry[]): AliasIndexEntry[] {
  const out: AliasIndexEntry[] = [];
  for (const entry of registry) {
    for (const alias of new Set([normalizeName(entry.id), normalizeName(entry.name), ...entry.aliases])) {
      if (alias.length < 2) continue;
      out.push({
        alias,
        designSystemId: entry.id,
        canonicalAlias: alias,
        matchedBy: alias === normalizeName(entry.id) ? 'id' : 'alias',
      });
    }
    // Filename forms like "huly/design.md" are unambiguous and match first.
    for (const filename of new Set([
      normalizeName(entry.sourcePath),
      normalizeName(`${entry.id}/design.md`),
      normalizeName(`${entry.name}/design.md`),
    ])) {
      if (filename.length < 4) continue;
      out.push({ alias: filename, designSystemId: entry.id, canonicalAlias: filename, matchedBy: 'filename' });
    }
  }
  // Longest alias first so "linear app" wins over "linear".
  return out.sort((a, b) => b.alias.length - a.alias.length || a.alias.localeCompare(b.alias));
}

const DESIGN_CUE = /\b(?:design(?:\s+system|\s+language)?|style(?:\s+system)?|theme|aesthetic|look\s+and\s+feel|ui\s+system|visual\s+language)\b/i;
const DESIGN_VERB = /\b(?:use|using|apply|applying|follow|following|adopt|adopting|inspired\s+by|based\s+on|built\s+on|exactly\s+like|clone|replicate|copy)\b/i;

function clauseAround(text: string, index: number, length: number): string {
  let start = index;
  while (start > 0 && !/[.!?;\n]/.test(text[start - 1]!)) start -= 1;
  let end = index + length;
  while (end < text.length && !/[.!?;\n]/.test(text[end]!)) end += 1;
  return text.slice(start, end);
}

/**
 * Resolve explicit design-system references from natural language before any
 * semantic ranking. Handles canonical ids, display names, aliases, filenames,
 * case differences and `design.md named <Name>`.
 */
export function resolveExplicitDesignReferences(
  task: string,
  registryOrCatalog: readonly DesignRegistryEntry[] | readonly DesignSystemSummary[],
): DesignExplicitReference[] {
  const registry = registryOrCatalog.length > 0 && 'aliases' in registryOrCatalog[0]! && 'capabilities' in registryOrCatalog[0]!
    ? registryOrCatalog as readonly DesignRegistryEntry[]
    : buildDesignRegistry(registryOrCatalog as readonly DesignSystemSummary[]);
  const text = task.trim();
  if (!text) return [];
  const lower = text.toLowerCase();
  const positioned: Array<{ ref: DesignExplicitReference; pos: number }> = [];
  const pushRef = (ref: DesignExplicitReference, pos: number): void => {
    if (ref.status === 'resolved' && ref.designSystemId) {
      if (positioned.some((item) => item.ref.status === 'resolved' && item.ref.designSystemId === ref.designSystemId)) return;
    } else if (positioned.some((item) => item.ref.status === 'not-found' && item.ref.normalized === ref.normalized)) {
      return;
    }
    positioned.push({ ref, pos });
  };
  const aliasIndex = buildAliasIndex(registry);

  // 1. `design.md named Aurora` / `design.md called Aurora` / `Aurora design.md`.
  const namedRe = /\bdesign\.md\b[^.!?\n]{0,40}?\b(?:named|called|for|titled)\s+["'“]?([A-Za-z0-9][A-Za-z0-9 .&_-]{1,48}?)(?=["'”]|$|[,.!?\n]|\s+(?:for|in|to|with|and)\b)/gi;
  for (const match of text.matchAll(namedRe)) {
    const raw = (match[1] ?? '').trim();
    if (!raw) continue;
    const normalized = normalizeName(raw).replace(/[\s,]*(?:use|apply|follow|the|a|an)$/i, '').trim();
    if (!normalized) continue;
    const hit = aliasIndex.find((entry) => entry.alias === normalized || entry.alias === slug(normalized));
    pushRef(hit
      ? {
          raw,
          normalized,
          status: 'resolved',
          designSystemId: hit.designSystemId,
          matchedAlias: hit.canonicalAlias,
          matchedBy: 'named-document',
        }
      : { raw, normalized, status: 'not-found' }, match.index ?? 0);
  }
  const suffixRe = /["'“]([A-Za-z0-9][A-Za-z0-9 .&_-]{1,48})["'”]\s+design\.md\b|\b([A-Za-z0-9][A-Za-z0-9_-]{1,48})\s+design\.md\b/gi;
  const suffixStop = new Set(['use', 'apply', 'follow', 'the', 'this', 'our', 'a', 'an', 'open', 'read', 'see', 'from', 'per', 'in', 'named', 'design', 'my', 'your', 'existing']);
  for (const match of text.matchAll(suffixRe)) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (!raw || /^design$/i.test(raw) || suffixStop.has(raw.toLowerCase())) continue;
    const normalized = normalizeName(raw);
    const hit = aliasIndex.find((entry) => entry.alias === normalized);
    pushRef(hit
      ? { raw, normalized, status: 'resolved', designSystemId: hit.designSystemId, matchedAlias: hit.canonicalAlias, matchedBy: 'named-document' }
      : { raw, normalized, status: 'not-found' }, match.index ?? 0);
  }

  // 2. Alias/filename mentions inside a clause with a design cue.
  for (const alias of aliasIndex) {
    if (alias.alias.length < 2) continue;
    const escaped = alias.alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(lower)) !== null) {
      const index = match.index + match[1]!.length;
      const clause = clauseAround(lower, index, alias.alias.length);
      if (!DESIGN_CUE.test(clause)) continue;
      // "Use Huly" without any design object is not enough; require a design
      // cue and either the alias directly followed by design or a design verb.
      const after = lower.slice(index + alias.alias.length, index + alias.alias.length + 32);
      const direct = /^\s*(?:design(?:\s+system|\s+language)?|style(?:\s+system)?|theme|ui)\b/.test(after);
      if (!direct && !DESIGN_VERB.test(clause)) continue;
      // Avoid "Do not use X design" / "not X design": anti-targets are handled
      // by the router and must not resolve as positive references.
      if (/\b(?:not|no|don't|do\s+not|avoid|without|instead\s+of|rather\s+than|less\s+like)\b[^.!?]{0,24}$/.test(lower.slice(Math.max(0, index - 40), index))) continue;
      pushRef({
        raw: lower.slice(index, index + alias.alias.length),
        normalized: alias.alias,
        status: 'resolved',
        designSystemId: alias.designSystemId,
        matchedAlias: alias.canonicalAlias,
        matchedBy: alias.matchedBy,
      }, index);
      break;
    }
  }

  // Mention order defines primary vs supplementary when two systems appear.
  return positioned.sort((a, b) => a.pos - b.pos).map((item) => item.ref);
}
