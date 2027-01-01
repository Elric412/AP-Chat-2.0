import { describe, expect, it } from 'vitest';
import { SessionJournal } from '../agent/journal';
import { PersistentAgent } from '../swarm/persistent-agent';
import { ModelHotSwap } from '../agent/model-hotswap';
import { Supervisor } from '../agent/supervisor';
import { ExecutionBudget } from '../agent/execution-budget';

describe('SessionJournal', () => {
  it('pairs tool call/result', () => {
    const j = new SessionJournal();
    const call = j.append({ runId: 'r', kind: 'tool.call', id: 'c1' });
    j.append({ runId: 'r', kind: 'tool.result', pairedWith: 'c1' });
    const p = j.paired('c1');
    expect(p.call?.id).toBe('c1');
    expect(p.result?.pairedWith).toBe('c1');
  });
});

describe('PersistentAgent', () => {
  it('depth cap', () => {
    const root = new PersistentAgent({ id: 'root', maxDepth: 1 });
    const child = root.spawn('c');
    expect(child.depth).toBe(1);
    expect(() => child.spawn('g')).toThrow();
  });
  it('inbox', () => {
    const a = new PersistentAgent({ id: 'a' });
    a.send({ from: 'p', to: 'a', content: 'hi' });
    expect(a.inboxSize()).toBe(1);
    expect(a.drainInbox()).toHaveLength(1);
    expect(a.inboxSize()).toBe(0);
  });
});

describe('ModelHotSwap', () => {
  it('validates and applies', () => {
    const h = new ModelHotSwap('m1');
    const r = h.apply({ modelId: 'm2', reason: 'better' }, ['m2']);
    expect(r.ok).toBe(true);
    expect(h.modelId).toBe('m2');
  });
  it('rejects disallowed model', () => {
    const h = new ModelHotSwap('m1');
    const r = h.apply({ modelId: 'x', reason: 'r' }, ['m2']);
    expect(r.ok).toBe(false);
    expect(h.modelId).toBe('m1');
  });
});

describe('Supervisor', () => {
  it('restarts failed within policy', () => {
    const s = new Supervisor({ heartbeatTimeoutMs: 100, maxRestarts: 2 });
    expect(s.shouldRestart({ runId: 'r', alive: false, lastHeartbeatMs: 0, failed: true }, 1000)).toBe(true);
    s.recordRestart('r');
    s.recordRestart('r');
    expect(s.shouldRestart({ runId: 'r', alive: false, lastHeartbeatMs: 0, failed: true }, 1000)).toBe(false);
  });
});

describe('hierarchical budget', () => {
  it('child limited to parent remaining', () => {
    const parent = new ExecutionBudget({ mode: 'agent', configured: { maxIterations: 10, maxToolCalls: 10 } });
    parent.spendIteration();
    const child = parent.createChild();
    expect(child.limits().maxIterations).toBeLessThanOrEqual(9);
  });
});