/**
 * Deterministic design-system router.
 *
 * The router answers one question: which design language, if any, belongs to
 * this task? It is pure, cheap and explainable. It never calls a model and
 * never guesses provenance. Every selection carries reason codes and a
 * confidence derived from evidence, not from an invented probability.
 */

import type {
  DesignApplicationMode,
  DesignIntent,
  DesignLoadScope,
  DesignOutcomeAggregate,
  DesignRecommendation,
  DesignRoutingResult,
  DesignSelection,
  DesignSurface,
  DesignSystemSectionRole,
  DesignSystemSettings,
  DesignSystemSummary,
  ProjectDesignContextSnapshot,
} from '../types/design-systems';
import { pickLearnedDefault } from './outcomes';
import { resolveExplicitDesignReferences } from '../extensions/design-registry';

export interface DesignRoutingOptions {
  settings?: DesignSystemSettings;
  /** Verified selection persisted for the current project/session. */
  projectDesign?: { id: string; contentHash?: string } | null;
  /** Explicit selection from the task UI. */
  explicitIds?: readonly string[];
  /** Systems excluded for this task only; hard exclusions that outrank automatic signals. */
  excludeIds?: readonly string[];
  /** Aggregated implementation outcomes; used only as a conservative generic-task default. */
  learnedOutcomes?: readonly DesignOutcomeAggregate[];
  /** Inspected project design infrastructure (framework, tokens, existing conventions). */
  projectContext?: ProjectDesignContextSnapshot;
}

function explicitApplicationMode(task: string, explicitCount: number): DesignApplicationMode {
  if (explicitCount > 1) return 'hybrid';
  if (INSPIRED_CUES_RE.test(task) && !EXACT_CUES_RE.test(task)) return 'inspired';
  return 'strict';
}

const EXACT_CUES = [
  'exactly', 'exact', 'clone', 'cloned', 'copy', 'copied', 'replicate', 'replica',
  'recreate', 'recreating', 'recreated', 'identical', 'match', 'matches', 'mirror',
  'same as', 'same look', 'pixel-perfect', 'pixel perfect', '1:1', '100%',
  'looks exactly like', 'look exactly like', 'build it like', 'based on',
  'use the design', 'use the style', 'use its design', 'use the system',
];
const INSPIRED_CUES = [
  'inspired by', 'inspired', 'inspiration', 'in the spirit of', 'in the style of',
  'styled after', 'feels like', 'feel like', 'just like', 'vibes', 'vibe',
  'flavored', 'flavour', 'flavor', 'flavor of', 'flavour of', 'energy', 'borrow from', 'borrow',
  'cues from', 'cue from', 'nod to', 'homage', 'riff on', 'loosely like',
  'similar to', 'a touch of', 'with some', 'like the', 'style of', 'more like',
  'along the lines of', 'aesthetic of', 'look and feel of',
];
const REFERENCE_CUES = [
  'api', 'sdk', 'integration', 'integrates', 'integrated with', 'we use', 'our issue tracker',
  'issue tracker api', 'our provider', 'database', 'service', 'company called', 'called',
  'competitor', 'compared with', 'compared to', 'documentation', 'docs', 'sso', 'oauth',
];
const COMBINE_CUES = ['combine', 'combining', 'mix', 'mixing', 'blend', 'blending', 'fuse', 'fusion', 'both', 'together'];

const DESIGN_WORDS = [
  'website', 'web site', 'web app', 'landing', 'dashboard', 'interface', 'ui', 'ux', 'frontend',
  'front-end', 'page', 'screen', 'layout', 'component', 'design', 'redesign', 'restyle',
  'theme', 'visual', 'mobile', 'responsive', 'admin panel', 'sidebar', 'modal', 'pricing',
  'billing page', 'saas', 'marketing site', 'portfolio', 'ecommerce', 'e-commerce', 'docs page',
  'checkout', 'storefront', 'settings page', 'login page', 'signup page', 'onboarding',
  'footer', 'navbar', 'header', 'form', 'button', 'card', 'table', 'dialog', 'dropdown', 'menu',
  'hero', 'hero section', 'banner', 'headline',
];
const STRONG_UI_TERMS = [
  'website', 'web site', 'web app', 'landing', 'dashboard', 'analytics dashboard',
  'admin panel', 'interface', 'ui', 'ux', 'frontend', 'front-end', 'settings screen',
  'settings page', 'pricing page', 'billing page', 'marketing site', 'portfolio',
  'redesign', 'restyle', 'design system', 'sidebar', 'homepage', 'hero', 'component library',
  'checkout page', 'checkout', 'docs page', 'mobile app', 'mobile ui', 'ecommerce', 'e-commerce',
  'storefront', 'online store', 'shopping cart', 'login page', 'signup page', 'onboarding',
];
const NON_DESIGN_WORDS = [
  'sql', 'query', 'database', 'migration', 'postgres', 'backend', 'endpoint', 'server', 'api route',
  'schema', 'algorithm', 'unit test', 'debug', 'refactor', 'compile', 'deploy', 'cron',
  'auth', 'jwt', 'etl', 'pipeline', 'terraform', 'docker', 'queue worker', 'worker',
];
const BUILD_VERBS = ['build', 'create', 'design', 'make', 'redesign', 'restyle', 'improve', 'implement', 'develop', 'ship', 'draft', 'style', 'add', 'extend', 'update', 'change', 'convert', 'wire', 'prototype'];

function compileCueRegex(cues: readonly string[]): RegExp {
  const parts = cues
    .map((cue) => cue.trim())
    .filter(Boolean)
    .map((needle) => escapeRegExp(needle).replace(/\\ /g, '\\s+'));
  return new RegExp(`(^|[^a-z0-9])(?:${parts.join('|')})(?=$|[^a-z0-9])`, 'i');
}

function compilePhraseRegex(phrase: string): RegExp {
  return new RegExp(`\\b${escapeRegExp(phrase)}\\b`, 'i');
}

const EXACT_CUES_RE = compileCueRegex(EXACT_CUES);
const INSPIRED_CUES_RE = compileCueRegex(INSPIRED_CUES);
const REFERENCE_CUES_RE = compileCueRegex(REFERENCE_CUES);
const DESIGN_WORD_RES = DESIGN_WORDS.map(compilePhraseRegex);
const STRONG_UI_TERMS_RE = new RegExp(`\\b(?:${STRONG_UI_TERMS.map(escapeRegExp).join('|')})\\b`, 'i');
const NON_DESIGN_WORD_RES = NON_DESIGN_WORDS.map(compilePhraseRegex);
const BUILD_VERBS_RE = new RegExp(`\\b(?:${BUILD_VERBS.join('|')})\\w*\\b`);

const ROLE_ORDER: DesignSystemSectionRole[] = [
  'overview', 'visual_language', 'color', 'typography', 'layout', 'components',
  'interaction', 'surface_depth', 'motion', 'responsive', 'accessibility', 'anti_patterns', 'examples', 'other',
];

