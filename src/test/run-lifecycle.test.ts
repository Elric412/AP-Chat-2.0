import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  budgetFor,
  createRunLifecycle,
  RunBudgetError,
  runKindOf,
} from '../server/runtime/run-lifecycle';
import type { DurableRun } from '../server/types';

function run(patch: Record<string, unknown> = {}): DurableRun {
  return {
    id: 'run-1',
    userId: 'u',
    conversationId: 'c',
    type: 'chat',
    status: 'queued',
    createdAt: 0,
    startedAt: null,
    updatedAt: 0,
    finishedAt: null,
    leaseExpiresAt: null,
    workerId: null,
    version: 1,
    error: null,
    cancellationRequested: false,
    paused: false,
    config: {},
    input: { text: 'hi' },
    output: {},
    tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
    cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    ...patch,
  } as unknown as DurableRun;
}

describe('run lifecycle budgets', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('signals wrap-up at the soft deadline and not before', () => {
    const abort = new AbortController();
    const onWrapUp = vi.fn();
    const lifecycle = createRunLifecycle({ idleMs: 60_000, softMs: 10_000, graceMs: 5_000 }, abort, { onWrapUp });

    vi.advanceTimersByTime(9_999);
    expect(lifecycle.wrapUp.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(lifecycle.wrapUp.aborted).toBe(true);
    expect(onWrapUp).toHaveBeenCalledOnce();
    expect(abort.signal.aborted).toBe(false);
    lifecycle.dispose();
  });

  it('aborts hard at soft + grace with a typed budget error', () => {
    const abort = new AbortController();
    const lifecycle = createRunLifecycle({ idleMs: 60_000, softMs: 10_000, graceMs: 5_000 }, abort, { onWrapUp: () => {} });
    vi.advanceTimersByTime(15_000);
    expect(abort.signal.aborted).toBe(true);
    expect(abort.signal.reason).toBeInstanceOf(RunBudgetError);
    expect((abort.signal.reason as RunBudgetError).phase).toBe('hard');
    lifecycle.dispose();
  });

  it('treats a long silence as idle but any sign of life postpones it', () => {
    let clock = 0;
    const abort = new AbortController();
    const lifecycle = createRunLifecycle(
      { idleMs: 60_000, softMs: 600_000, graceMs: 60_000 },
      abort,
      { onWrapUp: () => {}, now: () => clock },
    );

    clock = 50_000;
    lifecycle.touch();
    clock = 100_000;
    vi.advanceTimersByTime(15_000);
    expect(abort.signal.aborted).toBe(false);

    clock = 161_000;
    vi.advanceTimersByTime(15_000);
    expect(abort.signal.aborted).toBe(true);
    expect((abort.signal.reason as RunBudgetError).phase).toBe('idle');
    lifecycle.dispose();
  });

  it('clears every timer on dispose', () => {
    const abort = new AbortController();
    const onWrapUp = vi.fn();
    const lifecycle = createRunLifecycle({ idleMs: 10_000, softMs: 10_000, graceMs: 10_000 }, abort, { onWrapUp });
    lifecycle.dispose();
    vi.advanceTimersByTime(10 * 60_000);
    expect(onWrapUp).not.toHaveBeenCalled();
    expect(abort.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('run kind', () => {
  it('maps run type and profile to one budget policy', () => {
    expect(runKindOf(run())).toBe('chat');
    expect(runKindOf(run({ config: { agentMode: true } }))).toBe('agent');
    expect(runKindOf(run({ type: 'research', config: { researchProfile: 'deep' } }))).toBe('research-deep');
    expect(runKindOf(run({ type: 'research', config: {} }))).toBe('research');
    expect(runKindOf(run({ type: 'swarm' }))).toBe('swarm');
    expect(budgetFor('agent').softMs).toBeGreaterThan(10 * 60_000);
  });
});
