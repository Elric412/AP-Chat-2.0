// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Palimpsest } from '../memory/palimpsest/engine';
import type { LlmRequest } from '../memory/palimpsest/llm';
import {
  PalimpsestLiveMemory,
  selectWindow,
  type LiveTurn,
} from '../memory/palimpsest/live';

const JAN = '2026-01-10T10:00:00.000Z';
const NOW = '2026-06-01T00:00:00.000Z';

function harness(complete: (request: LlmRequest) => Promise<string>) {
  let now = Date.parse(NOW);
  let counter = 0;
  const engine = new Palimpsest({
    clock: () => now,
    idFactory: () => `id_${++counter}`,
  });
  const live = new PalimpsestLiveMemory(
    engine,
    async () => ({ client: { complete }, modelId: 'test-model' }),
    {
      userId: 'user_1',
      scopeId: 'scope_1',
      enabled: () => true,
      debounceMs: 100,
      failureBackoffMs: 60_000,
      clock: () => now,
    },
  );
  return {
    engine,
    live,
    setNow: (iso: string) => {
      now = Date.parse(iso);
    },
  };
}

function turn(id: string, userText: string, assistantText = 'Noted.'): LiveTurn {
  return {
    sessionId: 'session_1',
    turnId: id,
    userText,
    assistantText,
    userOccurredAt: JAN,
    assistantOccurredAt: JAN,
    model: { providerId: 'openai', modelId: 'test-model' },
  };
}

/** Proposer output for user events that state where the user lives. */
function fakeClient(calls: LlmRequest[]) {
  return async (request: LlmRequest): Promise<string> => {
    calls.push(request);
    if (request.system.includes('verify whether')) return JSON.stringify([]);

    const proposals = [];
    for (const line of request.user.split('\n')) {
      const match = /^\[event ([^ |]+) \| seq \d+ \|[^|]+\| user\] (?:Remember that )?I live in ([A-Za-z ]+)\./.exec(line);
      if (!match) continue;
      proposals.push({
        subject: { name: 'User', kind: 'person' },
        predicate: 'lives_in',
        object: { type: 'string', value: match[2] },
        claimantEventId: match[1],
        evidence: [{ eventId: match[1] }],
        confidence: 0.9,
      });
    }
    return JSON.stringify(proposals);
  };
}

describe('live chat extraction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing while the feature flag is off', async () => {
    const { engine } = harness(async () => '[]');
    const live = new PalimpsestLiveMemory(
      engine,
      async () => null,
      { userId: 'user_1', scopeId: 'scope_1', enabled: () => false },
    );

    const report = await live.recordTurn(turn('m1', 'I live in Lisbon.'));
    expect(report.status).toBe('disabled');
    expect((await engine.export('user_1')).events).toHaveLength(0);
  });

  it('extracts after the debounce and records a promoted claim', async () => {
    const calls: LlmRequest[] = [];
    const { live, engine } = harness(fakeClient(calls));

    const observed = await live.recordTurn(turn('m1', 'Remember that I live in Lisbon.'));
    expect(observed.status).toBe('observed');
    expect(calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(100);

    expect(calls.length).toBe(2); // proposer + verifier
    const claims = (await engine.export('user_1')).claims;
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ predicate: 'lives_in', objectText: 'Lisbon', status: 'asserted' });
    expect((await engine.export('user_1')).journal).toHaveLength(1);
  });

  it('coalesces rapid turns into one extraction of the newest window', async () => {
    const calls: LlmRequest[] = [];
    const { live, engine } = harness(fakeClient(calls));

    await live.recordTurn(turn('m1', 'Remember that I live in Lisbon.'));
    await vi.advanceTimersByTimeAsync(50);
    await live.recordTurn(turn('m2', 'Remember that I live in Berlin.'));
    await vi.advanceTimersByTimeAsync(50);
    expect(calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(50);
    expect(calls).toHaveLength(2);
    expect(calls[0].user).toContain('Berlin');

    const liveClaims = (await engine.export('user_1')).claims.filter((claim) => claim.status === 'asserted');
    expect(liveClaims.map((claim) => claim.objectText)).toEqual(['Berlin']);
    expect((await engine.export('user_1')).claims.find((claim) => claim.objectText === 'Lisbon')?.status).toBe(
      'superseded',
    );
  });

  it('budgets user evidence first and trims older assistant context', async () => {
    const { live, engine } = harness(async () => '[]');
    await live.recordTurn(turn('m1', 'Remember that I live in Lisbon.', 'a long assistant reply that is only context.'));
    await live.recordTurn(turn('m2', 'Remember that I live in Berlin.', 'ok'));

    const events = await engine.readWindow('user_1', 'session_1', 1, 999);
    const selected = selectWindow(events, 10);
    const text = selected.events.map((event) => event.contentText).join(' ');

    expect(text).toContain('Berlin');
    expect(text).not.toContain('Lisbon');
    expect(selected.trimmed).toBeGreaterThan(0);
    expect(selected.tokens).toBeLessThanOrEqual(10);
  });

  it('backs off after a provider failure instead of retrying every turn', async () => {
    let attempts = 0;
    const { live, engine, setNow } = harness(async () => {
      attempts += 1;
      throw new Error('provider unavailable');
    });

    await live.recordTurn(turn('m1', 'Remember that I live in Lisbon.'));
    const failed = await live.flush('session_1');
    expect(failed.status).toBe('error');
    expect(attempts).toBe(1);

    // The failed window stays pending, but the backoff stops a second call.
    setNow('2026-06-01T00:00:01.000Z');
    await live.recordTurn(turn('m2', 'Remember that I live in Berlin.'));
    const blocked = await live.flush('session_1');
    expect(blocked.status).toBe('backoff');
    expect(attempts).toBe(1);

    setNow('2026-06-01T00:02:00.000Z');
    const retried = await live.flush('session_1');
    expect(retried.status).toBe('error');
    expect(attempts).toBe(2);
    expect((await engine.export('user_1')).claims).toHaveLength(0);
  });
});
