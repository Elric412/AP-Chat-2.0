// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { Palimpsest } from '../memory/palimpsest/engine';
import { DEFAULT_POLICY } from '../memory/palimpsest/policy';
import { reciprocalRankFusion } from '../memory/palimpsest/recall';
import type { ClaimProposal } from '../memory/palimpsest/extract';

const JAN = '2026-01-10T10:00:00.000Z';

function createEngine() {
  let now = Date.parse('2026-06-01T00:00:00.000Z');
  let counter = 0;
  return {
    engine: new Palimpsest({
      clock: () => now,
      idFactory: () => `id_${++counter}`,
    }),
    setNow: (iso: string) => {
      now = Date.parse(iso);
    },
  };
}

async function observe(
  engine: Palimpsest,
  text: string,
  principal: { kind: 'user' } | { kind: 'assistant' } = { kind: 'user' },
): Promise<{ id: string; text: string }> {
  const result = await engine.observe({
    idempotencyKey: `event-${text.length}-${principal.kind}-${text.slice(0, 12)}`,
    userId: 'user_1',
    scopeId: 'scope_1',
    sessionId: 'session_1',
    kind: 'message',
    principal,
    occurredAt: JAN,
    content: { text },
  });
  return { id: result.eventIds[0], text };
}

function claim(
  event: { id: string },
  overrides: Partial<ClaimProposal> = {},
): ClaimProposal {
  return {
    subject: { name: 'User', kind: 'person' },
    predicate: 'prefers',
    object: { type: 'string', value: 'tea' },
    claimantEventId: event.id,
    evidence: [{ eventId: event.id }],
    confidence: 0.9,
    ...overrides,
  };
}

async function extract(engine: Palimpsest, proposals: ClaimProposal[]) {
  return engine.extract({
    userId: 'user_1',
    scopeId: 'scope_1',
    sessionId: 'session_1',
    fromSeq: 1,
    toSeq: 999,
    proposals,
  });
}

describe('reciprocal rank fusion', () => {
  it('ranks a document highly when several generators agree', () => {
    const fused = reciprocalRankFusion(
      [
        new Map([['a', 3], ['b', 2]]),
        new Map([['a', 1], ['c', 5]]),
        new Map([['a', 2], ['b', 4]]),
      ],
      60,
    );
    // `a` is ranked by all three generators; `b` by two.
    expect(fused.get('a')).toBeGreaterThan(fused.get('b') ?? 0);
  });
});

describe('recall and packing', () => {
  it('returns no items for an incognito turn', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea over coffee.');
    await extract(engine, [claim(event)]);

    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'What do I prefer?' },
      latency: 'standard',
      flags: { incognito: true },
    });
    expect(pack.items).toEqual([]);
    expect(pack.gaps).toEqual([]);
    expect(pack.rendered).toContain('<memory_pack');
  });

  it('renders a cited preference with a gap when evidence is missing', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea over coffee.');
    await extract(engine, [claim(event)]);

    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'What tea do I prefer?' },
      latency: 'standard',
    });

    const claimItem = pack.items.find((item) => item.kind === 'claim');
    expect(claimItem).toBeDefined();
    expect(pack.rendered).toContain(`[${claimItem?.citation}]`);
    expect(pack.rendered).toContain('<gaps>');
    expect(pack.tokens).toBeGreaterThan(0);
  });

  it('keeps citations unique and resolvable', async () => {
    const { engine } = createEngine();
    const tea = await observe(engine, 'I prefer tea.');
    const coffee = await observe(engine, 'I also prefer coffee.');
    await extract(engine, [
      claim(tea, { object: { type: 'string', value: 'tea' } }),
      claim(coffee, { object: { type: 'string', value: 'coffee' } }),
    ]);

    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'tea coffee preference' },
      latency: 'standard',
    });

    const citations = pack.items.map((item) => item.citation);
    expect(new Set(citations).size).toBe(citations.length);
    for (const citation of citations) expect(pack.rendered).toContain(`[${citation}]`);
  });

  it('never drops standing constraints, even under a tiny budget', async () => {
    const { engine } = createEngine();
    const constraint = await observe(engine, 'Never email clients without asking me first.');
    const preference = await observe(engine, 'I prefer short replies.');
    await extract(engine, [
      claim(constraint, {
        predicate: 'constraint:never',
        object: { type: 'entity', value: 'send_email' },
      }),
      claim(preference),
    ]);

    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'Email the client about tea' },
      latency: 'interactive',
      budgetTokens: 20,
    });

    expect(pack.standingConstraints).toHaveLength(1);
    expect(pack.rendered).toContain('Never');
    expect(pack.rendered).toContain('<gaps>');
  });

  it('exposes a stable core cache key between identical recalls', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea.');
    await extract(engine, [claim(event)]);

    const first = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'tea' },
      latency: 'standard',
    });
    const second = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'tea' },
      latency: 'standard',
    });
    expect(first.cacheKey.core).toBe(second.cacheKey.core);
  });

  it('uses read-all for a small history and reports the tier', async () => {
    const { engine } = createEngine();
    await observe(engine, 'We discussed the launch plan for next week.');

    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'What did we discuss about the launch?' },
      latency: 'standard',
    });
    expect(pack.tier).toBe('T0');
  });

  it('is tenant-isolated', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea over coffee.');
    await extract(engine, [claim(event)]);
    await engine.observe({
      idempotencyKey: 'u2',
      userId: 'user_2',
      scopeId: 'scope_2',
      sessionId: 'session_2',
      kind: 'message',
      principal: { kind: 'user' },
      occurredAt: JAN,
      content: { text: 'I prefer coffee.' },
    });

    const pack = await engine.recall({
      userId: 'user_2',
      scopeIds: ['scope_2'],
      query: { text: 'preference' },
      latency: 'standard',
    });
    expect(pack.items.filter((item) => item.kind === 'claim')).toHaveLength(0);
  });
});

