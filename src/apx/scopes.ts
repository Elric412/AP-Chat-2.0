/**
 * Scope hierarchy and execution profiles.
 *
 * Scopes form one fixed chain: application → workspace → conversation → agent →
 * run → invocation. Children may only narrow what a parent allows; there is no
 * API through which a plugin, workflow or agent can add a permission that no
 * ancestor granted.
 *
 * Profiles are declarative composition configurations. They decide which
 * runtime types, permissions, side effects and scopes are eligible — they are
 * not another plugin system and they never hold executable logic.
 */

import type {
  ExecutionProfile,
  PermissionGrant,
  PermissionId,
  ProfileId,
  ScopeKind,
  ScopeRef,
  SideEffectClass,
} from './types';
import { SIDE_EFFECT_ORDER } from './types';

export const SCOPE_ORDER: readonly ScopeKind[] = [
  'application',
  'workspace',
  'conversation',
  'agent',
  'run',
  'invocation',
] as const;

const SCOPE_RANK_MAP = new Map<ScopeKind, number>(SCOPE_ORDER.map((kind, index) => [kind, index]));
const SIDE_EFFECT_RANK_MAP = new Map<SideEffectClass, number>(
  SIDE_EFFECT_ORDER.map((effect, index) => [effect, index]),
);
const ALLOWED_PERMISSIONS_BY_PROFILE = new Map<ProfileId, ReadonlySet<PermissionId>>();

export function scopeRank(kind: ScopeKind): number {
  return SCOPE_RANK_MAP.get(kind) ?? -1;
}

/** A scope is strictly narrower than its parent; skipping a level is allowed. */
export function makeScope(kind: ScopeKind, id: string, parent?: ScopeRef): ScopeRef {
  if (!id.trim()) throw new Error('scope id is required');
  if (!SCOPE_RANK_MAP.has(kind)) throw new Error(`unknown scope kind ${kind}`);
  if (parent && scopeRank(parent.kind) >= scopeRank(kind)) {
    throw new Error(`scope ${kind} cannot be a child of ${parent.kind}`);
  }
  return parent ? { kind, id, parent } : { kind, id };
}

export function rootScope(id = 'app'): ScopeRef {
  return makeScope('application', id);
}

/** Stable `/application/app/workspace/ws` path used by grants and snapshots. */
export function scopePath(scope: ScopeRef): string {
  const segments: string[] = [];
  let current: ScopeRef | undefined = scope;
  while (current) {
    const id = current.id.replace(/[^A-Za-z0-9._-]/g, '_');
    segments.push(`${current.kind}/${id}`);
    current = current.parent;
  }
  segments.reverse();
  return `/${segments.join('/')}`;
}

/** Rebuild a scope chain from the persisted `/kind/id/...` path. */
export function scopeFromPath(path: string): ScopeRef {
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0 || segments.length % 2 !== 0) {
    throw new Error(`invalid scope path ${path}`);
  }
  let scope: ScopeRef | undefined;
  for (let index = 0; index < segments.length; index += 2) {
    const kind = segments[index] as ScopeKind;
    const id = segments[index + 1];
    scope = makeScope(kind, id, scope);
  }
  return scope!;
}

export function scopeAncestors(scope: ScopeRef): ScopeRef[] {
  const chain: ScopeRef[] = [];
  let current: ScopeRef | undefined = scope;
  while (current) {
    chain.push(current);
    current = current.parent;
  }
  return chain.reverse();
}

/** True when `scopePathValue` is the path itself or an ancestor of it. */
export function pathCovers(grantPath: string, targetPath: string): boolean {
  if (grantPath === '/' || grantPath === '') return true;
  let end = grantPath.length;
  while (end > 0 && grantPath.charCodeAt(end - 1) === 47) end -= 1;
  const base = end === grantPath.length ? grantPath : grantPath.slice(0, end);
  if (targetPath === base) return true;
  return (
    targetPath.length > base.length &&
    targetPath.charCodeAt(base.length) === 47 &&
    targetPath.startsWith(base)
  );
}

