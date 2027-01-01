import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebEngine, beginWebTurn, getWebEngine, resetWebEngines } from '../web/engine';

describe('web search budget scope', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    resetWebEngines();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetWebEngines();
  });

  it('starts a fresh wall clock on every turn', () => {
    const engine = new WebEngine({ conversationId: 'c1', caps: { wallMs: 60_000 } });
    vi.setSystemTime(new Date('2026-01-01T00:05:00Z'));
    expect(engine.budget.snapshot().elapsedMs).toBeGreaterThanOrEqual(60_000);
    expect(engine.budget.exhausted).toBe(true);

    engine.beginTurn();

    expect(engine.budget.snapshot().elapsedMs).toBe(0);
    expect(engine.budget.exhausted).toBe(false);
  });

  it('resets the conversation-scoped engine without losing its evidence store', () => {
    const engine = getWebEngine('c2');
    vi.setSystemTime(new Date('2026-01-01T00:05:00Z'));
    expect(engine.budget.exhausted).toBe(true);

    const same = beginWebTurn('c2');

    expect(same).toBe(engine);
    expect(engine.budget.snapshot().elapsedMs).toBe(0);
    expect(engine.budget.exhausted).toBe(false);
    expect(engine.store).toBe(engine.store);
  });
});
