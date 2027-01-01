/**
 * Small live grant predicate used by UI and diagnostics.
 *
 * Kept separate from the profile-aware evaluator because UI access asks one
 * question: does this instance hold this permission at or above this path,
 * right now? Revoked and expired grants never count.
 */

import type { PermissionGrant, PermissionId } from './types';

export function permissionAtScope(
  grants: readonly PermissionGrant[],
  instanceId: string,
  permission: PermissionId,
  scopePath: string,
  now: number,
): boolean {
  return grants.some((grant) => {
    if (grant.instanceId !== instanceId) return false;
    if (grant.permission !== permission) return false;
    if (grant.revokedAt !== null) return false;
    if (grant.expiresAt !== null && grant.expiresAt <= now) return false;
    const base = grant.scopePath.replace(/\/+$/, '');
    return scopePath === base || scopePath.startsWith(`${base}/`);
  });
}
