import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { builtinProfile } from '../profiles/builtin';
import {
  assertModelPolicyForProfile,
  authorizeToolInvocation,
  effectiveContextBudgetForProfile,
  effectiveReasoningForProfile,
  effectiveVerificationPolicy,
  filterSkillsForProfile,
  filterToolsByProfile,
  profileCapabilityMatrix,
  resolveRequestedProfileForServer,
} from '../profiles/enforcement';
import { resolveProfile } from '../profiles/resolve';
import { ProfileConfigError } from '../profiles/types';

function mustBuiltin(id: string) {
  const found = builtinProfile(id);
  if (!found) throw new Error(`Missing built-in profile: ${id}`);
  return found;
}

describe('profile operational enforcement', () => {
  it('blocks mutating tools and mutating MCP tools under read_only authority', () => {
    const review = resolveProfile({ profile: mustBuiltin('review') });

    expect(authorizeToolInvocation(review, 'read_file')).toEqual({ allowed: true });
    expect(authorizeToolInvocation(review, 'write_file').allowed).toBe(false);
    expect(authorizeToolInvocation(review, 'run_shell').allowed).toBe(false);
    expect(authorizeToolInvocation(review, 'mcp__git__commit_changes')).toMatchObject({
      allowed: false,
      code: 'PROFILE_READ_ONLY',
    });
    expect(authorizeToolInvocation(review, 'mcp__git__status')).toEqual({ allowed: true });
  });

  it('enforces memory scope none, onDemand skill disablement, and MCP server allowlists', () => {
    const custom = {
      ...mustBuiltin('build'),
      id: 'strict-custom',
      origin: 'custom' as const,
      memory: { scope: 'none' as const },
      skills: { preload: ['forge'], onDemand: false },
      mcp: { serverAllow: ['docs'], toolAllow: ['search_docs'], toolDeny: ['delete_docs'] },
    };
    const effective = resolveProfile({ profile: custom, policy: { maxAuthority: 'workspace_write' } });

    expect(authorizeToolInvocation(effective, 'memory_write')).toMatchObject({
      allowed: false,
      code: 'PROFILE_MEMORY_DISABLED',
    });
    expect(authorizeToolInvocation(effective, 'load_skill')).toMatchObject({
      allowed: false,
      code: 'PROFILE_SKILL_DISABLED',
    });
    expect(authorizeToolInvocation(effective, 'mcp__docs__search_docs')).toEqual({ allowed: true });
    expect(authorizeToolInvocation(effective, 'mcp__other__search_docs')).toMatchObject({
      allowed: false,
      code: 'PROFILE_MCP_DENIED',
    });
    expect(authorizeToolInvocation(effective, 'mcp__docs__delete_docs')).toMatchObject({
      allowed: false,
      code: 'PROFILE_MCP_DENIED',
    });
  });

  it('filters offered tool declarations by profile permissions', () => {
    const plan = resolveProfile({ profile: mustBuiltin('plan') });
    const filtered = filterToolsByProfile(plan, [
      { name: 'read_file', sideEffect: 'none' as const },
      { name: 'write_file', sideEffect: 'filesystem' as const },
      { name: 'run_shell', sideEffect: 'process' as const },
      { name: 'glob', sideEffect: 'none' as const },
    ]);
    expect(filtered.map((t) => t.name)).toEqual(['read_file', 'glob']);
  });

  it('enforces pinned model policy, reasoning effort, context budget, skills, and verification', () => {
    const pinnedProfile = {
      ...mustBuiltin('senior-engineer'),
      model: {
        policy: 'pinned' as const,
        modelId: 'openai/gpt-6-astra',
        effort: 'max' as const,
        fallback: 'fail' as const,
        allowedFallbacks: [],
      },
      context: { mode: 'fresh' as const, maxTokens: 32_000, summaryMaxTokens: 2_000 },
    };
    const effective = resolveProfile({
      profile: pinnedProfile,
      policy: { maxAuthority: 'workspace_write' },
    });

    expect(() => assertModelPolicyForProfile(effective, 'openai/gpt-6-astra')).not.toThrow();
    expect(() => assertModelPolicyForProfile(effective, 'google/gemini-3.8-flash')).toThrow(ProfileConfigError);

    const reasoning = effectiveReasoningForProfile(effective, DEFAULT_PARAMETERS);
    expect(reasoning.thinkingEnabled).toBe(true);
    expect(reasoning.thinkingLevel).toBe('x-high');

    const ctxBudget = effectiveContextBudgetForProfile(effective, 128_000);
    expect(ctxBudget.effectiveWindowTokens).toBe(32_000);
    expect(ctxBudget.clearPriorHistory).toBe(true);

    const noOnDemand = resolveProfile({
      profile: { ...pinnedProfile, skills: { preload: ['forge'], onDemand: false } },
      policy: { maxAuthority: 'workspace_write' },
    });
    const skillResult = filterSkillsForProfile(
      noOnDemand,
      [{ name: 'forge' }, { name: 'extra' }],
      [{ name: 'extra' }],
    );
    expect(skillResult.skills.map((s) => s.name)).toEqual(['forge']);
    expect(skillResult.allowOnDemand).toBe(false);

    expect(effectiveVerificationPolicy(effective, 'off')).toBe('when-mutated');
  });

  it('resolves custom server profile snapshots safely without allowing silent fallback or builtin spoofing', () => {
    expect(() => resolveRequestedProfileForServer({ profileId: 'missing-custom' })).toThrow(ProfileConfigError);

    const spoofed = { ...mustBuiltin('build'), id: 'spoof' };
    expect(() =>
      resolveRequestedProfileForServer({ profileId: 'spoof', profileSnapshot: spoofed }),
    ).toThrow(/built-in origin/i);

    const customSnapshot = {
      ...mustBuiltin('build'),
      id: 'team-builder',
      origin: 'custom' as const,
    };
    const resolved = resolveRequestedProfileForServer({
      profileId: 'team-builder',
      profileSnapshot: customSnapshot,
      policy: { maxAuthority: 'read_only' },
    });
    expect(resolved.source).toBe('client-snapshot');
    expect(resolved.effective.authority).toBe('read_only');
  });

  it('marks worktree isolation as host-dependent (unforced) in capability matrix', () => {
    const effective = resolveProfile({
      profile: { ...mustBuiltin('build'), isolation: { worktree: true } },
    });
    const matrix = profileCapabilityMatrix(effective);
    const isolationRow = matrix.find((row) => row.key === 'isolation');
    const toolsRow = matrix.find((row) => row.key === 'tools');
    expect(isolationRow?.enforced).toBe(false);
    expect(isolationRow?.value).toContain('host-dependent');
    expect(toolsRow?.enforced).toBe(true);
  });
});
