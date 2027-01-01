/**
 * Host-owned permission grants.
 *
 * Only management code calls `grant`/`revoke`. A plugin, workflow or agent has
 * no API that reaches this class, which is what makes permission escalation
 * structurally impossible rather than a matter of plugin good behaviour.
 *
 * Revocation is checked at *invocation time*, not only when a run is created:
 * an older run that resumes after a revocation is denied.
 */

import { uuidv7 } from '../lib/uuid';
import { allowedPermissionSet, evaluateScopePermissions, pathCovers, scopePath } from './scopes';
import type {
  PermissionGrant,
  PermissionId,
  ProfileId,
  ScopeRef,
} from './types';

export interface GrantRequest {
  instanceId: string;
  pluginId: string;
  permission: PermissionId;
  scopePath: string;
  capabilityId?: string | null;
  grantedBy: string;
  expiresAt?: number | null;
  approvalRef?: string | null;
}

export interface GrantEvaluation {
  allowed: boolean;
  missing: PermissionId[];
  effective: PermissionId[];
  reasons: string[];
  grantIds: string[];
}

export class PermissionGrantService {
  private cachedGrantsRef: PermissionGrant[] | null = null;
  private cachedGrantsLen = -1;
  private cachedByInstance = new Map<string, PermissionGrant[]>();

  constructor(
    private readonly read: () => PermissionGrant[],
    private readonly write: (grants: PermissionGrant[]) => void,
    private readonly now: () => number = Date.now,
  ) {}

  private byInstanceIndex(): Map<string, PermissionGrant[]> {
    const grants = this.read();
    if (this.cachedGrantsRef === grants && this.cachedGrantsLen === grants.length) {
      return this.cachedByInstance;
    }
    const next = new Map<string, PermissionGrant[]>();
    for (const grant of grants) {
      let list = next.get(grant.instanceId);
      if (!list) {
        list = [];
        next.set(grant.instanceId, list);
      }
      list.push(grant);
    }
    this.cachedGrantsRef = grants;
    this.cachedGrantsLen = grants.length;
    this.cachedByInstance = next;
    return next;
  }

  public grantsForInstanceReadonly(instanceId: string): readonly PermissionGrant[] {
    return this.byInstanceIndex().get(instanceId) ?? [];
  }

  list(): PermissionGrant[] {
    return this.read().map((grant) => ({ ...grant }));
  }

  grantsFor(instanceId: string): PermissionGrant[] {
    const list = this.grantsForInstanceReadonly(instanceId);
    return list.map((grant) => ({ ...grant }));
  }

  /** Idempotent: the same permission in the same scope is not duplicated. */
  grant(request: GrantRequest): PermissionGrant {
    const grants = this.read();
    const instanceGrants = this.grantsForInstanceReadonly(request.instanceId);
    const existing = instanceGrants.find(
      (grant) =>
        grant.permission === request.permission &&
        grant.scopePath === request.scopePath &&
        (grant.capabilityId ?? null) === (request.capabilityId ?? null) &&
        grant.revokedAt === null,
    );
    if (existing) return { ...existing };
    const grant: PermissionGrant = {
      id: `grant_${uuidv7()}`,
      instanceId: request.instanceId,
      pluginId: request.pluginId,
      permission: request.permission,
      scopePath: request.scopePath,
      capabilityId: request.capabilityId ?? null,
      grantedBy: request.grantedBy,
      grantedAt: this.now(),
      expiresAt: request.expiresAt ?? null,
      revokedAt: null,
      approvalRef: request.approvalRef ?? null,
    };
    this.write([...grants, grant]);
    return { ...grant };
  }

  /** Revocation is permanent for that grant; a new grant is a new decision. */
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

  revokeAllFor(instanceId: string, permission?: PermissionId): number {
    const grants = this.read();
    let revoked = 0;
    const next = grants.map((grant) => {
      if (grant.instanceId !== instanceId || grant.revokedAt !== null) return grant;
      if (permission && grant.permission !== permission) return grant;
      revoked += 1;
      return { ...grant, revokedAt: this.now() };
    });
    if (revoked > 0) this.write(next);
    return revoked;
  }

  evaluate(input: {
    instanceId: string;
    capabilityId?: string | null;
    scope: ScopeRef;
    profile: ProfileId;
    required: readonly PermissionId[];
  }): GrantEvaluation {
    const decision = evaluateScopePermissions({
      instanceId: input.instanceId,
      capabilityId: input.capabilityId ?? null,
      scope: input.scope,
      profile: input.profile,
      required: [...new Set(input.required)],
      grants: this.grantsForInstanceReadonly(input.instanceId),
      now: this.now(),
    });
    return {
      allowed: decision.allowed,
      missing: decision.missing,
      effective: decision.effective,
      reasons: decision.reasons,
      grantIds: decision.grantIds,
    };
  }

  /** Permissions a manifest asks for that no live grant covers. */
  pending(input: {
    instanceId: string;
    scope: ScopeRef;
    profile: ProfileId;
    required: readonly PermissionId[];
  }): PermissionId[] {
    const path = scopePath(input.scope);
    const grants = this.grantsForInstanceReadonly(input.instanceId);
    const allowedPerms = allowedPermissionSet(input.profile);
    const now = this.now();
    const unique = input.required.length <= 1 ? input.required : [...new Set(input.required)];
    const pending: PermissionId[] = [];
    for (const permission of unique) {
      if (!allowedPerms.has(permission)) {
        pending.push(permission);
        continue;
      }
      let covered = false;
      for (const grant of grants) {
        if (
          grant.permission === permission &&
          grant.revokedAt === null &&
          (grant.expiresAt === null || grant.expiresAt > now) &&
          pathCovers(grant.scopePath, path)
        ) {
          covered = true;
          break;
        }
      }
      if (!covered) pending.push(permission);
    }
    return pending;
  }

  /** Snapshot of the grants that authorised a run, journaled with it. */
  snapshotFor(input: {
    instanceId: string;
    scope: ScopeRef;
    permissionIds: readonly PermissionId[];
  }): Array<{ grantId: string; permission: PermissionId; capabilityId: string | null; scopePath: string }> {
    const path = scopePath(input.scope);
    const now = this.now();
    const permSet = new Set(input.permissionIds);
    const grants = this.grantsForInstanceReadonly(input.instanceId);
    const result: Array<{ grantId: string; permission: PermissionId; capabilityId: string | null; scopePath: string }> = [];
    for (const grant of grants) {
      if (
        grant.revokedAt === null &&
        (grant.expiresAt === null || grant.expiresAt > now) &&
        permSet.has(grant.permission) &&
        pathCovers(grant.scopePath, path)
      ) {
        result.push({
          grantId: grant.id,
          permission: grant.permission,
          capabilityId: grant.capabilityId ?? null,
          scopePath: grant.scopePath,
        });
      }
    }
    return result;
  }
}
