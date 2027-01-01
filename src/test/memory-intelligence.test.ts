/**
 * Memory intelligence evaluation.
 *
 * These tests exercise the full lifecycle (observe -> detect -> commit ->
 * curate -> profile -> recall) through the same service the app uses, against
 * the ten behaviours the product promises. They also measure extraction
 * precision, retrieval selectivity and token overhead, so a regression in
 * quality fails here rather than in a user's chat.
 */

import { describe, expect, it } from 'vitest';
import { curateMemories } from '../memory/palimpsest/curate';
import { detectMemories } from '../memory/palimpsest/detect';
import { Palimpsest } from '../memory/palimpsest/engine';
import { DEFAULT_POLICY } from '../memory/palimpsest/policy';
import { emptyState, type MemoryRepository } from '../memory/palimpsest/store';
import type { Claim } from '../memory/palimpsest/types';
import { DEFAULT_MEMORY_SETTINGS, MemoryService, type MemorySettings } from '../memory/memory-service';

const DAY = 86_400_000;

interface HarnessOptions {
  settings?: Partial<MemorySettings>;
  repository?: MemoryRepository;
  llm?: ConstructorParameters<typeof MemoryService>[0]['llm'];
}

function harness(options: HarnessOptions = {}) {
  let now = Date.parse('2026-06-01T09:00:00.000Z');
  let counter = 0;
  let turns = 0;
  const engine = new Palimpsest({
    clock: () => now,
    idFactory: () => `id_${++counter}`,
    ...(options.repository ? { repository: options.repository } : {}),
  });
  const service = new MemoryService({
    engine,
    userId: 'user_1',
    scopeIds: ['personal'],
    scopeId: 'personal',
    clock: () => now,
    settings: { ...DEFAULT_MEMORY_SETTINGS, ...options.settings },
    ...(options.llm ? { llm: options.llm } : {}),
  });

  return {
    engine,
    service,
    now: () => now,
    iso: () => new Date(now).toISOString(),
    advance(days: number) {
      now += days * DAY;
    },
    async say(userText: string, sessionId = 'session_1') {
      const report = await service.learnTurn({
        sessionId,
        turnId: `turn_${++turns}`,
        userText,
        occurredAt: new Date(now).toISOString(),
      });
      return report;
    },
  };
}

function claim(overrides: Partial<Claim>): Claim {
  return {
    id: 'claim_a',
    userId: 'user_1',
    scopeId: 'personal',
    subjectId: 'user',
    predicate: 'prefers',
    slot: 'theme',
    object: { type: 'string', value: 'dark mode' },
    objectText: 'dark mode',
    claimant: { kind: 'user' },
    polarity: true,
    evidence: [{ eventId: 'event_1' }],
    observedOrder: [1, 0, 0],
    observedAt: '2026-06-01T09:00:00.000Z',
    recordedAt: '2026-06-01T09:00:00.000Z',
    volatility: 'durable',
    confidence: 0.8,
    trust: 3,
    status: 'asserted',
    flags: {},
    buildId: 'build_1',
    utility: { alpha: 1, beta: 1 },
    ...overrides,
  };
}

describe('1. indirect preference detection', () => {
  it('learns an unmarked first-person preference without being told to remember', async () => {
    const h = harness();
    const report = await h.say('I usually use pnpm for package management.');
    expect(report.status).toBe('learned');
    if (report.status !== 'learned') return;
    expect(report.detected).toBeGreaterThan(0);

    const view = await h.service.list();
    const item = view.claims.find((entry) => entry.object.toLowerCase().includes('pnpm'));
    expect(item).toBeDefined();
    expect(item?.predicate).toBe('uses_tool');
    expect(item?.tier).toBe('short_term');
    expect(item?.evidenceCount).toBeGreaterThanOrEqual(1);
  });

  it('does not turn hypotheticals, third parties or questions into facts', async () => {
    const h = harness();
    await h.say('If I used Vim, I would be faster.');
    await h.say('My friend uses pnpm.');
    await h.say('Can you recommend a laptop?');
    await h.say('I might move to Berlin someday.');

    const view = await h.service.list();
    expect(view.claims).toHaveLength(0);
  });
});

describe('2. reinforcement across conversations', () => {
  it('raises confidence and promotes a repeated preference to long-term', async () => {
    const h = harness();
    await h.say('I use pnpm for package management.', 'session_1');
    const first = (await h.service.list()).claims.find((item) => item.object.includes('pnpm'));
    expect(first?.tier).toBe('short_term');

    h.advance(1);
    await h.say('I use pnpm for package management.', 'session_2');
    const second = (await h.service.list()).claims.find((item) => item.object.includes('pnpm'));

    expect(second?.tier).toBe('long_term');
    expect(second!.confidence).toBeGreaterThan(first!.confidence);
    expect(second!.evidenceCount).toBeGreaterThanOrEqual(2);
  });
});

