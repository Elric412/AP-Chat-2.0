/**
 * Browser persistence for built-in plugin enablement overlays.
 *
 * The catalog snapshot stays immutable. This module stores only user choices
 * (package on/off and child skill on/off) in localStorage, mirrors them to the
 * server for the same tenant when available, and notifies subscribers so the
 * Plugins section and the runtime skill index stay in sync.
 */

import type { BuiltinEnablementState } from '../builtins/types';
import {
  createEmptyBuiltinEnablementState,
  mergeBuiltinEnablementStates,
  parseBuiltinEnablementState,
  setBuiltinPackageEnabledInState,
  setBuiltinSkillEnabledInState,
} from '../builtins/enablement';
import { apiClient } from './api-client';

export const BUILTIN_ENABLEMENT_STORAGE_KEY = 'byok-builtin-plugin-state';

const listeners = new Set<() => void>();
let cached: BuiltinEnablementState = loadLocalState();

function storageAvailable(): boolean {
  return typeof localStorage !== 'undefined';
}

function loadLocalState(): BuiltinEnablementState {
  if (!storageAvailable()) return createEmptyBuiltinEnablementState();
  try {
    const raw = localStorage.getItem(BUILTIN_ENABLEMENT_STORAGE_KEY);
    return raw ? parseBuiltinEnablementState(raw) : createEmptyBuiltinEnablementState();
  } catch {
    return createEmptyBuiltinEnablementState();
  }
}

function persistLocalState(state: BuiltinEnablementState): void {
  if (!storageAvailable()) return;
  try {
    localStorage.setItem(BUILTIN_ENABLEMENT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage can be unavailable in private contexts; in-memory state still applies.
  }
}

function emit(next: BuiltinEnablementState): void {
  cached = next;
  persistLocalState(next);
  for (const listener of listeners) listener();
}

export function getBuiltinEnablementState(): BuiltinEnablementState {
  return cached;
}

export function subscribeBuiltinEnablement(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reload from storage; used after another tab changes the key. */
export function reloadBuiltinEnablementFromStorage(): BuiltinEnablementState {
  const next = loadLocalState();
  cached = next;
  for (const listener of listeners) listener();
  return next;
}

async function patchServer(path: string, body: Record<string, unknown>): Promise<void> {
  if (typeof fetch !== 'function') return;
  try {
    await fetch(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...apiClient.getAuthHeaders() },
      body: JSON.stringify(body),
    });
  } catch {
    // Browser-only hosting works without the server API.
  }
}

export function setBuiltinPackageEnabled(packageId: string, enabled: boolean): BuiltinEnablementState {
  const next = setBuiltinPackageEnabledInState(cached, packageId, enabled);
  emit(next);
  void patchServer(`/api/builtin-plugins/${encodeURIComponent(packageId)}`, { enabled });
  return next;
}

export function setBuiltinSkillEnabled(
  packageId: string,
  skillId: string,
  enabled: boolean,
): BuiltinEnablementState {
  const next = setBuiltinSkillEnabledInState(cached, skillId, enabled);
  emit(next);
  void patchServer(
    `/api/builtin-plugins/${encodeURIComponent(packageId)}/skills/${encodeURIComponent(skillId)}`,
    { enabled },
  );
  return next;
}

/** Merge server state for this tenant into local state by newest timestamp. */
export async function syncBuiltinEnablementFromServer(): Promise<BuiltinEnablementState> {
  if (typeof fetch !== 'function') return cached;
  try {
    const res = await fetch('/api/builtin-plugins/state', {
      headers: apiClient.getAuthHeaders(),
    });
    if (!res.ok) return cached;
    const data = (await res.json()) as { state?: unknown };
    if (!data || !data.state) return cached;
    const server = parseBuiltinEnablementState(data.state);
    const merged = mergeBuiltinEnablementStates(cached, server);
    const changed = JSON.stringify(merged) !== JSON.stringify(cached);
    if (changed) emit(merged);
    return merged;
  } catch {
    return cached;
  }
}

/** Test seam: reset the module to empty state. */
export function resetBuiltinEnablementForTests(): void {
  emit(createEmptyBuiltinEnablementState());
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === BUILTIN_ENABLEMENT_STORAGE_KEY) reloadBuiltinEnablementFromStorage();
  });
}
