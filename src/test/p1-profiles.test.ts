import { describe, expect, it } from 'vitest';
import { BUILTIN_PROFILES, builtinProfile } from '../profiles/builtin';
import { parseAgentProfile, ProfileConfigError } from '../profiles/types';
import { profileAllowsTool, resolveProfile, profilePromptDirective, sortProfiles } from '../profiles/resolve';
import { importProfile, mergeProfiles, exportProfile } from '../profiles/registry';

function profile(id: string) {
  const found = builtinProfile(id);
  if (!found) throw new Error(`missing builtin ${id}`);
  return found;
}

describe('agent profiles', () => {
  it('parses every built-in and rejects an unknown field', () => {
    for (const entry of BUILTIN_PROFILES) expect(parseAgentProfile(entry).id).toBe(entry.id);
    expect(() => parseAgentProfile({ ...profile('build'), surprise: true })).toThrow(ProfileConfigError);
  });

  it('cannot raise authority above the session policy', () => {
    const effective = resolveProfile({
      profile: profile('build'),
      policy: { maxAuthority: 'read_only' },
    });
    expect(effective.authority).toBe('read_only');
    expect(profilePromptDirective(effective)).toContain('must not modify files');
  });

  it('attenuates a child profile through its parent even when the child is broader', () => {
    const parent = resolveProfile({ profile: profile('review') });
    const child = resolveProfile({ profile: profile('build'), parent });
    expect(parent.authority).toBe('read_only');
    expect(child.authority).toBe('read_only');
    expect(child.delegation.allowed).toBe(false);
  });

  it('keeps deny authoritative over every allow list', () => {
    const effective = resolveProfile({
      profile: profile('review'),
      policy: { allowedTools: ['read_file', 'write_file', 'run_shell'], denyTools: ['write_file'] },
    });
    expect(effective.tools.deny).toContain('write_file');
    expect(effective.tools.allow).toContain('read_file');
    expect(profileAllowsTool(effective, 'write_file')).toBe(false);
    expect(profileAllowsTool(effective, 'read_file')).toBe(true);
    // run_shell is denied by the review profile itself, so deny still wins.
    expect(profileAllowsTool(effective, 'run_shell')).toBe(false);
  });

  it('takes the minimum of every budget level', () => {
    const parent = resolveProfile({ profile: profile('build'), policy: { maxTurns: 7, maxCostUsd: 2 } });
    const child = resolveProfile({ profile: profile('explore'), parent });
    expect(child.budgets.maxTurns).toBe(7);
    expect(child.budgets.maxCostUsd).toBe(2);
  });

  it('caps delegation depth and concurrency by the parent', () => {
    const parent = resolveProfile({ profile: profile('orchestrator') });
    const child = resolveProfile({ profile: profile('orchestrator'), parent });
    expect(child.delegation.maxDepth).toBeLessThanOrEqual(parent.delegation.maxDepth);
    expect(child.delegation.maxConcurrent).toBeLessThanOrEqual(parent.delegation.maxConcurrent);
  });

  it('freezes a snapshot so a later profile edit cannot change an active run', () => {
    const original = profile('build');
    const effective = resolveProfile({ profile: original });
    const edited = { ...original, version: 2, permissions: { maxAuthority: 'elevated' as const } };
    expect(effective.profileVersion).toBe(1);
    expect(effective.authority).toBe('workspace_write');
    expect(parseAgentProfile(edited).permissions.maxAuthority).toBe('elevated');
    expect(profileAllowsTool(effective, 'run_shell')).toBe(true);
    expect(Object.isFrozen(effective)).toBe(true);
    expect(effective.fingerprint).toHaveLength(16);
  });

  it('refuses a pinned model the session policy excludes', () => {
    const pinned = {
      ...profile('build'),
      model: {
        ...profile('build').model,
        policy: 'pinned' as const,
        modelId: 'openai/gpt-6-astra',
      },
    };
    expect(() => resolveProfile({ profile: pinned, policy: { maxAuthority: 'workspace_write', allowedModels: ['anthropic/claude'] } }))
      .toThrow(/does not allow/);
  });

  it('reports invalid stored profiles instead of dropping them silently', () => {
    const merged = mergeProfiles([
      { ...profile('general'), id: 'house-style', origin: 'custom', version: 1 },
      { id: 'broken', nope: true },
      { ...profile('build'), origin: 'custom' },
    ]);
    expect(merged.profiles.some((entry) => entry.id === 'house-style')).toBe(true);
    expect(merged.errors).toHaveLength(2);
  });

  it('requires explicit enablement for an imported project profile', () => {
    const doc = JSON.parse(exportProfile({ ...profile('plan'), origin: 'custom' })) as unknown;
    expect(() => importProfile(doc, { origin: 'project', enabled: false })).toThrow(/enabled explicitly/);
    expect(importProfile(doc, { origin: 'project', enabled: true }).origin).toBe('project');
  });

  it('orders built-ins before custom profiles', () => {
    const sorted = sortProfiles([
      { origin: 'custom', displayName: 'A custom' },
      { origin: 'builtin', displayName: 'Verify' },
    ]);
    expect(sorted[0].origin).toBe('builtin');
  });
});
