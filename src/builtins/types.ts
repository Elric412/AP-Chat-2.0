/**
 * Built-in package contracts.
 *
 * A built-in package is repository-owned, trusted application code distributed
 * with AP-Chat. It is not a WorkspacePlugin: WorkspacePlugins stay declarative
 * data, while a built-in package may also own native client, server, tool and
 * asset source behind an explicit registration and trust boundary.
 */

import type {
  SkillCategory,
  SkillCompositionMeta,
  SkillFileEntry,
  SkillProvenance,
  SkillResourceEntry,
} from '../types/skills';
import type { SkillDependencyReport } from './dependencies';
import type { SkillFrontmatterDiagnostic } from './frontmatter';
import type { SkillResourceDescriptor, SkillResourceSummary } from './resources';

export type BuiltinDiagnosticSeverity = 'error' | 'warning';

export type BuiltinDiagnosticCode =
  | 'invalid-package-id'
  | 'duplicate-package-id'
  | 'invalid-package-root'
  | 'package-root-missing'
  | 'invalid-skill-root'
  | 'skill-root-missing'
  | 'invalid-manifest'
  | 'invalid-skill-manifest'
  | 'invalid-skill-frontmatter'
  | 'duplicate-skill-id'
  | 'missing-skill-resource'
  | 'symlink-escape'
  | 'integration-path-invalid'
  | 'integration-path-missing'
  | 'skill-file-unreadable'
  | 'unsupported-host-capability'
  | 'missing-skill-dependency'
  | 'invalid-resource-path'
  | 'resource-disabled'
  | 'unknown-package';

export interface BuiltinDiagnostic {
  severity: BuiltinDiagnosticSeverity;
  code: BuiltinDiagnosticCode;
  /** Package id, skill id or directory the diagnostic is about. */
  subject: string;
  message: string;
  packageId?: string;
  /** Repository-relative path involved, when there is one. */
  path?: string;
}

export interface BuiltinPackageAuthor {
  name: string;
  email?: string;
  url?: string;
}

/** Normalized package metadata, merged from registration overrides and plugin.json. */
export interface BuiltinPackageMetadata {
  id: string;
  name: string;
  description: string;
  version: string;
  author?: BuiltinPackageAuthor;
  license?: string;
  homepage?: string;
  repository?: string;
  keywords: readonly string[];
}

export interface BuiltinPackageOverrides {
  name?: string;
  description?: string;
  version?: string;
  author?: string | BuiltinPackageAuthor;
  license?: string;
  homepage?: string;
  repository?: string;
  keywords?: readonly string[];
  category?: SkillCategory;
  icon?: string;
  tags?: readonly string[];
}

export interface BuiltinPackageRegistration {
  kind: 'package';
  /** Stable lowercase package id, used as the namespace of its skill ids. */
  id: string;
  /** Package directory relative to `src/builtins`. Defaults to `plugins/<id>`. */
  root?: string;
  /** Skill roots inside the package, relative to the package root. Auto-detected when omitted. */
  skillRoots?: readonly string[];
  /** AP-Chat metadata overrides; upstream files are never rewritten. */
  overrides?: BuiltinPackageOverrides;
  /** Declarative WorkspacePlugin manifests contributed by this package. */
  workspacePlugins?: readonly string[];
  /** Static APX capability manifests contributed by this package. */
  apxManifests?: readonly string[];
  /** Upstream repository the package was copied from, for provenance. */
  upstream?: { source: string };
  enabled?: boolean;
}

export interface BuiltinStandaloneSkillRootRegistration {
  kind: 'standalone-skills';
  id: string;
  /** Skill root relative to `src/builtins`; must live under `skills/`. */
  root: string;
  enabled?: boolean;
}

export type BuiltinRegistration = BuiltinPackageRegistration | BuiltinStandaloneSkillRootRegistration;

export interface BuiltinPackageProvenance {
  kind: 'first-party';
  origin: 'ap-chat' | 'upstream';
  source?: string;
}

