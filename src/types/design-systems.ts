/**
 * Design-system domain types.
 *
 * A design system is visual and interaction constraint data. It is not a
 * skill: skills describe how to perform work, design systems describe what
 * the result must look and feel like. The two are composed, never merged.
 */

export type DesignSystemSource = 'bundled' | 'user_imported' | 'project_local';

export type DesignSystemSectionRole =
  | 'overview'
  | 'visual_language'
  | 'color'
  | 'typography'
  | 'components'
  | 'layout'
  | 'surface_depth'
  | 'motion'
  | 'responsive'
  | 'accessibility'
  | 'interaction'
  | 'anti_patterns'
  | 'examples'
  | 'other';

export type MetadataQuality = 'declared' | 'inferred' | 'minimal';

export interface DesignSystemSectionOutline {
  id: string;
  title: string;
  headingPath: string[];
  role: DesignSystemSectionRole;
  estimatedTokens: number;
}

export interface DesignSystemSection extends DesignSystemSectionOutline {
  content: string;
}

export interface DesignSystemSummary {
  id: string;
  name: string;
  description: string;
  source: DesignSystemSource;
  sourcePath: string;
  sourceUrl?: string;
  attribution?: string;
  license?: string;
  version?: string;
  updatedAt?: string;

  category?: string;
  tags: string[];
  aliases: string[];
  brandName?: string;

  summary: string;
  contentHash: string;
  metadataQuality: MetadataQuality;
  sectionOutline: DesignSystemSectionOutline[];
}

export interface DesignSystem extends DesignSystemSummary {
  sections: DesignSystemSection[];
}

export interface DesignSystemSettings {
  /** `off` disables design-system resolution entirely. */
  mode: 'auto' | 'off';
  disabledIds: string[];
  /** A design system the user pinned as their default. */
  pinnedId: string | null;
  /** A project default chosen in Extensions. */
  projectDefaultId: string | null;
}

export const DEFAULT_DESIGN_SYSTEM_SETTINGS: DesignSystemSettings = {
  mode: 'auto',
  disabledIds: [],
  pinnedId: null,
  projectDefaultId: null,
};

export type DesignIntent =
  | 'explicit_exact'
  | 'explicit_inspired'
  | 'explicit_not_found'
  | 'delegated_selection'
  | 'explicit_reference'
  | 'generic_design_task'
  | 'project_continuation'
  | 'anti_target'
  | 'none';

export type DesignApplicationMode = 'strict' | 'adapt' | 'inspired' | 'hybrid';

export interface ProjectDesignContextSnapshot {
  framework?: string;
  hasDesignMd: boolean;
  designMdPath?: string;
  cssVariables: string[];
  tailwind: boolean;
  componentLibraries: string[];
  existingDesignSystemId?: string;
  notes: string[];
}

export interface DesignExplicitReferenceSnapshot {
  raw: string;
  normalized: string;
  status: 'resolved' | 'not-found';
  designSystemId?: string;
  matchedAlias?: string;
  matchedBy?: 'id' | 'alias' | 'filename' | 'named-document';
}

export type DesignLoadScope = 'full' | 'anchor' | 'targeted';

export type DesignSurface =
  | 'landing'
  | 'dashboard'
  | 'docs'
  | 'ecommerce'
  | 'portfolio'
  | 'settings'
  | 'mobile'
  | 'component'
  | 'general_ui';

export type DesignTaskType = DesignSurface | 'non_design';

export interface DesignRecommendation {
  id: string;
  name: string;
  category?: string;
  score: number;
  matchedTerms: string[];
}

export interface DesignSelection {
  designSystemId: string;
  confidence: number;
  reasonCodes: string[];
  loadScope: DesignLoadScope;
  selectedSectionIds: string[];
  matchedAlias?: string;
  matchedAxes?: DesignSystemSectionRole[];
  fuzzyMatch?: boolean;
  sectionReasons?: Record<string, string[]>;
  /** Hierarchical load plan: levels 1-4 of the progressive design loader. */
  loadLevels?: {
    level1: string[];
    level2: string[];
    level3: string[];
    level4: string[];
  };
}

export interface DesignExclusion {
  designSystemId: string;
  reason: string;
}

