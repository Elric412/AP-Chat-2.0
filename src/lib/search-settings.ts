/**
 * Search settings that are not secrets.
 *
 * The encyclopedia fallback used to be implicit: a search that reached nothing
 * returned Wikipedia pages and reported success. It is now an explicit choice,
 * off by default, so a user who wants it can keep it and everyone else gets an
 * honest "no provider configured".
 */

const WIKI_FALLBACK_KEY = 'byok:web-search:wiki-fallback';

export function readLegacyWikiFallback(): boolean {
  try {
    return localStorage.getItem(WIKI_FALLBACK_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeLegacyWikiFallback(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(WIKI_FALLBACK_KEY, '1');
    else localStorage.removeItem(WIKI_FALLBACK_KEY);
  } catch {
    /* a preference is not worth failing a search over */
  }
}