/** Legacy integration fields, kept for existing callers and diagnostics. */
export interface BuiltinPackageContributions {
  workspacePlugins: readonly string[];
  apxManifests: readonly string[];
}

/** Lifecycle state of a package or skill in the unified catalog. */
export type BuiltinLifecycleState =
  | 'discovered'
  | 'validated'
  | 'available'
  | 'enabled'
  | 'disabled'
  | 'degraded'
  | 'unavailable';

/** Ownership classification that cannot be flattened by serialization. */
export type BuiltinSkillOwnership = 'plugin' | 'standalone';

export type BuiltinPackageValidationStatus = 'valid' | 'degraded' | 'invalid' | 'disabled';

export type BuiltinPluginContributionKind =
  | 'script'
  | 'reference'
  | 'asset'
  | 'tool'
  | 'command'
  | 'workflow'
  | 'other';

/** Provenance retained by every plugin-owned child, file and resource. */
export interface BuiltinPackageResourceProvenance {
  ownerPluginId: string;
  ownerPluginFolderName: string;
  ownerPluginDisplayName: string;
  packageRelativePath: string;
  sourcePath: string;
}

export interface BuiltinPluginFileContribution {
  id: string;
  ownerPluginId: string;
  packageRelativePath: string;
  sourcePath: string;
  bytes: number;
  isText: boolean;
  isExecutable: boolean;
  kind: BuiltinPluginContributionKind;
  provenance: BuiltinPackageResourceProvenance;
}

export interface BuiltinPluginIntegration {
  id: string;
  ownerPluginId: string;
  kind: 'workspace-plugin' | 'apx-manifest';
  packageRelativePath: string;
  sourcePath: string;
  exists: boolean;
  provenance: BuiltinPackageResourceProvenance;
}

/** Metadata view of a plugin-owned skill; full instructions stay in the runtime index. */
export interface BuiltinPluginSkillContribution {
  id: string;
  ownership: 'plugin';
  ownerPluginId: string;
  ownerPluginFolderName: string;
  ownerPluginDisplayName: string;
  packageRelativePath: string;
  sourcePath: string;
  skillRoot: string;
  name: string;
  description: string;
  version: string;
  category: SkillCategory;
  tags: readonly string[];
  icon: string;
  enabled: boolean;
  state: BuiltinLifecycleState;
  files: readonly SkillFileEntry[];
  missingResources: readonly string[];
  scripts: readonly string[];
  dependencies: readonly string[];
  environmentVars: readonly string[];
  compatibilityWarnings: readonly string[];
  provenance: SkillProvenance;
}

/** Every contribution owned by one built-in plugin package. */
export interface BuiltinPluginOwnedContributions {
  skills: readonly BuiltinPluginSkillContribution[];
  tools: readonly BuiltinPluginFileContribution[];
  commands: readonly BuiltinPluginFileContribution[];
  workflows: readonly BuiltinPluginFileContribution[];
  scripts: readonly BuiltinPluginFileContribution[];
  references: readonly BuiltinPluginFileContribution[];
  assets: readonly BuiltinPluginFileContribution[];
  resources: readonly BuiltinPluginFileContribution[];
  integrations: readonly BuiltinPluginIntegration[];
  requirements: readonly string[];
  workspacePlugins: readonly string[];
  apxManifests: readonly string[];
  /** Package-level assets used by the legacy summary shape. */
}

export interface BuiltinPackage {
  id: string;
  folderName: string;
  displayName: string;
  /** Package directory relative to the repository root. */
  root: string;
  metadata: BuiltinPackageMetadata;
  enabled: boolean;
  skillRoots: readonly string[];
  provenance: BuiltinPackageProvenance;
  contributions: BuiltinPackageContributions;
}

/** Raw file read from disk before catalog normalization. */
export interface RawBuiltinFile {
  path: string;
  bytes: number;
  isText: boolean;
  isExecutable: boolean;
  /** Present only for text files captured within the inline budget. */
  content?: string;
}

