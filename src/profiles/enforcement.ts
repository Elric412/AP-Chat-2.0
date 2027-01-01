import type { InferenceParameters } from '../types/parameters';
import type { ToolDefinition } from '../types/tools';
import { getToolSpec, type ToolSpec } from '../tools/registry';
import { builtinProfile } from './builtin';
import {
  profileAllowsMcpTool,
  profileAllowsTool,
  resolveProfile,
  type ResolveProfileInput,
} from './resolve';
import {
  parseAgentProfile,
  ProfileConfigError,
  type AgentProfile,
  type AuthorityLevel,
  type EffectiveProfile,
} from './types';

const MUTATING_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'delete_file',
  'run_shell',
  'run_shell_background',
  'pty_session',
  'run_code',
  'install_package',
  'reset_sandbox',
  'run_skill_script',
  'create_tool',
  'create_plugin',
  'manage_plugins',
  'memory_write',
  'memory_manage',
]);

const MEMORY_TOOL_NAMES = new Set(['memory_search', 'memory_write', 'memory_manage']);
const ON_DEMAND_SKILL_TOOL_NAMES = new Set(['load_skill', 'skill_load', 'read_skill_file', 'run_skill_script']);
const MCP_MUTATING_NAME = /(^|[_.-])(write|edit|delete|remove|unlink|rmdir|mkdir|create|update|upsert|patch|exec|execute|run|shell|drop|alter|insert|put|post|commit|push|merge|deploy|publish)([_.-]|$)/i;

export type ToolAuthErrorCode =
  | 'PROFILE_TOOL_DENIED'
  | 'PROFILE_TOOL_NOT_ALLOWED'
  | 'PROFILE_READ_ONLY'
  | 'PROFILE_MEMORY_DISABLED'
  | 'PROFILE_SKILL_DISABLED'
  | 'PROFILE_MCP_DENIED';

export type ToolAuthResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code: ToolAuthErrorCode };

export function parseMcpToolName(toolName: string): { serverId: string; remoteToolName: string } | null {
  if (!toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice(5);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep + 2 >= rest.length) return null;
  return {
    serverId: rest.slice(0, sep),
    remoteToolName: rest.slice(sep + 2),
  };
}

export function isMutatingToolName(
  toolName: string,
  spec?: { readonly definition?: Pick<ToolDefinition, 'name' | 'sideEffect'> } | null,
): boolean {
  if (MUTATING_TOOL_NAMES.has(toolName)) return true;
  const sideEffect = spec?.definition?.sideEffect ?? getToolSpec(toolName)?.definition.sideEffect;
  if (sideEffect === 'filesystem' || sideEffect === 'process') return true;
  const mcp = parseMcpToolName(toolName);
  return mcp ? MCP_MUTATING_NAME.test(mcp.remoteToolName) : false;
}

export function isMemoryToolName(toolName: string): boolean {
  return MEMORY_TOOL_NAMES.has(toolName);
}

export function isOnDemandSkillToolName(toolName: string): boolean {
  return ON_DEMAND_SKILL_TOOL_NAMES.has(toolName);
}

