import { describe, expect, it } from 'vitest';
import {
  CONTRACT_SCHEMA_VERSION,
  CONTRACT_VERSION,
  resolveExecutionContract,
  attenuateContract,
  contractFingerprint,
  serializeContract,
  deserializeContract,
  deepFreeze,
  SharedBudgetAccountant,
  createCancellationGroup,
  linkCancellation,
} from '../execution/contract';
import type { HarnessContext } from '../harness/types';

function identity(mode: 'chat' | 'agent' | 'research' | 'swarm' = 'agent', surface: 'browser' | 'server' = 'browser'): HarnessContext {
  return {
    tenantId: 't1',
    userId: 'u1',
    workspaceId: 'w1',
    conversationId: 'c1',
    sessionId: 's1',
    runId: 'r1',
    agentId: 'a1',
    surface,
    mode,
    policyVersion: 'execution-policy/1',
    workspaceRevision: 'rev1',
    correlationId: 'corr1',
  };
}

const MODES = ['chat', 'agent', 'research', 'swarm'] as const;
const TARGETS = ['browser', 'server'] as const;

describe('cross-runtime contract matrix', () => {
  it('resolves a frozen, valid contract for every mode/target', () => {
    for (const mode of MODES) {
      for (const target of TARGETS) {
        const c = resolveExecutionContract({
          identity: identity(mode, target),
          mode,
          target,
          memoryEnabled: true,
        });
        expect(Object.isFrozen(c)).toBe(true);
        expect(c.schemaVersion).toBe(CONTRACT_SCHEMA_VERSION);
        expect(c.contractVersion).toBe(CONTRACT_VERSION);
        expect(contractFingerprint(c)).toBe(c.fingerprint);
      }
    }
  });

  it('memory consent propagates: disabled disables learning', () => {
    for (const mode of MODES) {
      const c = resolveExecutionContract({ identity: identity(mode), mode, target: 'browser', memoryEnabled: false });
      expect(c.memory.recallAllowed).toBe(false);
      expect(c.memory.writesAllowed).toBe(false);
      expect(c.learning.recordExperience).toBe(false);
      expect(c.learning.personalizedRsi).toBe(false);
    }
  });

  it('personalization hash is deterministic per logical run', () => {
    const a = resolveExecutionContract({ identity: identity('agent'), mode: 'agent', target: 'browser', memoryEnabled: true });
    const b = resolveExecutionContract({ identity: identity('agent'), mode: 'agent', target: 'browser', memoryEnabled: true });
    expect(a.personalization.hash).toBe(b.personalization.hash);
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it('serialize/deserialize round-trips with fingerprint intact across modes', () => {
    for (const mode of MODES) {
      const c = resolveExecutionContract({ identity: identity(mode), mode, target: 'server', memoryEnabled: true });
      const s = serializeContract(c);
      const r = deserializeContract(s);
      expect(r.fingerprint).toBe(c.fingerprint);
      expect(r.mode).toBe(mode);
    }
  });

  it('deserialize rejects tampered fingerprint', () => {
    const c = resolveExecutionContract({ identity: identity('agent'), mode: 'agent', target: 'browser', memoryEnabled: true });
    const s = serializeContract(c);
    const tampered = { ...s, fingerprint: 'deadbeef' };
    expect(() => deserializeContract(tampered)).toThrow();
  });

  it('child attenuation never widens tools/budgets/memory/learning', () => {
    const parent = resolveExecutionContract({
      identity: identity('agent'),
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
      offeredTools: [{ name: 'web_search' }, { name: 'read_file' }],
      maxParallelism: 4,
      maxChildAgents: 3,
    });
    const childIdentity = { ...identity('agent'), runId: 'r2', agentId: 'a2' };
    const child = attenuateContract(parent, {
      identity: childIdentity,
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
      offeredTools: [{ name: 'web_search' }],
      maxParallelism: 2,
      maxChildAgents: 1,
    });
    expect(child.capabilities.tools).toEqual(['web_search']);
    for (const t of child.capabilities.tools) expect(parent.capabilities.tools).toContain(t);
    expect(child.budget.maxParallelism).toBeLessThanOrEqual(parent.budget.maxParallelism);
    expect(child.capabilities.maxChildAgents).toBeLessThanOrEqual(parent.capabilities.maxChildAgents);
    expect(child.memory.recallAllowed).toBe(parent.memory.recallAllowed);
  });

  it('child cannot widen memory or learning (throws)', () => {
    const parent = resolveExecutionContract({ identity: identity('agent'), mode: 'agent', target: 'browser', memoryEnabled: false });
    const childIdentity = { ...identity('agent'), runId: 'r3', agentId: 'a3' };
    expect(() => attenuateContract(parent, {
      identity: childIdentity,
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
    })).toThrow();
  });

  it('child effect rank is narrowed to parent when wider requested', () => {
    const parent = resolveExecutionContract({
      identity: identity('agent'),
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
      maxEffect: 'read_only',
    });
    const childIdentity = { ...identity('agent'), runId: 'r4', agentId: 'a4' };
    const child = attenuateContract(parent, {
      identity: childIdentity,
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
      maxEffect: 'non_idempotent_write',
    });
    expect(child.capabilities.maxEffect).toBe(parent.capabilities.maxEffect);
  });

  it('shared budget accountant aggregates and rejects over-reservation', () => {
    const c = resolveExecutionContract({ identity: identity('swarm'), mode: 'swarm', target: 'browser', memoryEnabled: true });
    const acc = new SharedBudgetAccountant(c.budget);
    const r1 = acc.reserve(2, 4, 1000);
    expect(r1).not.toBeNull();
    const r2 = acc.reserve(100000, 0, 0);
    expect(r2).toBeNull();
    acc.consume(r1!.id, 1, 2, 500);
    const rem = acc.remaining();
    expect(rem.iterations).toBe(c.budget.maxIterations - 1);
  });

  it('cancellation propagates parent to child', () => {
    const parent = new AbortController();
    const child = new AbortController();
    linkCancellation(parent.signal, child);
    expect(child.signal.aborted).toBe(false);
    parent.abort();
    expect(child.signal.aborted).toBe(true);
  });

  it('createCancellationGroup links to parent', () => {
    const parent = new AbortController();
    const { signal } = createCancellationGroup(parent.signal);
    parent.abort();
    expect(signal.aborted).toBe(true);
  });

  it('deepFreeze freezes nested structures', () => {
    const obj = deepFreeze({ a: { b: [1, 2] } });
    expect(Object.isFrozen(obj)).toBe(true);
    expect(Object.isFrozen((obj as { a: unknown }).a)).toBe(true);
  });

  it('capability tools are subset of turn policy allowed tools', () => {
    for (const mode of MODES) {
      const c = resolveExecutionContract({
        identity: identity(mode),
        mode,
        target: 'browser',
        memoryEnabled: true,
        offeredTools: [{ name: 'web_search' }, { name: 'read_file' }],
      });
      for (const tool of c.capabilities.tools) {
        expect(c.turnPolicy.permissions.allowedTools).toContain(tool);
      }
    }
  });

  it('learning implies memory consent invariants hold', () => {
    for (const mode of MODES) {
      const c = resolveExecutionContract({ identity: identity(mode), mode, target: 'browser', memoryEnabled: true });
      if (c.learning.recordExperience) expect(c.memory.writesAllowed).toBe(true);
      if (c.learning.personalizedRsi) expect(c.memory.personalizedRsiAllowed).toBe(true);
    }
  });
});