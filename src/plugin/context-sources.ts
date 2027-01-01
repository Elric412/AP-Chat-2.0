/**
 * Plugin contributions as first-class context sources.
 *
 * The context manager accounts for plugin prompt fragments, tool schemas and
 * skill disclosure separately from built-in instructions. It also produces the
 * provenance references that survive compaction: plugin id, version and active
 * generation, plus relevant skill and resource ids — never credentials or
 * permission claims as authorization.
 */

import type { CompactionSummary } from '../context/compaction';
import {
  textContextSource,
  type ContextSource,
} from '../context/accounting';
import { estimateTokens } from '../lib/token-accounting';
import {
  activePluginRoster,
  pluginGenerationFingerprint,
  pluginPromptSources,
  pluginResources,
  pluginSkills,
  pluginToolRefs,
} from './runtime';

export interface PluginContextSnapshot {
  generation: number;
  fingerprint: string;
  sources: ContextSource[];
  pluginRefs: NonNullable<CompactionSummary['pluginRefs']>;
  skillRefs: NonNullable<CompactionSummary['skillRefs']>;
  promptTexts: string[];
  toolNames: string[];
  skillIds: string[];
  resourceIds: string[];
}

export interface PluginContextSourceOptions {
  mode?: 'chat' | 'agent';
  /** Only disclose skill bodies for these selected skill ids/names. */
  selectedSkillIds?: readonly string[];
  /** Restrict summary provenance to plugins owning these tool/skill names. */
  relevantTools?: readonly string[];
  relevantSkills?: readonly string[];
  /** Include full tool schemas in accounting (default true for the tool list). */
  includeToolSchemas?: boolean;
}

/** Stable owner lookup: id namespace first, then explicit ownership, then legacy tags. */
function pluginIdForSkill(skill: { id: string; ownerPluginId?: string; tags?: string[] }): string | undefined {
  if (skill.id.startsWith('plugin:')) {
    const fromId = skill.id.split(':')[1];
    if (fromId) return fromId;
  }
  if (skill.ownerPluginId) return skill.ownerPluginId;
  return skill.tags?.find((tag) => tag !== 'plugin' && tag !== 'custom');
}

export function buildPluginContextSnapshot(
  options: PluginContextSourceOptions = {},
): PluginContextSnapshot {
  const mode = options.mode ?? 'chat';
  const roster = activePluginRoster();
  const promptSources = pluginPromptSources(mode);
  const toolRefs = pluginToolRefs();
  const skills = pluginSkills();
  const resources = pluginResources();
  const sources: ContextSource[] = [];

  const promptByPlugin = new Map<string, string[]>();
  for (const prompt of promptSources) {
    const list = promptByPlugin.get(prompt.pluginId) ?? [];
    list.push(prompt.text);
    promptByPlugin.set(prompt.pluginId, list);
  }
  for (const [pluginId, texts] of promptByPlugin) {
    sources.push(
      textContextSource(
        `plugin-prompt:${pluginId}`,
        'plugin-prompt',
        texts.join('\n'),
        'plugin prompt contribution',
      ),
    );
  }

  const toolsByPlugin = new Map<string, typeof toolRefs>();
  for (const ref of toolRefs) {
    const list = toolsByPlugin.get(ref.pluginId) ?? [];
    list.push(ref);
    toolsByPlugin.set(ref.pluginId, list);
  }
  for (const [pluginId, refs] of toolsByPlugin) {
    if (options.includeToolSchemas === false) {
      sources.push({
        id: `plugin-tools:${pluginId}`,
        kind: 'plugin-tools',
        tokens: Math.ceil(refs.reduce((sum, ref) => sum + ref.tool.name.length + ref.tool.description.length, 0) / 4),
        method: 'estimated',
        note: `${refs.length} plugin tool name(s), schemas deferred`,
      });
      continue;
    }
    const schemaText = refs
      .map((ref) => `${ref.tool.name}: ${ref.tool.description}\n${JSON.stringify(ref.tool.inputSchema)}`)
      .join('\n');
    sources.push(
      textContextSource(
        `plugin-tools:${pluginId}`,
        'plugin-tools',
        schemaText,
        `${refs.length} plugin tool schema(s)`,
      ),
    );
  }

  const metadataByPlugin = new Map<string, string[]>();
  for (const skill of skills) {
    const pluginId = pluginIdForSkill(skill) ?? 'unknown';
    const list = metadataByPlugin.get(pluginId) ?? [];
    list.push(`${skill.name}: ${skill.description}`);
    metadataByPlugin.set(pluginId, list);
  }
  for (const [pluginId, lines] of metadataByPlugin) {
    sources.push(
      textContextSource(
        `plugin-skill-metadata:${pluginId}`,
        'skill-metadata',
        lines.join('\n'),
        'plugin-owned skill metadata',
      ),
    );
  }

  const selected = new Set((options.selectedSkillIds ?? []).map((id) => id.toLowerCase()));
  for (const skill of skills) {
    if (selected.size === 0) continue;
    const matches = selected.has(skill.id.toLowerCase()) || selected.has(skill.name.toLowerCase());
    if (!matches) continue;
    sources.push(
      textContextSource(
        `skill-body:${skill.id}`,
        'skill-body',
        skill.instructions,
        'selected plugin skill instructions',
      ),
    );
  }

  const allToolNames = toolRefs.map((ref) => ref.tool.name);
  const allSkillIds = skills.map((skill) => skill.id);
  const allResourceIds = resources.map((resource) => `${resource.pluginId}:${resource.id}`);
  const relevantToolSet = new Set(options.relevantTools ?? []);
  const relevantSkillSet = new Set((options.relevantSkills ?? []).map((id) => id.toLowerCase()));

  const pluginRefs = roster
    .map((entry) => {
      const ownedResources = resources
        .filter((resource) => resource.pluginId === entry.pluginId)
        .map((resource) => resource.id);
      const relevant =
        (options.relevantTools ?? []).length === 0 &&
        (options.relevantSkills ?? []).length === 0
          ? true
          : entry.tools.some((name) => relevantToolSet.has(name)) ||
            entry.skills.some(
              (name) =>
                relevantSkillSet.has(name.toLowerCase()) ||
                relevantSkillSet.has(`plugin:${entry.pluginId}:${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`),
            );
      if (!relevant) return null;
      return {
        pluginId: entry.pluginId,
        version: entry.version,
        generation: entry.generation,
        ...(entry.tools.length > 0 ? { tools: entry.tools } : {}),
        ...(entry.skills.length > 0 ? { skills: entry.skills } : {}),
        ...(ownedResources.length > 0 ? { resourceIds: ownedResources } : {}),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const skillRefs: NonNullable<CompactionSummary['skillRefs']> = skills.map((skill) => {
    const pluginId = pluginIdForSkill(skill);
    return {
      id: skill.id,
      ...(pluginId ? { ownerPluginId: pluginId } : {}),
    };
  });

  return {
    generation: roster.reduce((max, entry) => Math.max(max, entry.generation), 0),
    fingerprint: pluginGenerationFingerprint(),
    sources,
    pluginRefs,
    skillRefs,
    promptTexts: promptSources.map((source) => source.text),
    toolNames: allToolNames,
    skillIds: allSkillIds,
    resourceIds: allResourceIds,
  };
}

/**
 * Context sources for the aggregate fixed prefix without per-plugin detail,
 * useful when a caller only needs token accounting.
 */
export function pluginContextSources(options: PluginContextSourceOptions = {}): ContextSource[] {
  return buildPluginContextSnapshot(options).sources;
}

export { estimateTokens };
