/**
 * Retrieval evaluation.
 *
 * The point is not a passing number: it is a reproducible measurement of what
 * the memory block costs and how much of it is on target. Hybrid retrieval is
 * compared against a plain keyword ranker over the same memories — the honest
 * "before" that the fused pipeline has to beat on this corpus.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_MEMORY_SETTINGS, MemoryService } from '../memory/memory-service';
import { Palimpsest } from '../memory/palimpsest/engine';

const NOW = Date.parse('2026-06-01T09:00:00.000Z');

interface EvalQuery {
  text: string;
  /** Any of these matching a line makes that line relevant. */
  expected: RegExp[];
  /** Lines that must not appear for this query. */
  forbidden?: RegExp[];
}

const SEED: string[] = [
  'I prefer TypeScript over JavaScript for new code.',
  'I use pnpm for package management.',
  "I'm working on Atlas, a billing service.",
  "I'm working on Nova, a search engine.",
  'Our project must stay on Node 22.',
  'My teammate Priya owns the billing service.',
  'I want to run my own studio someday.',
  'I prefer tabs for indentation.',
  'I prefer concise commit messages.',
  'I dislike long meetings without an agenda.',
  'I prefer Postgres over MySQL for new services.',
  'I am pescatarian.',
];

const QUERIES: EvalQuery[] = [
  {
    text: 'Which language should I use for a new module?',
    expected: [/typescript/i],
    forbidden: [/pescatarian/i, /studio/i],
  },
  { text: 'Which package manager do I use?', expected: [/pnpm/i] },
  { text: 'What am I working on right now?', expected: [/atlas/i, /nova/i] },
  { text: 'Which Node version must we stay on?', expected: [/node\s*22/i] },
  { text: 'Who owns the billing service?', expected: [/priya/i] },
  { text: 'What database should I pick for a new service?', expected: [/postgres/i] },
  { text: 'What should I cook for dinner?', expected: [/pescatarian/i] },
  { text: 'How do I like my commit messages?', expected: [/commit messages/i] },
  { text: 'Do I enjoy long meetings?', expected: [/meetings/i] },
  { text: 'What are my tabs and indentation preferences?', expected: [/tabs/i] },
];

interface Metrics {
  precisionAt5: number;
  recallAt5: number;
  mrr: number;
  ndcgAt5: number;
  duplicates: number;
  tokens: number;
  latencyMs: number;
  forbiddenHits: number;
}

function blockLines(block: string): string[] {
  return block
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).replace(/ \(conflicting evidence\)| \(unverified\)/g, '').trim());
}

function normalizeLine(line: string): string {
  return line.toLowerCase().replace(/\s+/g, ' ').trim();
}

function score(lines: string[], query: EvalQuery, extra: { tokens: number; latencyMs: number }): Metrics {
  const top = lines.slice(0, 5);
  const relevant = top.filter((line) => query.expected.some((pattern) => pattern.test(line)));
  const covered = new Set<string>();
  for (const line of top) {
    for (const pattern of query.expected) if (pattern.test(line)) covered.add(pattern.source);
  }

  let mrr = 0;
  for (let index = 0; index < lines.length; index++) {
    if (query.expected.some((pattern) => pattern.test(lines[index] ?? ''))) {
      mrr = 1 / (index + 1);
      break;
    }
  }

  let dcg = 0;
  top.forEach((line, index) => {
    const gain = query.expected.some((pattern) => pattern.test(line)) ? 1 : 0;
    dcg += gain / Math.log2(index + 2);
  });
  const ideal = Math.min(query.expected.length, top.length);
  let idcg = 0;
  for (let index = 0; index < ideal; index++) idcg += 1 / Math.log2(index + 2);

  const seen = new Set<string>();
  let duplicates = 0;
  for (const line of lines) {
    const key = normalizeLine(line);
    if (seen.has(key)) duplicates++;
    seen.add(key);
  }

  return {
    precisionAt5: top.length === 0 ? 0 : relevant.length / Math.min(5, top.length),
    recallAt5: query.expected.length === 0 ? 0 : covered.size / query.expected.length,
    mrr,
    ndcgAt5: idcg === 0 ? 0 : dcg / idcg,
    duplicates,
    tokens: extra.tokens,
    latencyMs: extra.latencyMs,
    forbiddenHits: top.filter((line) => query.forbidden?.some((pattern) => pattern.test(line))).length,
  };
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((total, value) => total + value, 0) / values.length;
}