const SURFACE_ROLES: Record<DesignSurface, DesignSystemSectionRole[]> = {
  landing: ['overview', 'visual_language', 'color', 'typography', 'layout', 'components', 'motion', 'responsive', 'accessibility', 'anti_patterns'],
  dashboard: ['overview', 'layout', 'color', 'typography', 'components', 'interaction', 'accessibility', 'anti_patterns'],
  docs: ['overview', 'typography', 'layout', 'components', 'color', 'accessibility', 'anti_patterns'],
  ecommerce: ['overview', 'visual_language', 'color', 'typography', 'layout', 'components', 'responsive', 'accessibility', 'anti_patterns'],
  portfolio: ['overview', 'visual_language', 'typography', 'color', 'layout', 'motion', 'responsive', 'anti_patterns'],
  settings: ['overview', 'layout', 'typography', 'components', 'interaction', 'accessibility', 'color', 'anti_patterns'],
  mobile: ['overview', 'responsive', 'layout', 'components', 'interaction', 'accessibility', 'motion', 'anti_patterns'],
  component: ['overview', 'components', 'interaction', 'typography', 'color', 'accessibility', 'anti_patterns'],
  general_ui: ['overview', 'visual_language', 'color', 'typography', 'layout', 'components', 'responsive', 'accessibility', 'anti_patterns'],
};

const ANCHOR_ROLES: DesignSystemSectionRole[] = ['overview', 'visual_language', 'color', 'typography', 'anti_patterns'];

interface BrandMention {
  designSystem: DesignSystemSummary;
  alias: string;
  intent: 'exact' | 'inspired' | 'reference' | 'anti';
  partialAxes: DesignSystemSectionRole[];
  confidence: number;
  /** True when the clause carries a real design or reference cue, not a bare name match. */
  cued: boolean;
  /** True when matched via bounded edit-distance typo recovery under an explicit cue. */
  fuzzyMatch?: boolean;
  /** Character offset of the first match in the task text. */
  position: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Remove code, blockquotes and quoted spans before brand detection. */
export function sanitizeForIntent(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/"[^"\n]{0,120}"/g, ' ')
    .replace(/“[^”\n]{0,120}”/g, ' ');
}

function aliasesFor(ds: DesignSystemSummary): string[] {
  const dirBase = ds.sourcePath.split('/').filter(Boolean).slice(-2, -1)[0] ?? '';
  const domainStem = dirBase.replace(/\.(app|ai|com|io|dev)$/i, '');
  return [...new Set([
    ...ds.aliases,
    ds.brandName ?? '',
    ds.name,
    ds.id,
    ds.id.replace(/-/g, ' '),
    domainStem,
    domainStem.replace(/[-_]/g, ' '),
  ]
    .map((alias) => alias.trim().toLowerCase())
    .filter((alias) => alias.length >= 3))];
}

function clauseAround(text: string, index: number, length: number): string {
  let start = index;
  while (start > 0 && !/[.!?;\n]/.test(text[start - 1])) start -= 1;
  let end = index + length;
  while (end < text.length && !/[.!?;\n]/.test(text[end])) end += 1;
  return text.slice(start, end).toLowerCase();
}

function segmentAround(
  text: string,
  index: number,
  length: number,
  knownAliases: ReadonlySet<string>,
): string {
  let start = index;
  while (start > 0 && !/[.!?;\n]/.test(text[start - 1])) start -= 1;
  let end = index + length;
  while (end < text.length && !/[.!?;\n]/.test(text[end])) end += 1;
  const before = text.slice(start, index);
  const after = text.slice(index + length, end);
  let left = before;
  const beforeBreaks = /\b(?:and|but|while|with)\b|[,;]/gi;
  let match: RegExpExecArray | null;
  while ((match = beforeBreaks.exec(before)) !== null) {
    if (before.slice(match.index + match[0].length).trim() === '') {
      left = before.slice(match.index + match[0].length);
    }
  }
  let right = after;
  const afterBreaks = /\b(?:and|but|while|with)\b|[,;]/gi;
  while ((match = afterBreaks.exec(after)) !== null) {
    const token = match[0].toLowerCase();
    const following = after.slice(match.index + match[0].length).trimStart();
    const nextWord = /^[a-z0-9-]+/i.exec(following)?.[0].toLowerCase() ?? '';
    // "and layout" stays in the same axis list; "and Vercel" starts the
    // next brand's segment. Contrast words always end the segment.
    if (token === 'but' || token === 'while' || knownAliases.has(nextWord)) {
      right = after.slice(0, match.index);
      break;
    }
  }
  return `${left}${text.slice(index, index + length)}${right}`.toLowerCase();
}

interface CompiledAlias {
  alias: string;
  escaped: string;
  isAscii: boolean;
  matchRe: RegExp;
  singleWord: boolean;
  styleRe?: RegExp;
  buildLikeRe?: RegExp;
  usesRe?: RegExp;
  antiRe?: RegExp;
}

interface CompiledCatalogEntry {
  designSystem: DesignSystemSummary;
  aliases: CompiledAlias[];
  singleWordAliases: string[];
}

interface CompiledCatalog {
  length: number;
  knownAliases: Set<string>;
  entries: CompiledCatalogEntry[];
}

// Cache compiled regexes per catalog array instance to avoid rebuilding them on every route call.
const catalogCache = new WeakMap<readonly DesignSystemSummary[], CompiledCatalog>();

function isAsciiString(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function compiledCatalogFor(catalog: readonly DesignSystemSummary[]): CompiledCatalog {
  const cached = catalogCache.get(catalog);
  if (cached && cached.length === catalog.length) return cached;
  const knownAliases = new Set<string>();
  const entries: CompiledCatalogEntry[] = [];
  for (const ds of catalog) {
    const rawAliases = aliasesFor(ds);
    const aliases: CompiledAlias[] = [];
    const singleWordAliases: string[] = [];
    for (const alias of rawAliases) {
      knownAliases.add(alias);
      const escaped = escapeRegExp(alias);
      const singleWord = /^[a-z]{5,18}$/.test(alias);
      if (singleWord) singleWordAliases.push(alias);
      aliases.push({
        alias,
        escaped,
        isAscii: isAsciiString(alias),
        matchRe: new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'gi'),
        singleWord,
      });
    }
    entries.push({ designSystem: ds, aliases, singleWordAliases });
  }
  const compiled: CompiledCatalog = { length: catalog.length, knownAliases, entries };
  catalogCache.set(catalog, compiled);
  return compiled;
}

function hasAliasStyleCue(clause: string, entry: CompiledAlias): boolean {
  entry.styleRe ??= new RegExp(
    `(^|[^a-z0-9])${entry.escaped}\\s*-?\\s*(?:style|styled|like|inspired|vibes?|aesthetic|flavou?r)\\b`,
    'i',
  );
  if (entry.styleRe.test(clause)) return true;
  if (REFERENCE_CUES_RE.test(clause)) return false;
  entry.buildLikeRe ??= new RegExp(
    `\\b(?:build|create|design|make|redesign|restyle|style)\\b[^.!?]{0,48}\\b(?:just\\s+)?like\\s+${entry.escaped}\\b`,
    'i',
  );
  return entry.buildLikeRe.test(clause);
}

function usesAlias(clause: string, entry: CompiledAlias): boolean {
  entry.usesRe ??= new RegExp(
    `\\b(?:use|using|follows?|following|adopt|adopting)\\b[^.!?]{0,60}\\b${entry.escaped}\\b`,
    'i',
  );
  return entry.usesRe.test(clause);
}

