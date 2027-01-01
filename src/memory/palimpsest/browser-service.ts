/**
 * Browser adapter for the unified memory service.
 *
 * Supplies the two browser-only pieces: a per-user engine persisted to
 * IndexedDB, and an optional provider-backed deep learner that reuses the same
 * key as chat. Everything else is surface-neutral in `memory-service.ts`.
 */

import { MODEL_REGISTRY } from '../../constants/model-registry';
import { chatMemory } from '../browser-backend';
import { MemoryService, type MemorySettings } from '../memory-service';
import { reportMemoryDegradation } from '../../lib/degradation';
import { palimpsestFor } from './browser';
import { createProviderClient } from './provider-client';
import {
  MEMORY_CAPABILITY_STORAGE_KEY,
  isMemoryLearningEnabled,
  refreshMemoryLearningFromStorage,
  setMemoryLearningEnabled,
  subscribeMemoryLearning,
} from '../capability';
import {
  captureBrowserMemoryPolicySnapshot,
  memoryPreferencesFromSnapshot,
  type MemoryPolicySnapshot,
} from '../policy';

const LOCAL_PALIMPSEST_USER = 'local-user';

export function localPalimpsestUserId(): string {
  try {
    return localStorage.getItem('byok_user_id')?.trim() || LOCAL_PALIMPSEST_USER;
  } catch {
    return LOCAL_PALIMPSEST_USER;
  }
}

const services = new Map<string, MemoryService>();
const migrations = new Map<string, Promise<unknown>>();
let idleScheduled = 0;
let capabilityHydrated = false;

if (typeof window !== 'undefined') {
  subscribeMemoryLearning((enabled) => {
    for (const service of services.values()) {
      service.setSettings({ enabled });
    }
  });
  window.addEventListener('storage', (event) => {
    if (event.key === MEMORY_CAPABILITY_STORAGE_KEY) {
      refreshMemoryLearningFromStorage();
    }
  });
}

export const BROWSER_MEMORY_KEYS = {
  enabled: MEMORY_CAPABILITY_STORAGE_KEY,
  autoLearn: 'byok-memory-auto-learn',
  deepLearning: 'byok-memory-deep-learning',
  injectProfile: 'byok-memory-inject-profile',
  dreamEnabled: 'byok-memory-dream-enabled',
  dreamSynthesis: 'byok-memory-dream-synthesis',
  dreamModelSynthesis: 'byok-memory-dream-model-synthesis',
} as const;

export function readBrowserMemoryPolicySnapshot(capturedAt = Date.now()): MemoryPolicySnapshot {
  const read = (key: string, fallback: boolean): boolean => {
    try {
      const value = localStorage.getItem(key);
      return value === null ? fallback : value === 'true';
    } catch {
      return fallback;
    }
  };
  const persistedEnabled = read(BROWSER_MEMORY_KEYS.enabled, true);
  // localStorage is the browser's persisted source of truth; keep the central
  // gate aligned with it even before the first service is created.
  if (persistedEnabled !== isMemoryLearningEnabled()) {
    refreshMemoryLearningFromStorage();
  }
  return captureBrowserMemoryPolicySnapshot(
    {
      memoryEnabled: persistedEnabled,
      memoryAutoLearn: read(BROWSER_MEMORY_KEYS.autoLearn, true),
      memoryDeepLearning: read(BROWSER_MEMORY_KEYS.deepLearning, false),
      memoryInjectProfile: read(BROWSER_MEMORY_KEYS.injectProfile, true),
      memoryDreamEnabled: read(BROWSER_MEMORY_KEYS.dreamEnabled, true),
      memoryDreamSynthesis: read(BROWSER_MEMORY_KEYS.dreamSynthesis, true),
      memoryDreamModelSynthesis: read(BROWSER_MEMORY_KEYS.dreamModelSynthesis, false),
    },
    capturedAt,
  );
}

export function readBrowserMemorySettings(): MemorySettings {
  return memoryPreferencesFromSnapshot(readBrowserMemoryPolicySnapshot());
}

export function writeBrowserMemorySetting(key: keyof typeof BROWSER_MEMORY_KEYS, value: boolean): void {
  try {
    localStorage.setItem(BROWSER_MEMORY_KEYS[key], String(value));
  } catch {
    /* storage may be unavailable; the in-memory service still honours it */
  }
  if (key === 'enabled') {
    // Central controller notifies listeners and updates the process-wide gate.
    setMemoryLearningEnabled(value, { persist: false });
  }
  const effective = readBrowserMemorySettings();
  for (const service of services.values()) service.setSettings(effective);
}

