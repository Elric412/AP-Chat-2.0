/**
 * Capability & Skill Attribution Helper.
 *
 * Strictly derives honest per-message attribution from real execution events,
 * tool calls, tool results, persisted skill selections, and plugin ownership.
 *
 * State semantics (never conflated):
 * - available:  Capability existed in the catalog (not claimed as used).
 * - selected:   Router chose the skill/capability for consideration.
 * - loaded:     Skill instructions were injected into context or loaded via tool.
 * - invoked:    An execution/operation was attempted (currently running or called).
 * - used:       Tool/script/resource returned output that contributed to execution.
 * - completed:  Execution finished cleanly without error.
 * - failed:     Execution attempted and ended in error.
 */

import type { MessageNode } from '../types/messages';
import type { Skill } from '../types/skills';
import type { StoredSkillSelection } from '../engine/skill-session-repo';
import { builtinPackageById } from '../builtins/catalog-bridge';

export type AttributionState =
  | 'available'
  | 'selected'
  | 'loaded'
  | 'invoked'
  | 'used'
  | 'completed'
  | 'failed';

export const ATTRIBUTION_STATE_LABEL: Record<AttributionState, string> = {
  available: 'Available',
  selected: 'Selected',
  loaded: 'Loaded',
  invoked: 'Invoked',
  used: 'Used',
  completed: 'Completed',
  failed: 'Failed',
};

const STATE_PRIORITY: Record<AttributionState, number> = {
  available: 0,
  selected: 1,
  loaded: 2,
  invoked: 3,
  used: 4,
  completed: 5,
  failed: 6,
};

function higherState(a: AttributionState, b: AttributionState): AttributionState {
  return STATE_PRIORITY[b] > STATE_PRIORITY[a] ? b : a;
}

export interface AttributedSkillEntry {
  id: string;
  name: string;
  state: AttributionState;
  phase?: string;
  matchKind?: string;
  matchedCues?: string[];
  score?: number;
  confidence?: number;
  tokens?: number;
  /** Parent plugin ID if plugin-owned (never flattened to standalone). */
  ownerPluginId?: string;
  /** Human-readable parent plugin name if plugin-owned. */
  ownerPluginName?: string;
  /** Real tools/scripts invoked under this skill, if recorded. */
  toolsInvoked: string[];
  /** Real resources/files accessed under this skill, if recorded. */
  resourcesAccessed: string[];
}

export interface PluginAttributionGroup {
  pluginId: string;
  pluginName: string;
  skills: AttributedSkillEntry[];
  state: AttributionState;
}

export interface AttributedToolEntry {
  name: string;
  count: number;
  state: AttributionState;
  label: string;
}

export interface CapabilityAttributionSummary {
  skills: AttributedSkillEntry[];
  standaloneSkills: AttributedSkillEntry[];
  pluginGroups: PluginAttributionGroup[];
  tools: AttributedToolEntry[];
  artifactCount: number;
  /** Honest aggregate state for skills alone (strictly from real evidence). */
  skillAggregateState: AttributionState | null;
  /** Honest aggregate state across skills + tools. */
  overallState: AttributionState | null;
  /** Compact headline label (e.g. "Multi-Source Research +2" or "Web Research · Python Analysis"). */
  compactLabel: string;
  /** Short category prefix ("Skills" when skill-driven, "Capabilities" when mixed/tool-driven). */
  prefix: 'Skills' | 'Capabilities';
}

const TOOL_DISPLAY_LABELS: Record<string, string> = {
  web_search: 'Web Search',
  web_research: 'Web Research',
  web_plan: 'Research Plan',
  web_open: 'Web Reader',
  web_find: 'Page Search',
  run_code: 'Code Analysis',
  run_shell: 'Shell',
  read_file: 'File Read',
  view_file: 'File Read',
  write_file: 'File Write',
  edit_file: 'File Edit',
  list_files: 'Workspace Browse',
  memory_search: 'Memory Recall',
  memory_write: 'Memory Save',
  skill_load: 'Skill Loader',
  load_skill: 'Skill Loader',
  run_skill_script: 'Skill Script',
  install_package: 'Package Install',
};