export function sideEffectRank(effect: SideEffectClass): number {
  return SIDE_EFFECT_RANK_MAP.get(effect) ?? -1;
}

export function sideEffectAtMost(effect: SideEffectClass, max: SideEffectClass): boolean {
  return sideEffectRank(effect) <= sideEffectRank(max);
}

export function maxSideEffect(effects: readonly SideEffectClass[]): SideEffectClass {
  return effects.reduce<SideEffectClass>(
    (acc, next) => (sideEffectRank(next) > sideEffectRank(acc) ? next : acc),
    'pure',
  );
}

export const EXECUTION_PROFILES: Readonly<Record<ProfileId, ExecutionProfile>> = {
  chat: {
    id: 'chat',
    description: 'Plain conversation with a minimal, host-owned capability surface',
    apxActive: false,
    runtimeTypes: ['native'],
    allowedPermissions: [],
    maxSideEffect: 'read_only',
    maxPluginInstances: 0,
    maxConcurrency: 1,
    capabilityTimeoutMs: 15_000,
    allowChildScopes: false,
    activationScopes: ['application'],
  },
  research: {
    id: 'research',
    description: 'Retrieval, citation and verification capabilities for investigation',
    apxActive: true,
    runtimeTypes: ['native', 'declarative'],
    allowedPermissions: ['capability.invoke', 'network.access', 'fs.read', 'credential.reference'],
    maxSideEffect: 'read_only',
    maxPluginInstances: 12,
    maxConcurrency: 4,
    capabilityTimeoutMs: 120_000,
    allowChildScopes: false,
    activationScopes: ['application', 'workspace', 'conversation'],
  },
  agent: {
    id: 'agent',
    description: 'Approved task capabilities, workflows, orchestration and verification',
    apxActive: true,
    runtimeTypes: ['native', 'declarative', 'external'],
    allowedPermissions: [
      'capability.invoke',
      'fs.read',
      'fs.write',
      'network.access',
      'workspace.access',
      'credential.reference',
      'storage.namespace',
      'external.integration',
      'resource.limits',
    ],
    // Destructive capabilities are allowed but always require exact-action
    // approval (see contracts.ts); the ceiling is not the approval mechanism.
    maxSideEffect: 'destructive',
    maxPluginInstances: 32,
    maxConcurrency: 8,
    capabilityTimeoutMs: 300_000,
    allowChildScopes: true,
    activationScopes: ['application', 'workspace', 'conversation', 'agent'],
  },
  swarm: {
    id: 'swarm',
    description: 'Parent and child agent scopes with explicitly delegated grants',
    apxActive: true,
    runtimeTypes: ['native', 'declarative', 'external'],
    allowedPermissions: [
      'capability.invoke',
      'fs.read',
      'fs.write',
      'network.access',
      'workspace.access',
      'credential.reference',
      'storage.namespace',
      'external.integration',
      'resource.limits',
    ],
    maxSideEffect: 'destructive',
    maxPluginInstances: 32,
    maxConcurrency: 4,
    capabilityTimeoutMs: 300_000,
    allowChildScopes: true,
    activationScopes: ['application', 'workspace', 'conversation', 'agent'],
  },
  developer: {
    id: 'developer',
    description: 'Trusted local development extensions plus diagnostics and inspection',
    apxActive: true,
    runtimeTypes: ['native', 'declarative', 'external', 'developer'],
    allowedPermissions: [
      'capability.invoke',
      'fs.read',
      'fs.write',
      'network.access',
      'workspace.access',
      'credential.reference',
      'storage.namespace',
      'process.exec',
      'external.integration',
      'ui.contribute',
      'resource.limits',
    ],
    maxSideEffect: 'destructive',
    maxPluginInstances: 64,
    maxConcurrency: 4,
    capabilityTimeoutMs: 600_000,
    allowChildScopes: true,
    activationScopes: ['application', 'workspace', 'conversation', 'agent'],
  },
} as const;

