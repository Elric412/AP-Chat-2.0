import { getSessionStorage } from './safe-storage';

/**
 * Dynamic-import recovery for a long-lived tab.
 *
 * Vite splits the search client into a hashed chunk. After a redeploy the old
 * hash is gone, so a tab that was open across the deploy fails with
 * "Failed to fetch dynamically imported module" and every search in that
 * session dies. The only real repair is to reload so the HTML and its chunk
 * graph come from the same build, which is what this does — once per session,
 * so a genuinely broken build cannot loop.
 */

export class StaleChunkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleChunkError';
  }
}

const STALE_CHUNK_PATTERN =
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|mime type of .*text\/html|404 \(not found\)/i;

export function isStaleChunkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return STALE_CHUNK_PATTERN.test(message);
}

const RELOAD_GUARD = 'chunk-reload:';

/**
 * Reload once per module per session so the tab picks up the current build.
 * Returns false when the tab already tried, which means the failure is real.
 */
export function recoverFromStaleChunk(name: string): boolean {
  if (typeof window === 'undefined') return false;
  const storage = getSessionStorage();
  if (!storage) return false;
  try {
    const key = `${RELOAD_GUARD}${name}`;
    if (storage.getItem(key) === '1') return false;
    storage.setItem(key, '1');
  } catch {
    // No session storage: a reload could loop, so do not attempt one.
    return false;
  }
  window.location.reload();
  return true;
}

/**
 * Import a lazily loaded module, recovering once from a stale build.
 *
 * The recovery reload is asynchronous from the caller's point of view: the page
 * is going away, so this throws a `StaleChunkError` with a message worth
 * showing instead of a raw import error.
 */
export async function importWithRecovery<T>(name: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!isStaleChunkError(error)) throw error;
    if (recoverFromStaleChunk(name)) {
      throw new StaleChunkError(
        'The app was updated while this page was open, so the search module could not be loaded. The page is reloading; run the search again.',
      );
    }
    throw new StaleChunkError(
      'The search module could not be loaded, which usually means this browser has a cached copy of an older build. Reload the page; if it keeps failing, the deployment is missing that asset.',
    );
  }
}