export interface RawBuiltinSkillSource {
  dirName: string;
  /** Repository-relative skill directory, using forward slashes. */
  relativeDir: string;
  /** Skill root relative to the package, or the standalone root. */
  skillRoot: string;
  files: readonly RawBuiltinFile[];
}

export interface RawBuiltinSkillRoot {
  root: string;
  /** True when the registration named this root explicitly. */
  declared: boolean;
  exists: boolean;
  skills: readonly RawBuiltinSkillSource[];
}

export interface RawBuiltinPackageEntry {
  registration: NormalizedBuiltinPackage;
  /** Repository-relative package root. */
  logicalRoot: string;
  rootExists: boolean;
  /** Raw text of `plugin.json`, when the file is present. */
  manifestRaw?: string;
  /** Set when `plugin.json` exists but could not be read safely. */
  manifestError?: string;
  skillRoots: readonly RawBuiltinSkillRoot[];
  /** Package-level file metadata outside skill directories. */
  packageFiles?: readonly RawBuiltinFile[];
  /** Dependency requirements declared by package metadata files. */
  packageRequirements?: readonly string[];
}

export interface RawBuiltinStandaloneRoot {
  registration: NormalizedStandaloneRoot;
  logicalRoot: string;
  rootExists: boolean;
  skills: readonly RawBuiltinSkillSource[];
}

export interface RawBuiltinSources {
  packages: readonly RawBuiltinPackageEntry[];
  standalone: readonly RawBuiltinStandaloneRoot[];
  diagnostics: readonly BuiltinDiagnostic[];
  watchedFiles: readonly string[];
}

export interface NormalizedBuiltinPackage {
  kind: 'package';
  id: string;
  /** Relative to `src/builtins`, e.g. `plugins/K-Dense Scientific Agent Skills`. */
  root: string;
  /** Exact package directory name; authoritative user-facing display name. */
  folderName: string;
  displayName: string;
  skillRoots: readonly string[];
  /** True when the registration explicitly named skill roots. */
  skillRootsDeclared: boolean;
  overrides?: BuiltinPackageOverrides;
  workspacePlugins: readonly string[];
  apxManifests: readonly string[];
  upstreamSource?: string;
  enabled: boolean;
}

export interface NormalizedStandaloneRoot {
  kind: 'standalone-skills';
  id: string;
  /** Relative to `src/builtins`, e.g. `skills`. */
  root: string;
  enabled: boolean;
}

export interface BuiltinSkillDescriptor {
  id: string;
  /** Ownership is explicit and survives serialization. */
  ownership: BuiltinSkillOwnership;
  /** Parent plugin id for plugin-owned skills; absent for standalone skills. */
  ownerPluginId?: string;
  /** Parent plugin folder name for plugin-owned skills. */
  ownerPluginFolderName?: string;
  packageId?: string;
  packageName?: string;
  name: string;
  description: string;
  instructions: string;
  /** Repository-relative directory of the skill. */
  dir: string;
  /** Original repository-relative skill directory (same as `dir`). */
  sourcePath: string;
  /** Path relative to the owning package; absent for standalone skills. */
  packageRelativePath?: string;
  version: string;
  license?: string;
  category: SkillCategory;
  tags: readonly string[];
  icon: string;
  enabled: boolean;
  /** Lifecycle state after validation and compatibility analysis. */
  state: BuiltinLifecycleState;
  files: readonly SkillFileEntry[];
  resources: readonly SkillResourceEntry[];
  resourceDescriptors?: readonly SkillResourceDescriptor[];
  resourceSummary?: SkillResourceSummary;
  dependencyReport?: SkillDependencyReport;
  frontmatterDiagnostics?: readonly SkillFrontmatterDiagnostic[];
  missingResources: readonly string[];
  /** Complete flat frontmatter metadata, preserved for callers that need it. */
  frontmatter: Readonly<Record<string, string>>;
  /** Structured source frontmatter, including unknown upstream fields. */
  sourceMetadata: Readonly<Record<string, unknown>>;
  /** Upstream `allowed-tools` declarations (declarations, not permissions). */
  declaredTools: readonly string[];
  /** Host actions mapped from declared tools. */
  hostActions: readonly string[];
  /** Host capabilities the skill's declared operations use. */
  capabilities: readonly string[];
  /** Declared dependencies (packages/runtimes). Informational only. */
  dependencies: readonly string[];
  /** Environment/credential variable names declared by the skill. */
  environmentVars: readonly string[];
  /** Executable companion scripts (never executed at discovery). */
  scripts: readonly string[];
  /** Compatibility/validation warnings that degrade the skill. */
  compatibilityWarnings: readonly string[];
  composition?: SkillCompositionMeta;
  disableModelInvocation?: boolean;
  hash: string;
  provenance: SkillProvenance;
}