export interface DesignRoutingResult {
  intent: DesignIntent;
  taskType: DesignTaskType | null;
  surface: DesignSurface | null;
  secondarySurfaces?: DesignSurface[];
  selected: DesignSelection[];
  antiTargets: string[];
  excluded: DesignExclusion[];
  needsClarification: boolean;
  explanation: string;
  recommendations?: DesignRecommendation[];
  /** How strictly the selected visual language applies. */
  applicationMode?: DesignApplicationMode;
  /** Explicit system references parsed before semantic ranking. */
  explicitReferences?: DesignExplicitReferenceSnapshot[];
  /** Set when an explicit request replaces a verified project design. */
  projectOverride?: { overriddenId: string; requestedId: string };
  /** Inspected project design infrastructure (framework, tokens, conventions). */
  projectContext?: ProjectDesignContextSnapshot;
  /** Deterministic diagnostic counters for telemetry. */
  stats: {
    catalogSize: number;
    matchedBrands: string[];
    omittedSections: Record<string, string[]>;
  };
}

export interface LoadedDesignSystem {
  designSystem: DesignSystem;
  selection: DesignSelection;
  sections: DesignSystemSection[];
  omittedSectionIds: string[];
  estimatedTokens: number;
}

export interface DesignSystemContext {
  route: DesignRoutingResult;
  block: string;
  tokenEstimate: number;
  constraints: DesignConstraintSet | null;
  selected: Array<{
    id: string;
    name: string;
    intent: string;
    sections: string[];
    hash: string;
    confidence?: number;
    loadScope?: DesignLoadScope;
    reasonCodes?: string[];
    matchedAlias?: string;
    matchedAxes?: DesignSystemSectionRole[];
    fuzzyMatch?: boolean;
  }>;
}

/** Structured design knowledge derived from one parsed design document. */
export interface DesignKnowledge {
  palette: string[];
  forbiddenColors: string[];
  fonts: string[];
  typeSizes: string[];
  radii: string[];
  spacing: string[];
  breakpoints: string[];
  motion: string[];
  forbiddenPatterns: string[];
  accessibilityRules: string[];
  principles: string[];
}

/** Concrete rules compiled from selected systems; used in prompt and verification. */
export interface DesignConstraintSet {
  version: 1;
  primarySystem: { id: string; name: string; contentHash: string };
  systems: Array<{ id: string; name: string; contentHash: string }>;
  palette: string[];
  forbiddenColors: string[];
  forbiddenPatterns: string[];
  fonts: string[];
  typeSizes: string[];
  radii: string[];
  spacing: string[];
  breakpoints: string[];
  motion: string[];
  requireResponsive: boolean;
  requireReducedMotion: boolean;
  requireFocusVisible: boolean;
  requireAltText: boolean;
}

export type DesignVerificationCheckId =
  | 'forbidden-color'
  | 'palette-drift'
  | 'responsive-missing'
  | 'reduced-motion-missing'
  | 'focus-style-missing'
  | 'interaction-state-missing'
  | 'img-alt-missing'
  | 'rendered-contrast'
  | 'rendered-overflow'
  | 'rendered-tap-target'
  | 'rendered-empty';

export type DesignFindingSeverity = 'error' | 'warning';

export interface DesignFinding {
  check: DesignVerificationCheckId;
  severity: DesignFindingSeverity;
  path: string;
  message: string;
  evidence?: string;
}

export interface DesignArtifact {
  path: string;
  content: string;
}

export interface DesignRenderedCheck {
  status: 'rendered' | 'unavailable' | 'no-html';
  files: string[];
  widths: number[];
  note?: string;
}

export interface DesignVerificationReport {
  verdict: 'pass' | 'needs_changes' | 'skipped';
  checkedFiles: string[];
  findings: DesignFinding[];
  summary: string;
  rendered?: DesignRenderedCheck;
}

export interface DesignOutcomeRecord {
  at: number;
  designSystemIds: string[];
  contentHashes: string[];
  intent: DesignIntent;
  surface: DesignSurface | null;
  verdict: 'pass' | 'needs_changes';
  totalFindings: number;
  findingsByCheck: Partial<Record<DesignVerificationCheckId, number>>;
}

export interface DesignOutcomeAggregate {
  designSystemId: string;
  latestContentHash: string;
  runs: number;
  passed: number;
  successRate: number;
  smoothedRate: number;
  totalFindings: number;
  findingsByCheck: Partial<Record<DesignVerificationCheckId, number>>;
  lastAt: number;
}
