/**
 * Browser-side bridge from the built-in catalog snapshot to the app's Skill
 * shape. Plugin package ownership stays on every mapped skill; the standalone
 * catalog and the derived runtime index are kept separate here so the Skills
 * section and the skill router never confuse them.
 */

import type { Skill } from '../types/skills';
import { BUILTIN_CATALOG_SNAPSHOT } from './assets';
import {
  EMPTY_BUILTIN_ENABLEMENT_STATE,
  isBuiltinPackageEffectivelyEnabled,
  isBuiltinSkillEffectivelyEnabled,
  resolveRuntimeSkillIndex,
} from './enablement';
import type {
  BuiltinCatalogSnapshot,
  BuiltinEnablementState,
  BuiltinLifecycleState,
  BuiltinPluginPackage,
  BuiltinPluginSkillContribution,
  BuiltinSkillDescriptor,
} from './types';

export function builtinDescriptorToSkill(entry: BuiltinSkillDescriptor): Skill {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    instructions: entry.instructions,
    category: entry.category,
    tags: [...entry.tags],
    icon: entry.icon,
    isBuiltin: true,
    enabled: entry.enabled,
    createdAt: 0,
    updatedAt: 0,
    dir: entry.dir,
    files: entry.files.map((file) => ({ ...file })),
    resources: entry.resources.map((resource) => ({
      path: resource.path,
      bytes: resource.bytes,
      content: resource.content,
    })),
    ...(entry.resourceDescriptors ? { resourceDescriptors: entry.resourceDescriptors.map((item) => ({ ...item })) } : {}),
    ...(entry.resourceSummary ? { resourceSummary: { ...entry.resourceSummary } } : {}),
    ...(entry.dependencyReport ? { dependencyReport: entry.dependencyReport } : {}),
    ...(entry.frontmatterDiagnostics ? { frontmatterDiagnostics: entry.frontmatterDiagnostics.map((item) => ({ ...item })) } : {}),
    ...(entry.missingResources.length > 0 ? { missingResources: [...entry.missingResources] } : {}),
    ...(entry.composition ? { composition: entry.composition } : {}),
    ...(entry.packageId ? { packageId: entry.packageId } : {}),
    ownership: entry.ownership,
    ...(entry.ownerPluginId ? { ownerPluginId: entry.ownerPluginId } : {}),
    ...(entry.packageRelativePath ? { packageRelativePath: entry.packageRelativePath } : {}),
    provenance: { ...entry.provenance },
    state: entry.state,
    declaredTools: [...entry.declaredTools],
    capabilities: [...entry.capabilities],
    dependencies: [...entry.dependencies],
    environmentVars: [...entry.environmentVars],
    scripts: [...entry.scripts],
    compatibilityWarnings: [...entry.compatibilityWarnings],
    sourceMetadata: { ...entry.sourceMetadata },
  };
}

/** Map every runtime descriptor in a snapshot. Used by tests and diff checks. */
export function builtinCatalogToSkills(snapshot: BuiltinCatalogSnapshot): Skill[] {
  return snapshot.skills.filter((entry) => entry.enabled).map(builtinDescriptorToSkill);
}

export function builtinCatalogToStandaloneSkills(
  snapshot: BuiltinCatalogSnapshot = BUILTIN_CATALOG_SNAPSHOT,
): Skill[] {
  return snapshot.standaloneSkills
    .filter((entry) => entry.enabled && entry.ownership === 'standalone')
    .map(builtinDescriptorToSkill);
}

export function builtinCatalogToPluginSkills(snapshot: BuiltinCatalogSnapshot): Skill[] {
  return snapshot.skills
    .filter((entry) => entry.ownership === 'plugin' && entry.enabled)
    .map(builtinDescriptorToSkill);
}

/** Only standalone built-in skills belong in the standalone Skills section. */
export const BUILTIN_STANDALONE_SKILLS: readonly Skill[] = builtinCatalogToStandaloneSkills();
export const BUILTIN_CATALOG_DIAGNOSTICS = BUILTIN_CATALOG_SNAPSHOT.diagnostics;
export const BUILTIN_PACKAGES: readonly BuiltinPluginPackage[] = BUILTIN_CATALOG_SNAPSHOT.packages;

