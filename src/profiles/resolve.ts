/**
 * Deterministic profile resolution.
 *
 * Inputs are the profile, the optional parent profile, and the session/turn
 * policy. Output is one frozen effective profile. Merge rules, in order:
 *
 * 1. Authority is a minimum. A profile can lower its ceiling, never raise it.
 * 2. Tools are an intersection; deny always wins over allow, from any level.
 * 3. Budgets are a minimum of every defined limit. Absent means "no extra
 *    limit at this level", not "unlimited".
 * 4. Delegation needs to be allowed at every level, and depth/concurrency are
 *    minima.
 * 5. Model inheritance walks up only when the profile asks to inherit; a
 *    pinned model must name its model id.
 *
 * The explanation records which rule acted, so the user can inspect why the
 * effective profile differs from the declared one.
 */

import { hashContent } from '../execution/graph';
import { AUTHORITY_LEVELS, type AgentProfile, type AuthorityLevel, type EffectiveProfile } from './types';

/** Hard rank of each authority level; higher may do more. */
const AUTHORITY_RANK: Readonly<Record<AuthorityLevel, number>> = {
  read_only: 0,
  workspace_write: 1,
  elevated: 2,
};

/** The session/user policy a profile is intersected with. */
export interface SessionProfilePolicy {
  /** Absent means the policy does not lower the ceiling itself. */
  maxAuthority?: AuthorityLevel;
  /** Null/absent means the policy does not narrow tool names itself. */
  allowedTools?: readonly string[] | null;
  denyTools?: readonly string[];
  maxTurns?: number;
  maxWallMs?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  allowDelegation?: boolean;
  maxDepth?: number;
  allowedModels?: readonly string[] | null;
  allowedMcpServers?: readonly string[] | null;
  allowedMcpTools?: readonly string[] | null;
  denyMcpTools?: readonly string[];
}

export interface ResolveProfileInput {
  profile: AgentProfile;
  /** The delegating agent's effective profile. Absent for a root run. */
  parent?: EffectiveProfile | null;
  policy?: SessionProfilePolicy | null;
}

export function minAuthority(a: AuthorityLevel, b: AuthorityLevel): AuthorityLevel {
  return AUTHORITY_RANK[a] <= AUTHORITY_RANK[b] ? a : b;
}

export function authorityAtMost(actual: AuthorityLevel, ceiling: AuthorityLevel): boolean {
  return AUTHORITY_RANK[actual] <= AUTHORITY_RANK[ceiling];
}

/** An allowlist intersection, with `null` meaning "no restriction at this level". */
function intersectAllow(
  profileAllow: readonly string[] | null,
  parentAllow: readonly string[] | null,
  policyAllow: readonly string[] | null,
): readonly string[] | null {
  const levels = [profileAllow, parentAllow, policyAllow].filter(
    (level): level is readonly string[] => level !== null,
  );
  if (levels.length === 0) return null;
  let result = new Set(levels[0]);
  for (const level of levels.slice(1)) {
    result = new Set([...result].filter((name) => level.includes(name)));
  }
  return [...result].sort();
}

function minDefined(values: readonly (number | null | undefined)[]): number | null {
  const defined = values.filter((value): value is number => typeof value === 'number');
  return defined.length === 0 ? null : Math.min(...defined);
}

/** A profile document's own digest, independent of any resolution. */
export function profileHash(profile: AgentProfile): string {
  return hashContent({
    id: profile.id,
    version: profile.version,
    schemaVersion: profile.schemaVersion,
    body: profile,
  });
}

