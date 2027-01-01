import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { isStaleChunkError } from './dynamic-import';
import { getSessionStorage } from './safe-storage';

const RELOAD_KEY = 'byok:chunk-reload-at';
const RELOAD_COOLDOWN_MS = 10_000;
const ACTIVE_RELOAD_WINDOW_MS = 3_000;
const RETRY_DELAYS_MS = [200, 600] as const;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function importWithBackoff<T>(factory: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await factory();
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_DELAYS_MS.length) {
        await delay(RETRY_DELAYS_MS[attempt]!);
      }
    }
  }
  throw lastError;
}

/**
 * `lazy()` with short in-memory retries and a single guarded reload when a
 * stale/unreachable chunk cannot be fetched.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await importWithBackoff(factory);
    } catch (error) {
      if (reloadOnce(error)) return new Promise<never>(() => {});
      throw error;
    }
  });
}

function reloadOnce(error: unknown): boolean {
  if (typeof window === 'undefined') return false;
  const storage = getSessionStorage();
  if (!storage) return false;
  try {
    const now = Date.now();
    const lastReload = Number(storage.getItem(RELOAD_KEY)) || 0;
    const elapsed = now - lastReload;
    // Another sibling lazy component or preload listener just triggered a reload;
    // stay pending while the browser navigates instead of crashing the tree.
    if (lastReload !== 0 && elapsed >= 0 && elapsed < ACTIVE_RELOAD_WINDOW_MS) {
      return true;
    }
    if (!isStaleChunkError(error)) return false;
    if (lastReload !== 0 && elapsed < RELOAD_COOLDOWN_MS) return false;
    storage.setItem(RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}
