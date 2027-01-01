import { describe, expect, it } from 'vitest';
import { GatedDeque, Await } from '../agent/inbox';
import { WakeSchedule, resolveWakeSchedule, createToolWakeSchedules } from '../agent/wake-schedule';
import { RunStateMachine, canTransition, isTerminal } from '../agent/run-state';
import { contend, concurrencyToResourceKey } from '../tools/concurrency';
import { compactionSavings, clip } from '../context/compaction-economics';

describe('GatedDeque', () => {
  it('drains queued items when no gate', async () => {
    const dq = new GatedDeque<number>();
    dq.pushBack(1);
    dq.pushBack(2);
    const items = await dq.drain();
    expect(items).toEqual([1, 2]);
  });

  it('gate holds until new matching item arrives', async () => {
    const dq = new GatedDeque<{ type: string }>();
    dq.pushBack({ type: 'model_halt' });
    dq.pushFront([], Await.user());
    // gate armed
    expect(dq.gateArmed).toBe(true);
    // push a new user message
    const drainPromise = dq.drain();
    dq.pushBack({ type: 'user_message' });
    const items = await drainPromise;
    expect(items.some((i) => i.type === 'user_message')).toBe(true);
    expect(dq.gateArmed).toBe(false);
  });

  it('push_front with gate sets baseline', () => {
    const dq = new GatedDeque<{ type: string }>();
    dq.pushBack({ type: 'user_message' });
    dq.pushFront([], Await.user());
    expect(dq.gateArmed).toBe(true);
  });
});

describe('WakeSchedule', () => {
  it('paces gap with elapsed', () => {
    const ws = new WakeSchedule({ firstGapSec: 15, gapGrowth: 1, maxGapSec: 300 });
    const w = ws.delaySecUntilNextWake(0, { cacheLeftSec: 1000 });
    expect(w.delaySec).toBe(15);
    const w2 = ws.delaySecUntilNextWake(100, { cacheLeftSec: 1000 });
    expect(w2.delaySec).toBe(100);
  });

  it('caps at cacheLeft/max/callLeft', () => {
    const ws = new WakeSchedule({ firstGapSec: 15, gapGrowth: 1, maxGapSec: 300 });
    const w = ws.delaySecUntilNextWake(0, { cacheLeftSec: 5, callLeftSec: 10 });
    expect(w.delaySec).toBe(5);
    expect(w.firesEvenWithoutNewOutput).toBe(true);
  });

  it('rejects invalid options', () => {
    expect(() => new WakeSchedule({ firstGapSec: 0 })).toThrow();
  });

  it('resolveWakeSchedule uses perTool then default', () => {
    const def = new WakeSchedule();
    const per = new WakeSchedule({ firstGapSec: 5 });
    const scheds = createToolWakeSchedules({ default: def, perTool: { foo: per } });
    expect(resolveWakeSchedule(scheds, 'foo')).toBe(per);
    expect(resolveWakeSchedule(scheds, 'bar')).toBe(def);
  });
});

describe('RunStateMachine', () => {
  it('allows valid transition', () => {
    const sm = new RunStateMachine();
    sm.transition('receiving');
    expect(sm.current).toBe('receiving');
  });

  it('rejects invalid transition', () => {
    const sm = new RunStateMachine();
    expect(() => sm.transition('completed')).toThrow();
  });

  it('terminal detection', () => {
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('idle')).toBe(false);
    expect(canTransition('idle', 'receiving')).toBe(true);
  });
});

describe('contend', () => {
  it('None never contends', () => {
    expect(contend(null, '*')).toBe(false);
    expect(contend('*', null)).toBe(false);
  });
  it('barrier contends', () => {
    expect(contend('a', '*')).toBe(true);
    expect(contend('*', 'a')).toBe(true);
  });
  it('same key contends', () => {
    expect(contend('x', 'x')).toBe(true);
    expect(contend('x', 'y')).toBe(false);
  });
  it('concurrencyToResourceKey', () => {
    expect(concurrencyToResourceKey({ mode: 'parallel' })).toBeNull();
    expect(concurrencyToResourceKey({ mode: 'exclusive' })).toBe('*');
    expect(concurrencyToResourceKey({ mode: 'serialized', key: 'k' })).toBe('k');
  });
});

describe('compactionSavings', () => {
  it('formula', () => {
    const b = 100000;
    const clipped = clip(b, 62500, 1000000);
    const expected = b * 0.05 * Math.pow(1000000 / clipped, 1 / 4);
    expect(compactionSavings(b)).toBeCloseTo(expected, 6);
  });
});