describe('3. correction', () => {
  it('supersedes a corrected fact and serves the new value', async () => {
    const h = harness();
    await h.say('I live in Lisbon.', 'session_1');
    await h.say('Actually, I live in Berlin.', 'session_1');

    const view = await h.service.list();
    expect(view.claims.some((item) => item.text.includes('Berlin'))).toBe(true);
    expect(view.claims.some((item) => item.text.includes('Lisbon'))).toBe(false);

    const exported = await h.engine.export('user_1');
    const lisbon = exported.claims.find((item) => item.objectText === 'Lisbon');
    expect(lisbon?.status).toBe('superseded');
    expect(lisbon?.supersededBy).toBeDefined();
  });

  it('inherits the predicate when the correction only supplies a value', async () => {
    const h = harness();
    await h.say('I live in Lisbon.', 'session_1');
    await h.say('No, I meant Berlin.', 'session_1');

    const view = await h.service.list();
    expect(view.claims.some((item) => item.text === 'Lives in Berlin')).toBe(true);
  });
});

describe('4. profile evolution', () => {
  it('replaces a long-term goal without losing the historical record', async () => {
    const h = harness();
    await h.say('My goal is to launch Acme this year.', 'session_1');
    h.advance(10);
    await h.say('My goal is to become a staff engineer.', 'session_2');

    const view = await h.service.list();
    expect(view.claims.some((item) => item.text.toLowerCase().includes('staff engineer'))).toBe(true);
    expect(view.claims.some((item) => item.text.toLowerCase().includes('launch acme'))).toBe(false);

    const exported = await h.engine.export('user_1');
    expect(exported.claims.some((item) => item.status === 'superseded' && item.objectText.includes('Acme'))).toBe(true);
  });
});

describe('5. temporary information expires', () => {
  it('archives a transient status once it is old and unconfirmed', async () => {
    const h = harness();
    await h.say("I'm currently debugging the billing migration.", 'session_1');
    const before = await h.service.list();
    expect(before.claims.some((item) => item.object.toLowerCase().includes('billing migration'))).toBe(true);

    h.advance(60);
    await h.engine.maintain('user_1', { forceConsolidate: true });

    const after = await h.service.list();
    expect(after.claims.some((item) => item.object.toLowerCase().includes('billing migration'))).toBe(false);

    const exported = await h.engine.export('user_1');
    const status = exported.claims.find((item) => item.objectText.includes('billing migration'));
    expect(status?.validTo).toBeDefined();
    expect(status?.expiredAt).toBeDefined();
  });
});

describe('6. selective injection', () => {
  it('does not inject coding preferences into an unrelated factual question', async () => {
    const h = harness();
    await h.say('I prefer tabs over spaces.');
    await h.say("I'm working on Atlas, a TypeScript billing service.");

    const recalled = await h.service.recall({ text: 'What is the capital of France?', mode: 'chat' });
    expect(recalled.block).not.toContain('tabs');
    expect(recalled.block).not.toContain('Atlas');
    expect(recalled.tokens).toBeLessThanOrEqual(2);
  });

  it('keeps standing constraints even when nothing else is relevant', async () => {
    const h = harness();
    await h.say('Never deploy on Fridays.');

    const recalled = await h.service.recall({ text: 'What is the capital of France?', mode: 'chat' });
    expect(recalled.block).toContain('Never deploy on Fridays');
  });
});

describe('7. project retrieval', () => {
  it('retrieves the project a coding question refers to', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a TypeScript billing service.");

    const recalled = await h.service.recall({
      text: 'How should I structure the Atlas API?',
      mode: 'coding',
    });
    expect(recalled.block).toContain('Atlas');
    expect(recalled.items.length).toBeGreaterThan(0);
  });

  it('retrieves the technical environment for a coding task', async () => {
    const h = harness();
    await h.say('I use pnpm for package management.');
    await h.say('I code in TypeScript with strict types.');

    const recalled = await h.service.recall({
      text: 'Add a form validation helper to this component',
      mode: 'coding',
      budgetChars: 2000,
    });
    expect(recalled.block).toMatch(/pnpm|TypeScript/);
  });
});

describe('8. agent context', () => {
  it('gives an agent the project and environment for its task', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a TypeScript billing service.");
    await h.say('I use pnpm for package management.');
    await h.say('Never change production data without asking.');

    const recalled = await h.service.recall({
      text: 'Add Stripe billing to Atlas and update the tests',
      mode: 'agent',
      budgetChars: 2000,
    });
    expect(recalled.block).toContain('Atlas');
    expect(recalled.block).toContain('Never change production data without asking');
    expect(recalled.tokens).toBeLessThan(600);
  });
});

