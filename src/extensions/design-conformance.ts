/**
 * Design conformance verification.
 *
 * Loading a design document is not evidence that the implementation followed
 * it. This module combines deterministic checks over written UI files with an
 * honest list of what was checked and what remains unverified (visual rendering,
 * spacing rhythm, motion feel). It never reports full adherence from loading.
 */

import { verifyDesignArtifacts } from '../design-systems/verify';
import { normalizeHex } from '../design-systems/knowledge';
import type {
  DesignArtifact,
  DesignConstraintSet,
  DesignVerificationReport,
} from '../types/design-systems';
import type { DesignCapabilityKind } from '../types/extensions';

export interface ConformanceSelectedSystem {
  readonly id: string;
  readonly name: string;
  readonly sourcePath: string;
  readonly contentHash: string;
  readonly capabilities: readonly DesignCapabilityKind[];
  readonly sectionsLoaded: readonly string[];
  readonly omittedSectionIds: readonly string[];
}

export interface DesignConformanceInput {
  readonly selectedSystems: readonly ConformanceSelectedSystem[];
  readonly constraints: DesignConstraintSet | null;
  readonly artifacts: readonly DesignArtifact[];
  readonly verification?: DesignVerificationReport | null;
  /** True only when a browser render / screenshot comparison was actually run. */
  readonly rendered?: boolean;
  readonly adaptations?: readonly string[];
}

export interface DesignConformanceViolation {
  readonly check: string;
  readonly severity: string;
  readonly path: string;
  readonly message: string;
  readonly evidence?: string;
}

export interface DesignConformanceReport {
  readonly checkedAt: number;
  readonly requiredRules: readonly string[];
  readonly appliedRules: readonly string[];
  readonly violations: readonly DesignConformanceViolation[];
  readonly adaptations: readonly string[];
  readonly missingResources: readonly string[];
  readonly unverifiedVisualRequirements: readonly string[];
  readonly verifiedBy: readonly string[];
  readonly adherence: 'verified' | 'partial' | 'not-verified';
  readonly summary: string;
}

