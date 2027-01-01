/**
 * Host-owned permission grants for workspace plugins.
 *
 * A manifest may request permissions, but only this service creates grants.
 * Plugin enablement never implies authorization; a declared required permission
 * blocks activation until a user or host grants it. Revocation is checked at
 * invocation time as well as activation time.
 */

import { uuidv7 } from '../lib/uuid';
import type { PermissionId } from '../apx/types';
import type {
  PluginPermissionGrant,
  PluginPermissionRequest,
  PluginToolContribution,
  WorkspacePlugin,
} from './types';

const STORAGE_KEY = 'byok-workspace-plugin-grants';

function readStoredGrants(): PluginPermissionGrant[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is PluginPermissionGrant => {
      if (!entry || typeof entry !== 'object') return false;
      const record = entry as Record<string, unknown>;
      return (
        typeof record.id === 'string' &&
        typeof record.pluginId === 'string' &&
        typeof record.permission === 'string' &&
        typeof record.grantedBy === 'string' &&
        typeof record.grantedAt === 'number'
      );
    });
  } catch {
    return [];
  }
}

function writeStoredGrants(grants: PluginPermissionGrant[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(grants));
  } catch (error) {
    console.error('[plugin] could not persist permission grants', error);
  }
}

export interface GrantPermissionInput {
  pluginId: string;
  permission: PermissionId;
  grantedBy: string;
  expiresAt?: number | null;
}

/**
 * Declared permissions are enforced only when a manifest opts into the v2
 * permission model. Legacy manifests that never requested permissions keep
 * their previous declarative behavior; they cannot request a permission they
 * did not declare, and any newly declared permission is enforced.
 */
export function usesDeclaredPermissions(manifest: WorkspacePlugin): boolean {
  return (manifest.permissions?.length ?? 0) > 0;
}

export function requiredPermissionsForTool(tool: PluginToolContribution): PermissionId[] {
  const required = new Set<PermissionId>(['capability.invoke']);
  if (tool.kind === 'http') required.add('network.access');
  if (tool.kind === 'http' && tool.request?.credentialRef) required.add('credential.reference');
  if (tool.requiresApproval) required.add('capability.invoke');
  for (const permission of tool.requiredPermissions ?? []) required.add(permission);
  return [...required];
}

export function requiredPermissionsForHook(hook: {
  action: { type: 'record' } | { type: 'tool' };
  requiredPermissions?: PermissionId[];
}): PermissionId[] {
  const required = new Set<PermissionId>(hook.requiredPermissions ?? []);
  if (hook.action.type === 'tool') required.add('capability.invoke');
  return [...required];
}

export class PluginPermissionService {
  constructor(
    private readonly read: () => PluginPermissionGrant[] = readStoredGrants,
    private readonly write: (grants: PluginPermissionGrant[]) => void = writeStoredGrants,
    private readonly now: () => number = Date.now,
  ) {}

  list(): PluginPermissionGrant[] {
    return this.read().map((grant) => ({ ...grant }));
  }

  grantsFor(pluginId: string): PluginPermissionGrant[] {
    return this.read()
      .filter((grant) => grant.pluginId === pluginId)
      .map((grant) => ({ ...grant }));
  }

  private isActive(grant: PluginPermissionGrant, now: number): boolean {
    return grant.revokedAt === null && (grant.expiresAt === null || grant.expiresAt > now);
  }

  grantedSet(pluginId: string): Set<PermissionId> {
    const now = this.now();
    const set = new Set<PermissionId>();
    for (const grant of this.read()) {
      if (grant.pluginId === pluginId && this.isActive(grant, now)) set.add(grant.permission);
    }
    return set;
  }

  isGranted(pluginId: string, permission: PermissionId): boolean {
    return this.grantedSet(pluginId).has(permission);
  }

  /** Idempotent: one live grant per plugin + permission. */
  grant(input: GrantPermissionInput): PluginPermissionGrant {
    const grants = this.read();
    const existing = grants.find(
      (grant) =>
        grant.pluginId === input.pluginId &&
        grant.permission === input.permission &&
        this.isActive(grant, this.now()),
    );
    if (existing) return { ...existing };
    const grant: PluginPermissionGrant = {
      id: `pgrant_${uuidv7()}`,
      pluginId: input.pluginId,
      permission: input.permission,
      grantedBy: input.grantedBy,
      grantedAt: this.now(),
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
    };
    this.write([...grants, grant]);
    return { ...grant };
  }

  revoke(grantId: string): boolean {
    const grants = this.read();
    const target = grants.find((grant) => grant.id === grantId);
    if (!target || target.revokedAt !== null) return false;
    this.write(
      grants.map((grant) =>
        grant.id === grantId ? { ...grant, revokedAt: this.now() } : grant,
      ),
    );
    return true;
  }

  revokeAll(pluginId: string, permission?: PermissionId): number {
    const grants = this.read();
    let revoked = 0;
    const next = grants.map((grant) => {
      if (grant.pluginId !== pluginId || grant.revokedAt !== null) return grant;
      if (permission && grant.permission !== permission) return grant;
      revoked += 1;
      return { ...grant, revokedAt: this.now() };
    });
    if (revoked > 0) this.write(next);
    return revoked;
  }

  pending(manifest: WorkspacePlugin): { required: PermissionId[]; optional: PermissionId[]; all: PermissionId[] } {
    const requests: PluginPermissionRequest[] = manifest.permissions ?? [];
    const granted = this.grantedSet(manifest.id);
    const required: PermissionId[] = [];
    const optional: PermissionId[] = [];
    const all: PermissionId[] = [];
    for (const request of requests) {
      if (granted.has(request.permission)) continue;
      all.push(request.permission);
      if (request.required) required.push(request.permission);
      else optional.push(request.permission);
    }
    return { required, optional, all };
  }

  evaluate(pluginId: string, required: readonly PermissionId[]): { allowed: boolean; missing: PermissionId[] } {
    const granted = this.grantedSet(pluginId);
    const missing = [...new Set(required)].filter((permission) => !granted.has(permission));
    return { allowed: missing.length === 0, missing };
  }

  /** True when every declared permission required for this tool is granted. */
  authorizeTool(manifest: WorkspacePlugin, tool: PluginToolContribution): { allowed: boolean; missing: PermissionId[] } {
    if (!usesDeclaredPermissions(manifest)) return { allowed: true, missing: [] };
    return this.evaluate(manifest.id, requiredPermissionsForTool(tool));
  }
}

export const pluginPermissions = new PluginPermissionService();