describe('action gate', () => {
  it('asks for fresh authorization when there is no grant', async () => {
    const { engine } = createEngine();
    const decision = await engine.authorizeAction({
      userId: 'user_1',
      tool: 'send_email',
      sensitivity: 'high',
    });
    expect(decision.decision).toBe('ask_user');
  });

  it('allows a high-sensitivity action only with a user-level grant', async () => {
    const { engine } = createEngine();
    const grant = await observe(engine, 'You may use send_email on my behalf.');
    await extract(engine, [
      claim(grant, { predicate: 'perm:allow_action', object: { type: 'entity', value: 'send_email' } }),
    ]);

    const decision = await engine.authorizeAction({
      userId: 'user_1',
      tool: 'send_email',
      sensitivity: 'high',
    });
    expect(decision.decision).toBe('allow');
    expect(decision.supportingClaimIds).toHaveLength(1);
  });

  it('lets a denial beat even a low-sensitivity action', async () => {
    const { engine } = createEngine();
    const constraint = await observe(engine, 'Never email clients without asking me first.');
    await extract(engine, [
      claim(constraint, {
        predicate: 'constraint:never',
        object: { type: 'entity', value: 'send_email' },
      }),
    ]);

    const decision = await engine.authorizeAction({
      userId: 'user_1',
      tool: 'send_email',
      sensitivity: 'low',
    });
    expect(decision.decision).toBe('deny');
  });
});

describe('user sovereignty', () => {
  it('marks a claim wrong with new user-level evidence', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea.');
    await extract(engine, [claim(event)]);

    const exported = await engine.export('user_1');
    await engine.correct('user_1', { op: 'wrong', id: exported.claims[0].id, note: 'changed my mind' });

    const after = await engine.export('user_1');
    expect(after.claims[0].status).toBe('disputed');
    expect(after.claims[0].evidence).toHaveLength(2);
    expect(after.events.some((event) => event.kind === 'user_edit' && event.trust === 3)).toBe(true);
  });

  it('explains a claim through its evidence chain', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea.');
    await extract(engine, [claim(event)]);
    const exported = await engine.export('user_1');

    const inspection = (await engine.inspect({ why: 'tea' })) as {
      matches: { claim: { id: string }; evidence: { contentText: string }[] }[];
    };
    expect(inspection.matches[0].claim.id).toBe(exported.claims[0].id);
    expect(inspection.matches[0].evidence[0].contentText).toBe('I prefer tea.');
  });

  it('pins a claim into the core section', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea.');
    await extract(engine, [claim(event)]);
    const exported = await engine.export('user_1');

    await engine.correct('user_1', { op: 'pin', id: exported.claims[0].id });
    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'tea' },
      latency: 'standard',
    });
    expect(pack.items.find((item) => item.kind === 'claim')?.section).toBe('core');
  });
});

describe('utility learning', () => {
  it('penalises a served memory more heavily on a negative signal', async () => {
    const { engine } = createEngine();
    const event = await observe(engine, 'I prefer tea.');
    await extract(engine, [claim(event)]);

    const pack = await engine.recall({
      userId: 'user_1',
      scopeIds: ['scope_1'],
      query: { text: 'tea' },
      latency: 'standard',
    });
    expect(pack.items.some((item) => item.kind === 'claim')).toBe(true);

    const credited = await engine.recordOutcome(pack.traceId, 'thumbs_down');
    expect(credited).toBeGreaterThanOrEqual(1);

    const exported = await engine.export('user_1');
    expect(exported.claims[0].utility.beta).toBe(1 + DEFAULT_POLICY.utility.negativeWeight);
  });
});