export interface BuiltinPluginPackage {
  id: string;
  /** Exact directory name under `src/builtins/plugins/`. */
  folderName: string;
  /** Authoritative display name, always equal to `folderName`. */
  displayName: string;
  version: string;
  description: string;
  author?: BuiltinPackageAuthor;
  license?: string;
  /** Repository-relative package root. */
  root: string;
  rootDirectory: string;
  /** Package-relative root, e.g. `plugins/K-Dense Scientific Agent Skills`. */
  packageRelativeRoot: string;
  enabled: boolean;
  state: BuiltinLifecycleState;
  validationStatus: BuiltinPackageValidationStatus;
  metadata: BuiltinPackageMetadata;
  skillRoots: readonly string[];
  skillIds: readonly string[];
  skillCount: number;
  provenance: BuiltinPackageProvenance;
  /** Complete package-owned contributions used by the package detail view. */
  owned: BuiltinPluginOwnedContributions;
  /** Legacy integration summary kept for existing callers. */
  contributions: BuiltinPackageContributions;
  diagnostics: { errors: number; warnings: number };
  /** Complete flat metadata from plugin.json and package metadata files. */
  metadataRecord: Record<string, unknown>;
}

/** @deprecated Use BuiltinPluginPackage. Kept as an alias for existing imports. */
export type BuiltinPackageSummary = BuiltinPluginPackage;

export interface BuiltinCatalogSnapshot {
  version: 2;
  /** View 1: built-in plugin packages and all their owned contributions. */
  packages: readonly BuiltinPluginPackage[];
  /** View 2: standalone built-in skills only. */
  standaloneSkills: readonly BuiltinSkillDescriptor[];
  /** View 3: derived runtime skill index used by the skill router. */
  skills: readonly BuiltinSkillDescriptor[];
  diagnostics: readonly BuiltinDiagnostic[];
}

/** Persisted enablement override for one package or child skill. */
export interface BuiltinEnablementEntry {
  enabled: boolean;
  updatedAt: number;
}

/**
 * User-scoped enablement overlays. The catalog stays immutable; this overlay
 * never changes package contents or global defaults.
 */
export interface BuiltinEnablementState {
  version: 1;
  packages: Record<string, BuiltinEnablementEntry>;
  skills: Record<string, BuiltinEnablementEntry>;
}

/** Lightweight per-user overlay for built-in plugin and child-skill enablement. */
export interface BuiltinPluginEnablementState {
  version: 1;
  disabledPlugins: Record<string, boolean>;
  disabledSkillsByPlugin: Record<string, string[]>;
}

export interface BuiltinPackageResourceResult {
  ok: true;
  packageId: string;
  ownerPluginId: string;
  ownerPluginDisplayName: string;
  packageRelativePath: string;
  sourcePath: string;
  bytes: number;
  isText: boolean;
  isExecutable: boolean;
  content: string;
}

export type BuiltinPackageResourceLookup =
  | BuiltinPackageResourceResult
  | { ok: false; error: string; code?: BuiltinDiagnosticCode };