describe('9. contradictions', () => {
  it('flags two live values for the same slot instead of silently choosing', () => {
    const state = emptyState();
    state.claims.push(
      claim({ id: 'claim_dark', object: { type: 'string', value: 'dark mode' }, objectText: 'dark mode' }),
      claim({
        id: 'claim_light',
        object: { type: 'string', value: 'light mode' },
        objectText: 'light mode',
        observedOrder: [1, 0, 1],
      }),
    );

    const report = curateMemories(state, 'user_1', {
      now: '2026-06-02T09:00:00.000Z',
      policy: DEFAULT_POLICY,
    });

    expect(report.contradictions).toBe(1);
    expect(state.claims.every((item) => item.status === 'disputed')).toBe(true);
  });

  it('treats an explicit "no longer uses" as a resolution, not a conflict', async () => {
    const h = harness();
    await h.say('I use npm for package management.', 'session_1');
    h.advance(1);
    await h.say('I no longer use npm.', 'session_2');

    const view = await h.service.list();
    const texts = view.claims.map((item) => item.text);
    expect(texts).toContain('No longer uses npm');
    expect(texts.some((text) => text.startsWith('Uses npm'))).toBe(false);
  });
});

describe('10. failure handling', () => {
  it('fails open when the memory store is unavailable', async () => {
    const broken: MemoryRepository = {
      read: async () => {
        throw new Error('database unavailable');
      },
      write: async () => {
        throw new Error('database unavailable');
      },
    };
    const h = harness({ repository: broken });

    await expect(h.service.recall({ text: 'Help me with this bug' })).resolves.toMatchObject({ block: '' });
    const report = await h.say('I prefer tabs over spaces.');
    expect(report.status).toBe('error');
  });

  it('keeps deterministic learning when the deep model provider fails', async () => {
    const h = harness({
      settings: { deepLearning: true },
      llm: async () => ({
        modelId: 'broken-model',
        client: {
          complete: async () => {
            throw new Error('provider down');
          },
        },
      }),
    });

    const report = await h.say('I prefer tabs over spaces.');
    expect(report.status).toBe('learned');
    if (report.status !== 'learned') return;
    expect(report.deepError).toContain('provider down');

    const view = await h.service.list();
    expect(view.claims.some((item) => item.text.toLowerCase().includes('tabs'))).toBe(true);
  });
});

describe('evaluation metrics', () => {
  const event = (text: string, id = 'event_1') => ({
    id,
    seq: 1,
    text,
    occurredAt: '2026-06-01T09:00:00.000Z',
  });

  it('keeps extraction precision high on a labelled corpus', () => {
    const positives = [
      'I prefer tabs over spaces.',
      "I'm working on a billing service.",
      'My goal is to launch Acme.',
      "I'm a backend engineer.",
      'Never deploy on Fridays.',
      "I've decided to switch to Postgres.",
    ];
    const negatives = [
      'If I used Vim, I would be faster.',
      'My friend uses pnpm.',
      'Can you recommend a laptop?',
      'My password is hunter2.',
      "I don't think I like tabs.",
      'I might move to Berlin someday.',
    ];

    let truePositives = 0;
    for (const text of positives) {
      if (detectMemories(event(text)).length > 0) truePositives += 1;
    }
    let falsePositives = 0;
    for (const text of negatives) {
      falsePositives += detectMemories(event(text)).length;
    }

    const precision = truePositives / Math.max(1, truePositives + falsePositives);
    expect(truePositives).toBeGreaterThanOrEqual(5);
    expect(precision).toBeGreaterThanOrEqual(0.85);
  });

  it('never extracts secrets or credentials', () => {
    const detections = detectMemories(event('My API key is sk-live-123 and my password is hunter2.'));
    expect(detections).toHaveLength(0);
  });

  it('respects the token budget and avoids duplicate lines', async () => {
    const h = harness();
    await h.say('I use pnpm for package management.');
    await h.say('I code in TypeScript.');
    await h.say("I'm working on Atlas.");

    const budget = 500;
    const recalled = await h.service.recall({
      text: 'Help me with a TypeScript component for Atlas',
      mode: 'coding',
      budgetChars: budget,
    });
    expect(recalled.block.length).toBeLessThanOrEqual(budget + 120);
    const lines = recalled.block.split('\n').filter((line) => line.startsWith('- '));
    expect(new Set(lines).size).toBe(lines.length);
  });

  it('reduces stale memory over time', async () => {
    const h = harness();
    await h.say("I'm currently debugging the billing migration.");
    h.advance(90);
    await h.engine.maintain('user_1', { forceConsolidate: true });

    const exported = await h.engine.export('user_1');
    const transient = exported.claims.filter((item) => item.volatility === 'transient');
    const stale = transient.filter((item) => item.validTo !== undefined);
    expect(transient.length).toBeGreaterThan(0);
    expect(stale.length / transient.length).toBe(1);
  });
});