/** Look up one package from the browser catalog snapshot. */
export function builtinPackageById(
  packageId: string,
  snapshot: BuiltinCatalogSnapshot = BUILTIN_CATALOG_SNAPSHOT,
): BuiltinPluginPackage | undefined {
  return snapshot.packages.find((pkg) => pkg.id === packageId);
}

/** Whether a skill is available after package-level enablement. */
export function isBuiltinSkillAvailable(
  skill: Pick<Skill, 'packageId' | 'enabled'>,
  snapshot: BuiltinCatalogSnapshot = BUILTIN_CATALOG_SNAPSHOT,
): boolean {
  if (!skill.enabled) return false;
  if (!skill.packageId) return true;
  const pkg = builtinPackageById(skill.packageId, snapshot);
  return pkg ? pkg.enabled : true;
}

/**
 * Derive the browser runtime index for plugin-owned skills under a user's
 * enablement overlay. These entries feed routing only — the Skills section
 * reads BUILTIN_STANDALONE_SKILLS and custom skills, never this list.
 */
export function runtimeBuiltinPluginSkills(
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
  snapshot: BuiltinCatalogSnapshot = BUILTIN_CATALOG_SNAPSHOT,
): Skill[] {
  return resolveRuntimeSkillIndex(snapshot, state)
    .filter((entry) => entry.ownership === 'plugin')
    .map(builtinDescriptorToSkill);
}

export interface BuiltinPluginSkillView {
  skill: BuiltinPluginSkillContribution;
  childEnabled: boolean;
  packageEnabled: boolean;
  effectiveEnabled: boolean;
  effectiveState: BuiltinLifecycleState;
}

export interface BuiltinPluginPackageView {
  pkg: BuiltinPluginPackage;
  displayName: string;
  folderName: string;
  enabled: boolean;
  effectiveState: BuiltinLifecycleState;
  skills: readonly BuiltinPluginSkillView[];
  enabledSkillCount: number;
  totalResourceCount: number;
}

/**
 * Derive package detail views for every built-in plugin package with a user's
 * enablement overlay applied.
 */
export function getAllBuiltinPluginPackageViews(
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
  snapshot: BuiltinCatalogSnapshot = BUILTIN_CATALOG_SNAPSHOT,
): BuiltinPluginPackageView[] {
  return snapshot.packages.map((pkg) => {
    const packageEnabled = isBuiltinPackageEffectivelyEnabled(pkg, state);
    const effectiveState: BuiltinLifecycleState = !packageEnabled
      ? 'disabled'
      : pkg.state;
    const skills: BuiltinPluginSkillView[] = pkg.owned.skills.map((skill) => {
      const childEnabled = skill.enabled && (state.skills[skill.id]?.enabled ?? true);
      const effectiveEnabled = packageEnabled && childEnabled && skill.state !== 'disabled' && skill.state !== 'unavailable';
      const skillState: BuiltinLifecycleState = !packageEnabled || !childEnabled
        ? 'disabled'
        : skill.state;
      return {
        skill,
        childEnabled,
        packageEnabled,
        effectiveEnabled,
        effectiveState: skillState,
      };
    });
    const enabledSkillCount = skills.filter((item) => item.effectiveEnabled).length;
    const totalResourceCount =
      pkg.owned.scripts.length +
      pkg.owned.references.length +
      pkg.owned.assets.length +
      pkg.owned.resources.length +
      pkg.owned.tools.length +
      pkg.owned.commands.length +
      pkg.owned.workflows.length;
    return {
      pkg,
      displayName: pkg.displayName,
      folderName: pkg.folderName,
      enabled: packageEnabled,
      effectiveState,
      skills,
      enabledSkillCount,
      totalResourceCount,
    };
  });
}

export {
  EMPTY_BUILTIN_ENABLEMENT_STATE,
  isBuiltinPackageEffectivelyEnabled,
  isBuiltinSkillEffectivelyEnabled,
};
