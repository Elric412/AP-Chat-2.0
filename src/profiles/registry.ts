/**
 * Profile registry — built-ins plus user profiles, one read model.
 *
 * Built-ins are code. Custom profiles are stored in the existing IndexedDB
 * database under `agent_profiles`; the store is versioned so an old document is
 * migrated, never silently reinterpreted. A resolution snapshot is written to
 * the run record, so editing a profile later cannot change an active run.
 */

import type { AgentProfile, ProfileOrigin } from './types';
import { parseAgentProfile, ProfileConfigError, PROFILE_SCHEMA_VERSION } from './types';
import { BUILTIN_PROFILES, builtinProfile, DEFAULT_PROFILE_ID } from './builtin';

export interface ProfileLoadResult {
  profiles: readonly AgentProfile[];
  /** Documents that failed validation, shown to the user instead of dropped. */
  errors: readonly { id: string; message: string }[];
}

export interface ProfilePersistence {
  list(): Promise<readonly unknown[]>;
  put(profile: AgentProfile): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Merge built-ins with stored profiles. A custom id cannot shadow a built-in. */
export function mergeProfiles(stored: readonly unknown[]): ProfileLoadResult {
  const errors: { id: string; message: string }[] = [];
  const builtinIds = new Set(BUILTIN_PROFILES.map((profile) => profile.id));
  const profiles: AgentProfile[] = [...BUILTIN_PROFILES];
  for (const raw of stored) {
    try {
      const profile = parseAgentProfile(raw, 'stored profile');
      if (builtinIds.has(profile.id)) {
        errors.push({ id: profile.id, message: `A built-in profile already uses the id "${profile.id}". Rename the custom profile.` });
        continue;
      }
      profiles.push(profile);
    } catch (error) {
      const id = typeof raw === 'object' && raw !== null && 'id' in raw ? String(raw.id) : '(unknown)';
      errors.push({ id, message: error instanceof Error ? error.message : 'invalid profile document' });
    }
  }
  return { profiles, errors };
}

export function findProfile(profiles: readonly AgentProfile[], id: string | null | undefined): AgentProfile | null {
  if (!id) return null;
  return profiles.find((profile) => profile.id === id) ?? builtinProfile(id);
}

/** Parse an exported profile file. Project profiles need explicit enablement. */
export function importProfile(input: unknown, options: { origin: Exclude<ProfileOrigin, 'builtin'>; enabled: boolean }): AgentProfile {
  const profile = parseAgentProfile(input, 'imported profile');
  if (profile.origin === 'builtin') {
    throw new ProfileConfigError('origin', 'An imported profile cannot claim built-in origin.');
  }
  if (!options.enabled) {
    throw new ProfileConfigError('visibility', 'A project profile must be enabled explicitly before use.');
  }
  return { ...profile, origin: options.origin, version: profile.version };
}

export function exportProfile(profile: AgentProfile): string {
  return JSON.stringify({ ...profile, schemaVersion: PROFILE_SCHEMA_VERSION }, null, 2);
}

/** The profile chosen for a fresh session: General unless a preference exists. */
export function defaultProfileId(): string {
  return DEFAULT_PROFILE_ID;
}

/** Validate a stored selection without trusting its type. */
export function coerceProfileId(value: unknown): string {
  return typeof value === 'string' && findProfile(BUILTIN_PROFILES, value) ? value : DEFAULT_PROFILE_ID;
}

export { BUILTIN_PROFILES, DEFAULT_PROFILE_ID, builtinProfile };