const RESPONSIVE = /@media|@container|\b(?:sm|md|lg|xl|2xl):|clamp\(|minmax\(|auto-fit|auto-fill/i;
const REDUCED_MOTION = /prefers-reduced-motion|useReducedMotion|reducedMotion/i;
const FOCUS = /:focus|focus:|focus-visible|focusVisible|FocusRing/i;
const HOVER = /:hover|hover:/i;
const ALT = /<img\b[^>]*\balt\s*=/i;

function requiredRulesFor(constraints: DesignConstraintSet | null): string[] {
  if (!constraints) return [];
  const rules: string[] = [];
  if (constraints.palette.length > 0) rules.push('palette');
  if (constraints.forbiddenColors.length > 0) rules.push('forbidden-colors');
  if (constraints.fonts.length > 0) rules.push('typography');
  if (constraints.spacing.length > 0 || constraints.radii.length > 0) rules.push('spacing-radii');
  if (constraints.breakpoints.length > 0) rules.push('breakpoints');
  if (constraints.motion.length > 0) rules.push('motion');
  if (constraints.forbiddenPatterns.length > 0) rules.push('anti-patterns');
  if (constraints.requireResponsive) rules.push('responsive');
  if (constraints.requireReducedMotion) rules.push('reduced-motion');
  if (constraints.requireFocusVisible) rules.push('focus-visible');
  if (constraints.requireAltText) rules.push('alt-text');
  return rules;
}

export function buildDesignConformanceReport(input: DesignConformanceInput): DesignConformanceReport {
  const { constraints, artifacts, selectedSystems } = input;
  const verification = input.verification ?? verifyDesignArtifacts({ constraints, artifacts });
  const combined = artifacts.map((artifact) => artifact.content).join('\n');
  const requiredRules = requiredRulesFor(constraints);
  const appliedRules: string[] = [];

  if (constraints && combined.trim().length > 0) {
    const palette = new Set(constraints.palette.map(normalizeHex));
    const usedHexes = [...combined.matchAll(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)]
      .map((match) => normalizeHex(match[0]))
      .filter((hex) => palette.has(hex));
    if (usedHexes.length > 0) appliedRules.push(`palette (${new Set(usedHexes).size} selected value${new Set(usedHexes).size === 1 ? '' : 's'} used)`);
    if (constraints.fonts.some((font) => font.length >= 3 && combined.toLowerCase().includes(font.toLowerCase()))) {
      appliedRules.push('typography (documented font family referenced)');
    }
    if (RESPONSIVE.test(combined)) appliedRules.push('responsive (media/container rules or breakpoint utilities present)');
    if (REDUCED_MOTION.test(combined)) appliedRules.push('reduced-motion (fallback present)');
    if (FOCUS.test(combined)) appliedRules.push('focus-visible (focus styling present)');
    if (HOVER.test(combined)) appliedRules.push('interaction-states (hover styling present)');
    if (ALT.test(combined) || !/<img\b/i.test(combined)) appliedRules.push('alt-text (no image missing alt)');
    if (constraints.forbiddenColors.length > 0) {
      const forbidden = new Set(constraints.forbiddenColors.map(normalizeHex));
      const usedForbidden = [...combined.matchAll(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)]
        .map((match) => normalizeHex(match[0]))
        .some((hex) => forbidden.has(hex));
      if (!usedForbidden) appliedRules.push('forbidden-colors (none used)');
    }
  }

  const violations: DesignConformanceViolation[] = verification.findings.map((finding) => ({
    check: finding.check,
    severity: finding.severity,
    path: finding.path,
    message: finding.message,
    ...(finding.evidence ? { evidence: finding.evidence } : {}),
  }));

  const adaptations = [...(input.adaptations ?? [])];
  const missingResources: string[] = [];
  for (const system of selectedSystems) {
    if (!system.capabilities.includes('code-components')) {
      adaptations.push(`${system.name}: visual specification only; tokens, layout rules and patterns were applied instead of importing a component library.`);
    } else if (system.capabilities.includes('code-components')) {
      missingResources.push(`${system.name}: reusable code components exist in the source design system; verify which ones were copied or adapted.`);
    }
    if (system.omittedSectionIds.length > 0) {
      missingResources.push(`${system.name}: ${system.omittedSectionIds.length} design section${system.omittedSectionIds.length === 1 ? '' : 's'} were not loaded into context (${system.omittedSectionIds.slice(0, 6).join(', ')}${system.omittedSectionIds.length > 6 ? ', …' : ''}).`);
    }
  }
  if (selectedSystems.length === 0) {
    missingResources.push('No design system was selected; conformance against a visual system cannot be checked.');
  }

  const unverifiedVisualRequirements: string[] = [];
  if (artifacts.length === 0) {
    unverifiedVisualRequirements.push('No UI artifacts were inspected yet; implementation has not been checked against the selected system.');
  }
  unverifiedVisualRequirements.push(
    'Typography hierarchy and spacing rhythm as rendered on screen',
    'Colour, contrast and surface treatment as perceived in a browser',
    'Motion and interaction feel',
  );
  if (!input.rendered) {
    unverifiedVisualRequirements.push('Browser rendering and screenshots were not compared against the design document.');
  }

  const verifiedBy: string[] = [];
  if (artifacts.length > 0) verifiedBy.push(`static source inspection of ${artifacts.length} UI file${artifacts.length === 1 ? '' : 's'}`);
  if (verification.verdict !== 'skipped') verifiedBy.push(`verifyDesignArtifacts verdict: ${verification.verdict}`);
  if (input.rendered) verifiedBy.push('browser render check');

  let adherence: DesignConformanceReport['adherence'];
  if (!constraints || artifacts.length === 0) {
    adherence = 'not-verified';
  } else if (violations.length > 0) {
    adherence = appliedRules.length > 0 ? 'partial' : 'not-verified';
  } else if (input.rendered) {
    adherence = 'verified';
  } else {
    adherence = appliedRules.length > 0 ? 'partial' : 'not-verified';
  }

  const summary = adherence === 'not-verified'
    ? (artifacts.length === 0 ? 'No implementation checked yet; loading a design system is not conformance.' : 'Design constraints produced no verified rules.')
    : adherence === 'partial'
      ? `Deterministic checks passed for ${appliedRules.length} rule area${appliedRules.length === 1 ? '' : 's'} across ${artifacts.length} file${artifacts.length === 1 ? '' : 's'}${violations.length > 0 ? ` with ${violations.length} finding${violations.length === 1 ? '' : 's'} to resolve` : ''}; visual requirements remain unverified.`
      : `Static checks and browser render check passed for ${artifacts.length} file${artifacts.length === 1 ? '' : 's'}; human visual review is still advised.`;

  return {
    checkedAt: Date.now(),
    requiredRules,
    appliedRules,
    violations,
    adaptations,
    missingResources,
    unverifiedVisualRequirements,
    verifiedBy,
    adherence,
    summary,
  };
}