for (const profile of Object.values(EXECUTION_PROFILES)) {
  ALLOWED_PERMISSIONS_BY_PROFILE.set(profile.id, new Set(profile.allowedPermissions));
}

export function allowedPermissionSet(id: ProfileId): ReadonlySet<PermissionId> {
  return ALLOWED_PERMISSIONS_BY_PROFILE.get(id) ?? new Set();
}

export function profileFor(id: ProfileId): ExecutionProfile {
  const profile = EXECUTION_PROFILES[id];
  if (!profile) throw new Error(`unknown execution profile ${id}`);
  return profile;
}

/** Whether the APX runtime is in this profile's path at all. Chat's is not. */
export function isApxActiveInProfile(profile: ProfileId): boolean {
  return profileFor(profile).apxActive;
}

export interface ScopePermissionQuery {
  instanceId: string;
  capabilityId?: string | null;
  scope: ScopeRef;
  profile: ProfileId;
  required: readonly PermissionId[];
  grants: readonly PermissionGrant[];
  now: number;
  resolvedScopePath?: string;
}

export interface ScopePermissionDecision {
  allowed: boolean;
  effective: PermissionId[];
  missing: PermissionId[];
  reasons: string[];
  grantIds: string[];
}

/**
 * Effective permissions are the intersection of:
 *   1. grants whose scope path covers this scope,
 *   2. the profile's allowed set (profiles cannot be widened by grants),
 *   3. the permissions the invocation declares it needs.
 *
 * A revoked or expired grant contributes nothing. Widening is impossible
 * because no step adds to the set.
 */
export function evaluateScopePermissions(query: ScopePermissionQuery): ScopePermissionDecision {
  const path = query.resolvedScopePath ?? scopePath(query.scope);
  const profile = profileFor(query.profile);
  const allowedPerms = allowedPermissionSet(query.profile);
  const effective = new Set<PermissionId>();
  const grantIds: string[] = [];
  const reasons: string[] = [];

  for (const grant of query.grants) {
    if (grant.instanceId !== query.instanceId) continue;
    if (grant.revokedAt !== null) continue;
    if (grant.expiresAt !== null && grant.expiresAt <= query.now) continue;
    if (grant.capabilityId && grant.capabilityId !== query.capabilityId) continue;
    if (!pathCovers(grant.scopePath, path)) continue;
    if (!allowedPerms.has(grant.permission)) {
      reasons.push(`grant ${grant.id} for ${grant.permission} is outside profile ${profile.id}`);
      continue;
    }
    effective.add(grant.permission);
    grantIds.push(grant.id);
  }

  const missing: PermissionId[] = [];
  for (const permission of query.required) {
    if (!effective.has(permission)) missing.push(permission);
  }
  if (missing.length > 0) {
    reasons.push(`missing permissions in scope ${path}: ${missing.join(', ')}`);
  }
  return {
    allowed: missing.length === 0,
    effective: effective.size <= 1 ? [...effective] : [...effective].sort(),
    missing,
    reasons,
    grantIds: grantIds.length <= 1 ? grantIds : grantIds.sort(),
  };
}

/** Narrowing guard for child scopes/agents: never broaden. */
export function narrowPermissions(
  parent: readonly PermissionId[],
  requested: readonly PermissionId[],
): { ok: true; permissions: PermissionId[] } | { ok: false; reason: string } {
  const parentSet = new Set(parent);
  const extra = requested.filter((permission) => !parentSet.has(permission));
  if (extra.length > 0) {
    return { ok: false, reason: `child requested permissions the parent does not hold: ${extra.join(', ')}` };
  }
  return { ok: true, permissions: [...new Set(requested)].sort() };
}
