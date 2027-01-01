import { describe, expect, it } from 'vitest';
import {
  CONTRACT_SCHEMA_VERSION,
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

const identity: HarnessContext = {
  tenantId: 't1',
  userId: 'u1',
  workspaceId: 'w1',
  conversationId: 'c1',
  sessionId: 's1',
  runId: 'r1',
  agentId: 'a1',
  surface: 'browser',
  mode: 'agent',
  policyVersion: 'execution-policy/1',
  workspaceRevision: 'rev1',
  correlationId: 'corr1',
};

describe('execution contract smoke', () => {
  it('resolves a frozen contract with stable fingerprint', () => {
    const c = resolveExecutionContract({ identity, mode: 'agent', target: 'browser', memoryEnabled: true });
    expect(Object.isFrozen(c)).toBe(true);
    expect(c.schemaVersion).toBe(CONTRACT_SCHEMA_VERSION);
    const fp2 = contractFingerprint(c);
    expect(fp2).toBe(c.fingerprint);
    expect(c.memory.recallAllowed).toBe(true);
    expect(c.learning.recordExperience).toBe(true);
  });

  it('serializes and deserializes with fingerprint intact', () => {
    const c = resolveExecutionContract({ identity, mode: 'chat', target: 'server', memoryEnabled: false });
    const s = serializeContract(c);
    const r = deserializeContract(s);
    expect(r.fingerprint).toBe(c.fingerprint);
    expect(r.memory.writesAllowed).toBe(false);
    expect(r.learning.recordExperience).toBe(false);
  });

  it('child attenuation narrows tools and budgets', () => {
    const parent = resolveExecutionContract({
      identity,
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
      offeredTools: [{ name: 'web_search' }, { name: 'read_file' }],
      maxParallelism: 4,
      maxChildAgents: 3,
    });
    const childIdentity = { ...identity, runId: 'r2', agentId: 'a2', mode: 'agent' as const };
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
    expect(child.budget.maxParallelism).toBeLessThanOrEqual(parent.budget.maxParallelism);
    expect(child.capabilities.maxChildAgents).toBeLessThanOrEqual(parent.capabilities.maxChildAgents);
  });

  it('child cannot widen memory or learning', () => {
    const parent = resolveExecutionContract({ identity, mode: 'agent', target: 'browser', memoryEnabled: false });
    const childIdentity = { ...identity, runId: 'r3', agentId: 'a3' };
    expect(() => attenuateContract(parent, {
      identity: childIdentity,
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
    })).toThrow();
  });

  it('shared budget accountant aggregates across children', () => {
    const c = resolveExecutionContract({ identity, mode: 'swarm', target: 'browser', memoryEnabled: true });
    const acc = new SharedBudgetAccountant(c.budget);
    const r1 = acc.reserve(2, 4, 1000);
    expect(r1).not.toBeNull();
    const r2 = acc.reserve(100, 0, 0); // should fail (exceeds)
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

  it('read-only parent cannot produce a write-capable child', () => {
    const readOnlyParent = resolveExecutionContract({
      identity,
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
      maxEffect: 'read_only',
      offeredTools: [{ name: 'read_file' }],
    });
    const childIdentity = { ...identity, runId: 'r4', agentId: 'a4' };
    const child = attenuateContract(readOnlyParent, {
      identity: childIdentity,
      mode: 'agent',
      target: 'browser',
      memoryEnabled: true,
      maxEffect: 'non_idempotent_write',
      offeredTools: [{ name: 'read_file' }],
    });
    expect(child.capabilities.maxEffect).toBe('read_only');
  });
});
