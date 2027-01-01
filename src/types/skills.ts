/**
 * Skill Library Types
 *
 * Defines skill entities, library configuration, and resolution results.
 */

import type { SkillDependencyReport } from '../builtins/dependencies';
import type { SkillFrontmatterDiagnostic } from '../builtins/frontmatter';
import type { SkillResourceDescriptor, SkillResourceSummary } from '../builtins/resources';

export type SkillCategory =
  | 'frontend'
  | 'backend'
  | 'data'
  | 'devops'
  | 'design'
  | 'writing'
  | 'analysis'
  | 'security'
  | 'mobile'
  | 'general';

export type SkillFileKind =
  | 'reference'
  | 'script'
  | 'template'
  | 'image'
  | 'document'
  | 'asset'
  | 'other';

export interface SkillFileEntry {
  path: string;
  bytes: number;
  isText: boolean;
  isExecutable?: boolean;
  /** Coarse resource class derived from path/extension. */
  kind?: SkillFileKind;
}

export interface SkillResourceEntry {
  path: string;
  bytes: number;
  content: string;
}

/**
 * Where a skill sits in a multi-skill task. Analysis informs the approach,
 * implementation produces the change, verification checks it.
 */
export type SkillPhase = 'analysis' | 'implementation' | 'verification';

/** When the router may select a skill without the user naming it. */
export type SkillAutoSelect = 'always' | 'agent' | 'explicit';

export interface SkillConflictResolution {
  /** The other skill this note is about. */
  withSkillId: string;
  /** The topic the two skills disagree on. */
  topic: string;
  /** Which rule applies and why, in one sentence. */
  resolution: string;
}

/**
 * Optional composition metadata. Every field is optional and every existing
 * skill keeps working without it — the composer falls back to the skill's
 * name, description and tags.
 */
export interface SkillCompositionMeta {
  /** Task categories the skill is written for, e.g. "ui-motion". */
  taskCategories?: string[];
  /** Phrases that signal real applicability (not mere keyword overlap). */
  activation?: string[];
  /** Alternate names users may say or type for this skill. */
  aliases?: string[];
  /**
   * Positive examples of user requests this skill is written for. Optional,
   * used by the routing index and diagnostics, never as a hard gate.
   */
  intendedRequests?: string[];
  /**
   * Negative activation criteria. When the task matches one of these phrases
   * the skill is not selected automatically unless the user named it.
   */
  negativeCriteria?: string[];
  /**
   * True when this skill only applies to visual-interface work. The router
   * requires a real UI intent signal before selecting it automatically.
   */
  requiresUiIntent?: boolean;
  /** Execution modes this skill is usable in (default: all modes). */
  executionModes?: Array<'chat' | 'agent' | 'research' | 'swarm'>;
  /**
   * Phrases that rule the skill out for a task unless the user asked for it
   * explicitly. Used to keep domain workflows (community sentiment, grants,
   * market reports) from firing on unrelated research requests.
   */
  exclusions?: string[];
  /** Domains the skill genuinely serves, e.g. "scientific", "community", "business". */
  domains?: string[];
  /** Task types the workflow is written for, e.g. "literature-discovery". */
  taskTypes?: string[];
  /** Source types the workflow expects, e.g. "academic", "community". */
  sourceTypes?: string[];
  /** Outputs the workflow produces, e.g. "report", "reference-list". */
  outputTypes?: string[];
  /** Minimum confidence for automatic selection (0–1, default 0). */
  confidenceThreshold?: number;
  phase?: SkillPhase;
  /** Skill ids whose output this skill consumes (it runs after them). */
  follows?: string[];
  /** Skill ids that consume this skill's output (they run after it). */
  precedes?: string[];
  /** Skills that complement this one without an ordering constraint. */
  relatedSkills?: string[];
  /** Skills that cannot be applied in the same task. */
  conflictsWith?: string[];
  /** Skills that overlap on some rules; both can still be applied. */
  overlaps?: string[];
  /** Runtime capabilities the skill needs, e.g. "sandbox", "web_search". */
  requiresCapabilities?: string[];
  autoSelect?: SkillAutoSelect;
  /** Conservative estimate of the instruction body's context cost. */
  contextCostTokens?: number;
  /** Facts worth carrying when the skill is composed with others. */
  compositionHints?: string[];
  /** Topic-level precedence notes for overlapping skills. */
  resolutions?: SkillConflictResolution[];
}