/** Baseline proxy: plain token-overlap ranking over the same claim texts. */
function baselineLines(claims: string[], query: string): string[] {
  const tokens = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return claims
    .map((claim) => {
      const text = claim.toLowerCase();
      const overlap = tokens.filter((token) => text.includes(token)).length;
      return { claim, overlap };
    })
    .filter((row) => row.overlap > 0)
    .sort((left, right) => right.overlap - left.overlap)
    .map((row) => row.claim);
}

describe('retrieval evaluation', () => {
  it('beats a keyword baseline while staying selective and cheap', async () => {
    const service = new MemoryService({
      engine: new Palimpsest({ clock: () => NOW }),
      userId: 'user_eval',
      settings: { ...DEFAULT_MEMORY_SETTINGS },
    });
    let turn = 0;
    for (const text of SEED) {
      await service.learnTurn({
        sessionId: `eval-${turn % 3}`,
        turnId: `eval-turn-${++turn}`,
        userText: text,
        assistantText: 'Noted.',
      });
    }

    const claims = (await service.listClaims()).map((view) => view.rendered);

    const hybrid: Metrics[] = [];
    const baseline: Metrics[] = [];

    for (const query of QUERIES) {
      const startedAt = performance.now();
      const recalled = await service.recall({ text: query.text, mode: 'chat', budgetChars: 1_200 });
      const latencyMs = performance.now() - startedAt;
      hybrid.push(score(blockLines(recalled.block), query, { tokens: recalled.tokens, latencyMs }));
      baseline.push(score(baselineLines(claims, query.text), query, { tokens: 0, latencyMs: 0 }));
    }

    const report = {
      hybrid: {
        precisionAt5: mean(hybrid.map((row) => row.precisionAt5)).toFixed(3),
        recallAt5: mean(hybrid.map((row) => row.recallAt5)).toFixed(3),
        mrr: mean(hybrid.map((row) => row.mrr)).toFixed(3),
        ndcgAt5: mean(hybrid.map((row) => row.ndcgAt5)).toFixed(3),
        duplicates: hybrid.reduce((total, row) => total + row.duplicates, 0),
        forbiddenHits: hybrid.reduce((total, row) => total + row.forbiddenHits, 0),
        meanTokens: mean(hybrid.map((row) => row.tokens)).toFixed(1),
        meanLatencyMs: mean(hybrid.map((row) => row.latencyMs)).toFixed(2),
      },
      baseline: {
        precisionAt5: mean(baseline.map((row) => row.precisionAt5)).toFixed(3),
        recallAt5: mean(baseline.map((row) => row.recallAt5)).toFixed(3),
        mrr: mean(baseline.map((row) => row.mrr)).toFixed(3),
        ndcgAt5: mean(baseline.map((row) => row.ndcgAt5)).toFixed(3),
      },
    };
    console.log(`retrieval eval: ${JSON.stringify(report)}`);
    for (const [index, query] of QUERIES.entries()) {
      const row = hybrid[index];
      if (!row) continue;
      console.log(
        `  q${index + 1} p@5=${row.precisionAt5.toFixed(2)} r@5=${row.recallAt5.toFixed(2)} mrr=${row.mrr.toFixed(2)} tokens=${row.tokens} :: ${query.text}`,
      );
    }

    const hybridPrecision = mean(hybrid.map((row) => row.precisionAt5));
    const baselinePrecision = mean(baseline.map((row) => row.precisionAt5));
    const hybridRecall = mean(hybrid.map((row) => row.recallAt5));
    const hybridMrr = mean(hybrid.map((row) => row.mrr));

    // Floors sit just under today's measurement (P@5 0.49, R@5 0.90, MRR 0.65,
    // NDCG 0.89, ~105 tokens, ~5ms) so a regression fails without pinning a
    // number that a better pipeline would have to chase.
    expect(hybridPrecision).toBeGreaterThanOrEqual(0.45);
    expect(hybridRecall).toBeGreaterThanOrEqual(0.75);
    expect(hybridMrr).toBeGreaterThanOrEqual(0.6);
    // The whole point of fusion: it must not be worse than naive keyword ranking.
    expect(hybridPrecision).toBeGreaterThanOrEqual(baselinePrecision);
    // Duplicate lines are pure token waste.
    expect(hybrid.reduce((total, row) => total + row.duplicates, 0)).toBe(0);
    // A chat turn must not pay for the whole profile.
    expect(mean(hybrid.map((row) => row.tokens))).toBeLessThanOrEqual(420);
    expect(hybrid.reduce((total, row) => total + row.forbiddenHits, 0)).toBe(0);
    expect(mean(hybrid.map((row) => row.latencyMs))).toBeLessThan(25);
  });
});
