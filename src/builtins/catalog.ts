/**
 * Pure built-in catalog builder.
 *
 * The same function runs in the Vite asset plugin (browser snapshot) and on
 * the Node server, so both catalogs derive identical skill ids, names,
 * descriptions, paths, enabled state and provenance from one index.
 */

import type {
  SkillCategory,
  SkillCompositionMeta,
  SkillFileEntry,
  SkillProvenance,
  SkillResourceEntry,
} from '../types/skills';
import { SKILL_COMPOSITION_METADATA, normalizeSkillId } from '../constants/skill-composition';
import { tokenizeSkillText } from '../engine/skill-injector';
import { parseSkillFrontmatter } from './frontmatter';
import { resolveBuiltinSkillId } from './ids';
import { analyzeSkillRequirements } from './compat';
import { analyzeSkillDependencyFiles } from './dependencies';
import {
  classifyResourceKind,
  detectMimeType,
  detectScriptRuntime,
  isDependencyManifestFile,
  isSensitiveResourcePath,
  makeResourceId,
  resolveResourceAvailability,
  summarizeSkillResources,
  toLegacySkillFileKind,
  type SkillResourceDescriptor,
} from './resources';
import {
  BUILTIN_MAX_RESOURCE_BYTES,
  BUILTIN_MAX_SKILL_DOCUMENT_BYTES,
  BUILTIN_MAX_TOTAL_RESOURCE_BYTES,
  findDetailedSkillReferences,
  findSkillDirectoryReferences,
  hashSkillContent,
} from './skill-scan';
import type {
  BuiltinCatalogSnapshot,
  BuiltinDiagnostic,
  BuiltinPackage,
  BuiltinPackageAuthor,
  BuiltinPackageMetadata,
  BuiltinPackageOverrides,
  BuiltinPackageProvenance,
  BuiltinPackageValidationStatus,
  BuiltinPluginPackage,
  BuiltinPluginSkillContribution,
  BuiltinSkillDescriptor,
  BuiltinSkillOwnership,
  NormalizedBuiltinPackage,
  RawBuiltinPackageEntry,
  RawBuiltinSkillSource,
  RawBuiltinSources,
} from './types';
import { buildPackageContributions } from './package-contributions';

const SKILL_CATEGORIES: readonly SkillCategory[] = [
  'frontend',
  'backend',
  'data',
  'devops',
  'design',
  'writing',
  'analysis',
  'security',
  'mobile',
  'general',
];

const STANDARD_COMPANION_RE = /^(references|rules|scripts|docs|resources|examples|templates)\//i;

export interface ParsedUpstreamManifest {
  name?: string;
  description?: string;
  version?: string;
  author?: BuiltinPackageAuthor;
  license?: string;
  homepage?: string;
  repository?: string;
  keywords?: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseAuthor(value: unknown, errors: string[]): BuiltinPackageAuthor | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const name = value.trim();
    if (!name) {
      errors.push('"author" must not be empty.');
      return undefined;
    }
    return { name };
  }
  const record = asRecord(value);
  if (!record) {
    errors.push('"author" must be a string or an object with a name.');
    return undefined;
  }
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  if (!name) {
    errors.push('"author.name" must be a non-empty string.');
    return undefined;
  }
  const author: BuiltinPackageAuthor = { name };
  if (record.email !== undefined) {
    if (typeof record.email !== 'string') errors.push('"author.email" must be a string.');
    else if (record.email.trim()) author.email = record.email.trim();
  }
  if (record.url !== undefined) {
    if (typeof record.url !== 'string') errors.push('"author.url" must be a string.');
    else if (record.url.trim()) author.url = record.url.trim();
  }
  return author;
}

function parseOptionalString(
  record: Record<string, unknown>,
  key: string,
  errors: string[],
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    errors.push(`"${key}" must be a string.`);
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseLicense(value: unknown, errors: string[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  const record = asRecord(value);
  if (record && typeof record.type === 'string') return record.type.trim() || undefined;
  errors.push('"license" must be a string or an object with a type.');
  return undefined;
}

function parseRepository(value: unknown, errors: string[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  const record = asRecord(value);
  if (record && typeof record.url === 'string') return record.url.trim() || undefined;
  errors.push('"repository" must be a string or an object with a url.');
  return undefined;
}

function parseKeywords(value: unknown, errors: string[]): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    errors.push('"keywords" must be an array of strings.');
    return undefined;
  }
  const keywords: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      errors.push('"keywords" must contain only strings.');
      return undefined;
    }
    const trimmed = entry.trim();
    if (trimmed) keywords.push(trimmed);
  }
  return keywords;
}

