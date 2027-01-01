import { describe, expect, it } from 'vitest';
import { credentialScope, governorFor, ProviderGovernor, resetGovernors } from '../engine/provider-governor';

describe('provider governor', () => {
  it('never exceeds its concurrency limit', async () => {
    const governor = new ProviderGovernor({ initial: 2, max: 4 });
    let active = 0;
    let peak = 0;
    const signal = new AbortController().signal;
    const task = async () => {
      const release = await governor.acquire(signal);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      release();
    };
    await Promise.all(Array.from({ length: 12 }, task));
    expect(peak).toBeLessThanOrEqual(2);
    expect(governor.active).toBe(0);
  });

  it('halves concurrency on a rate limit and pauses until Retry-After', async () => {
    let clock = 0;
    const governor = new ProviderGovernor({
      initial: 4,
      max: 8,
      now: () => clock,
      sleep: async () => { clock = 10_000; },
    });
    governor.onRateLimited(10_000);
    expect(governor.concurrency).toBe(2);

    let acquired = false;
    const pending = governor.acquire(new AbortController().signal).then((release) => {
      acquired = true;
      release();
    });
    await Promise.resolve();
    expect(acquired).toBe(false);
    clock = 10_000;
    await pending;
    expect(acquired).toBe(true);
  });

  it('grows again only after a streak of successes', () => {
    const governor = new ProviderGovernor({ initial: 2, max: 4 });
    governor.onRateLimited();
    expect(governor.concurrency).toBe(1);
    for (let i = 0; i < 3; i++) governor.onSuccess();
    expect(governor.concurrency).toBe(1);
    governor.onSuccess();
    expect(governor.concurrency).toBe(2);
  });

  it('rejects a waiter when its signal aborts', async () => {
    const governor = new ProviderGovernor({ initial: 1, max: 1 });
    const first = await governor.acquire(new AbortController().signal);
    const controller = new AbortController();
    const waiting = governor.acquire(controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeDefined();
    first();
    expect(governor.active).toBe(0);
  });

  it('scopes governors by credential, never by raw key', () => {
    resetGovernors();
    const a = governorFor(credentialScope('google', 'key-a'));
    const b = governorFor(credentialScope('google', 'key-b'));
    expect(a).not.toBe(b);
    expect(governorFor(credentialScope('google', 'key-a'))).toBe(a);
    expect(credentialScope('google', 'super-secret')).not.toContain('super-secret');
  });
});
