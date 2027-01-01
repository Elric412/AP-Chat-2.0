/**
 * Process-wide capability catalog cache.
 *
 * One instance, so an MCP list change, a skill edit, a plugin install or an APX
 * update invalidates the same records the disclosure path reads. This is a
 * cache of metadata, never of credentials or authorization.
 */

import { CapabilityCatalogCache, type CatalogInvalidation } from './catalog';

export const capabilityCatalogCache = new CapabilityCatalogCache();

/** Fan-in point for every event that can make a disclosed schema stale. */
export function invalidateCapabilityCatalog(event: CatalogInvalidation): number {
  return capabilityCatalogCache.invalidate(event);
}