export function parseUpstreamManifest(raw: string): { manifest?: ParsedUpstreamManifest; errors: string[] } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return { errors: [`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const record = asRecord(value);
  if (!record) return { errors: ['plugin.json must contain a JSON object.'] };

  const errors: string[] = [];
  const manifest: ParsedUpstreamManifest = {};
  const name = parseOptionalString(record, 'name', errors);
  const description = parseOptionalString(record, 'description', errors);
  const version = parseOptionalString(record, 'version', errors);
  const homepage = parseOptionalString(record, 'homepage', errors);
  const author = parseAuthor(record.author, errors);
  const license = parseLicense(record.license, errors);
  const repository = parseRepository(record.repository, errors);
  const keywords = parseKeywords(record.keywords, errors);

  if (name) manifest.name = name;
  if (description) manifest.description = description;
  if (version) manifest.version = version;
  if (homepage) manifest.homepage = homepage;
  if (author) manifest.author = author;
  if (license) manifest.license = license;
  if (repository) manifest.repository = repository;
  if (keywords) manifest.keywords = keywords;

  if (errors.length > 0) return { errors };
  return { manifest, errors: [] };
}

function normalizeOverrideAuthor(author: BuiltinPackageOverrides['author']): BuiltinPackageAuthor | undefined {
  if (!author) return undefined;
  if (typeof author === 'string') {
    const name = author.trim();
    return name ? { name } : undefined;
  }
  const name = typeof author.name === 'string' ? author.name.trim() : '';
  if (!name) return undefined;
  return {
    name,
    ...(typeof author.email === 'string' && author.email.trim() ? { email: author.email.trim() } : {}),
    ...(typeof author.url === 'string' && author.url.trim() ? { url: author.url.trim() } : {}),
  };
}

export function resolvePackageMetadata(
  registration: NormalizedBuiltinPackage,
  manifest: ParsedUpstreamManifest | undefined,
): BuiltinPackageMetadata {
  const overrides = registration.overrides ?? {};
  const author = normalizeOverrideAuthor(overrides.author) ?? manifest?.author;
  const license = (typeof overrides.license === 'string' && overrides.license.trim()) || manifest?.license;
  const homepage = (typeof overrides.homepage === 'string' && overrides.homepage.trim()) || manifest?.homepage;
  const repository = (typeof overrides.repository === 'string' && overrides.repository.trim()) || manifest?.repository;
  const keywords = overrides.keywords ?? manifest?.keywords ?? [];
  return {
    id: registration.id,
    name: (typeof overrides.name === 'string' && overrides.name.trim()) || manifest?.name || registration.id,
    description: (typeof overrides.description === 'string' && overrides.description.trim()) || manifest?.description || '',
    version: (typeof overrides.version === 'string' && overrides.version.trim()) || manifest?.version || '0.0.0',
    ...(author ? { author } : {}),
    ...(license ? { license } : {}),
    ...(homepage ? { homepage } : {}),
    ...(repository ? { repository } : {}),
    keywords: [...keywords],
  };
}

function resolvePackageProvenance(
  registration: NormalizedBuiltinPackage,
  manifest: ParsedUpstreamManifest | undefined,
): BuiltinPackageProvenance {
  const source = registration.upstreamSource ?? manifest?.repository ?? manifest?.homepage;
  return source
    ? { kind: 'first-party', origin: 'upstream', source }
    : { kind: 'first-party', origin: 'ap-chat' };
}

function parseFrontmatterTags(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return inner
    .split(',')
    .map((tag) => tag.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function parseSkillCategory(raw: string | undefined, fallback: SkillCategory): SkillCategory {
  const value = raw?.trim().toLowerCase() as SkillCategory | undefined;
  return value && SKILL_CATEGORIES.includes(value) ? value : fallback;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim());
  if (typeof value === 'string') return value.split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean);
  return [];
}

function deriveSkillTags(name: string, description: string): string[] {
  const tokens = [...tokenizeSkillText(name), ...tokenizeSkillText(description)];
  const preferred = [...new Set(tokens)].filter((token) => token.length >= 3);
  return preferred.slice(0, 12);
}

/** Optional composition metadata derived from explicit frontmatter fields only. */
function frontmatterComposition(data: Readonly<Record<string, unknown>>): SkillCompositionMeta | undefined {
  const activation = stringList(data.activation ?? data.triggers);
  const aliases = stringList(data.aliases ?? data.alias);
  const negativeCriteria = stringList(data['negative-criteria'] ?? data.negativeCriteria ?? data['not-for'] ?? data.notFor);
  const intendedRequests = stringList(data['intended-requests'] ?? data.intendedRequests ?? data.examples);
  const requiresUiRaw = data['requires-ui-intent'] ?? data.requiresUiIntent;
  const requiresUiIntent = requiresUiRaw === true || requiresUiRaw === 'true';
  const related = stringList(data['related-skills'] ?? data.relatedSkills);
  const conflicts = stringList(data['conflicts-with'] ?? data.conflictsWith);
  const phaseRaw = typeof data.phase === 'string' ? data.phase.trim() : '';
  const phase = phaseRaw === 'analysis' || phaseRaw === 'implementation' || phaseRaw === 'verification' ? phaseRaw : undefined;
  const requiresCapabilities = stringList(data['requires-capabilities'] ?? data.requiresCapabilities);
  const rawCost = data.contextCostTokens ?? data['context-cost-tokens'];
  const contextCostTokens = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : undefined;
  const disableRaw = data['disable-model-invocation'] ?? data.disableModelInvocation;
  const disableModelInvocation = disableRaw === true || disableRaw === 'true';
  const autoSelectRaw = typeof data.autoSelect === 'string' ? data.autoSelect.trim() : '';
  const autoSelect = disableModelInvocation
    ? 'explicit'
    : autoSelectRaw === 'always' || autoSelectRaw === 'agent' || autoSelectRaw === 'explicit' ? autoSelectRaw : undefined;
  const meta: SkillCompositionMeta = {};
  if (activation.length > 0) meta.activation = activation;
  if (aliases.length > 0) meta.aliases = aliases;
  if (negativeCriteria.length > 0) meta.negativeCriteria = negativeCriteria;
  if (intendedRequests.length > 0) meta.intendedRequests = intendedRequests;
  if (requiresUiIntent) meta.requiresUiIntent = true;
  if (related.length > 0) meta.relatedSkills = related.map(normalizeSkillId);
  if (conflicts.length > 0) meta.conflictsWith = conflicts.map(normalizeSkillId);
  if (phase) meta.phase = phase;
  if (requiresCapabilities.length > 0) meta.requiresCapabilities = requiresCapabilities;
  if (contextCostTokens !== undefined) meta.contextCostTokens = contextCostTokens;
  if (autoSelect) meta.autoSelect = autoSelect;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function isRefPathUnsafe(ref: string): boolean {
  if (!ref || ref.includes('\\') || ref.includes('\0')) return true;
  if (ref.startsWith('/') || /^[A-Za-z]:/.test(ref)) return true;
  return ref.split('/').some((segment) => segment === '..');
}

function skillFileExists(companionPaths: readonly string[], ref: string): boolean {
  const clean = ref.replace(/\/+$/, '');
  if (!clean) return false;
  if (clean.toLowerCase() === 'skill.md') return true;
  if (companionPaths.includes(clean)) return true;
  return companionPaths.some((candidate) => candidate.startsWith(`${clean}/`));
}

interface SkillBuildContext {
  ownership: BuiltinSkillOwnership;
  ownerPluginId?: string;
  ownerPluginFolderName?: string;
  packageId?: string;
  packageName?: string;
  packageRoot: string;
  packageVersion?: string;
  packageOverrides?: BuiltinPackageOverrides;
  provenance: SkillProvenance;
  enabled: boolean;
  embedResourceContents: boolean;
}

interface SkillBuildResult {
  descriptor?: BuiltinSkillDescriptor;
  diagnostics: BuiltinDiagnostic[];
}

export interface BuildBuiltinCatalogOptions {
  /** Embed companion text contents in the catalog snapshot (default true). */
  embedResourceContents?: boolean;
}

function buildSkillDescriptor(
  rawSkill: RawBuiltinSkillSource,
  context: SkillBuildContext,
): SkillBuildResult {
  const diagnostics: BuiltinDiagnostic[] = [];
  const manifestFile = rawSkill.files.find((file) => file.path.toLowerCase() === 'skill.md');
  const manifestPath = `${rawSkill.relativeDir}/SKILL.md`;
  if (!manifestFile) {
    diagnostics.push({
      severity: 'error',
      code: 'invalid-skill-manifest',
      subject: rawSkill.relativeDir,
      ...(context.packageId ? { packageId: context.packageId } : {}),
      path: rawSkill.relativeDir,
      message: `Skill directory "${rawSkill.relativeDir}" has no SKILL.md.`,
    });
    return { diagnostics };
  }
  if (manifestFile.content === undefined) {
    diagnostics.push({
      severity: 'error',
      code: 'invalid-skill-manifest',
      subject: manifestPath,
      ...(context.packageId ? { packageId: context.packageId } : {}),
      path: rawSkill.relativeDir,
      message: `SKILL.md in "${rawSkill.relativeDir}" could not be read or exceeds ${BUILTIN_MAX_SKILL_DOCUMENT_BYTES} bytes.`,
    });
    return { diagnostics };
  }

  const { meta, body, data, diagnostics: frontmatterDiagnostics } = parseSkillFrontmatter(manifestFile.content);
  const name = (meta.name ?? '').trim();
  const description = (meta.description ?? '').trim();
  const instructions = body.trim();
  if (!name || !description || !instructions) {
    const missing = [
      !name ? 'name' : '',
      !description ? 'description' : '',
      !instructions ? 'instruction body' : '',
    ].filter(Boolean).join(', ');
    diagnostics.push({
      severity: 'error',
      code: 'invalid-skill-manifest',
      subject: manifestPath,
      ...(context.packageId ? { packageId: context.packageId } : {}),
      path: rawSkill.relativeDir,
      message: `SKILL.md in "${rawSkill.relativeDir}" is missing required ${missing}.`,
    });
    return { diagnostics };
  }

  const id = resolveBuiltinSkillId({ packageId: context.packageId, dirName: rawSkill.dirName });
  const companionFiles = rawSkill.files
    .filter((file) => file !== manifestFile)
    .sort((a, b) => a.path.localeCompare(b.path));
  const companionPaths = companionFiles.map((file) => file.path);

  const missingResources: string[] = [];
  const explicitRefs = new Set<string>();
  for (const ref of findDetailedSkillReferences(instructions)) {
    if (ref.isExternal) continue;
    if (ref.isPluginShared) {
      if (context.ownership !== 'plugin') {
        missingResources.push(`${ref.normalized} (plugin-shared references require a plugin-owned skill)`);
      }
      continue;
    }
    if (ref.path) explicitRefs.add(ref.path);
  }
  for (const dirRef of findSkillDirectoryReferences(instructions)) {
    for (const file of companionFiles) {
      if (file.isText && file.path.startsWith(`${dirRef}/`)) explicitRefs.add(file.path);
    }
  }

  for (const ref of [...explicitRefs].sort((a, b) => a.localeCompare(b))) {
    if (isRefPathUnsafe(ref)) {
      missingResources.push(`${ref} (escapes the skill directory)`);
    } else if (!skillFileExists(companionPaths, ref)) {
      missingResources.push(ref);
    }
  }

  const resourceSource = context.ownership === 'plugin' ? 'builtin-plugin' : 'builtin-standalone';
  const resourceDescriptors: SkillResourceDescriptor[] = companionFiles.map((file) => {
    const mimeInfo = detectMimeType(file.path);
    const runtime = detectScriptRuntime(file.path);
    const kind = classifyResourceKind(file.path, mimeInfo.mimeType);
    const blocked = isSensitiveResourcePath(file.path);
    const availabilityInfo = resolveResourceAvailability({
      relativePath: file.path,
      mimeType: mimeInfo.mimeType,
      isText: file.isText,
      runtime,
      blocked,
    });
    const dot = file.path.lastIndexOf('.');
    const base = file.path.split('/').pop() ?? file.path;
    const extension = dot > file.path.lastIndexOf('/') ? file.path.slice(dot).toLowerCase() : '';
    return {
      id: makeResourceId(id, file.path, resourceSource),
      skillId: id,
      ...(context.ownerPluginId ? { ownerPluginId: context.ownerPluginId } : {}),
      relativePath: file.path,
      sourcePath: `${rawSkill.relativeDir}/${file.path}`,
      name: base,
      extension,
      kind,
      mimeType: mimeInfo.mimeType,
      size: file.bytes,
      isText: file.isText,
      isExecutable: file.isExecutable,
      ...(runtime ? { runtime } : {}),
      source: resourceSource,
      availability: availabilityInfo.availability,
      ...(availabilityInfo.warnings.length > 0 ? { warnings: availabilityInfo.warnings } : {}),
      referencedBySkill: explicitRefs.has(file.path),
    };
  });
  const resourceSummary = summarizeSkillResources(resourceDescriptors);
  const manifestCandidates = companionFiles
    .filter((file) => isDependencyManifestFile(file.path) && file.content !== undefined && !isSensitiveResourcePath(file.path))
    .map((file) => ({ path: file.path, content: file.content! }));
  const dependencyReport = analyzeSkillDependencyFiles(manifestCandidates);

  const files: SkillFileEntry[] = companionFiles.map((file, idx) => {
    const desc = resourceDescriptors[idx];
    return {
      path: file.path,
      bytes: file.bytes,
      isText: file.isText,
      isExecutable: file.isExecutable,
      kind: toLegacySkillFileKind(desc.kind, desc.mimeType),
    };
  });

  const prioritized = [...companionFiles].sort((a, b) => {
    const explicitDiff = Number(explicitRefs.has(b.path)) - Number(explicitRefs.has(a.path));
    if (explicitDiff !== 0) return explicitDiff;
    const standardDiff = Number(STANDARD_COMPANION_RE.test(b.path)) - Number(STANDARD_COMPANION_RE.test(a.path));
    if (standardDiff !== 0) return standardDiff;
    return a.path.localeCompare(b.path);
  });

  const resources: SkillResourceEntry[] = [];
  if (context.embedResourceContents) {
    let totalBytes = 0;
    for (const file of prioritized) {
      if (!file.isText || file.content === undefined) continue;
      if (isSensitiveResourcePath(file.path)) continue;
      if (file.bytes > BUILTIN_MAX_RESOURCE_BYTES) continue;
      if (totalBytes + file.bytes > BUILTIN_MAX_TOTAL_RESOURCE_BYTES) {
        if (explicitRefs.has(file.path)) {
          missingResources.push(`${file.path} (skill resources exceed ${BUILTIN_MAX_TOTAL_RESOURCE_BYTES} bytes; split the skill)`);
        }
        continue;
      }
      totalBytes += file.bytes;
      resources.push({ path: file.path, bytes: file.bytes, content: file.content });
    }
  }

  const overrides = context.packageOverrides;
  const category = parseSkillCategory(
    meta.category,
    parseSkillCategory(overrides?.category, 'general'),
  );
  const frontmatterTags = parseFrontmatterTags(meta.tags);
  const tags = frontmatterTags.length > 0
    ? frontmatterTags
    : overrides?.tags && overrides.tags.length > 0
      ? [...overrides.tags]
      : deriveSkillTags(name, description);
  const icon = (meta.icon ?? '').trim() || overrides?.icon?.trim() || 'custom-core';
  const metadataVersion = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
    ? (data.metadata as Record<string, unknown>).version
    : undefined;
  const version = (meta.version ?? '').trim()
    || (typeof metadataVersion === 'string' ? metadataVersion.trim() : '')
    || (typeof metadataVersion === 'number' ? String(metadataVersion) : '')
    || (meta.license ?? '').trim()
    || context.packageVersion
    || 'unversioned';
  const license = (meta.license ?? '').trim() || undefined;
  const compatibility = typeof data.compatibility === 'string' ? data.compatibility : (meta.compatibility ?? '').trim();
  const analysis = analyzeSkillRequirements({
    allowedTools: data['allowed-tools'] ?? meta['allowed-tools'],
    dependencies: data.dependencies ?? data.requires ?? meta.dependencies,
    compatibility,
    sourceMetadata: data,
    files,
  });
  const compatibilityWarnings = analysis.warnings;
  const curatedComposition = SKILL_COMPOSITION_METADATA[id] ?? SKILL_COMPOSITION_METADATA[normalizeSkillId(id)];
  const declaredComposition = frontmatterComposition(data);
  const disableModelInvocation = data['disable-model-invocation'] === true
    || data['disable-model-invocation'] === 'true'
    || data.disableModelInvocation === true;
  const mergedComposition: SkillCompositionMeta = {
    ...(curatedComposition ?? {}),
    ...(declaredComposition ?? {}),
    ...(disableModelInvocation ? { autoSelect: 'explicit' as const } : {}),
  };
  const composition: SkillCompositionMeta | undefined = Object.keys(mergedComposition).length > 0
    ? mergedComposition
    : undefined;
  const state = !context.enabled
    ? 'disabled'
    : missingResources.length > 0 || compatibilityWarnings.length > 0
      ? 'degraded'
      : 'available';
  const hash = hashSkillContent([
    id,
    name,
    description,
    instructions,
    ...resources.map((resource) => `${resource.path}:${resource.content}`),
    ...files.map((file) => `${file.path}:${file.bytes}:${file.isText ? 't' : 'b'}`),
  ]);

  for (const missing of missingResources) {
    diagnostics.push({
      severity: 'warning',
      code: 'missing-skill-resource',
      subject: id,
      ...(context.packageId ? { packageId: context.packageId } : {}),
      path: rawSkill.relativeDir,
      message: `Skill "${id}" references "${missing}", which is not available in "${rawSkill.relativeDir}".`,
    });
  }
  for (const unsupported of analysis.unsupportedTools) {
    diagnostics.push({
      severity: 'warning',
      code: 'unsupported-host-capability',
      subject: id,
      ...(context.packageId ? { packageId: context.packageId } : {}),
      path: rawSkill.relativeDir,
      message: `Skill "${id}" declares upstream tool "${unsupported}", which has no direct AP-Chat host adapter.`,
    });
  }
  if (analysis.dependencies.length > 0) {
    diagnostics.push({
      severity: 'warning',
      code: 'missing-skill-dependency',
      subject: id,
      ...(context.packageId ? { packageId: context.packageId } : {}),
      path: rawSkill.relativeDir,
      message: `Skill "${id}" declares dependency requirement(s): ${analysis.dependencies.slice(0, 4).join('; ')}. AP-Chat never installs them automatically.`,
    });
  }

  const packageRelativePath = context.ownership === 'plugin' && context.packageRoot
    ? (rawSkill.relativeDir.startsWith(`${context.packageRoot}/`)
        ? rawSkill.relativeDir.slice(context.packageRoot.length + 1)
        : rawSkill.relativeDir === context.packageRoot
          ? ''
          : rawSkill.relativeDir)
    : undefined;
  const descriptor: BuiltinSkillDescriptor = {
    id,
    ownership: context.ownership,
    ...(context.ownerPluginId ? { ownerPluginId: context.ownerPluginId } : {}),
    ...(context.ownerPluginFolderName ? { ownerPluginFolderName: context.ownerPluginFolderName } : {}),
    ...(context.packageId ? { packageId: context.packageId } : {}),
    ...(context.packageName ? { packageName: context.packageName } : {}),
    name,
    description,
    instructions,
    dir: rawSkill.relativeDir,
    sourcePath: rawSkill.relativeDir,
    ...(packageRelativePath !== undefined ? { packageRelativePath } : {}),
    version,
    ...(license ? { license } : {}),
    category,
    tags,
    icon,
    enabled: context.enabled,
    state,
    files,
    resources,
    resourceDescriptors,
    resourceSummary,
    dependencyReport,
    frontmatterDiagnostics,
    missingResources,
    frontmatter: { ...meta },
    sourceMetadata: { ...data },
    declaredTools: analysis.declaredTools,
    hostActions: analysis.hostActions,
    capabilities: analysis.capabilities,
    dependencies: analysis.dependencies,
    environmentVars: analysis.environmentVars,
    scripts: analysis.scripts,
    compatibilityWarnings,
    ...(composition ? { composition } : {}),
    ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
    hash,
    provenance: context.provenance,
  };
  return { descriptor, diagnostics };
}

function packageSkillContext(pkg: BuiltinPackage, packageRoot: string, embedResourceContents: boolean): SkillBuildContext {
  return {
    ownership: 'plugin',
    ownerPluginId: pkg.id,
    ownerPluginFolderName: pkg.folderName,
    packageId: pkg.id,
    packageName: pkg.metadata.name,
    packageRoot,
    packageVersion: pkg.metadata.version,
    provenance: {
      kind: 'builtin-package',
      packageId: pkg.id,
      packageName: pkg.metadata.name,
      packageRoot,
      ...(pkg.provenance.source ? { source: pkg.provenance.source } : {}),
    },
    enabled: pkg.enabled,
    embedResourceContents,
  };
}

interface ResolvedPackage {
  pkg: BuiltinPackage;
  overrides?: BuiltinPackageOverrides;
  metadataRecord: Record<string, unknown>;
}

function resolveRawPackage(raw: RawBuiltinPackageEntry): { resolved?: ResolvedPackage; diagnostics: BuiltinDiagnostic[] } {
  const diagnostics: BuiltinDiagnostic[] = [];
  const registration = raw.registration;
  const packageId = registration.id;
  if (!raw.rootExists) {
    diagnostics.push({
      severity: 'error',
      code: 'package-root-missing',
      subject: packageId,
      packageId,
      path: raw.logicalRoot,
      message: `Package "${packageId}" root "${raw.logicalRoot}" does not exist. Copy the package directory before registering it.`,
    });
    return { diagnostics };
  }

  if (raw.manifestError) {
    diagnostics.push({
      severity: 'error',
      code: 'invalid-manifest',
      subject: packageId,
      packageId,
      path: `${raw.logicalRoot}/plugin.json`,
      message: `Package "${packageId}" has an unreadable plugin.json: ${raw.manifestError}`,
    });
    return { diagnostics };
  }

  let manifest: ParsedUpstreamManifest | undefined;
  let metadataRecord: Record<string, unknown> = {}
  if (raw.manifestRaw !== undefined) {
    const parsed = parseUpstreamManifest(raw.manifestRaw);
    if (parsed.errors.length > 0 || !parsed.manifest) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-manifest',
        subject: packageId,
        packageId,
        path: `${raw.logicalRoot}/plugin.json`,
        message: `Package "${packageId}" has an invalid plugin.json: ${parsed.errors.join(' ') || 'manifest could not be parsed.'}`,
      });
      return { diagnostics };
    }
    manifest = parsed.manifest;
    try {
      const rawRecord = asRecord(JSON.parse(raw.manifestRaw));
      if (rawRecord) metadataRecord = { ...rawRecord };
    } catch {
      // parseUpstreamManifest already validated JSON
    }
  }

  const metadata = resolvePackageMetadata(registration, manifest);
  const provenance = resolvePackageProvenance(registration, manifest);
  const folderName = registration.folderName;
  const pkg: BuiltinPackage = {
    id: registration.id,
    folderName,
    displayName: registration.displayName || folderName,
    root: raw.logicalRoot,
    metadata,
    enabled: registration.enabled,
    skillRoots: [...registration.skillRoots],
    provenance,
    contributions: {
      workspacePlugins: [...registration.workspacePlugins],
      apxManifests: [...registration.apxManifests],
    },
  };
  return { resolved: { pkg, overrides: registration.overrides, metadataRecord }, diagnostics };
}

function toPluginSkillContribution(
  pkg: BuiltinPackage,
  descriptor: BuiltinSkillDescriptor,
): BuiltinPluginSkillContribution {
  return {
    id: descriptor.id,
    ownership: 'plugin',
    ownerPluginId: pkg.id,
    ownerPluginFolderName: pkg.folderName,
    ownerPluginDisplayName: pkg.displayName,
    packageRelativePath: descriptor.packageRelativePath ?? descriptor.dir,
    sourcePath: descriptor.sourcePath,
    skillRoot: descriptor.packageRelativePath?.split('/')[0] ?? '',
    name: descriptor.name,
    description: descriptor.description,
    version: descriptor.version,
    category: descriptor.category,
    tags: [...descriptor.tags],
    icon: descriptor.icon,
    enabled: descriptor.enabled,
    state: descriptor.state,
    files: descriptor.files.map((file) => ({ ...file })),
    missingResources: [...descriptor.missingResources],
    scripts: [...descriptor.scripts],
    dependencies: [...descriptor.dependencies],
    environmentVars: [...descriptor.environmentVars],
    compatibilityWarnings: [...descriptor.compatibilityWarnings],
    provenance: { ...descriptor.provenance },
  };
}

export function buildBuiltinCatalog(
  sources: RawBuiltinSources,
  options: BuildBuiltinCatalogOptions = {},
): BuiltinCatalogSnapshot {
  const embedResourceContents = options.embedResourceContents !== false;
  const diagnostics: BuiltinDiagnostic[] = [...sources.diagnostics];
  const packages: BuiltinPluginPackage[] = [];
  const runtimeSkills: BuiltinSkillDescriptor[] = [];
  const standaloneSkills: BuiltinSkillDescriptor[] = [];
  const claimedSkillIds = new Map<string, { packageId?: string; dir: string }>();

  for (const raw of sources.packages) {
    const resolved = resolveRawPackage(raw);
    diagnostics.push(...resolved.diagnostics);
    if (!resolved.resolved) continue;
    const { pkg, overrides, metadataRecord } = resolved.resolved;
    const skillIds: string[] = [];
    const ownedSkillContributions: BuiltinPluginSkillContribution[] = [];

    if (pkg.enabled) {
      const context = packageSkillContext(pkg, raw.logicalRoot, embedResourceContents);
      context.packageOverrides = overrides;
      for (const skillRoot of raw.skillRoots) {
        if (!skillRoot.exists) {
          if (skillRoot.declared) {
            diagnostics.push({
              severity: 'error',
              code: 'skill-root-missing',
              subject: pkg.id,
              packageId: pkg.id,
              path: `${raw.logicalRoot}/${skillRoot.root}`,
              message: `Package "${pkg.id}" declares skill root "${skillRoot.root}", but "${raw.logicalRoot}/${skillRoot.root}" does not exist.`,
            });
          }
          continue;
        }
        for (const rawSkill of skillRoot.skills) {
          const built = buildSkillDescriptor(rawSkill, context);
          diagnostics.push(...built.diagnostics);
          if (!built.descriptor) continue;
          const existing = claimedSkillIds.get(built.descriptor.id);
          if (existing) {
            diagnostics.push({
              severity: 'error',
              code: 'duplicate-skill-id',
              subject: built.descriptor.id,
              packageId: pkg.id,
              path: built.descriptor.dir,
              message: `Skill id "${built.descriptor.id}" from package "${pkg.id}" at "${built.descriptor.dir}" conflicts with ${existing.packageId ? `package "${existing.packageId}"` : 'a standalone skill'} at "${existing.dir}"; the conflicting skill was ignored.`,
            });
            continue;
          }
          claimedSkillIds.set(built.descriptor.id, { packageId: pkg.id, dir: built.descriptor.dir });
          runtimeSkills.push(built.descriptor);
          skillIds.push(built.descriptor.id);
          ownedSkillContributions.push(toPluginSkillContribution(pkg, built.descriptor));
        }
      }
    }

    const packageDiagnostics = diagnostics.filter((entry) =>
      entry.packageId === pkg.id
      || entry.subject === pkg.id
      || (entry.path !== undefined && (entry.path === raw.logicalRoot || entry.path.startsWith(`${raw.logicalRoot}/`))),
    );
    const errorCount = packageDiagnostics.filter((entry) => entry.severity === 'error').length;
    const warningCount = packageDiagnostics.filter((entry) => entry.severity === 'warning').length;
    const packageRoot = pkg.root;
    const packageRelativeRoot = packageRoot.startsWith('src/builtins/')
      ? packageRoot.slice('src/builtins/'.length)
      : raw.registration.root;
    const contributions = buildPackageContributions({
      pkg,
      skills: ownedSkillContributions,
      files: raw.packageFiles ?? [],
      workspacePlugins: raw.registration.workspacePlugins,
      apxManifests: raw.registration.apxManifests,
      requirements: raw.packageRequirements ?? [],
    });
    const legacyContributions = {
      workspacePlugins: [...pkg.contributions.workspacePlugins],
      apxManifests: [...pkg.contributions.apxManifests],
    };
    const validationStatus: BuiltinPackageValidationStatus = !pkg.enabled
      ? 'disabled'
      : errorCount > 0
        ? 'invalid'
        : warningCount > 0
          ? 'degraded'
          : 'valid';
    packages.push({
      id: pkg.id,
      folderName: pkg.folderName,
      displayName: pkg.displayName,
      version: pkg.metadata.version,
      description: pkg.metadata.description,
      ...(pkg.metadata.author ? { author: pkg.metadata.author } : {}),
      ...(pkg.metadata.license ? { license: pkg.metadata.license } : {}),
      root: packageRoot,
      rootDirectory: packageRoot,
      packageRelativeRoot,
      metadata: pkg.metadata,
      enabled: pkg.enabled,
      state: !pkg.enabled
        ? 'disabled'
        : errorCount > 0 || warningCount > 0
          ? 'degraded'
          : 'available',
      validationStatus,
      skillRoots: pkg.skillRoots,
      skillIds,
      skillCount: skillIds.length,
      provenance: pkg.provenance,
      owned: contributions,
      contributions: legacyContributions,
      diagnostics: { errors: errorCount, warnings: warningCount },
      metadataRecord,
    });
  }

  for (const rawRoot of sources.standalone) {
    const registration = rawRoot.registration;
    if (!rawRoot.rootExists) {
      if (registration.enabled) {
        diagnostics.push({
          severity: 'error',
          code: 'skill-root-missing',
          subject: registration.id,
          path: rawRoot.logicalRoot,
          message: `Standalone skill root "${registration.id}" at "${rawRoot.logicalRoot}" does not exist.`,
        });
      }
      continue;
    }
    if (!registration.enabled) continue;
    const context: SkillBuildContext = {
      ownership: 'standalone',
      packageRoot: rawRoot.logicalRoot,
      provenance: {
        kind: 'builtin-standalone',
        packageRoot: rawRoot.logicalRoot,
      },
      enabled: true,
      embedResourceContents,
    };
    for (const rawSkill of rawRoot.skills) {
      const built = buildSkillDescriptor(rawSkill, context);
      diagnostics.push(...built.diagnostics);
      if (!built.descriptor) continue;
      const existing = claimedSkillIds.get(built.descriptor.id);
      if (existing) {
        diagnostics.push({
          severity: 'error',
          code: 'duplicate-skill-id',
          subject: built.descriptor.id,
          path: built.descriptor.dir,
          message: `Standalone skill id "${built.descriptor.id}" at "${built.descriptor.dir}" conflicts with ${existing.packageId ? `package "${existing.packageId}"` : 'another standalone skill'} at "${existing.dir}"; the conflicting skill was ignored.`,
        });
        continue;
      }
      claimedSkillIds.set(built.descriptor.id, { dir: built.descriptor.dir });
      standaloneSkills.push(built.descriptor);
      runtimeSkills.push(built.descriptor);
    }
  }

  return { version: 2, packages, standaloneSkills, skills: runtimeSkills, diagnostics };
}