function detectAxis(clause: string): DesignSystemSectionRole[] {
  const axes: DesignSystemSectionRole[] = [];
  if (/\b(typograph\w*|typeface|fonts?|type scale)\b/.test(clause)) axes.push('typography');
  if (/\b(colou?rs?|palette|accent)\b/.test(clause)) axes.push('color');
  if (/\b(layout|grid|spacing|density|whitespace)\b/.test(clause)) axes.push('layout');
  if (/\b(motion|animation|animations|transitions?|easing|springs?)\b/.test(clause)) axes.push('motion');
  if (/\b(components?|buttons?|cards?|inputs?|forms?)\b/.test(clause)) axes.push('components');
  if (/\b(elevation|shadows?|depth|borders?|surfaces?|glass|blur)\b/.test(clause)) axes.push('surface_depth');
  if (/\b(interactions?|hover|focus states?|active states?|micro[- ]interactions?)\b/.test(clause)) axes.push('interaction');
  if (/\b(visual language|radii|border radius|corners?|aesthetic|mood)\b/.test(clause)) axes.push('visual_language');
  if (/\b(accessib\w*|a11y|contrast|focus|screen readers?)\b/.test(clause)) axes.push('accessibility');
  if (/\b(responsive|breakpoints?|mobile|tablet|touch targets?)\b/.test(clause)) axes.push('responsive');
  if (/\b(anti[- ]patterns?|don'?ts?)\b/.test(clause)) axes.push('anti_patterns');
  return axes;
}

function filterRequestedAxes(clause: string, axes: DesignSystemSectionRole[]): DesignSystemSectionRole[] {
  const kept: Partial<Record<DesignSystemSectionRole, RegExp>> = {
    color: /\bkeep\b[^.!?]{0,40}\b(colou?r|palette|accent)/,
    typography: /\bkeep\b[^.!?]{0,40}\b(typograph\w*|fonts?|typeface)/,
    layout: /\bkeep\b[^.!?]{0,40}\b(layout|grid|spacing|density)/,
    motion: /\bkeep\b[^.!?]{0,40}\b(motion|animation|transitions?|easing)/,
    components: /\bkeep\b[^.!?]{0,40}\b(components?|buttons?|cards?|inputs?)/,
    surface_depth: /\bkeep\b[^.!?]{0,40}\b(elevation|shadows?|depth|borders?|surfaces?)/,
    interaction: /\bkeep\b[^.!?]{0,40}\b(interactions?|hover|focus states?)/,
    visual_language: /\bkeep\b[^.!?]{0,40}\b(visual language|radii|border radius|corners?)/,
    accessibility: /\bkeep\b[^.!?]{0,40}\b(accessib\w*|contrast|focus)/,
    responsive: /\bkeep\b[^.!?]{0,40}\b(responsive|breakpoints?|mobile|tablet)/,
  };
  return axes.filter((axis) => !kept[axis]?.test(clause));
}

function isAntiTarget(clause: string, entry: CompiledAlias): boolean {
  entry.antiRe ??= new RegExp(
    `(?:\\bnot\\b(?!\\s+(?:only|just|merely)\\b)|\\bno\\b|less like|avoid|without|instead of|rather than|don'?t use|do not use)[^.!?]{0,32}\\b${entry.escaped}\\b`,
    'i',
  );
  return entry.antiRe.test(clause);
}

const FUZZY_SKIP_WORDS = new Set([
  'design', 'system', 'styles', 'style', 'styled', 'exact', 'exactly', 'clone',
  'build', 'create', 'make', 'page', 'pages', 'layout', 'color', 'colors',
  'colour', 'colours', 'fonts', 'brand', 'brands', 'mobile', 'table', 'tables',
  'cards', 'modal', 'forms', 'clean', 'light', 'dark', 'theme', 'modern',
  'minimal', 'simple', 'linear', 'cursor',
]);

function boundedLevenshtein(a: string, b: string, maxDist = 1): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = curr;
  }
  return prev[b.length];
}

function collectBrandMentions(text: string, catalog: readonly DesignSystemSummary[]): BrandMention[] {
  const mentions: BrandMention[] = [];
  const lower = text.toLowerCase();
  const compiled = compiledCatalogFor(catalog);
  const { knownAliases, entries } = compiled;
  const axisCueFor = (clause: string, axisClause: string): DesignSystemSectionRole[] => {
    const axes = filterRequestedAxes(clause, detectAxis(axisClause));
    if (axes.length > 0 && axes.length < 3 && !/\b(design system|design language|whole|entire|everything)\b/.test(clause)) {
      return axes;
    }
    return [];
  };
  const rank = { anti: 4, exact: 3, inspired: 2, reference: 1 } as const;
  for (const entry of entries) {
    const ds = entry.designSystem;
    let best: BrandMention | null = null;
    for (const aliasEntry of entry.aliases) {
      if (aliasEntry.isAscii && !lower.includes(aliasEntry.alias)) continue;
      const re = aliasEntry.matchRe;
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(lower)) !== null) {
        const index = match.index;
        const clause = clauseAround(lower, index, aliasEntry.alias.length);
        const axisClause = segmentAround(lower, index, aliasEntry.alias.length, knownAliases);
        const anti = isAntiTarget(clause, aliasEntry);
        let intent: BrandMention['intent'] = 'reference';
        let confidence = 0.5;
        let partialAxes: DesignSystemSectionRole[] = [];
        let cued = false;
        if (anti) {
          intent = 'anti';
          confidence = 0.9;
          cued = true;
        } else if (EXACT_CUES_RE.test(clause)) {
          intent = 'exact';
          confidence = 0.96;
          // Axis-specific constraints ("Apple typography, keep our colors") stay narrow.
          partialAxes = axisCueFor(clause, axisClause);
          if (partialAxes.length > 0) confidence = 0.88;
          cued = true;
        } else if (INSPIRED_CUES_RE.test(clause) || hasAliasStyleCue(clause, aliasEntry)) {
          intent = 'inspired';
          confidence = 0.74;
          partialAxes = axisCueFor(clause, axisClause);
          cued = true;
        } else if (REFERENCE_CUES_RE.test(clause)) {
          intent = 'reference';
          confidence = 0.7;
          cued = true;
        } else if (usesAlias(clause, aliasEntry)) {
          intent = 'exact';
          confidence = 0.9;
          partialAxes = axisCueFor(clause, axisClause);
          cued = true;
        } else {
          intent = 'reference';
          confidence = 0.5;
          cued = false;
        }
        if (!best || rank[intent] > rank[best.intent] || (rank[intent] === rank[best.intent] && (cued !== best.cued ? cued : confidence > best.confidence))) {
          best = { designSystem: ds, alias: aliasEntry.alias, intent, partialAxes, confidence, cued, position: index };
        }
      }
    }
    if (best) mentions.push(best);
  }

  // Safe typo recovery only for strongly cued clauses and longer single-word aliases.
  if (mentions.every((m) => m.intent === 'reference' && !m.cued)) {
    const mentionedIds = new Set(mentions.map((m) => m.designSystem.id));
    const wordMatches = [...lower.matchAll(/\b[a-z]{5,18}\b/g)];
    for (const wm of wordMatches) {
      const token = wm[0];
      if (FUZZY_SKIP_WORDS.has(token) || knownAliases.has(token)) continue;
      const index = wm.index ?? 0;
      const clause = clauseAround(lower, index, token.length);
      const exactCue = EXACT_CUES_RE.test(clause);
      const inspiredCue = INSPIRED_CUES_RE.test(clause);
      if (!exactCue && !inspiredCue) continue;
      for (const entry of entries) {
        const ds = entry.designSystem;
        if (mentionedIds.has(ds.id)) continue;
        const hit = entry.singleWordAliases.find((alias) => boundedLevenshtein(token, alias, 1) === 1);
        if (!hit) continue;
        const axisClause = segmentAround(lower, index, token.length, knownAliases);
        const partialAxes = axisCueFor(clause, axisClause);
        mentionedIds.add(ds.id);
        mentions.push({
          designSystem: ds,
          alias: hit,
          intent: exactCue ? 'exact' : 'inspired',
          partialAxes,
          confidence: exactCue ? 0.84 : 0.68,
          cued: true,
          fuzzyMatch: true,
          position: index,
        });
        break;
      }
    }
  }
  return mentions;
}