export function authorizeToolInvocation(
  effective: EffectiveProfile | null | undefined,
  toolName: string,
  spec?: { readonly gate?: ToolSpec['gate']; readonly definition?: Pick<ToolDefinition, 'name' | 'sideEffect'> } | null,
): ToolAuthResult {
  if (!effective) return { allowed: true };

  if (effective.tools.deny.includes(toolName)) {
    return {
      allowed: false,
      code: 'PROFILE_TOOL_DENIED',
      reason: `Tool "${toolName}" is denied by the active profile (${effective.displayName}).`,
    };
  }

  if (effective.tools.allow !== null && !effective.tools.allow.includes(toolName)) {
    return {
      allowed: false,
      code: 'PROFILE_TOOL_NOT_ALLOWED',
      reason: `Tool "${toolName}" is outside the allowlist for profile "${effective.displayName}".`,
    };
  }

  if (effective.memory.scope === 'none' && isMemoryToolName(toolName)) {
    return {
      allowed: false,
      code: 'PROFILE_MEMORY_DISABLED',
      reason: `Memory tools are disabled when profile "${effective.displayName}" sets memory.scope = "none".`,
    };
  }

  if (!effective.skills.onDemand && isOnDemandSkillToolName(toolName)) {
    return {
      allowed: false,
      code: 'PROFILE_SKILL_DISABLED',
      reason: `On-demand skill loading is disabled for profile "${effective.displayName}".`,
    };
  }

  const mcp = parseMcpToolName(toolName);
  if (mcp) {
    if (!profileAllowsMcpTool(effective, mcp.serverId, mcp.remoteToolName)) {
      return {
        allowed: false,
        code: 'PROFILE_MCP_DENIED',
        reason: `MCP tool "${mcp.remoteToolName}" on server "${mcp.serverId}" is blocked by profile "${effective.displayName}".`,
      };
    }
    if (effective.authority === 'read_only' && MCP_MUTATING_NAME.test(mcp.remoteToolName)) {
      return {
        allowed: false,
        code: 'PROFILE_READ_ONLY',
        reason: `MCP tool "${toolName}" is blocked because profile "${effective.displayName}" enforces read_only authority.`,
      };
    }
  }

  if (effective.authority === 'read_only' && isMutatingToolName(toolName, spec)) {
    return {
      allowed: false,
      code: 'PROFILE_READ_ONLY',
      reason: `Tool "${toolName}" is blocked because profile "${effective.displayName}" enforces read_only authority.`,
    };
  }

  if (!profileAllowsTool(effective, toolName)) {
    return {
      allowed: false,
      code: 'PROFILE_TOOL_DENIED',
      reason: `Tool "${toolName}" is not permitted by profile "${effective.displayName}".`,
    };
  }

  return { allowed: true };
}

export function filterToolsByProfile<T extends Pick<ToolDefinition, 'name' | 'sideEffect'>>(
  effective: EffectiveProfile | null | undefined,
  definitions: readonly T[],
): T[] {
  if (!effective) return [...definitions];
  return definitions.filter((def) => {
    const spec = getToolSpec(def.name) ?? { gate: 'none', definition: def };
    return authorizeToolInvocation(effective, def.name, spec).allowed;
  });
}

export function assertModelPolicyForProfile(
  effective: EffectiveProfile,
  actualModelId: string,
  actualProviderId?: string | null,
): void {
  if (effective.model.policy !== 'pinned' || !effective.model.modelId) return;
  const matchesPinned =
    effective.model.modelId === actualModelId
    && (!effective.model.providerId || !actualProviderId || effective.model.providerId === actualProviderId);
  if (matchesPinned) return;

  if (effective.model.fallback !== 'fail' && effective.model.allowedFallbacks.includes(actualModelId)) {
    return;
  }

  throw new ProfileConfigError(
    'model.modelId',
    `Profile "${effective.displayName}" pins model "${effective.model.modelId}" and cannot run on "${actualModelId}".`,
  );
}

const EFFORT_TO_THINKING: Readonly<
  Record<EffectiveProfile['model']['effort'], InferenceParameters['thinkingLevel']>
> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'x-high',
};

export function effectiveReasoningForProfile(
  effective: EffectiveProfile | null | undefined,
  params: InferenceParameters,
): InferenceParameters {
  if (!effective) return params;
  const targetLevel = EFFORT_TO_THINKING[effective.model.effort];
  const preserveUserDisable = params.thinkingEnabled === false && effective.model.effort === 'low';
  if (preserveUserDisable) return params;

  const shouldEnableThinking =
    effective.model.effort === 'high'
    || effective.model.effort === 'max'
    || params.thinkingEnabled;

  if (
    effective.profileId === 'general'
    && effective.origin === 'builtin'
    && params.thinkingLevel !== 'auto'
  ) {
    return params;
  }

  return {
    ...params,
    thinkingEnabled: shouldEnableThinking,
    thinkingLevel: targetLevel,
  };
}

export interface EffectiveContextBudget {
  readonly effectiveWindowTokens: number | null;
  readonly historyMode: EffectiveProfile['context']['mode'];
  readonly summaryMaxTokens: number | null;
  readonly clearPriorHistory: boolean;
}