/** One service per local user, persisted to IndexedDB. */
export function memoryServiceFor(userId = localPalimpsestUserId()): MemoryService {
  const existing = services.get(userId);
  if (existing) return existing;

  const service = new MemoryService({
    engine: palimpsestFor(userId),
    userId,
    scopeIds: ['personal'],
    settings: readBrowserMemorySettings,
    llm: createDeepLlmProvider,
    schedule: scheduleIdleTask,
    prepare: async () => {
      await ensureBrowserMemoryMigrated(service, userId);
    },
    onError: (error, operation) => {
      // Visible, not silent: the turn continues, and the user is told once.
      reportMemoryDegradation(operation, error);
    },
  });
  services.set(userId, service);
  if (isMemoryLearningEnabled(userId)) void ensureBrowserMemoryMigrated(service, userId);
  return service;
}

/**
 * Import the old flat memories once, in the background. The migration is
 * idempotent at the ledger level, so a reload cannot duplicate it.
 */
export function ensureBrowserMemoryMigrated(
  service: MemoryService,
  userId = service.userId,
): Promise<unknown> {
  if (!isMemoryLearningEnabled(userId)) return Promise.resolve();
  const existing = migrations.get(userId);
  if (existing) return existing;

  const task = (async () => {
    try {
      if (!isMemoryLearningEnabled(userId)) return;
      const records = await chatMemory.list();
      if (records.length === 0) return;
      if (!isMemoryLearningEnabled(userId)) return;
      await service.migrateLegacy(records);
    } catch (error) {
      console.warn('[memory] legacy migration skipped', error);
    }
  })();
  migrations.set(userId, task);
  return task;
}

/** Test seam: drop cached services after a storage reset. */
export function resetBrowserMemoryServices(): void {
  services.clear();
  migrations.clear();
  idleScheduled = 0;
  capabilityHydrated = false;
}

/** Adopt the server-persisted toggle once per page session, if available. */
export async function hydrateMemoryCapabilityFromServer(): Promise<void> {
  if (capabilityHydrated || typeof window === 'undefined') return;
  capabilityHydrated = true;
  try {
    const { apiClient } = await import('../../lib/api-client');
    const response = await fetch('/api/memory/capability', {
      headers: apiClient.getAuthHeaders(),
    });
    if (!response.ok) return;
    const remote = (await response.json()) as { enabled?: boolean };
    if (typeof remote?.enabled === 'boolean' && remote.enabled !== isMemoryLearningEnabled()) {
      setMemoryLearningEnabled(remote.enabled, { persist: true });
      for (const service of services.values()) service.setSettings({ enabled: remote.enabled });
    }
  } catch {
    // Local-only deployments have no server endpoint; localStorage stays canonical.
  }
}

/** Persist a toggle to the server when the app runs against one. */
export async function persistMemoryCapabilityToServer(enabled: boolean): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    const { apiClient } = await import('../../lib/api-client');
    await fetch('/api/memory/capability', {
      method: 'PUT',
      headers: { ...apiClient.getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
  } catch {
    // Offline/local usage still persists locally and enforces in-process.
  }
}

/**
 * Consolidation and indexing run when the tab is idle, never during a reply.
 * A background tab may never become idle, so the work simply stays due; the
 * Dream panel says so instead of pretending the run happened.
 */
function scheduleIdleTask(task: () => Promise<void>): void {
  if (!isMemoryLearningEnabled()) return;
  const run = () => {
    // A toggle can happen between scheduling and execution: check again.
    if (!isMemoryLearningEnabled()) return;
    idleScheduled = Math.max(0, idleScheduled - 1);
    void task();
  };
  idleScheduled += 1;
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number })
    .requestIdleCallback;
  if (typeof idle === 'function') {
    idle(run, { timeout: 5_000 });
    return;
  }
  setTimeout(run, 250);
}

export function hasScheduledBrowserMemoryWork(): boolean {
  return idleScheduled > 0;
}

async function createDeepLlmProvider() {
  const modelId = readSelectedModelId();
  const selected = MODEL_REGISTRY.find((candidate) => candidate.id === modelId) ?? MODEL_REGISTRY[0];
  if (!selected) return null;
  // Image or live-audio models reject JSON extraction requests; use Flash Lite instead.
  const model =
    selected.providerId === 'google' &&
    (!selected.capabilities.supportsJsonMode || !selected.modalities.output.includes('text'))
      ? MODEL_REGISTRY.find((candidate) => candidate.id === 'gemini-3.1-flash-lite') ?? selected
      : selected;
  return createProviderClient({ providerId: model.providerId, modelId: model.id });
}

function readSelectedModelId(): string {
  try {
    return localStorage.getItem('byok-selected-model')?.trim() || 'gemini-3.1-flash-lite';
  } catch {
    return 'gemini-3.1-flash-lite';
  }
}
