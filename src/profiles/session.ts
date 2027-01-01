/**
 * Browser profile catalog and per-session selection.
 *
 * The selection is a preference, not a grant: the runner still resolves the
 * profile against the turn policy, and a stored id is never trusted as a
 * permission. A missing or invalid selection falls back to General.
 */

import { BUILTIN_PROFILES, DEFAULT_PROFILE_ID, builtinProfile } from './builtin';
import { defaultProfileId, findProfile, mergeProfiles } from './registry';
import { indexedDbProfilePersistence } from './repo';
import type { AgentProfile } from './types';

export const PROFILE_SELECTION_KEY = 'byok-selected-profile';

let catalogCache: Promise<{ profiles: readonly AgentProfile[]; errors: readonly { id: string; message: string }[] }> | null = null;

/** Read the merged catalog once per page load. Storage errors degrade to built-ins. */
export function loadProfileCatalog(): Promise<{ profiles: readonly AgentProfile[]; errors: readonly { id: string; message: string }[] }> {
  catalogCache ??= indexedDbProfilePersistence()
    .list()
    .then((stored) => mergeProfiles(stored))
    .catch(() => ({ profiles: [...BUILTIN_PROFILES], errors: [] }));
  return catalogCache;
}

/** Force the next load to read storage again (after import or delete). */
export function resetProfileCatalogCache(): void {
  catalogCache = null;
}

export async function loadProfileForRun(selectedId: string | null | undefined): Promise<AgentProfile> {
  const catalog = await loadProfileCatalog();
  const stored = findProfile(catalog.profiles, selectedId);
  if (stored) return stored;
  return builtinProfile(DEFAULT_PROFILE_ID) ?? builtinProfile(defaultProfileId()) ?? BUILTIN_PROFILES[0];
}

export function readSelectedProfileId(): string {
  try {
    const value = localStorage.getItem(PROFILE_SELECTION_KEY);
    return value && (builtinProfile(value) || value) ? value : DEFAULT_PROFILE_ID;
  } catch {
    return DEFAULT_PROFILE_ID;
  }
}

export function writeSelectedProfileId(id: string): void {
  try {
    localStorage.setItem(PROFILE_SELECTION_KEY, id);
  } catch {
    // Preference only; the in-memory store still holds the choice.
  }
}