export function effectiveContextBudgetForProfile(
  effective: EffectiveProfile | null | undefined,
  modelWindowTokens: number | null,
): EffectiveContextBudget {
  if (!effective) {
    return {
      effectiveWindowTokens: modelWindowTokens,
      historyMode: 'fork',
      summaryMaxTokens: null,
      clearPriorHistory: false,
    };
  }
  const profileMax = effective.context.maxTokens;
  const effectiveWindowTokens =
    profileMax != null && modelWindowTokens != null
      ? Math.min(profileMax, modelWindowTokens)
      : (profileMax ?? modelWindowTokens);

  return {
    effectiveWindowTokens,
    historyMode: effective.context.mode,
    summaryMaxTokens:
      effective.context.mode === 'summary'
        ? (effective.context.summaryMaxTokens ?? 4_000)
        : effective.context.summaryMaxTokens,
    clearPriorHistory: effective.context.mode === 'fresh',
  };
}

export function filterSkillsForProfile<T extends { name: string }>(
  effective: EffectiveProfile | null | undefined,
  allSkills: readonly T[],
  matchedSkills: readonly T[],
): { skills: T[]; allowOnDemand: boolean; preloadedNames: string[] } {
  if (!effective) {
    return { skills: [...matchedSkills], allowOnDemand: true, preloadedNames: [] };
  }
  const byName = new Map(allSkills.map((skill) => [skill.name, skill]));
  const combined = new Map<string, T>();
  for (const name of effective.skills.preload) {
    const skill = byName.get(name);
    if (skill) combined.set(skill.name, skill);
  }
  if (effective.skills.onDemand) {
    for (const skill of matchedSkills) {
      combined.set(skill.name, skill);
    }
  }
  return {
    skills: [...combined.values()],
    allowOnDemand: effective.skills.onDemand,
    preloadedNames: [...effective.skills.preload],
  };
}

export function effectiveVerificationPolicy(
  effective: EffectiveProfile | null | undefined,
  basePolicy: 'off' | 'when-mutated' | 'always',
): 'off' | 'when-mutated' | 'always' {
  if (!effective?.specialist.verificationRequired) return basePolicy;
  return basePolicy === 'always' ? 'always' : 'when-mutated';
}

export interface ResolveServerProfileInput {
  readonly profileId?: string | null;
  readonly profileSnapshot?: unknown;
  readonly policy?: ResolveProfileInput['policy'];
}

export interface ResolvedServerProfile {
  readonly profile: AgentProfile;
  readonly effective: EffectiveProfile;
  readonly source: 'builtin' | 'client-snapshot' | 'default';
}

/**
 * Resolve a profile on the server without falling back silently to General or
 * trusting a client snapshot to grant elevated authority or override a built-in.
 */
export function resolveRequestedProfileForServer(
  input: ResolveServerProfileInput,
): ResolvedServerProfile {
  const requestedId = input.profileId?.trim() || null;

  if (!requestedId) {
    const profile = builtinProfile('general');
    if (!profile) throw new ProfileConfigError('profileId', 'Built-in default profile "general" is missing.');
    return {
      profile,
      effective: resolveProfile({ profile, policy: input.policy ?? null }),
      source: 'default',
    };
  }

  const builtin = builtinProfile(requestedId);
  if (builtin) {
    return {
      profile: builtin,
      effective: resolveProfile({ profile: builtin, policy: input.policy ?? null }),
      source: 'builtin',
    };
  }

  if (input.profileSnapshot == null) {
    throw new ProfileConfigError(
      'profileId',
      `Unknown profile "${requestedId}". Custom or project profiles must include a valid profileSnapshot.`,
    );
  }

  const parsed = parseAgentProfile(input.profileSnapshot, 'profileSnapshot');
  if (parsed.id !== requestedId) {
    throw new ProfileConfigError(
      'profileSnapshot.id',
      `Snapshot profile id "${parsed.id}" does not match requested profileId "${requestedId}".`,
    );
  }
  if (parsed.origin === 'builtin') {
    throw new ProfileConfigError(
      'profileSnapshot.origin',
      'Client profile snapshots cannot claim built-in origin.',
    );
  }

  return {
    profile: parsed,
    effective: resolveProfile({ profile: parsed, policy: input.policy ?? null }),
    source: 'client-snapshot',
  };
}

