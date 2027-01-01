/**
 * Concrete implementation constraints compiled from selected design systems.
 *
 * The document sections describe intent; this module turns them into rules an
 * implementation and a verifier can both act on. Constraints are derived, never
 * written back into the source design files.
 */

import type {
  DesignConstraintSet,
  DesignRoutingResult,
  DesignSystem,
} from '../types/design-systems';
import { extractDesignKnowledge, normalizeHex } from './knowledge';

function mergeUnique(values: Iterable<string>, max: number, normalize: (value: string) => string = (v) => v): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const clean = value.trim();
    if (!clean) continue;
    const key = normalize(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function hasRole(ds: DesignSystem, roles: readonly string[]): boolean {
  return ds.sections.some((section) => roles.includes(section.role));
}

export function compileDesignConstraints(
  route: DesignRoutingResult,
  systems: readonly DesignSystem[],
): DesignConstraintSet | null {
  if (systems.length === 0) return null;
  const knowledge = systems.map((ds) => extractDesignKnowledge(ds));
  const forbiddenColors = mergeUnique(
    knowledge.flatMap((item) => item.forbiddenColors),
    12,
    normalizeHex,
  );
  const forbiddenSet = new Set(forbiddenColors.map(normalizeHex));
  const palette = mergeUnique(
    knowledge.flatMap((item) => item.palette).filter((value) => !forbiddenSet.has(normalizeHex(value))),
    24,
    normalizeHex,
  );
  const forbiddenPatterns = mergeUnique(
    knowledge.flatMap((item) => item.forbiddenPatterns),
    12,
    (value) => value.toLowerCase(),
  );
  const responsive = systems.some((ds) => hasRole(ds, ['responsive'])) || route.surface !== null;
  const motion = systems.some((ds) => hasRole(ds, ['motion', 'interaction']));
  const accessible = systems.some((ds) => hasRole(ds, ['accessibility']));
  const primary = systems[0];
  return {
    version: 1,
    primarySystem: { id: primary.id, name: primary.name, contentHash: primary.contentHash },
    systems: systems.map((ds) => ({ id: ds.id, name: ds.name, contentHash: ds.contentHash })),
    palette,
    forbiddenColors,
    forbiddenPatterns,
    fonts: mergeUnique(knowledge.flatMap((item) => item.fonts), 8, (v) => v.toLowerCase()),
    typeSizes: mergeUnique(knowledge.flatMap((item) => item.typeSizes), 12, (v) => v.toLowerCase()),
    radii: mergeUnique(knowledge.flatMap((item) => item.radii), 10, (v) => v.toLowerCase()),
    spacing: mergeUnique(knowledge.flatMap((item) => item.spacing), 12, (v) => v.toLowerCase()),
    breakpoints: mergeUnique(knowledge.flatMap((item) => item.breakpoints), 8, (v) => v.toLowerCase()),
    motion: mergeUnique(knowledge.flatMap((item) => item.motion), 8, (v) => v.toLowerCase()),
    requireResponsive: responsive,
    requireReducedMotion: motion || route.surface !== null,
    requireFocusVisible: accessible || hasRole(primary, ['components', 'interaction']) || route.surface !== null,
    requireAltText: accessible || ['landing', 'portfolio', 'ecommerce', 'docs', 'general_ui'].includes(route.surface ?? ''),
  };
}

export function renderDesignConstraintsBlock(constraints: DesignConstraintSet): string {
  const lines: string[] = [];
  lines.push('## Design implementation constraints');
  lines.push(
    'The runtime checks the changed UI files against these constraints after editing. They are acceptance criteria, not suggestions. ' +
      'If accessibility or functional correctness conflicts with a rule below, keep the accessible, functional behaviour.',
  );
  if (constraints.palette.length > 0) {
    lines.push(`- Palette: use these colour values for fills, text, borders and states: ${constraints.palette.slice(0, 16).join(', ')}.`);
  }
  if (constraints.forbiddenColors.length > 0) {
    lines.push(`- Forbidden colours (named by the design document): ${constraints.forbiddenColors.join(', ')}.`);
  }
  if (constraints.fonts.length > 0) {
    lines.push(`- Font families: ${constraints.fonts.join(', ')}. Use a local fallback stack if a family is unavailable.`);
  }
  if (constraints.typeSizes.length > 0) {
    lines.push(`- Type sizes: prefer the documented scale (${constraints.typeSizes.slice(0, 10).join(', ')}) instead of arbitrary values.`);
  }
  if (constraints.spacing.length > 0 || constraints.radii.length > 0) {
    const parts: string[] = [];
    if (constraints.spacing.length > 0) parts.push(`spacing ${constraints.spacing.slice(0, 10).join(', ')}`);
    if (constraints.radii.length > 0) parts.push(`radii ${constraints.radii.slice(0, 8).join(', ')}`);
    lines.push(`- Layout tokens: ${parts.join('; ')}.`);
  }
  if (constraints.breakpoints.length > 0) {
    lines.push(`- Responsive breakpoints: ${constraints.breakpoints.join(', ')}.`);
  }
  if (constraints.motion.length > 0) {
    lines.push(`- Motion: durations and easing ${constraints.motion.slice(0, 6).join(', ')}.`);
  }
  if (constraints.requireResponsive) {
    lines.push('- Responsive: include a mobile layout and responsive rules or utilities; do not ship a fixed desktop-only layout.');
  }
  if (constraints.requireReducedMotion) {
    lines.push('- Motion accessibility: every transition or animation must honour prefers-reduced-motion (or an equivalent reduced-motion check).');
  }
  if (constraints.requireFocusVisible) {
    lines.push('- Interaction states: buttons, links and inputs need visible hover and focus-visible styles.');
  }
  if (constraints.requireAltText) {
    lines.push('- Accessibility: every image needs alt text; controls must be keyboard operable.');
  }
  if (constraints.forbiddenPatterns.length > 0) {
    lines.push(`- Avoid patterns from the design document: ${constraints.forbiddenPatterns.slice(0, 8).join('; ')}.`);
  }
  return lines.join('\n');
}

export function constraintSummary(constraints: DesignConstraintSet): string {
  return `${constraints.systems.map((system) => system.name).join(' + ')}: ${constraints.palette.length} palette values, ` +
    `${constraints.forbiddenPatterns.length} anti-patterns` +
    `${constraints.requireResponsive ? ', responsive required' : ''}` +
    `${constraints.requireReducedMotion ? ', reduced motion required' : ''}` +
    `${constraints.requireFocusVisible ? ', focus states required' : ''}.`;
}

export function constraintsForContext(
  route: DesignRoutingResult,
  systems: ReadonlyMap<string, DesignSystem>,
): DesignConstraintSet | null {
  const ordered: DesignSystem[] = [];
  for (const selection of route.selected) {
    const ds = systems.get(selection.designSystemId);
    if (ds) ordered.push(ds);
  }
  return compileDesignConstraints(route, ordered);
}
