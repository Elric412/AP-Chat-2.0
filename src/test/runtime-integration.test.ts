import { describe, expect, it } from 'vitest';
import { SteeringQueue } from '../session/steering';
import { GatedDeque, Await } from '../agent/inbox';
import { RunStateMachine } from '../agent/run-state';

describe('runtime integration', () => {
  it('steering aside flows through gated inbox and run state', async () => {
    const sm = new RunStateMachine();
    sm.transition('receiving');
    const q = new SteeringQueue();
    const item = q.enqueue({ id: 'a1', kind: 'aside', text: 'status?' });
    const inbox = new GatedDeque<{ type: string; text: string }>();
    inbox.pushBack({ type: 'user_message', text: item.text });
    const drained = await inbox.drain();
    expect(drained).toHaveLength(1);
    sm.transition('preparing');
    expect(sm.current).toBe('preparing');
  });

  it('run state completes', () => {
    const sm = new RunStateMachine();
    sm.transition('receiving');
    sm.transition('preparing');
    sm.transition('requesting_model');
    sm.transition('streaming');
    sm.transition('completed');
    expect(sm.current).toBe('completed');
  });

  it('await gate releases on user message', async () => {
    const inbox = new GatedDeque<{ type: string }>();
    inbox.pushBack({ type: 'model_halt' });
    inbox.pushFront([], Await.user());
    const p = inbox.drain();
    inbox.pushBack({ type: 'user_message' });
    const items = await p;
    expect(items.some((i) => i.type === 'user_message')).toBe(true);
  });
});