export interface ProfileCapabilityRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly enforced: boolean;
  readonly note?: string;
}

export function profileCapabilityMatrix(
  effective: EffectiveProfile,
  options?: { readonly sessionMaxAuthority?: AuthorityLevel; readonly sandboxEnabled?: boolean },
): ProfileCapabilityRow[] {
  const toolSummary =
    effective.tools.allow !== null
      ? `${effective.tools.allow.length} allowed${effective.tools.deny.length > 0 ? `, ${effective.tools.deny.length} denied` : ''}`
      : effective.tools.deny.length > 0
        ? `All gated except ${effective.tools.deny.join(', ')}`
        : 'All gated tools';

  const budgetParts: string[] = [`${effective.budgets.maxTurns} turns`];
  if (effective.budgets.maxTokens != null) budgetParts.push(`${effective.budgets.maxTokens.toLocaleString()} tok`);
  if (effective.budgets.maxWallMs != null) budgetParts.push(`${Math.round(effective.budgets.maxWallMs / 1000)}s`);
  if (effective.budgets.maxCostUsd != null) budgetParts.push(`$${effective.budgets.maxCostUsd.toFixed(2)}`);

  const mcpSummary =
    effective.mcp.serverAllow !== null || effective.mcp.toolAllow !== null || effective.mcp.toolDeny.length > 0
      ? `servers=${effective.mcp.serverAllow?.join(',') ?? '*'}, deny=${effective.mcp.toolDeny.length}`
      : 'Session default';

  const ceilingNote =
    options?.sessionMaxAuthority && options.sessionMaxAuthority !== effective.authority
      ? `Session ceiling ${options.sessionMaxAuthority}`
      : options?.sandboxEnabled === false && effective.authority === 'read_only'
        ? 'Sandbox disabled'
        : undefined;

  return [
    { key: 'role', label: 'Role', value: `${effective.displayName} (${effective.role})`, enforced: true },
    {
      key: 'permissions',
      label: 'Authority',
      value: effective.authority === 'read_only' ? 'Read only' : effective.authority === 'workspace_write' ? 'Workspace write' : 'Elevated',
      enforced: true,
      note: ceilingNote,
    },
    {
      key: 'model',
      label: 'Model policy',
      value: effective.model.policy === 'pinned' ? `Pinned (${effective.model.modelId})` : effective.model.policy,
      enforced: true,
    },
    { key: 'effort', label: 'Reasoning effort', value: effective.model.effort, enforced: true },
    { key: 'tools', label: 'Tools', value: toolSummary, enforced: true },
    {
      key: 'skills',
      label: 'Skills',
      value: `${effective.skills.preload.length} preloaded · on-demand ${effective.skills.onDemand ? 'on' : 'off'}`,
      enforced: true,
    },
    {
      key: 'context',
      label: 'Context',
      value: `${effective.context.mode}${effective.context.maxTokens ? ` · ${effective.context.maxTokens.toLocaleString()} tok max` : ''}`,
      enforced: true,
    },
    { key: 'budgets', label: 'Budgets', value: budgetParts.join(' · '), enforced: true },
    { key: 'memory', label: 'Memory scope', value: effective.memory.scope, enforced: true },
    {
      key: 'delegation',
      label: 'Delegation',
      value: effective.delegation.allowed
        ? `Depth ${effective.delegation.maxDepth} · max ${effective.delegation.maxConcurrent} concurrent`
        : 'Disabled',
      enforced: true,
    },
    {
      key: 'verification',
      label: 'Verification',
      value: effective.specialist.verificationRequired ? 'Required when mutated' : 'Session default',
      enforced: true,
    },
    { key: 'mcp', label: 'MCP policy', value: mcpSummary, enforced: true },
    {
      key: 'isolation',
      label: 'Worktree isolation',
      value: effective.isolation.worktree ? 'Requested (host-dependent)' : 'Off',
      enforced: false,
      note: 'Metadata only unless host runner provisions worktrees',
    },
  ];
}