export function resolveProfile(input: ResolveProfileInput): EffectiveProfile {
  const { profile, parent = null, policy = null } = input;
  const explanation: string[] = [`base: ${profile.id}@${profile.version} (${profile.origin})`];

  const authority = minAuthority(
    minAuthority(profile.permissions.maxAuthority, parent?.authority ?? 'elevated'),
    policy?.maxAuthority ?? 'elevated',
  );
  if (authority !== profile.permissions.maxAuthority) {
    explanation.push(`authority narrowed to ${authority} by ${parent && minAuthority(parent.authority, policy?.maxAuthority ?? 'elevated') === authority ? 'parent/policy' : 'policy'}`);
  }

  const profileAllow = profile.tools.allow ?? null;
  const parentAllow = parent ? parent.tools.allow : null;
  const policyAllow = policy?.allowedTools ?? null;
  const allow = intersectAllow(profileAllow, parentAllow, policyAllow);
  if (allow !== null && (profileAllow === null || allow.length !== profileAllow.length)) {
    explanation.push(`tool allowlist narrowed to ${allow.length} name(s)`);
  }
  const deny = [...new Set([
    ...profile.tools.deny,
    ...(parent?.tools.deny ?? []),
    ...(policy?.denyTools ?? []),
  ])].sort();
  if (deny.length > 0) explanation.push(`denied tools: ${deny.join(', ')}`);

  const model = (() => {
    if (profile.model.policy === 'inherit') {
      if (parent) {
        explanation.push(`model inherited from parent: ${parent.model.modelId ?? 'router'}`);
        return { ...parent.model, effort: profile.model.effort };
      }
      if (policy?.allowedModels && policy.allowedModels.length > 0) {
        explanation.push('model inherited from the session route');
      }
      return {
        policy: 'inherit' as const,
        modelId: null,
        providerId: null,
        effort: profile.model.effort,
        fallback: profile.model.fallback,
        allowedFallbacks: profile.model.allowedFallbacks,
      };
    }
    if (profile.model.policy === 'pinned') {
      if (!profile.model.modelId) {
        throw new Error(`Profile ${profile.id} pins a model but does not name modelId.`);
      }
      const allowed = policy?.allowedModels;
      if (allowed && allowed.length > 0 && !allowed.includes(profile.model.modelId)) {
        throw new Error(
          `Profile ${profile.id} pins ${profile.model.modelId}, which the session policy does not allow. Choose another model or profile.`,
        );
      }
      explanation.push(`pinned model: ${profile.model.modelId}`);
      return { ...profile.model, modelId: profile.model.modelId, providerId: profile.model.providerId ?? null };
    }
    explanation.push('model policy: router (resolved per request)');
    return {
      policy: 'router' as const,
      modelId: null,
      providerId: null,
      effort: profile.model.effort,
      fallback: profile.model.fallback,
      allowedFallbacks: profile.model.allowedFallbacks,
    };
  })();

  const budgets = {
    maxTurns: minDefined([profile.budgets.maxTurns, parent?.budgets.maxTurns, policy?.maxTurns]) ?? 40,
    maxWallMs: minDefined([profile.budgets.maxWallMs, parent?.budgets.maxWallMs, policy?.maxWallMs]),
    maxTokens: minDefined([profile.budgets.maxTokens, parent?.budgets.maxTokens, policy?.maxTokens]),
    maxCostUsd: minDefined([profile.budgets.maxCostUsd, parent?.budgets.maxCostUsd, policy?.maxCostUsd]),
    maxChildren: minDefined([profile.budgets.maxChildren, parent?.budgets.maxChildren]) ?? 0,
    maxDepth: minDefined([profile.budgets.maxDepth, parent?.budgets.maxDepth]) ?? 0,
  };
  if (parent) explanation.push(`budgets capped by parent (turns=${budgets.maxTurns})`);

  const delegationAllowed =
    profile.delegation.allowed
    && (parent ? parent.delegation.allowed : true)
    && (policy?.allowDelegation ?? true);
  const delegation = {
    allowed: delegationAllowed,
    auto: delegationAllowed && profile.delegation.auto,
    maxDepth: Math.min(
      profile.delegation.maxDepth,
      parent?.delegation.maxDepth ?? profile.delegation.maxDepth,
      policy?.maxDepth ?? profile.delegation.maxDepth,
      budgets.maxDepth,
    ),
    maxConcurrent: Math.min(
      profile.delegation.maxConcurrent,
      parent?.delegation.maxConcurrent ?? profile.delegation.maxConcurrent,
      budgets.maxChildren,
    ),
  };
  if (!delegationAllowed && profile.delegation.allowed) {
    explanation.push('delegation disabled by parent or policy');
  }

  const resolved: Omit<EffectiveProfile, 'fingerprint'> = {
    schemaVersion: 1,
    profileId: profile.id,
    profileVersion: profile.version,
    displayName: profile.displayName,
    role: profile.role,
    origin: profile.origin,
    model,
    tools: { allow, deny },
    skills: {
      preload: [...new Set(profile.skills.preload)].sort(),
      onDemand: profile.skills.onDemand,
    },
    authority,
    context: {
      mode: profile.context.mode,
      maxTokens: minDefined([profile.context.maxTokens, parent?.context.maxTokens]) ?? null,
      summaryMaxTokens: profile.context.summaryMaxTokens ?? null,
    },
    budgets,
    delegation,
    memory: {
      scope: profile.memory.scope,
      namespace: profile.memory.namespace ?? parent?.memory.namespace ?? null,
    },
    prompt: {
      systemProfileId: profile.prompt.systemProfileId ?? null,
      instructions: profile.prompt.instructions ?? null,
    },
    specialist: {
      purpose: profile.specialist?.purpose ?? profile.description,
      deliverables: profile.specialist?.deliverables ?? [],
      completionCriteria: profile.specialist?.completionCriteria ?? [],
      verificationRequired: profile.specialist?.verificationRequired ?? false,
    },
    mcp: {
      serverAllow: intersectAllow(profile.mcp?.serverAllow ?? null, parent?.mcp.serverAllow ?? null, policy?.allowedMcpServers ?? null),
      toolAllow: intersectAllow(profile.mcp?.toolAllow ?? null, parent?.mcp.toolAllow ?? null, policy?.allowedMcpTools ?? null),
      toolDeny: [...new Set([...(profile.mcp?.toolDeny ?? []), ...(parent?.mcp.toolDeny ?? []), ...(policy?.denyMcpTools ?? [])])].sort(),
    },
    isolation: { worktree: (profile.isolation?.worktree ?? false) && (parent?.isolation.worktree ?? true) },
    explanation,
  };
  const fingerprint = hashContent({ profile: profile.id, version: profile.version, resolved });
  return deepFreeze({ ...resolved, fingerprint });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** The profile's instruction fragment for the prompt compiler. */
export function profilePromptDirective(profile: EffectiveProfile): string {
  const lines = [
    `Active role: ${profile.displayName} (${profile.role}).`,
    `Authority ceiling: ${profile.authority}.`,
  ];
  if (profile.authority === 'read_only') {
    lines.push('You must not modify files or run commands that change the workspace. Report findings instead.');
  }
  if (profile.tools.deny.length > 0) {
    lines.push(`Tools unavailable to this role: ${profile.tools.deny.join(', ')}.`);
  }
  if (profile.prompt.instructions) lines.push(profile.prompt.instructions);
  return lines.join('\n');
}

/** A concise, non-secret summary for run metadata and the inspector. */
export function describeEffectiveProfile(profile: EffectiveProfile): string {
  const model = profile.model.modelId
    ? profile.model.modelId
    : profile.model.policy === 'router'
      ? 'auto (router)'
      : 'inherited';
  return [
    profile.displayName,
    `model=${model}`,
    `effort=${profile.model.effort}`,
    `authority=${profile.authority}`,
    `turns<=${profile.budgets.maxTurns}`,
  ].join(' · ');
}

/** Stable ordering for a profile picker: built-ins first, then listed customs. */
export function sortProfiles<T extends { origin: string; displayName: string }>(profiles: readonly T[]): T[] {
  const originRank: Record<string, number> = { builtin: 0, project: 1, custom: 2 };
  return [...profiles].sort((a, b) => {
    const byOrigin = (originRank[a.origin] ?? 9) - (originRank[b.origin] ?? 9);
    return byOrigin !== 0 ? byOrigin : a.displayName.localeCompare(b.displayName);
  });
}

/** The invocation-time check: authorization already happened, deny still wins. */
export function profileAllowsTool(profile: EffectiveProfile, name: string): boolean {
  if (profile.tools.deny.includes(name)) return false;
  return profile.tools.allow === null || profile.tools.allow.includes(name);
}

export function profileAllowsMcpTool(profile: EffectiveProfile, serverId: string, remoteToolName: string): boolean {
  if (profile.mcp.toolDeny.includes(remoteToolName)) return false;
  if (profile.mcp.serverAllow !== null && !profile.mcp.serverAllow.includes(serverId)) return false;
  return profile.mcp.toolAllow === null || profile.mcp.toolAllow.includes(remoteToolName);
}

export const AUTHORITY_ORDER = AUTHORITY_LEVELS;
