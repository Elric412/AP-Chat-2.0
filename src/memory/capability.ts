/**
 * Global Memory & Learning capability controller.
 *
 * This module is the single in-process source of truth for whether memory and
 * learning are allowed. Every memory service, engine, tool, executor, job and
 * learning runtime asks this module instead of keeping its own master boolean.
 *
 * - Browser: persisted in localStorage under `byok-memory-enabled` and synced
 *   across tabs with the `storage` event.
 * - Server: `server/memory-capability.ts` installs a resolver backed by the
 *   durable store, so each tenant's persisted switch is authoritative for
 *   background work and already-created runs, not only new requests.
 * - Tests can toggle the process-wide gate with `setMemoryLearningEnabled`.
 */

export const MEMORY_CAPABILITY_STORAGE_KEY = 'byok-memory-enabled';

export type MemoryCapabilityResolver = (userId?: string) => boolean | undefined;
type Listener = (enabled: boolean, userId?: string) => void;

function readBrowserInitial(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const stored = window.localStorage.getItem(MEMORY_CAPABILITY_STORAGE_KEY);
    return stored === null ? true : stored === 'true';
  } catch {
    return true;
  }
}

let currentEnabled = readBrowserInitial();
let resolver: MemoryCapabilityResolver | null = null;
const listeners = new Set<Listener>();

function notify(enabled: boolean, userId?: string): void {
  for (const listener of listeners) {
    try {
      listener(enabled, userId);
    } catch {
      // A listener must never break the capability transition.
    }
  }
}

export function setMemoryCapabilityResolver(next: MemoryCapabilityResolver | null): void {
  resolver = next;
}

/**
 * Whether memory and learning are enabled.
 *
 * A `false` from either the process-wide switch or the server tenant record
 * always wins. When no resolver result exists, the process-wide switch applies.
 */
export function isMemoryLearningEnabled(userId?: string): boolean {
  if (!currentEnabled) return false;
  if (!userId || !resolver) return currentEnabled;
  const resolved = resolver(userId);
  if (resolved === false) return false;
  return resolved === undefined ? currentEnabled : resolved && currentEnabled;
}

/** Combine the master switch with an execution-level preference. */
export function memoryLearningAllows(requested: unknown, userId?: string): boolean {
  return isMemoryLearningEnabled(userId) && requested !== false;
}

/** Resolve a tenant id from an intelligence scope (`local` or `user:<id>`). */
export function memoryLearningAllowedForScope(scope: string): boolean {
  const userId = scope.startsWith('user:') ? scope.slice(5) : undefined;
  return isMemoryLearningEnabled(userId);
}

/**
 * Change the process-wide switch and, in a browser, persist it.
 *
 * All in-process memory services read this value dynamically, so listeners
 * only need to react to side effects (cancel idle work, update UI).
 */
export function setMemoryLearningEnabled(
  enabled: boolean,
  options: { persist?: boolean; userId?: string } = {},
): boolean {
  const next = Boolean(enabled);
  const changed = next !== currentEnabled;
  currentEnabled = next;
  if (options.persist !== false && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(MEMORY_CAPABILITY_STORAGE_KEY, String(next));
    } catch {
      // Storage may be unavailable; the in-memory service still honours it.
    }
  }
  if (changed) notify(next, options.userId);
  return next;
}

/** Notify listeners after a server-side persisted change. */
export function notifyMemoryCapabilityChanged(enabled: boolean, userId?: string): void {
  notify(enabled, userId);
}

export function subscribeMemoryLearning(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-read the browser persisted value, e.g. after a cross-tab storage event. */
export function refreshMemoryLearningFromStorage(): boolean {
  if (typeof window === 'undefined') return currentEnabled;
  const next = readBrowserInitial();
  if (next !== currentEnabled) {
    currentEnabled = next;
    notify(next);
  }
  return currentEnabled;
}

/** Test seam: restore the in-memory gate without touching persistence. */
export function resetMemoryCapabilityForTests(enabled = true): void {
  currentEnabled = enabled;
  notify(enabled);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === MEMORY_CAPABILITY_STORAGE_KEY) {
      refreshMemoryLearningFromStorage();
    }
  });
}
