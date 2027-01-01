/**
 * Pure enablement rules for built-in packages and their child skills.
 *
 * The catalog describes what exists and its defaults. This module decides
 * effective availability from a user-scoped overlay; it never mutates the
 * catalog. Browser and server call the same functions so they agree.
 */

import type {
  BuiltinCatalogSnapshot,
  BuiltinEnablementEntry,
  BuiltinEnablementState,
  BuiltinPluginPackage,
  BuiltinSkillDescriptor,
} from './types';

export const BUILTIN_ENABLEMENT_VERSION = 1 as const;
const PACKAGE_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,159}$/;

export function createEmptyBuiltinEnablementState(): BuiltinEnablementState {
  return { version: BUILTIN_ENABLEMENT_VERSION, packages: {}, skills: {} };
}

export const EMPTY_BUILTIN_ENABLEMENT_STATE: BuiltinEnablementState = createEmptyBuiltinEnablementState();

function parseEntry(value: unknown): BuiltinEnablementEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.enabled !== 'boolean') return null;
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
    ? record.updatedAt
    : 0;
  return { enabled: record.enabled, updatedAt };
}

/**
 * Parse persisted overlay data. Invalid entries are dropped; unknown fields
 * and a wrong version fall back to an empty overlay rather than being trusted.
 */
export function parseBuiltinEnablementState(raw: unknown): BuiltinEnablementState {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return createEmptyBuiltinEnablementState();
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return createEmptyBuiltinEnablementState();
  }
  const record = value as Record<string, unknown>;
  if (record.version !== BUILTIN_ENABLEMENT_VERSION) return createEmptyBuiltinEnablementState();

  const state = createEmptyBuiltinEnablementState();
  for (const source of ['packages', 'skills'] as const) {
    const bucket = record[source];
    if (typeof bucket !== 'object' || bucket === null || Array.isArray(bucket)) continue;
    for (const [id, entryRaw] of Object.entries(bucket as Record<string, unknown>)) {
      const validId = source === 'packages' ? PACKAGE_ID_RE.test(id) : SKILL_ID_RE.test(id);
      if (!validId) continue;
      const entry = parseEntry(entryRaw);
      if (!entry) continue;
      state[source][id] = entry;
    }
  }
  return state;
}

/** Merge two overlays by per-entry updatedAt; newer wins, equal timestamps keep the first. */
export function mergeBuiltinEnablementStates(
  first: BuiltinEnablementState,
  second: BuiltinEnablementState,
): BuiltinEnablementState {
  const merged = createEmptyBuiltinEnablementState();
  for (const source of ['packages', 'skills'] as const) {
    const ids = new Set([...Object.keys(first[source]), ...Object.keys(second[source])]);
    for (const id of ids) {
      const a = first[source][id];
      const b = second[source][id];
      if (a && b) merged[source][id] = b.updatedAt > a.updatedAt ? { ...b } : { ...a };
      else if (a) merged[source][id] = { ...a };
      else if (b) merged[source][id] = { ...b };
    }
  }
  return merged;
}

export function setBuiltinPackageEnabledInState(
  state: BuiltinEnablementState,
  packageId: string,
  enabled: boolean,
  updatedAt: number = Date.now(),
): BuiltinEnablementState {
  return {
    version: BUILTIN_ENABLEMENT_VERSION,
    packages: { ...state.packages, [packageId]: { enabled, updatedAt } },
    skills: { ...state.skills },
  };
}

export function setBuiltinSkillEnabledInState(
  state: BuiltinEnablementState,
  skillId: string,
  enabled: boolean,
  updatedAt: number = Date.now(),
): BuiltinEnablementState {
  return {
    version: BUILTIN_ENABLEMENT_VERSION,
    packages: { ...state.packages },
    skills: { ...state.skills, [skillId]: { enabled, updatedAt } },
  };
}

export function isBuiltinPackageEffectivelyEnabled(
  pkg: Pick<BuiltinPluginPackage, 'id' | 'enabled' | 'state'>,
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
): boolean {
  if (!pkg.enabled) return false;
  if (pkg.state === 'disabled' || pkg.state === 'unavailable') return false;
  return state.packages[pkg.id]?.enabled ?? true;
}

export function isBuiltinPackageOverlayEnabled(
  packageId: string,
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
): boolean {
  return state.packages[packageId]?.enabled ?? true;
}

export function isBuiltinSkillChildOverlayEnabled(
  skillId: string,
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
): boolean {
  return state.skills[skillId]?.enabled ?? true;
}

export function isBuiltinSkillEffectivelyEnabled(
  skill: Pick<BuiltinSkillDescriptor, 'id' | 'enabled' | 'state' | 'ownership' | 'ownerPluginId'>,
  packagesById: ReadonlyMap<string, Pick<BuiltinPluginPackage, 'id' | 'enabled' | 'state'>>,
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
): boolean {
  if (!skill.enabled) return false;
  if (skill.state === 'disabled' || skill.state === 'unavailable') return false;
  if (skill.ownership === 'plugin') {
    if (!skill.ownerPluginId) return false;
    const parent = packagesById.get(skill.ownerPluginId);
    if (!parent || !isBuiltinPackageEffectivelyEnabled(parent, state)) return false;
  }
  return state.skills[skill.id]?.enabled ?? true;
}

/** Derive the runtime skill index from the catalog with a user's overlay applied. */
export function resolveRuntimeSkillIndex(
  snapshot: BuiltinCatalogSnapshot,
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
): readonly BuiltinSkillDescriptor[] {
  const packagesById = new Map(snapshot.packages.map((pkg) => [pkg.id, pkg]));
  return snapshot.skills.filter((skill) =>
    isBuiltinSkillEffectivelyEnabled(skill, packagesById, state),
  );
}

/** Effective child availability for the plugin detail view. */
export function describeBuiltinSkillAvailability(
  skill: Pick<BuiltinSkillDescriptor, 'id' | 'enabled' | 'state' | 'ownership' | 'ownerPluginId'>,
  snapshot: BuiltinCatalogSnapshot,
  state: BuiltinEnablementState = EMPTY_BUILTIN_ENABLEMENT_STATE,
): { effectiveEnabled: boolean; childEnabled: boolean; packageEnabled: boolean; reason?: string } {
  const packagesById = new Map(snapshot.packages.map((pkg) => [pkg.id, pkg]));
  const parent = skill.ownerPluginId ? packagesById.get(skill.ownerPluginId) : undefined;
  const packageEnabled = parent ? isBuiltinPackageEffectivelyEnabled(parent, state) : true;
  const childEnabled = skill.enabled && (state.skills[skill.id]?.enabled ?? true);
  const effectiveEnabled = isBuiltinSkillEffectivelyEnabled(skill, packagesById, state);
  const reason = !packageEnabled
    ? 'Parent plugin is disabled'
    : !skill.enabled || skill.state === 'unavailable'
      ? 'Skill is disabled or unavailable'
      : !childEnabled
        ? 'Skill is disabled'
        : skill.state === 'degraded'
          ? 'Available with compatibility warnings'
          : undefined;
  return { effectiveEnabled, childEnabled, packageEnabled, ...(reason ? { reason } : {}) };
}
