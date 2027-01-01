import { buildCapabilityGraph, type CapabilityGraphInput, type SkillCapabilityPackage } from './graph';
import { parseSkillManifest } from './manifest';
import { extractRequirements } from './requirements';
import { buildWorkflows } from './workflows';
import type { SkillAnalysisInput, SkillManifest, SkillSourceFile } from './types';

export interface RawSkillPackage {
  readonly skillId: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly pluginId?: string;
  readonly files: readonly SkillSourceFile[];
  readonly manifestRaw?: string;
  readonly frontmatter?: Readonly<Record<string, unknown>>;
  readonly frontmatterIssues?: readonly string[];
}

export interface AnalyzedSkillPackage extends SkillCapabilityPackage {
  readonly manifest?: SkillManifest;
  readonly manifestParseErrors: readonly string[];
  readonly manifestWarnings: readonly string[];
  readonly frontmatterIssues: readonly string[];
}

/** Analyze one skill package: optional manifest -> requirements -> workflows. */
export function analyzeSkillPackage(raw: RawSkillPackage): AnalyzedSkillPackage {
  const manifestResult = raw.manifestRaw !== undefined
    ? parseSkillManifest(raw.manifestRaw)
    : { ok: false, errors: [] as string[], warnings: [] as string[] };
  const manifest = manifestResult.ok ? manifestResult.manifest : undefined;
  const files = raw.files.filter((file) => file.path !== 'apchat.skill.yaml');
  const input: SkillAnalysisInput = {
    skillId: raw.skillId,
    ...(raw.pluginId ? { pluginId: raw.pluginId } : {}),
    ...(raw.frontmatter ? { frontmatter: raw.frontmatter } : {}),
    files,
    ...(manifest ? { manifest } : {}),
  };
  const analysis = extractRequirements(input);
  const workflows = buildWorkflows(input, analysis);
  return {
    skillId: raw.skillId,
    name: manifest?.skill.name ?? raw.name,
    ...(manifest?.skill.description || raw.description ? { description: manifest?.skill.description ?? raw.description } : {}),
    ...(manifest?.skill.version || raw.version ? { version: manifest?.skill.version ?? raw.version } : {}),
    ...(raw.pluginId || manifest?.plugin?.id ? { pluginId: manifest?.plugin?.id ?? raw.pluginId } : {}),
    files,
    ...(manifest ? { manifest } : {}),
    manifestParseErrors: manifestResult.errors,
    manifestWarnings: manifestResult.warnings,
    frontmatterIssues: raw.frontmatterIssues ?? [],
    analysis,
    workflows,
  };
}

export function analyzeSkillPackages(raws: readonly RawSkillPackage[]): AnalyzedSkillPackage[] {
  return raws.map(analyzeSkillPackage);
}

/** Build a capability graph from raw or already analyzed skill packages. */
export function buildGraphFromSkills(
  skills: readonly (AnalyzedSkillPackage | RawSkillPackage)[],
  extras: Omit<CapabilityGraphInput, 'skills'> = {},
) {
  const analyzed = skills.map((skill) =>
    'analysis' in skill && 'workflows' in skill && 'manifestParseErrors' in skill
      ? (skill as AnalyzedSkillPackage)
      : analyzeSkillPackage(skill as RawSkillPackage),
  );
  return buildCapabilityGraph({ ...extras, skills: analyzed });
}
