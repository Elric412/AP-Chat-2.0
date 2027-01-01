import { describe, expect, it } from 'vitest';
import { HookEngine, failurePolicyFor, type HookEvent } from '../harness/hooks';

function event(name: HookEvent['name']): HookEvent {
  return { name, eventId: `e-${name}`, sessionId: 's1', tenantId: 't1', workspaceId: 'w1', at: 1, payload: {} };
}

describe('HookEngine', () => {
  it('runs hooks in priority then registration order', async () => {
    const engine = new HookEngine();
    const order: string[] = [];
    engine.register({ id: 'b', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 10, timeoutMs: 100, failurePolicy: 'fail_open', handler: async () => { order.push('b'); return { decision: 'observe' }; } });
    engine.register({ id: 'a', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 1, timeoutMs: 100, failurePolicy: 'fail_open', handler: async () => { order.push('a'); return { decision: 'observe' }; } });
    await engine.dispatch(event('tool.after_execute'));
    expect(order).toEqual(['a', 'b']);
  });

  it('fails closed on gate events, honors per-hook policy on observers, never weakens the gate floor', async () => {
    const engine = new HookEngine();
    engine.register({ id: 'boom', version: '1', events: ['tool.before_execute'], trust: 'core', priority: 1, timeoutMs: 50, failurePolicy: 'fail_open', handler: async () => { throw new Error('down'); } });
    // Gate floor: a fail_open declaration cannot weaken a gate event.
    expect((await engine.dispatch(event('tool.before_execute'))).decision).toBe('deny');
    engine.register({ id: 'obs-open', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 1, timeoutMs: 50, failurePolicy: 'fail_open', handler: async () => { throw new Error('down'); } });
    expect((await engine.dispatch(event('tool.after_execute'))).decision).toBe('continue');
    const engine2 = new HookEngine();
    engine2.register({ id: 'obs-closed', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 1, timeoutMs: 50, failurePolicy: 'fail_closed', handler: async () => { throw new Error('down'); } });
    // An observer hook may opt into fail-closed; the declaration is honored.
    expect((await engine2.dispatch(event('tool.after_execute'))).decision).toBe('deny');
    expect(failurePolicyFor('tool.before_execute')).toBe('fail_closed');
    expect(failurePolicyFor('tool.after_execute')).toBe('fail_open');
  });

  it('refuses external command hooks without workspace trust', () => {
    const engine = new HookEngine();
    expect(() => engine.register({ id: 'x', version: '1', events: ['tool.after_execute'], trust: 'external_command', priority: 1, timeoutMs: 50, failurePolicy: 'fail_open', handler: async () => ({ decision: 'observe' }) })).toThrow(/trust/);
    engine.setWorkspaceTrusted(true);
    expect(() => engine.register({ id: 'x', version: '1', events: ['tool.after_execute'], trust: 'external_command', priority: 1, timeoutMs: 50, failurePolicy: 'fail_open', handler: async () => ({ decision: 'observe' }) })).not.toThrow();
  });

  it('times out a hung hook', async () => {
    const engine = new HookEngine();
    engine.register({ id: 'slow', version: '1', events: ['tool.before_execute'], trust: 'core', priority: 1, timeoutMs: 10, failurePolicy: 'fail_closed', handler: () => new Promise(() => undefined) });
    const outcome = await engine.dispatch(event('tool.before_execute'));
    expect(outcome.decision).toBe('deny');
    expect(outcome.failures[0]?.message).toContain('timed out');
  });

  it('collects transforms as proposals, never applies them', async () => {
    const engine = new HookEngine();
    engine.register({ id: 't', version: '1', events: ['tool.before_execute'], trust: 'trusted_apx', priority: 1, timeoutMs: 50, failurePolicy: 'fail_closed', handler: async () => ({ decision: 'continue', proposedTransform: { toolInput: { path: 'x' } } }) });
    const outcome = await engine.dispatch(event('tool.before_execute'));
    expect(outcome.proposals).toHaveLength(1);
    expect(outcome.decision).toBe('continue');
  });

  it('disposes registrations', async () => {
    const engine = new HookEngine();
    const off = engine.register({ id: 'd', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 1, timeoutMs: 50, failurePolicy: 'fail_open', handler: async () => ({ decision: 'deny' }) });
    off();
    expect((await engine.dispatch(event('tool.after_execute'))).decision).toBe('continue');
  });
});
