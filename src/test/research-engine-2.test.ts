import { describe, expect, it } from 'vitest';
import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import type { ResearchDocument, ResearchToolPort } from '../research/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDoc(url: string, title: string, domain: string, text: string): ResearchDocument {
  return {
    url,
    finalUrl: url,
    title,
    domain,
    fetchedAt: Date.now(),
    trust: 'official',
    text,
    passages: [{ chunkId: 'c1', text, charRange: [0, text.length] }],
    accessible: true,
    handle: url,
  };
}

describe('ResearchEngine 2.0 continuous scheduling and parallel open', () => {
  it('replenishes freed capacity immediately without waiting for a slow sibling (no wave barrier)', async () => {
    const slowA = deferred<void>();
    const startedQueries: string[] = [];
    let cStartedBeforeAResolved = false;
    let aFinished = false;

    const tools: ResearchToolPort = {
      async search(input) {
        const q = input.queries.join(' | ');
        startedQueries.push(q);
        if (startedQueries.length === 1) {
          await slowA.promise;
          aFinished = true;
        }
        if (startedQueries.length === 3 && !aFinished) {
          cStartedBeforeAResolved = true;
          slowA.resolve();
        }
        const idx = startedQueries.length;
        return {
          ok: true,
          value: {
            query: q,
            hits: [
              {
                title: `Helium Alpha Source ${idx}`,
                url: `https://example-${idx}.org/doc`,
                snippet: `Helium Alpha evidence for question ${idx}`,
                trust: 'official',
                source: `example-${idx}.org`,
              },
            ],
            warnings: [],
          },
          warnings: [],
        };
      },
      async open(input) {
        const url = input.url ?? input.handle ?? 'https://example.org/doc';
        const domain = new URL(url).hostname;
        return {
          ok: true,
          value: makeDoc(
            url,
            `Helium Alpha Report ${domain}`,
            domain,
            `Helium Alpha benchmark measurements show throughput increased by 42% in 2026 across all ${domain} evaluations.`,
          ),
          warnings: [],
        };
      },
    };

    const engine = new ResearchEngine({
      tools,
      store: new MemoryResearchRunStore(),
      config: { maxParallel: 2 },
    });

    const outcome = await engine.start({
      objective: 'Evaluate Helium Alpha performance',
      profile: 'deep',
      questions: [
        'Helium Alpha throughput benchmark?',
        'Helium Alpha latency profile?',
        'Helium Alpha memory footprint?',
      ],
    });

    // Unblock in case assertions inspect failure state.
    slowA.resolve();

    expect(cStartedBeforeAResolved).toBe(true);
    expect(outcome.ok).toBe(true);
  });

  it('opens ranked pages concurrently and isolates single-page failures', async () => {
    const firstOpenStarted = deferred<void>();
    const secondOpenStarted = deferred<void>();
    let bothStartedConcurrently = false;
    let openCalls = 0;

    const tools: ResearchToolPort = {
      async search(input) {
        return {
          ok: true,
          value: {
            query: input.queries[0] ?? '',
            hits: [
              {
                title: 'Krypton Core Docs Fail',
                url: 'https://fail.example.org/docs',
                snippet: 'Krypton Core architecture overview',
                trust: 'official',
                source: 'fail.example.org',
              },
              {
                title: 'Krypton Core Docs Ok',
                url: 'https://ok.example.org/docs',
                snippet: 'Krypton Core architecture details',
                trust: 'official',
                source: 'ok.example.org',
              },
            ],
            warnings: [],
          },
          warnings: [],
        };
      },
      async open(input) {
        openCalls += 1;
        const url = input.url ?? input.handle ?? '';
        if (url.includes('fail.example.org')) {
          firstOpenStarted.resolve();
          await secondOpenStarted.promise;
          return { ok: false, code: 'timeout', message: 'Timed out', warnings: [] };
        }
        secondOpenStarted.resolve();
        await firstOpenStarted.promise;
        bothStartedConcurrently = true;
        return {
          ok: true,
          value: makeDoc(
            url,
            'Krypton Core Architecture',
            'ok.example.org',
            'Krypton Core architecture achieves deterministic scheduling with 99.9% reliability across distributed workers.',
          ),
          warnings: [],
        };
      },
    };

    const engine = new ResearchEngine({
      tools,
      store: new MemoryResearchRunStore(),
      config: { maxParallel: 1 },
    });

    const outcome = await engine.start({
      objective: 'Analyze Krypton Core architecture',
      profile: 'normal',
      questions: ['What is Krypton Core architecture?'],
    });

    expect(bothStartedConcurrently).toBe(true);
    expect(openCalls).toBeGreaterThanOrEqual(2);
    expect(outcome.ok).toBe(true);
    expect(outcome.run?.usage.opens).toBeGreaterThanOrEqual(1);
    expect(outcome.run?.usage.openFailures).toBeGreaterThanOrEqual(1);
  });

  it('enforces atomic search and open budget limits under concurrent execution', async () => {
    let totalSearchQueries = 0;
    let totalOpenCalls = 0;

    const tools: ResearchToolPort = {
      async search(input) {
        totalSearchQueries += input.queries.length;
        return {
          ok: true,
          value: {
            query: input.queries[0] ?? '',
            hits: [
              {
                title: `Xenon Study ${totalSearchQueries}`,
                url: `https://xenon-${totalSearchQueries}.org/p`,
                snippet: 'Xenon performance findings',
                trust: 'reputable',
                source: `xenon-${totalSearchQueries}.org`,
              },
            ],
            warnings: [],
          },
          warnings: [],
        };
      },
      async open(input) {
        totalOpenCalls += 1;
        const url = input.url ?? input.handle ?? 'https://xenon.org/p';
        return {
          ok: true,
          value: makeDoc(
            url,
            'Xenon Findings',
            'xenon.org',
            'Xenon experiments report consistent scaling up to 16 nodes with linear throughput gains.',
          ),
          warnings: [],
        };
      },
    };

    const engine = new ResearchEngine({
      tools,
      store: new MemoryResearchRunStore(),
      config: {
        maxParallel: 3,
        budgets: {
          deep: {
            maxSearches: 4,
            maxOpens: 3,
            maxInvestigations: 8,
            maxWorkers: 3,
          },
        },
      },
    });

    const outcome = await engine.start({
      objective: 'Study Xenon scaling behavior',
      profile: 'deep',
      questions: [
        'Xenon node scaling?',
        'Xenon memory usage?',
        'Xenon network overhead?',
        'Xenon fault tolerance?',
      ],
    });

    expect(outcome.ok).toBe(true);
    expect(totalSearchQueries).toBeLessThanOrEqual(4);
    expect(totalOpenCalls).toBeLessThanOrEqual(3);
  });
});