export function detectSurface(text: string): DesignSurface | null {
  const lower = text.toLowerCase();
  if (/\b(dashboard|analytics|admin panel|admin|metrics|console)\b/.test(lower)) return 'dashboard';
  if (/\b(e-?commerce|shop|store|product page|checkout)\b/.test(lower)) return 'ecommerce';
  if (/\b(landing|marketing site|homepage|hero|saas|pricing page)\b/.test(lower)) return 'landing';
  if (/\b(docs?|documentation|developer portal)\b/.test(lower)) return 'docs';
  if (/\b(portfolio|agency site|showcase)\b/.test(lower)) return 'portfolio';
  if (/\b(settings|preferences|account page|billing page|admin form)\b/.test(lower)) return 'settings';
  if (/\b(mobile|responsive|tablet|touch)\b/.test(lower)) return 'mobile';
  if (/\b(component|button|modal|dialog|dropdown|form field|card|sidebar|navbar|footer|header|menu|table|form)\b/.test(lower)) return 'component';
  if (/\b(website|web site|web app|interface|ui|ux|frontend|front-end|page|screen|layout|redesign|restyle)\b/.test(lower)) return 'general_ui';
  return null;
}

const SURFACE_PATTERNS: ReadonlyArray<{ surface: DesignSurface; re: RegExp }> = [
  { surface: 'dashboard', re: /\b(dashboard|analytics|admin panel|admin|metrics|console)\b/ },
  { surface: 'ecommerce', re: /\b(e-?commerce|shop|store|product page|checkout)\b/ },
  { surface: 'landing', re: /\b(landing|marketing site|homepage|hero|saas|pricing page)\b/ },
  { surface: 'docs', re: /\b(docs?|documentation|developer portal)\b/ },
  { surface: 'portfolio', re: /\b(portfolio|agency site|showcase)\b/ },
  { surface: 'settings', re: /\b(settings|preferences|account page|billing page|admin form)\b/ },
  { surface: 'mobile', re: /\b(mobile|responsive|tablet|touch)\b/ },
  { surface: 'component', re: /\b(component|button|modal|dialog|dropdown|form field|card|sidebar|navbar|footer|header|menu|table|form)\b/ },
];

export function detectSecondarySurfaces(text: string, primary: DesignSurface | null): DesignSurface[] {
  if (!primary) return [];
  const lower = text.toLowerCase();
  const out: DesignSurface[] = [];
  for (const entry of SURFACE_PATTERNS) {
    if (entry.surface === primary) continue;
    if (entry.re.test(lower)) out.push(entry.surface);
    if (out.length >= 2) break;
  }
  return out;
}

const QUERY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'like', 'make',
  'build', 'create', 'design', 'page', 'app', 'web', 'site', 'look', 'feel',
  'style', 'styles', 'using', 'use', 'want', 'need', 'please', 'should', 'would',
]);

function queryKeywords(text: string): string[] {
  return [...new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length >= 4 && !QUERY_STOPWORDS.has(token)),
  )];
}

const RECOMMENDATION_MOOD_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  dark: ['dark', 'obsidian', 'noir', 'midnight', 'black', 'monochrome', 'sleek'],
  minimal: ['minimal', 'minimalist', 'clean', 'calm', 'restrained', 'quiet', 'sparse'],
  editorial: ['editorial', 'magazine', 'serif', 'broadsheet', 'publishing', 'typography'],
  developer: ['developer', 'dev', 'cli', 'terminal', 'api', 'docs', 'technical', 'engineering'],
  fintech: ['fintech', 'finance', 'payments', 'billing', 'banking', 'checkout', 'commerce'],
  warm: ['warm', 'organic', 'earthy', 'cream', 'crafted', 'friendly'],
  bold: ['bold', 'high-contrast', 'expressive', 'vivid', 'brutalist', 'dramatic'],
  spatial: ['spatial', 'glass', 'depth', 'elevation', 'translucent', '3d'],
};