/**
 * Where a skill came from. Built-in packages, `.agents` imports, workspace
 * plugins and user-created skills all share the same Skill shape; provenance
 * keeps their ownership visible without changing how they are selected.
 */
export type SkillProvenanceKind =
  | 'builtin-package'
  | 'builtin-standalone'
  | 'builtin-core'
  | 'imported'
  | 'workspace-plugin'
  | 'custom';

export interface SkillProvenance {
  kind: SkillProvenanceKind;
  /** Package id when the skill belongs to a first-party package. */
  packageId?: string;
  packageName?: string;
  /** Package or skill root, relative to the repository root. */
  packageRoot?: string;
  /** Upstream source recorded by the package or registration, when present. */
  source?: string;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  instructions: string;
  category: SkillCategory;
  tags: string[];
  icon: string;
  isBuiltin: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  dir?: string;
  files?: SkillFileEntry[];
  resources?: SkillResourceEntry[];
  resourceDescriptors?: SkillResourceDescriptor[];
  resourceSummary?: SkillResourceSummary;
  dependencyReport?: SkillDependencyReport;
  frontmatterDiagnostics?: SkillFrontmatterDiagnostic[];
  missingResources?: string[];
  composition?: SkillCompositionMeta;
  packageId?: string;
  /** Explicit ownership classification; plugin-owned skills are never standalone. */
  ownership?: 'plugin' | 'standalone';
  /** Parent plugin id for plugin-owned skills. */
  ownerPluginId?: string;
  /** Original package-relative skill directory. */
  packageRelativePath?: string;
  provenance?: SkillProvenance;
  /** Built-in lifecycle state carried through the skill library. */
  state?: string;
  declaredTools?: string[];
  capabilities?: string[];
  dependencies?: string[];
  environmentVars?: string[];
  scripts?: string[];
  compatibilityWarnings?: string[];
  sourceMetadata?: Record<string, unknown>;
  disableModelInvocation?: boolean;
}

export type SkillLibraryMode = 'disabled' | 'all' | 'custom';
export type SkillSelectionStrategy = 'single_pass' | 'two_pass';

export interface SkillLibraryConfig {
  mode: SkillLibraryMode;
  customSelection: string[];
  strategy: SkillSelectionStrategy;
}

export interface SkillResolutionResult {
  selectedIds: string[];
  reasoning: string;
  noSkillsNeeded: boolean;
}

export interface CustomSkill {
  id: string;
  userId?: string;
  name: string;
  description?: string;
  instructions: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  dir?: string;
  files?: SkillFileEntry[];
  resources?: SkillResourceEntry[];
  resourceDescriptors?: SkillResourceDescriptor[];
  resourceSummary?: SkillResourceSummary;
  dependencyReport?: SkillDependencyReport;
  frontmatterDiagnostics?: SkillFrontmatterDiagnostic[];
  composition?: SkillCompositionMeta;
}

export interface InstalledSkill {
  installId: string;
  skillId?: string;
  name: string;
  description?: string;
  author?: string;
  verified?: boolean;
  logoUrl?: string | null;
  iconSvg?: string | null;
  enabled: boolean;
  installedAt: number;
}

export const MAX_CUSTOM_SKILLS_PER_USER = 20;
export const MAX_SKILL_NAME_LENGTH = 60;
export const MAX_SKILL_DESCRIPTION_LENGTH = 240;
export const MAX_SKILL_INSTRUCTIONS_LENGTH = 100_000;

export function normalizeSkillName(raw: string): string {
  const name = raw.trim().slice(0, MAX_SKILL_NAME_LENGTH);
  if (!name) throw new Error("Give the skill a name.");
  return name;
}

export function normalizeSkillDescription(raw: string | undefined): string | undefined {
  const description = raw?.trim().slice(0, MAX_SKILL_DESCRIPTION_LENGTH);
  return description || undefined;
}

export function normalizeSkillInstructions(raw: string): string {
  const instructions = raw.trim();
  if (!instructions) throw new Error("Write the skill's instructions first.");
  if (instructions.length > MAX_SKILL_INSTRUCTIONS_LENGTH) {
    throw new Error(
      `The skill text is too long — keep it under ${MAX_SKILL_INSTRUCTIONS_LENGTH.toLocaleString("en-US")} characters.`
    );
  }
  return instructions;
}

export const DEFAULT_SKILL_CONFIG: SkillLibraryConfig = {
  mode: 'all',
  customSelection: [],
  strategy: 'single_pass',
};
