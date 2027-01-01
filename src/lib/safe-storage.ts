/**
 * Safe Web Storage access.
 *
 * Reading `window.localStorage` or `window.sessionStorage` itself throws a
 * SecurityError in a sandboxed document without `allow-same-origin`, before
 * any method is called. A `typeof` check does not help because it evaluates
 * the same throwing getter. Every storage consumer should go through here.
 */

function readWindowStorage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window[kind];
  } catch {
    return null;
  }
}

export function getLocalStorage(): Storage | null {
  return readWindowStorage('localStorage');
}

export function getSessionStorage(): Storage | null {
  return readWindowStorage('sessionStorage');
}
