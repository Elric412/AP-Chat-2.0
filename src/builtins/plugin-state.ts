/**
 * Persistent per-user enablement state for built-in plugin packages and their
 * child skills.
 *
 * Package source files and catalog snapshots are immutable. User enablement
 * choices live in a separate lightweight overlay so:
 *   - disabling a parent plugin disables all child contributions immediately
 *   - disabling one child skill never disables its siblings or parent plugin
 *   - re-enabling a parent plugin restores its contributions without reinstalling
 *   - runtime routing never silently reactivates a disabled plugin
 */

import type { BuiltinPluginEnablementState, BuiltinSkillDescriptor } from './types';
import type { Skill } from '../types/skills';

const STORAGE_KEY = 'ap-chat-builtin-plugins-state';

export function emptyBuiltinPluginState(): BuiltinPluginEnablementState {
  return {
    version: 1,
    disabledPlugins: {},
    disabledSkillsByPlugin: {},
  };
}

export function readBuiltinPluginState(): BuiltinPluginEnablementState {
  if (typeof localStorage === 'undefined') return emptyBuiltinPluginState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyBuiltinPluginState();
    const parsed = JSON.parse(raw) as Partial<BuiltinPluginEnablementState>;
    if (!parsed || parsed.version !== 1) return emptyBuiltinPluginState();
    const disabledPlugins: Record<string, boolean> = {};
    if (parsed.disabledPlugins && typeof parsed.disabledPlugins === 'object' && !Array.isArray(parsed.disabledPlugins)) {
      for (const [id, value] of Object.entries(parsed.disabledPlugins)) {
        if (value === true) disabledPlugins[id] = true;
      }
    }
    const disabledSkillsByPlugin: Record<string, string[]> = {};
    if (
      parsed.disabledSkillsByPlugin &&
      typeof parsed.disabledSkillsByPlugin === 'object' &&
      !Array.isArray(parsed.disabledSkillsByPlugin)
    ) {
      for (const [pluginId, list] of Object.entries(parsed.disabledSkillsByPlugin)) {
        if (Array.isArray(list)) {
          const clean = [...new Set(list.filter((item): item is string => typeof item === 'string' && item.length > 0))];
          if (clean.length > 0) disabledSkillsByPlugin[pluginId] = clean;
        }
      }
    }
    return { version: 1, disabledPlugins, disabledSkillsByPlugin };
  } catch {
    return emptyBuiltinPluginState();
  }
}

export function writeBuiltinPluginState(state: BuiltinPluginEnablementState): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Non-fatal in private browsing / quota-limited environments.
  }
}

export function isBuiltinPluginEnabled(
  pluginId: string,
  state: BuiltinPluginEnablementState,
  packageDefaultEnabled = true,
): boolean {
  if (!packageDefaultEnabled) return false;
  return state.disabledPlugins[pluginId] !== true;
}

export function isBuiltinPluginSkillEnabled(
  pluginId: string,
  skillId: string,
  state: BuiltinPluginEnablementState,
  packageDefaultEnabled = true,
): boolean {
  if (!isBuiltinPluginEnabled(pluginId, state, packageDefaultEnabled)) return false;
  const disabled = state.disabledSkillsByPlugin[pluginId];
  return !disabled || !disabled.includes(skillId);
}

/** Compute effective enablement for any skill descriptor or app Skill. */
export function isBuiltinSkillEffectivelyEnabled(
  skill: Pick<Skill | BuiltinSkillDescriptor, 'id' | 'enabled' | 'packageId'> & {
    ownerPluginId?: string;
    state?: string;
  },
  state: BuiltinPluginEnablementState,
): boolean {
  if (!skill.enabled || skill.state === 'unavailable') return false;
  const ownerId = skill.ownerPluginId ?? skill.packageId;
  if (!ownerId) return true;
  return isBuiltinPluginSkillEnabled(ownerId, skill.id, state);
}

export function withBuiltinPluginEnabled(
  state: BuiltinPluginEnablementState,
  pluginId: string,
  enabled: boolean,
): BuiltinPluginEnablementState {
  const nextDisabled = { ...state.disabledPlugins };
  if (enabled) {
    delete nextDisabled[pluginId];
  } else {
    nextDisabled[pluginId] = true;
  }
  return {
    version: 1,
    disabledPlugins: nextDisabled,
    disabledSkillsByPlugin: { ...state.disabledSkillsByPlugin },
  };
}

export function withBuiltinPluginSkillEnabled(
  state: BuiltinPluginEnablementState,
  pluginId: string,
  skillId: string,
  enabled: boolean,
): BuiltinPluginEnablementState {
  const nextByPlugin: Record<string, string[]> = { ...state.disabledSkillsByPlugin };
  const current = new Set(nextByPlugin[pluginId] ?? []);
  if (enabled) {
    current.delete(skillId);
  } else {
    current.add(skillId);
  }
  if (current.size === 0) {
    delete nextByPlugin[pluginId];
  } else {
    nextByPlugin[pluginId] = [...current];
  }
  return {
    version: 1,
    disabledPlugins: { ...state.disabledPlugins },
    disabledSkillsByPlugin: nextByPlugin,
  };
}
