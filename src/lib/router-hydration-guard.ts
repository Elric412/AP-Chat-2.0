/**
 * This app is a pure client-side SPA (BrowserRouter, no SSR). React Router only
 * reads `window.__staticRouterHydrationData` during data-router creation, and its
 * `deserializeErrors()` reconstructs errors by looking up `window[val.__subType]`
 * — an arbitrary-constructor injection sink if that global is ever attacker-set.
 *
 * Since we never hydrate from the server, the safe posture is to remove the global
 * entirely before any router is created.
 */
export function stripRouterHydrationData(target: Window & typeof globalThis = window): void {
  try {
    delete (target as unknown as Record<string, unknown>).__staticRouterHydrationData;
    // Poison the slot so late writes cannot reintroduce the payload.
    Object.defineProperty(target, '__staticRouterHydrationData', {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    /* noop — already locked down */
  }
}