/** Non-binding ranked recommendations for generic design tasks. Never auto-selected. */
export function recommendDesignSystems(
  task: string,
  surface: DesignSurface | null,
  catalog: readonly DesignSystemSummary[],
  blockedIds: ReadonlySet<string> = new Set(),
  limit = 3,
  minScore = 1.8,
): DesignRecommendation[] {
  const keywords = queryKeywords(task);
  const expanded = new Set(keywords);
  for (const kw of keywords) {
    for (const [key, syns] of Object.entries(RECOMMENDATION_MOOD_SYNONYMS)) {
      if (kw === key || syns.includes(kw)) {
        expanded.add(key);
        for (const syn of syns) expanded.add(syn);
      }
    }
  }
  const surfaceTokens = surface ? surface.replace(/_/g, ' ').split(/\s+/) : [];
  const scored: DesignRecommendation[] = [];

  for (const ds of catalog) {
    if (blockedIds.has(ds.id)) continue;
    const haystack = [
      ds.name,
      ds.category ?? '',
      ds.description,
      ds.summary,
      ...(ds.tags ?? []),
    ].join(' ').toLowerCase();
    const matchedTerms = new Set<string>();
    let score = 0;

    for (const kw of keywords) {
      if (ds.category?.toLowerCase().includes(kw)) {
        score += 3;
        matchedTerms.add(kw);
      } else if (ds.tags.some((tag) => tag.toLowerCase().includes(kw))) {
        score += 2.5;
        matchedTerms.add(kw);
      } else if (haystack.includes(kw)) {
        score += 1.25;
        matchedTerms.add(kw);
      }
    }
    for (const syn of expanded) {
      if (keywords.includes(syn)) continue;
      if (haystack.includes(syn)) {
        score += 0.6;
        if (matchedTerms.size < 4) matchedTerms.add(syn);
      }
    }
    for (const st of surfaceTokens) {
      if (st.length >= 4 && haystack.includes(st)) {
        score += 1.2;
        if (matchedTerms.size < 4) matchedTerms.add(st);
      }
    }
    if (score >= minScore && matchedTerms.size > 0) {
      scored.push({
        id: ds.id,
        name: ds.name,
        ...(ds.category ? { category: ds.category } : {}),
        score: Math.round(score * 100) / 100,
        matchedTerms: [...matchedTerms].slice(0, 4),
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}

const DELEGATED_SELECTION_CUE =
  /\b(?:select|choose|pick|decide(?:\s+on)?)\b[^.!?\n]{0,80}\b(?:design\s+system|design\s+language|style\s+system)\b|\b(?:choose|select|pick)\b[^.!?\n]{0,40}\bone\b[^.!?\n]{0,30}\b(?:from|in) the library\b|\b(?:select|choose|pick)\b[^.!?\n]{0,30}\b(?:best|most suitable|suitable|appropriate|right)\b[^.!?\n]{0,40}\b(?:design|style)\b|\b(?:choose|select|pick|use)\b[^.!?\n]{0,30}\b(?:and apply|then apply)\b[^.!?\n]{0,40}\b(?:one\s+)?from\s+the\s+library\b/i;

const DELEGATED_SELECTION_QUERY_STRIP =
  /\b(?:please|select|choose|pick|decide on|decide|apply|use|the|best|most|suitable|appropriate|right|good|one|from|in|library|design\s+system|design\s+language|style\s+system|and|then|to|for|my|our|a|an|it|me|you|can|could|would|should)\b/gi;

function isDelegatedSelection(text: string): boolean {
  return DELEGATED_SELECTION_CUE.test(text);
}

/** Strip control verbs so the remaining words describe the actual UI task. */
function delegatedSelectionQuery(text: string): string {
  return text.replace(DELEGATED_SELECTION_QUERY_STRIP, ' ').replace(/[^a-z0-9-]+/gi, ' ').replace(/\s+/g, ' ').trim();
}

const BROAD_COVERAGE_TAGS = ['overview', 'color', 'typography', 'components', 'layout', 'responsive', 'accessibility', 'interaction'];

/**
 * Best general-purpose instruction set when the user delegated selection but
 * gave no visual direction. Deterministic and explainable: coverage and
 * metadata quality only, never an unbounded guess.
 */
function neutralDelegatedRanking(
  catalog: readonly DesignSystemSummary[],
  blocked: ReadonlySet<string>,
  surface: DesignSurface | null,
): DesignRecommendation[] {
  const scored: DesignRecommendation[] = [];
  for (const ds of catalog) {
    if (blocked.has(ds.id)) continue;
    const tags = new Set((ds.tags ?? []).map((tag) => tag.toLowerCase()));
    const coverage = BROAD_COVERAGE_TAGS.filter((tag) => tags.has(tag)).length;
    let score = coverage * 0.25;
    if (ds.metadataQuality === 'declared') score += 0.4;
    if (surface && surface !== 'general_ui') {
      const label = surface.replace('_', ' ');
      if (`${ds.category ?? ''} ${ds.description} ${ds.tags.join(' ')}`.toLowerCase().includes(label)) score += 0.6;
    }
    if (coverage >= 5) scored.push({
      id: ds.id,
      name: ds.name,
      ...(ds.category ? { category: ds.category } : {}),
      score: Math.round(score * 100) / 100,
      matchedTerms: ['broad-coverage'],
    });
  }
  return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

function isDesignTask(text: string): boolean {
  const lower = text.toLowerCase();
  let designHits = 0;
  for (const re of DESIGN_WORD_RES) {
    if (re.test(lower)) designHits += 1;
  }
  const strongUiHit = STRONG_UI_TERMS_RE.test(lower);
  const verbHit = BUILD_VERBS_RE.test(lower);
  const designCue = verbHit || /\b(feel|look|style|design|redesign|restyle|polish|animate)\b/.test(lower);
  let nonDesignHits = 0;
  for (const re of NON_DESIGN_WORD_RES) {
    if (re.test(lower)) nonDesignHits += 1;
  }
  if (designHits === 0 || !designCue) return false;
  if (nonDesignHits === 0) return true;
  // Full-stack requests that explicitly name a UI surface still need design routing.
  return strongUiHit && verbHit;
}

function selectionFor(
  ds: DesignSystemSummary,
  scope: DesignLoadScope,
  roles: DesignSystemSectionRole[] | null,
  reasonCodes: string[],
  confidence: number,
  extra?: {
    matchedAlias?: string;
    matchedAxes?: DesignSystemSectionRole[];
    fuzzyMatch?: boolean;
    taskText?: string;
    surface?: DesignSurface | null;
    secondarySurfaces?: DesignSurface[];
  },
): DesignSelection {
  const baseRoles = roles ?? [];
  const mergedRoles = new Set<DesignSystemSectionRole>(baseRoles);
  if (scope !== 'full' && extra?.secondarySurfaces?.length && !extra.matchedAxes?.length) {
    for (const sec of extra.secondarySurfaces) {
      for (const r of SURFACE_ROLES[sec].slice(0, 4)) mergedRoles.add(r);
    }
  }
  const ordered = [...mergedRoles];
  const keywords = extra?.taskText ? queryKeywords(extra.taskText) : [];
  const sectionReasons: Record<string, string[]> = {};

  const queryMatchScore = (title: string, headingPath: string[]) => {
    if (keywords.length === 0) return 0;
    const hay = `${title} ${headingPath.join(' ')}`.toLowerCase();
    let hits = 0;
    for (const kw of keywords) {
      if (hay.includes(kw)) hits += 1;
    }
    return hits;
  };

  const selected = ds.sectionOutline.filter((section) => {
    if (ordered.includes(section.role)) return true;
    if (scope === 'full' || (extra?.matchedAxes?.length ?? 0) > 0) return false;
    return queryMatchScore(section.title, section.headingPath) > 0;
  });
  const fallback = ds.sectionOutline.slice(0, Math.min(3, ds.sectionOutline.length));
  const list = selected.length > 0 ? selected : fallback;
  const sorted = [...list].sort((a, b) => {
    const qa = queryMatchScore(a.title, a.headingPath);
    const qb = queryMatchScore(b.title, b.headingPath);
    const ra = ordered.indexOf(a.role);
    const rb = ordered.indexOf(b.role);
    if (ra !== rb && ra !== -1 && rb !== -1) return ra - rb;
    if (qa !== qb) return qb - qa;
    if (ra !== rb) return (ra === -1 ? 99 : ra) - (rb === -1 ? 99 : rb);
    return ds.sectionOutline.indexOf(a) - ds.sectionOutline.indexOf(b);
  });

  for (const section of sorted) {
    const reasons: string[] = [];
    if (extra?.matchedAxes?.includes(section.role)) reasons.push(`axis:${section.role}`);
    else if (baseRoles.includes(section.role)) {
      reasons.push(extra?.surface ? `surface:${extra.surface}` : scope);
    }
    const qScore = queryMatchScore(section.title, section.headingPath);
    if (qScore > 0) reasons.push('query_match');
    if (reasons.length === 0) reasons.push(scope);
    sectionReasons[section.id] = reasons;
  }

  return {
    designSystemId: ds.id,
    confidence,
    reasonCodes,
    loadScope: scope,
    selectedSectionIds: sorted.map((section) => section.id),
    ...(extra?.matchedAlias ? { matchedAlias: extra.matchedAlias } : {}),
    ...(extra?.matchedAxes?.length ? { matchedAxes: extra.matchedAxes } : {}),
    ...(extra?.fuzzyMatch ? { fuzzyMatch: true } : {}),
    sectionReasons,
  };
}

function rolesFor(scope: DesignLoadScope, surface: DesignSurface | null): DesignSystemSectionRole[] | null {
  if (scope === 'full') return null;
  if (scope === 'anchor') return ANCHOR_ROLES;
  return SURFACE_ROLES[surface ?? 'general_ui'];
}

function enabledOf(settings: DesignSystemSettings, id: string): boolean {
  return !settings.disabledIds.includes(id);
}

/**
 * Route a task to zero, one or (only when explicitly requested) two design
 * systems. Deterministic for the same inputs.
 */
export function resolveDesignRoute(
  task: string,
  catalog: readonly DesignSystemSummary[],
  options: DesignRoutingOptions = {},
): DesignRoutingResult {
  const settings = options.settings ?? { mode: 'auto' as const, disabledIds: [], pinnedId: null, projectDefaultId: null };
  const raw = task.trim();
  const excluded: DesignRoutingResult['excluded'] = [];
  const stats = { catalogSize: catalog.length, matchedBrands: [] as string[], omittedSections: {} as Record<string, string[]> };
  const empty = (intent: DesignIntent, explanation: string, extra: Partial<DesignRoutingResult> = {}): DesignRoutingResult => ({
    intent,
    taskType: null,
    surface: null,
    selected: [],
    antiTargets: [],
    excluded,
    needsClarification: false,
    explanation,
    stats,
    ...extra,
  });

  if (!raw) return empty('none', 'No task text to route.');
  if (settings.mode === 'off') return empty('none', 'Design-system resolution is disabled in Extensions.');

  const lower = raw.toLowerCase();
  const sanitized = sanitizeForIntent(raw);
  const sanitizedLower = sanitized.toLowerCase();
  const surface = detectSurface(sanitizedLower);
  const secondarySurfaces = detectSecondarySurfaces(sanitizedLower, surface);
  const designTask = isDesignTask(sanitizedLower);
  const catalogById = new Map(catalog.map((ds) => [ds.id, ds]));
  const taskExcluded = new Set((options.excludeIds ?? []).map((id) => id.trim()).filter(Boolean));
  for (const id of taskExcluded) {
    if (catalogById.has(id)) excluded.push({ designSystemId: id, reason: 'excluded_for_task' });
  }
  const configuredFallbacks = () => {
    const out: Array<{
      ds: DesignSystemSummary;
      reason: 'user_pinned' | 'project_default' | 'learned_outcome';
      confidence: number;
      source: string;
    }> = [];
    const pinned = settings.pinnedId ? catalogById.get(settings.pinnedId) : undefined;
    if (pinned) out.push({ ds: pinned, reason: 'user_pinned', confidence: 0.9, source: 'pinned' });
    const projectDefault = settings.projectDefaultId ? catalogById.get(settings.projectDefaultId) : undefined;
    if (projectDefault && projectDefault.id !== pinned?.id) {
      out.push({ ds: projectDefault, reason: 'project_default', confidence: 0.8, source: 'project default' });
    }
    if (out.length === 0) {
      const learned = pickLearnedDefault(options.learnedOutcomes, catalog, (id) => enabledOf(settings, id) && !taskExcluded.has(id));
      if (learned) out.push({ ds: learned, reason: 'learned_outcome', confidence: 0.72, source: 'learned' });
    }
    return out;
  };

  if (/\b(no|without|don't use|do not use|avoid)\b[^.!?]{0,40}\b(bundled design|bundled brand systems?|design systems?|brand systems?|brand styles?|cloning(?: any)? brands?)\b|\boriginal design language\b/.test(sanitizedLower)) {
    return empty('none', 'The user asked for an original direction without bundled brand systems.', {
      taskType: designTask ? (surface ?? 'general_ui') : null,
      surface,
      ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
    });
  }

  // Explicit design references are parsed before semantic ranking. Canonical
  // ids, display names, aliases, filenames and `design.md named X` all resolve
  // here, case-insensitively. A named system that is not available is reported
  // clearly and never replaced by a different system.
  const registryRefs = resolveExplicitDesignReferences(raw, catalog);
  const registryResolvedIds = registryRefs
    .filter((ref) => ref.status === 'resolved' && ref.designSystemId)
    .map((ref) => ref.designSystemId as string)
    .filter((id, index, all) => all.indexOf(id) === index);
  const registryByName = new Map<string, string>();
  for (const ref of registryRefs) {
    if (ref.status === 'resolved' && ref.designSystemId) registryByName.set(ref.designSystemId, ref.matchedAlias ?? ref.normalized);
  }
  const explicitIdsInput = (options.explicitIds ?? []).length > 0
    ? options.explicitIds ?? []
    : registryResolvedIds;
  const registryNotFound = registryRefs.filter((ref) => ref.status === 'not-found');
  if (explicitIdsInput.length === 0 && registryNotFound.length > 0) {
    const names = registryNotFound.map((ref) => ref.raw).join(', ');
    return empty('explicit_not_found', `The user explicitly requested a design system named ${names}, but no design system with that name is available. No design system was loaded and no other system was substituted.`, {
      taskType: surface ?? 'general_ui',
      surface,
      ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
      needsClarification: true,
      explicitReferences: registryRefs,
      ...(options.projectContext ? { projectContext: options.projectContext } : {}),
      ...(registryResolvedIds.length > 0 ? {} : {}),
    });
  }

  // Explicit user selection (UI or natural language) outranks every automatic
  // signal and any verified project default.
  const explicit = explicitIdsInput
    .map((id) => catalogById.get(id))
    .filter((ds): ds is DesignSystemSummary => Boolean(ds));
  if (explicit.length > 0) {
    const combineExplicit = COMBINE_CUES.some((cue) => new RegExp(`\\b${cue}\\b`).test(sanitizedLower))
      || /\b(?:alongside|along with|paired with)\b/.test(sanitizedLower);
    const keep = explicit.length > 1 && !combineExplicit ? explicit.slice(0, 1) : explicit;
    if (explicit.length > 1 && !combineExplicit) {
      for (const dropped of explicit.slice(1)) {
        excluded.push({ designSystemId: dropped.id, reason: 'requires_primary_selection' });
      }
    }
    const selected = keep
      .filter((ds) => {
        if (taskExcluded.has(ds.id)) return false;
        if (enabledOf(settings, ds.id)) return true;
        excluded.push({ designSystemId: ds.id, reason: 'disabled_by_user' });
        return false;
      })
      .map((ds) => {
        const alias = registryByName.get(ds.id);
        const reasonCodes = alias ? ['explicit_brand_exact', 'explicit_alias_match'] : ['user_selected'];
        if (keep.length > 1) reasonCodes.push('explicit_multi');
        if (surface) reasonCodes.push('surface_match');
        return selectionFor(ds, keep.length > 1 || /\b(?:whole|entire|everything|complete redesign|full design system|all of it)\b/.test(sanitizedLower) ? 'full' : 'targeted', rolesFor('targeted', surface), reasonCodes, 0.97, {
          ...(alias ? { matchedAlias: alias } : {}),
          taskText: sanitizedLower,
          surface,
          secondarySurfaces,
        });
      });
    const projectEntry = options.projectDesign ? catalogById.get(options.projectDesign.id) : undefined;
    const projectOverride = projectEntry && !selected.some((entry) => entry.designSystemId === projectEntry.id) && selected.length > 0
      ? { overriddenId: projectEntry.id, requestedId: selected[0]!.designSystemId }
      : undefined;
    if (projectOverride) {
      excluded.push({ designSystemId: projectEntry!.id, reason: 'overridden_by_explicit_request' });
    }
    const applicationMode: DesignApplicationMode = projectOverride
      ? 'adapt'
      : explicitApplicationMode(sanitizedLower, selected.length);
    return {
      intent: applicationMode === 'inspired' ? 'explicit_inspired' : 'explicit_exact',
      taskType: surface ?? 'general_ui',
      surface,
      ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
      selected,
      antiTargets: [],
      excluded,
      needsClarification: selected.length === 0
        ? explicit.length > 0
        : (explicit.length > 1 && !combineExplicit && selected.length < explicit.length),
      explanation: selected.length > 0
        ? `${projectOverride ? `The user explicitly requested ${catalogById.get(projectOverride.requestedId)?.name}; it overrides the project design ${projectEntry?.name}. Adapt its visual language to the existing project architecture.` : `The user explicitly selected ${selected.map((entry) => catalogById.get(entry.designSystemId)?.name).join(', ')} for this task.`}`
        : 'The explicitly requested design system is disabled or excluded for this task.',
      applicationMode,
      explicitReferences: registryRefs,
      ...(projectOverride ? { projectOverride } : {}),
      ...(options.projectContext ? { projectContext: options.projectContext } : {}),
      stats,
    };
  }

  const mentions = collectBrandMentions(sanitizedLower, catalog);
  const antiMentions = mentions.filter((mention) => mention.intent === 'anti');
  const antiTargets = antiMentions.map((mention) => mention.designSystem.id);
  stats.matchedBrands = mentions.map((mention) => mention.designSystem.id);
  for (const mention of antiMentions) {
    excluded.push({ designSystemId: mention.designSystem.id, reason: 'anti_target' });
  }
  const positive = mentions.filter((mention) => mention.intent !== 'anti');

  const isContinuation = /\b(continue|same design|same look|same aesthetic|earlier design|as before|current design|keep the same|stay consistent|match the rest of the app|we chose|established|existing\s+(design|ui|interface|page)|the current (dashboard|interface|page|app|site|ui|theme))\b|\b(?:this|the|our|existing)\s+(?:project|app|site|product|codebase|repo|application)\b/.test(sanitizedLower);
  const project = options.projectDesign
    ? catalogById.get(options.projectDesign.id)
    : undefined;
  // A stored project choice is only a continuation when the document still
  // matches the hash the user accepted. A changed document is a new decision.
  const projectIsCurrent = Boolean(
    project &&
      (!options.projectDesign?.contentHash || options.projectDesign.contentHash === project.contentHash),
  );
  if (project && !projectIsCurrent) {
    excluded.push({ designSystemId: project.id, reason: 'stale_project_design' });
  }
  if (project && projectIsCurrent && isContinuation && !positive.some((mention) => mention.designSystem.id === project.id)) {
    if (taskExcluded.has(project.id)) {
      return empty('project_continuation', 'The project design system is excluded for this task; no design context was loaded.', {
        taskType: surface ?? 'general_ui',
        surface,
        antiTargets,
      });
    }
    if (!enabledOf(settings, project.id)) {
      excluded.push({ designSystemId: project.id, reason: 'disabled_by_user' });
      return empty('project_continuation', 'The project design system is disabled; no design context was loaded.', {
        taskType: surface ?? 'general_ui',
        surface,
        antiTargets,
      });
    }
    const scope: DesignLoadScope = surface ? 'targeted' : 'anchor';
    const selection = selectionFor(project, scope, rolesFor(scope, surface), ['project_continuation'], 0.85, {
      taskText: sanitizedLower,
      surface,
      secondarySurfaces,
    });
    return {
      intent: 'project_continuation',
      taskType: surface ?? (project.sectionOutline.length > 0 ? 'general_ui' : null),
      surface,
      ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
      selected: [selection],
      antiTargets,
      excluded,
      needsClarification: false,
      explanation: `Continuing the verified ${project.name} direction for this project and loading only the sections this task needs.`,
      stats,
    };
  }

  const visiblePositive = positive.filter((mention) => !antiTargets.includes(mention.designSystem.id));
  const strong = visiblePositive.filter((mention) => mention.intent === 'exact' || mention.intent === 'inspired');
  const combineVerb = COMBINE_CUES.some((cue) => new RegExp(`\\b${cue}\\b`).test(sanitizedLower));
  const conjunction = /\b(?:and|plus)\b|&/.test(sanitizedLower);
  const pluralMulti = /\b(styles?|design systems?|design languages?)\b/.test(sanitizedLower);
  const axisScoped = conjunction && strong.length >= 2 && strong.slice(0, 2).every((mention) => mention.partialAxes.length > 0);
  const combiningCue = combineVerb || (conjunction && pluralMulti && strong.length >= 2) || axisScoped;
  // "Combine Linear and Vercel styles" is an explicit multi-system request even
  // though neither mention carries a hard verb alone.
  const promoted = combiningCue && strong.length < 2
    ? visiblePositive
      .filter((mention) => !strong.includes(mention))
      .map((mention) => ({ ...mention, intent: 'exact' as const, confidence: 0.82, cued: true }))
    : [];
  const strongMentions = [...strong, ...promoted];
  const combining = combiningCue && strongMentions.length > 1;

  if (strongMentions.length > 0) {
    const ranked = [...strongMentions].sort((a, b) => {
      const rank = { exact: 2, inspired: 1, reference: 0, anti: -1 } as const;
      return rank[b.intent] - rank[a.intent] || b.confidence - a.confidence || a.position - b.position;
    });
    const chosen = combining ? ranked.slice(0, 2) : ranked.slice(0, 1);
    if (combining && chosen.length > 1) {
      const primaryAxes = new Set<DesignSystemSectionRole>(['overview', 'visual_language', 'typography', 'layout', 'components', 'interaction', 'motion', 'responsive', 'accessibility']);
      const primaryCount = (mention: BrandMention) => mention.partialAxes.filter((axis) => primaryAxes.has(axis)).length;
      if (primaryCount(chosen[0]) === 0 && primaryCount(chosen[1]) > 0) {
        [chosen[0], chosen[1]] = [chosen[1], chosen[0]];
      }
    }
    for (const mention of ranked.slice(chosen.length)) {
      excluded.push({ designSystemId: mention.designSystem.id, reason: 'ambiguous_brand_mention' });
    }
    const selected: DesignSelection[] = [];
    for (const mention of chosen) {
      if (taskExcluded.has(mention.designSystem.id)) continue;
      if (!enabledOf(settings, mention.designSystem.id)) {
        excluded.push({ designSystemId: mention.designSystem.id, reason: 'disabled_by_user' });
        continue;
      }
      const exact = mention.intent === 'exact';
      const wantsWhole = /\b(whole|entire|everything|complete redesign|full design system|all of it|entire frontend|whole frontend)\b/.test(sanitizedLower);
      const scope: DesignLoadScope = wantsWhole
        ? 'full'
        : exact
          ? 'targeted'
          : 'anchor';
      const roles = mention.partialAxes.length > 0
        ? mention.partialAxes
        : rolesFor(scope, surface);
      const reasons = exact ? ['explicit_brand_exact'] : ['explicit_brand_inspired'];
      if (mention.partialAxes.length > 0) reasons.push('partial_axis');
      if (mention.fuzzyMatch) reasons.push('fuzzy_alias_match');
      if (combining) reasons.push('explicit_multi');
      if (surface) reasons.push('surface_match');
      selected.push(selectionFor(mention.designSystem, scope, roles, reasons, mention.confidence, {
        matchedAlias: mention.alias,
        matchedAxes: mention.partialAxes,
        fuzzyMatch: mention.fuzzyMatch,
        taskText: sanitizedLower,
        surface,
        secondarySurfaces,
      }));
    }
    const needsClarification = selected.length === 0
      || (combining && selected.length < 2)
      || (!combining && strongMentions.length > 1);
    const intent: DesignIntent = combining
      ? (selected[0] && chosen[0].intent === 'exact' ? 'explicit_exact' : 'explicit_inspired')
      : selected[0] && chosen[0]?.intent === 'exact'
        ? 'explicit_exact'
        : 'explicit_inspired';
    const names = selected.map((entry) => catalogById.get(entry.designSystemId)?.name).filter(Boolean).join(' + ');
    const surfaceLabel = surface ? surface.replace(/_/g, ' ') : 'interface';
    const projectEntry = options.projectDesign ? catalogById.get(options.projectDesign.id) : undefined;
    const projectOverride = projectEntry && selected.length > 0 && !selected.some((entry) => entry.designSystemId === projectEntry.id)
      ? { overriddenId: projectEntry.id, requestedId: selected[0]!.designSystemId }
      : undefined;
    if (projectOverride) {
      excluded.push({ designSystemId: projectEntry!.id, reason: 'overridden_by_explicit_request' });
    }
    const applicationMode: DesignApplicationMode = combining
      ? 'hybrid'
      : projectOverride
        ? 'adapt'
        : chosen[0]?.intent === 'inspired' ? 'inspired' : 'strict';
    return {
      intent,
      taskType: surface ?? 'general_ui',
      surface,
      ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
      selected,
      antiTargets,
      excluded,
      needsClarification,
      explanation: selected.length > 0
        ? `${combining ? 'Composing' : 'Loading'} ${names} for this ${surfaceLabel} task. ${combining ? 'The first system owns layout, typography, motion and components; the second contributes colour and visual-language accents only.' : ''}`.trim()
          + (projectOverride ? ` It overrides the project design ${projectEntry?.name}; adapt the visual language to the existing architecture.` : '')
        : 'No requested design system is enabled.',
      applicationMode,
      explicitReferences: registryRefs,
      ...(projectOverride ? { projectOverride } : {}),
      ...(options.projectContext ? { projectContext: options.projectContext } : {}),
      stats,
    };
  }

  if (visiblePositive.length > 0 || positive.length > 0) {
    for (const mention of positive) {
      excluded.push({
        designSystemId: mention.designSystem.id,
        reason: mention.cued ? 'reference_only' : 'incidental_brand_mention',
      });
    }
    const fallbackAvailable = configuredFallbacks().some(
      (fallback) => enabledOf(settings, fallback.ds.id) && !taskExcluded.has(fallback.ds.id),
    );
    const allBare = positive.every((mention) => !mention.cued);
    // A bare brand word ("cursor", "Apple products") or an integration mention
    // in a design task must not block the configured design default.
    const continueAsGeneric = designTask && (allBare || fallbackAvailable);
    if (!continueAsGeneric) {
      return empty(
        positive.some((mention) => antiTargets.length > 0) ? 'anti_target' : 'explicit_reference',
        positive.length > 0
          ? `${positive.map((mention) => mention.designSystem.name).join(', ')} is mentioned as context, not as a visual constraint. No design system was loaded.`
          : 'The only brand mention was an anti-target. No design system was loaded.',
        { taskType: designTask ? (surface ?? 'general_ui') : null, surface, antiTargets },
      );
    }
  }

  if (antiMentions.length > 0 && !designTask) {
    return empty('anti_target', 'The brand is named only as something to avoid.', { antiTargets });
  }

  // Delegated selection: the user asked the assistant to choose and apply a
  // library design system. Recommendation-only and discovery requests never
  // match this cue, so they still stop at ranking without loading a document.
  const delegatedRequest = isDelegatedSelection(sanitizedLower)
    && (designTask || /\bdesign\s+system|\bstyle\s+system|\blibrary\b/.test(sanitizedLower));
  if (delegatedRequest) {
    const blocked = new Set<string>([...settings.disabledIds, ...taskExcluded, ...antiTargets]);
    const fallbacks = configuredFallbacks()
      .filter((fallback) => !taskExcluded.has(fallback.ds.id) && enabledOf(settings, fallback.ds.id));
    let chosen: {
      ds: DesignSystemSummary;
      reasonCodes: string[];
      confidence: number;
      source: string;
      query: string;
    } | null = null;
    if (fallbacks.length > 0) {
      const fallback = fallbacks[0]!;
      chosen = {
        ds: fallback.ds,
        reasonCodes: ['delegated_auto_selection', fallback.reason],
        confidence: fallback.confidence,
        source: `the ${fallback.source} default`,
        query: delegatedSelectionQuery(sanitizedLower),
      };
    } else {
      const query = delegatedSelectionQuery(sanitizedLower);
      const recommendations = query ? recommendDesignSystems(query, surface, catalog, blocked, 4, 0.6) : [];
      if (recommendations.length > 0) {
        const top = recommendations[0]!;
        const ds = catalogById.get(top.id);
        if (ds) {
          chosen = {
            ds,
            reasonCodes: ['delegated_auto_selection', 'semantic_match'],
            confidence: Math.round(Math.min(0.86, 0.55 + top.score * 0.05) * 100) / 100,
            source: `it matches ${top.matchedTerms.join(', ')}`,
            query,
          };
        }
      } else {
        const neutral = neutralDelegatedRanking(catalog, blocked, surface);
        const top = neutral[0];
        const ds = top ? catalogById.get(top.id) : undefined;
        if (top && ds) {
          chosen = {
            ds,
            reasonCodes: ['delegated_auto_selection', 'general_purpose_default'],
            confidence: 0.55,
            source: 'it has the broadest section coverage and declared metadata for a general interface',
            query: query || sanitizedLower,
          };
        }
      }
    }
    if (chosen) {
      const scope: DesignLoadScope = surface && surface !== 'general_ui' ? 'targeted' : 'anchor';
      const reasons = [...chosen.reasonCodes, ...(surface ? ['surface_match'] : [])];
      return {
        intent: 'delegated_selection',
        taskType: surface ?? 'general_ui',
        surface,
        ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
        selected: [selectionFor(chosen.ds, scope, rolesFor(scope, surface), reasons, chosen.confidence, {
          taskText: chosen.query || sanitizedLower,
          surface,
          secondarySurfaces,
        })],
        antiTargets,
        excluded,
        needsClarification: false,
        explanation: `The user delegated the design choice. Selected ${chosen.ds.name} from the library because ${chosen.source}; loaded only the sections this ${surface ? surface.replace(/_/g, ' ') : 'interface'} needs.`,
        stats,
      };
    }
    return empty('delegated_selection', 'The user delegated the design choice, but no enabled design system is a suitable match. Use project conventions or an inferred direction instead.', {
      taskType: surface ?? 'general_ui',
      surface,
      antiTargets,
    });
  }

  if (designTask || isContinuation) {
    const fallbacks = configuredFallbacks();
    for (const fallback of fallbacks) {
      const ds = fallback.ds;
      if (taskExcluded.has(ds.id)) {
        return empty(
          'generic_design_task',
          `The configured design system ${ds.name} is excluded for this task, so no design context was loaded.`,
          { taskType: surface ?? 'general_ui', surface, antiTargets },
        );
      }
      if (!enabledOf(settings, ds.id)) {
        excluded.push({ designSystemId: ds.id, reason: 'disabled_by_user' });
        continue;
      }
      const scope: DesignLoadScope = 'anchor';
      const reasons: string[] = [fallback.reason];
      if (surface) reasons.push('surface_match');
      return {
        intent: isContinuation ? 'project_continuation' : 'generic_design_task',
        taskType: surface ?? 'general_ui',
        surface,
        ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
        selected: [selectionFor(ds, scope, rolesFor(scope, surface), reasons, fallback.confidence, {
          taskText: sanitizedLower,
          surface,
          secondarySurfaces,
        })],
        antiTargets,
        excluded,
        needsClarification: false,
        explanation: `Using the ${fallback.source} design system ${ds.name} as a starting point; no brand mirror was assumed.`,
        stats,
      };
    }
    const disabledFallback = fallbacks.find((fallback) => !enabledOf(settings, fallback.ds.id));
    const blocked = new Set<string>([...settings.disabledIds, ...taskExcluded, ...antiTargets]);
    const recommendations = disabledFallback
      ? []
      : recommendDesignSystems(sanitizedLower, surface, catalog, blocked, 3);
    return empty(
      'generic_design_task',
      disabledFallback
        ? `The configured design system ${disabledFallback.ds.name} is disabled, so no design context was loaded.`
        : 'This is a general design task. No brand mirror was assumed and no default is configured, so visual direction stays with the design skills and model judgment.',
      {
        taskType: surface ?? 'general_ui',
        surface,
        ...(secondarySurfaces.length > 0 ? { secondarySurfaces } : {}),
        antiTargets,
        ...(recommendations.length > 0 ? { recommendations } : {}),
      },
    );
  }

  return empty('none', 'No design-system intent detected.', { antiTargets });
}

export { ROLE_ORDER };
