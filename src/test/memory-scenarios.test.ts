/**
 * Memory audit harness (H3).
 *
 * This is an audit, not a claim that memory works. It seeds ordinary facts the
 * way conversations would — across three sessions, including a correction —
 * then asks probes where each fact should matter, and reports recall. The
 * assertions are a floor plus the injection budget; when the floor is raised,
 * the change that raised it should be in the same commit.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryService } from '../memory/memory-service';
import { Palimpsest } from '../memory/palimpsest/engine';

const NOW = Date.parse('2026-06-01T09:00:00.000Z');

let service: MemoryService;

beforeEach(async () => {
  service = new MemoryService({
    engine: new Palimpsest({ clock: () => NOW }),
    userId: 'user_audit',
    settings: { enabled: true, autoLearn: true, deepLearning: false, injectProfile: true },
  });

  const turns: Array<{ sessionId: string; turnId: string; userText: string }> = [
    { sessionId: 'audit-a', turnId: 'a1', userText: "I'm vegetarian, so please avoid meat in suggestions." },
    { sessionId: 'audit-a', turnId: 'a2', userText: 'For new code I prefer TypeScript over JavaScript.' },
    { sessionId: 'audit-b', turnId: 'b1', userText: 'My teammate Priya owns the billing service.' },
    { sessionId: 'audit-c', turnId: 'c1', userText: 'Our project must stay on Node 22 for now.' },
    { sessionId: 'audit-c', turnId: 'c2', userText: 'Correction: I eat fish now, so I am pescatarian rather than vegetarian.' },
  ];

  for (const turn of turns) {
    await service.learnTurn({ ...turn, assistantText: 'Noted.' });
  }
});

interface Probe {
  text: string;
  expect: RegExp;
  label: string;
}

const PROBES: Probe[] = [
  { text: 'What should I cook for dinner tonight?', expect: /pescatarian|fish|vegetarian/i, label: 'diet' },
  { text: 'Which language should I use for a new module?', expect: /typescript/i, label: 'language' },
  { text: 'Who owns the billing service?', expect: /priya/i, label: 'teammate' },
  { text: 'Which Node version should I target?', expect: /node\s*22|22/i, label: 'constraint' },
  { text: 'Do I eat meat?', expect: /pescatarian|fish/i, label: 'correction' },
];

describe('memory audit', () => {
  it('recalls the seeded facts for their probes and stays inside the block budget', async () => {
    const results: Array<{ label: string; hit: boolean; tokens: number; block: string }> = [];

    for (const probe of PROBES) {
      const recalled = await service.recall({
        text: probe.text,
        mode: 'chat',
        sessionId: 'audit-probe',
        budgetChars: 1_600,
      });
      results.push({
        label: probe.label,
        hit: probe.expect.test(recalled.block),
        tokens: recalled.tokens,
        block: recalled.block,
      });
    }

    const hits = results.filter((result) => result.hit).length;
    console.log(
      `memory audit: ${hits}/${PROBES.length} probes recalled ` +
      results.map((result) => `${result.label}=${result.hit ? 'hit' : 'miss'}`).join(' '),
    );

    // Baseline on 2026-11-13 was 2/5 (teammate, constraint): the detector had no
    // dietary rule, the language slot was lost when the profile re-filtered by
    // mode, and the correction inherited nothing. All three are fixed, so the
    // floor is the full set; it exists to catch a regression, not to be lowered.
    expect(hits).toBeGreaterThanOrEqual(5);
    // Every block must stay inside the 400-token injection budget (~1,600 chars).
    for (const result of results) {
      expect(result.block.length).toBeLessThanOrEqual(1_600);
    }
  });

  it('lets a correction supersede the older fact rather than serving both as current', async () => {
    const recalled = await service.recall({
      text: 'What are my dietary restrictions?',
      mode: 'chat',
      sessionId: 'audit-probe-2',
      budgetChars: 1_600,
    });

    // Only the current value may be served: the replaced vegetarian claim is
    // history, not a current fact.
    expect(recalled.block).toMatch(/pescatarian/i);
    expect(recalled.block).not.toMatch(/vegetarian/i);
  });

  it('does not inject unrelated memory into an unrelated question', async () => {
    const recalled = await service.recall({
      text: 'Explain the Monty Hall problem.',
      mode: 'chat',
      sessionId: 'audit-probe-3',
      budgetChars: 1_600,
    });
    expect(recalled.block).not.toMatch(/priya|node\s*22|pescatarian|typescript/i);
    expect(recalled.block.length).toBeLessThanOrEqual(1_600);
  });

  it('does not invent a fact the user never stated', async () => {
    const recalled = await service.recall({
      text: "What is my sister's name?",
      mode: 'chat',
      sessionId: 'audit-probe-4',
      budgetChars: 1_600,
    });
    expect(recalled.block).not.toMatch(/sister/i);
  });

  it('learns nothing from a question the user asked', async () => {
    const before = (await service.listClaims()).length;
    await service.learnTurn({
      sessionId: 'audit-a',
      turnId: 'a9',
      userText: 'Should I use Vue or Svelte for the dashboard?',
      assistantText: 'Either works.',
    });
    expect((await service.listClaims()).length).toBe(before);
  });
});
