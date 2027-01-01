/**
 * Classify package-level files into contribution categories without executing
 * or rewriting them. Paths stay package-relative so ownership is preserved.
 */

import type {
  BuiltinPluginContributionKind,
  BuiltinPluginFileContribution,
  BuiltinPluginIntegration,
  BuiltinPluginSkillContribution,
  BuiltinPluginOwnedContributions,
  BuiltinPackageResourceProvenance,
  BuiltinPluginPackage,
} from './types';

const SCRIPT_EXT_RE = /\.(py|sh|bash|zsh|fish|cmd|bat|ps1|m?js|cjs|ts|mts|rb|pl|r)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|tiff?|avif|pdf)$/i;
const DOC_EXT_RE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const CONFIG_EXT_RE = /\.(json|jsonc|ya?ml|toml|ini|cfg|xml|lock)$/i;

function firstSegment(relativePath: string): string {
  const index = relativePath.indexOf('/');
  return index === -1 ? '' : relativePath.slice(0, index).toLowerCase();
}

export function classifyPackageContribution(
  relativePath: string,
  file: { isExecutable?: boolean },
): BuiltinPluginContributionKind {
  const lower = relativePath.toLowerCase();
  const top = firstSegment(lower);
  if (top === 'tools' || lower.includes('/tools/')) return 'tool';
  if (top === 'assets' || IMAGE_EXT_RE.test(lower)) return 'asset';
  if (top === 'commands') return 'command';
  if (top === 'workflows' || top === 'hooks') return 'workflow';
  if (top === 'scripts') return 'script';
  if (top === 'references' || top === 'docs' || top === 'policies') return 'reference';
  if (SCRIPT_EXT_RE.test(lower) || file.isExecutable) return 'script';
  if (DOC_EXT_RE.test(lower)) return 'reference';
  if (CONFIG_EXT_RE.test(lower)) return 'other';
  return 'other';
}

export function buildPackageContributionProvenance(
  pkg: Pick<BuiltinPluginPackage, 'id' | 'folderName' | 'displayName' | 'root'>,
  packageRelativePath: string,
): BuiltinPackageResourceProvenance {
  return {
    ownerPluginId: pkg.id,
    ownerPluginFolderName: pkg.folderName,
    ownerPluginDisplayName: pkg.displayName,
    packageRelativePath,
    sourcePath: `${pkg.root}/${packageRelativePath}`,
  };
}

export function buildPackageFileContribution(
  pkg: Pick<BuiltinPluginPackage, 'id' | 'folderName' | 'displayName' | 'root'>,
  file: { path: string; bytes: number; isText: boolean; isExecutable: boolean },
): BuiltinPluginFileContribution {
  return {
    id: `${pkg.id}:${file.path}`,
    ownerPluginId: pkg.id,
    packageRelativePath: file.path,
    sourcePath: `${pkg.root}/${file.path}`,
    bytes: file.bytes,
    isText: file.isText,
    isExecutable: file.isExecutable,
    kind: classifyPackageContribution(file.path, file),
    provenance: buildPackageContributionProvenance(pkg, file.path),
  };
}

export function buildPackageContributions(params: {
  pkg: Pick<BuiltinPluginPackage, 'id' | 'folderName' | 'displayName' | 'root'>;
  skills: readonly BuiltinPluginSkillContribution[];
  files: readonly { path: string; bytes: number; isText: boolean; isExecutable: boolean }[];
  workspacePlugins: readonly string[];
  apxManifests: readonly string[];
  requirements: readonly string[];
}): BuiltinPluginOwnedContributions {
  const resources = params.files.map((file) => buildPackageFileContribution(params.pkg, file));
  const byKind = (kind: BuiltinPluginContributionKind): BuiltinPluginFileContribution[] =>
    resources.filter((entry) => entry.kind === kind);
  const integrations: BuiltinPluginIntegration[] = [
    ...params.workspacePlugins.map((relativePath): BuiltinPluginIntegration => ({
      id: `${params.pkg.id}:workspace:${relativePath}`,
      ownerPluginId: params.pkg.id,
      kind: 'workspace-plugin',
      packageRelativePath: relativePath,
      sourcePath: `${params.pkg.root}/${relativePath}`,
      exists: params.files.some((file) => file.path === relativePath),
      provenance: buildPackageContributionProvenance(params.pkg, relativePath),
    })),
    ...params.apxManifests.map((relativePath): BuiltinPluginIntegration => ({
      id: `${params.pkg.id}:apx:${relativePath}`,
      ownerPluginId: params.pkg.id,
      kind: 'apx-manifest',
      packageRelativePath: relativePath,
      sourcePath: `${params.pkg.root}/${relativePath}`,
      exists: params.files.some((file) => file.path === relativePath),
      provenance: buildPackageContributionProvenance(params.pkg, relativePath),
    })),
  ];
  const requirements = new Set<string>(params.requirements);
  for (const skill of params.skills) {
    for (const dependency of skill.dependencies) requirements.add(dependency);
    for (const envVar of skill.environmentVars) requirements.add(`env: ${envVar}`);
  }
  return {
    skills: params.skills,
    tools: byKind('tool'),
    commands: byKind('command'),
    workflows: byKind('workflow'),
    scripts: byKind('script'),
    references: byKind('reference'),
    assets: byKind('asset'),
    resources,
    integrations,
    requirements: [...requirements].sort((a, b) => a.localeCompare(b)),
    workspacePlugins: [...params.workspacePlugins],
    apxManifests: [...params.apxManifests],
  };
}