export function formatToolLabel(toolName: string): string {
  if (TOOL_DISPLAY_LABELS[toolName]) return TOOL_DISPLAY_LABELS[toolName];
  return toolName
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Resolve parent plugin ownership metadata for a skill ID using the live
 * skill library and built-in package catalog.
 */
export function resolveSkillOwnership(
  skillId: string,
  catalogSkills: readonly Skill[] = [],
): { ownerPluginId?: string; ownerPluginName?: string } {
  const match = catalogSkills.find((s) => s.id === skillId);
  if (!match) return {};
  const isPluginOwned =
    match.ownership === 'plugin' ||
    Boolean(match.ownerPluginId) ||
    Boolean(match.packageId) ||
    match.provenance?.kind === 'builtin-package';
  if (!isPluginOwned) return {};
  const rawPluginId = match.ownerPluginId || match.packageId || match.provenance?.packageId;
  if (!rawPluginId) return {};
  const pkg = builtinPackageById(rawPluginId);
  const pluginName = pkg?.displayName || match.provenance?.packageName || rawPluginId;
  return {
    ownerPluginId: rawPluginId,
    ownerPluginName: pluginName,
  };
}

function extractSkillRefFromArgs(args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  const candidate = args.skillId ?? args.skill_id ?? args.skill ?? args.name ?? args.id;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}

function extractResourceFromArgs(args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  const candidate = args.resource ?? args.path ?? args.file ?? args.script ?? args.filename;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}

function matchesSkill(entryId: string, entryName: string, ref: string | null): boolean {
  if (!ref) return false;
  const normRef = ref.toLowerCase().trim();
  return (
    entryId.toLowerCase() === normRef ||
    entryName.toLowerCase() === normRef ||
    entryId.toLowerCase().endsWith(`:${normRef}`) ||
    entryId.toLowerCase().endsWith(`/${normRef}`)
  );
}

/**
 * Derive honest, provenance-preserving attribution for a turn.
 */
export function buildCapabilityAttribution(options: {
  message?: MessageNode | null;
  selection?: StoredSkillSelection | null;
  catalogSkills?: readonly Skill[];
}): CapabilityAttributionSummary | null {
  const { message = null, selection = null, catalogSkills = [] } = options;
  const events = message?.executionEvents ?? [];
  const toolCalls = message?.toolCalls ?? [];
  const toolResults = message?.toolResults ?? [];
  const artifactCount = message?.artifactRefs?.length ?? 0;

  const skillMap = new Map<string, AttributedSkillEntry>();
  const ensureSkill = (id: string, name: string): AttributedSkillEntry => {
    const existing = skillMap.get(id);
    if (existing) return existing;
    const catalogMatch = catalogSkills.find(
      (s) => s.id === id || s.id.toLowerCase() === id.toLowerCase(),
    );
    const resolvedName = (name && name !== id) ? name : (catalogMatch?.name || name || id);
    const ownership = resolveSkillOwnership(catalogMatch?.id ?? id, catalogSkills);
    const created: AttributedSkillEntry = {
      id: catalogMatch?.id ?? id,
      name: resolvedName,
      state: 'available',
      ...ownership,
      toolsInvoked: [],
      resourcesAccessed: [],
    };
    skillMap.set(id, created);
    return created;
  };

  // 1. Persisted router selection (ONLY grants `selected`, or `loaded` when inline)
  if (selection) {
    for (const sel of selection.selected) {
      const entry = ensureSkill(sel.id, sel.name);
      entry.state = higherState(entry.state, selection.mode === 'inline' ? 'loaded' : 'selected');
      entry.phase = sel.phase;
      entry.matchKind = sel.matchKind;
      entry.matchedCues = sel.matchedCues;
      entry.score = sel.score;
      entry.confidence = sel.confidence;
      entry.tokens = sel.tokens;
    }
  }

  // 2. Real tool calls & results
  const toolStats = new Map<string, { count: number; state: AttributionState }>();
  const resultByCallId = new Map(toolResults.map((r) => [r.toolCallId, r]));

  for (const tc of toolCalls) {
    const result = resultByCallId.get(tc.id);
    const isSkillLoad = tc.toolName === 'skill_load' || tc.toolName === 'load_skill';
    const isSkillScript = tc.toolName === 'run_skill_script';

    let callState: AttributionState = 'invoked';
    if (tc.status === 'failed' || result?.isError) callState = 'failed';
    else if (tc.status === 'completed' || result) callState = 'completed';
    else if (tc.status === 'executing' || tc.status === 'approved') callState = 'invoked';

    if (isSkillLoad || isSkillScript) {
      const ref = extractSkillRefFromArgs(tc.arguments);
      const resource = extractResourceFromArgs(tc.arguments);
      let matchedAny = false;
      for (const entry of skillMap.values()) {
        if (matchesSkill(entry.id, entry.name, ref)) {
          matchedAny = true;
          if (isSkillLoad) {
            if (callState === 'failed') entry.state = higherState(entry.state, 'failed');
            else if (callState === 'completed') entry.state = higherState(entry.state, 'loaded');
            else entry.state = higherState(entry.state, 'invoked');
          } else {
            entry.state = higherState(entry.state, callState === 'completed' ? 'completed' : callState);
          }
          if (!entry.toolsInvoked.includes(tc.toolName)) entry.toolsInvoked.push(tc.toolName);
          if (resource && !entry.resourcesAccessed.includes(resource)) {
            entry.resourcesAccessed.push(resource);
          }
        }
      }
      if (!matchedAny && ref) {
        const entry = ensureSkill(ref, ref);
        if (isSkillLoad) {
          entry.state = callState === 'failed' ? 'failed' : callState === 'completed' ? 'loaded' : 'invoked';
        } else {
          entry.state = callState;
        }
        entry.toolsInvoked.push(tc.toolName);
        if (resource) entry.resourcesAccessed.push(resource);
      }
    } else if (tc.toolName) {
      const prev = toolStats.get(tc.toolName);
      if (prev) {
        prev.count += 1;
        prev.state = higherState(prev.state, callState);
      } else {
        toolStats.set(tc.toolName, { count: 1, state: callState });
      }
    }
  }

  // 3. Real execution events
  for (const ev of events) {
    const toolName = typeof ev.metadata?.toolName === 'string' ? ev.metadata.toolName : '';
    const isSkillLoad = toolName === 'skill_load' || toolName === 'load_skill';
    const isSkillScript = toolName === 'run_skill_script';
    if (!toolName) continue;

    const evState: AttributionState =
      ev.status === 'failed'
        ? 'failed'
        : ev.status === 'success'
          ? (isSkillLoad ? 'loaded' : 'completed')
          : 'invoked';

    if (isSkillLoad || isSkillScript) {
      const ref =
        typeof ev.metadata?.skillId === 'string'
          ? ev.metadata.skillId
          : typeof ev.metadata?.skillName === 'string'
            ? ev.metadata.skillName
            : null;
      if (ref) {
        let matched = false;
        for (const entry of skillMap.values()) {
          if (matchesSkill(entry.id, entry.name, ref)) {
            matched = true;
            entry.state = higherState(entry.state, evState);
            if (!entry.toolsInvoked.includes(toolName)) entry.toolsInvoked.push(toolName);
          }
        }
        if (!matched) {
          const entry = ensureSkill(ref, ref);
          entry.state = higherState(entry.state, evState);
          entry.toolsInvoked.push(toolName);
        }
      }
    } else {
      const prev = toolStats.get(toolName);
      if (prev) {
        prev.state = higherState(prev.state, evState);
      } else {
        toolStats.set(toolName, { count: 1, state: evState });
      }
    }
  }

  const skills = Array.from(skillMap.values());
  const tools: AttributedToolEntry[] = Array.from(toolStats.entries()).map(([name, stat]) => ({
    name,
    count: stat.count,
    state: stat.state,
    label: formatToolLabel(name),
  }));

  if (skills.length === 0 && tools.length === 0) return null;

  const standaloneSkills: AttributedSkillEntry[] = [];
  const pluginMap = new Map<string, PluginAttributionGroup>();

  for (const s of skills) {
    if (s.ownerPluginId) {
      const pid = s.ownerPluginId;
      let group = pluginMap.get(pid);
      if (!group) {
        group = {
          pluginId: pid,
          pluginName: s.ownerPluginName || pid,
          skills: [],
          state: s.state,
        };
        pluginMap.set(pid, group);
      } else {
        group.state = higherState(group.state, s.state);
      }
      group.skills.push(s);
    } else {
      standaloneSkills.push(s);
    }
  }

  const pluginGroups = Array.from(pluginMap.values());

  const skillAggregateState =
    skills.length > 0
      ? skills.reduce<AttributionState>((acc, item) => higherState(acc, item.state), skills[0].state)
      : null;

  const overallState = (() => {
    let acc: AttributionState | null = skillAggregateState;
    for (const tool of tools) {
      acc = acc ? higherState(acc, tool.state) : tool.state;
    }
    return acc;
  })();

  const prefix: 'Skills' | 'Capabilities' = skills.length > 0 ? 'Skills' : 'Capabilities';
  const compactLabel = (() => {
    if (skills.length > 0) {
      return skills.length === 1
        ? skills[0].name
        : `${skills[0].name} +${skills.length - 1}`;
    }
    if (tools.length === 1) return tools[0].label;
    return tools.slice(0, 2).map((t) => t.label).join(' · ') + (tools.length > 2 ? ` +${tools.length - 2}` : '');
  })();

  return {
    skills,
    standaloneSkills,
    pluginGroups,
    tools,
    artifactCount,
    skillAggregateState,
    overallState,
    compactLabel,
    prefix,
  };
}
