import { describe, it, expect } from 'vitest';

import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import { evaluateResearchRun, type ResearchMetrics } from '../research/benchmark';
import type {
  ResearchDocument,
  ResearchPortResult,
  ResearchProfile,
  ResearchSearchOptions,
  ResearchToolPort,
  ResearchTrustTier,
} from '../research/types';

interface PageFixture {
  url: string;
  title: string;
  text: string;
  publishedAt?: string;
  trust?: ResearchTrustTier;
  fail?: boolean;
}

interface Scenario {
  category: string;
  objective: string;
  profile: ResearchProfile;
  questions?: string[];
  pages: PageFixture[];
  expect: {
    minClaims?: number;
    minCoverage?: number;
    contradictions?: boolean;
    sharedOrigin?: boolean;
    sparse?: boolean;
    primary?: boolean;
    deepExpansion?: boolean;
    anyClaim?: string;
  };
}

function page(url: string, title: string, text: string, publishedAt = '2026-09-01T00:00:00Z', trust: ResearchTrustTier = 'primary'): PageFixture {
  return { url, title, text, publishedAt, trust };
}

const scenarios: Scenario[] = [
  {
    category: 'simple factual',
    objective: 'How long does the Zeta battery last per charge?',
    profile: 'normal',
    questions: ['How long does the Zeta battery last per charge?'],
    pages: [
      page('https://zeta.example.com/battery', 'Zeta battery specification', 'The Zeta battery lasts 12 hours per charge in the standard configuration. The documented test used a full charge and a standard workload.'),
    ],
    expect: { minClaims: 1, minCoverage: 1 },
  },
  {
    category: 'complex factual',
    objective: 'What are the Atlas program budget and schedule?',
    profile: 'normal',
    questions: ['What is the Atlas program budget?', 'What is the Atlas program schedule?'],
    pages: [
      page('https://atlas.example.org/budget', 'Atlas program budget', 'The Atlas program budget is 4 million dollars for the first phase. The budget includes staffing and equipment costs.'),
      page('https://atlas.example.org/schedule', 'Atlas program schedule', 'The Atlas program schedule covers 18 months from approval to the first review. The schedule includes two design checkpoints.'),
    ],
    expect: { minClaims: 2, minCoverage: 1 },
  },
  {
    category: 'technical',
    objective: 'How does Orion DB implement indexes and durability?',
    profile: 'normal',
    questions: ['How does Orion DB implement indexes?', 'How does Orion DB implement durability?'],
    pages: [
      page('https://orion.example.dev/index', 'Orion DB index architecture', 'Orion DB implements a B-tree index for every declared key. The index is updated inside the same transaction as the row.'),
      page('https://orion.example.dev/durability', 'Orion DB durability', 'Orion DB writes a write-ahead log before commit and fsyncs the log before acknowledging the transaction. Recovery replays the log after a crash.'),
    ],
    expect: { minClaims: 2, minCoverage: 1 },
  },
  {
    category: 'academic',
    objective: 'What did the 2024 intervention study find and how was it designed?',
    profile: 'normal',
    questions: ['What did the 2024 intervention study find?', 'How was the 2024 intervention study designed?'],
    pages: [
      page('https://journal.example.edu/study-results', 'Intervention study results', 'A 2024 peer-reviewed study of 1,200 participants found the intervention reduced symptoms by 30 percent. The authors reported a confidence interval for the primary outcome.'),
      page('https://journal.example.edu/study-methods', 'Intervention study methods', 'The 2024 intervention study used a double-blind randomized design with a placebo control. The methods section documents the sample and the primary endpoint.'),
    ],
    expect: { minClaims: 2, minCoverage: 1 },
  },
  {
    category: 'historical',
    objective: 'When did the Meridian protocol change from version 1 to version 2?',
    profile: 'normal',
    questions: ['When did the Meridian protocol change from version 1 to version 2?'],
    pages: [
      page('https://archive.example.org/meridian-1999', 'Meridian protocol version 1', 'The Meridian protocol version 1 was published in 1999 and defined the original handshake. The archived specification preserves the 1999 wording.', '1999-03-01T00:00:00Z'),
      page('https://archive.example.org/meridian-2005', 'Meridian protocol version 2', 'The Meridian protocol changed to version 2 in 2005 with a new handshake. The 2005 revision superseded the original specification.', '2005-06-01T00:00:00Z'),
    ],
    expect: { minClaims: 1, minCoverage: 1 },
  },
  {
    category: 'comparative',
    objective: 'Compare Alpha and Beta pricing.',
    profile: 'normal',
    questions: ['What is the Alpha pricing?', 'What is the Beta pricing?'],
    pages: [
      page('https://alpha.example.com/pricing', 'Alpha pricing', 'Alpha pricing is 10 dollars per seat for the standard tier. Alpha pricing includes volume discounts.'),
      page('https://mirror.example.net/alpha-pricing-copy', 'Alpha pricing', 'Alpha pricing is 10 dollars per seat for the standard tier. Alpha pricing includes volume discounts.'),
      page('https://beta.example.com/pricing', 'Beta pricing', 'Beta pricing is 20 dollars per seat for the standard tier. Beta pricing includes a different support plan.'),
    ],
    expect: { minClaims: 2, sharedOrigin: true },
  },
  {
    category: 'current information',
    objective: 'What changed in the latest 2026 Zeta release?',
    profile: 'normal',
    questions: ['What changed in the latest 2026 Zeta release?'],
    pages: [
      page('https://zeta.example.com/release-2026', 'Zeta 2026 release notes', 'The 2026 Zeta release added native tool support and a new scheduling mode. The 2026 release also removed the legacy importer.', '2026-10-01T00:00:00Z'),
    ],
    expect: { minClaims: 1, minCoverage: 1 },
  },
  {
    category: 'multi-perspective',
    objective: 'What are the benefits and criticisms of the Atlas program?',
    profile: 'normal',
    questions: ['What are the benefits of the Atlas program?', 'What are the criticisms of the Atlas program?'],
    pages: [
      page('https://atlas.example.org/benefits', 'Atlas program benefits', 'The Atlas program benefits include faster delivery and lower operating cost. Supporters credit the program benefits for the schedule improvement.'),
      page('https://critic.example.org/atlas', 'Atlas program criticism', 'Criticisms of the Atlas program focus on the budget overrun and limited oversight. Critics say the program criticism was dismissed too quickly.'),
    ],
    expect: { minClaims: 2, minCoverage: 1 },
  },
  {
    category: 'conflicting evidence',
    objective: 'What is the Gamma price?',
    profile: 'normal',
    questions: ['What is the Gamma price?'],
    pages: [
      page('https://gamma.example.com/pricing', 'Gamma pricing', 'Gamma price is 10 dollars per seat for the standard tier. The vendor lists the price on its public page.'),
      page('https://audit.example.org/gamma-price', 'Gamma price audit', 'Gamma price is 20 dollars per seat once platform fees are included. The audit disputes the vendor price.'),
    ],
    expect: { minClaims: 2, contradictions: true },
  },
  {
    category: 'sparse or inaccessible sources',
    objective: 'What is the Delta specification?',
    profile: 'normal',
    questions: ['What is the Delta specification?'],
    pages: [
      { url: 'https://delta.example.com/spec', title: 'Delta specification', text: '', fail: true },
    ],
    expect: { sparse: true },
  },
  {
    category: 'misleading premise',
    objective: 'Why is the Omega product banned in Europe?',
    profile: 'normal',
    questions: ['Why is the Omega product banned in Europe?'],
    pages: [
      page('https://regulator.example.eu/omega', 'Omega regulatory status', 'The Omega product is not banned in Europe; the claim that it is banned is false. The regulator lists no Europe-wide ban for the Omega product.'),
    ],
    expect: { minClaims: 1, anyClaim: 'not banned' },
  },
  {
    category: 'primary documents',
    objective: 'What did the regulator file about the Sigma safety review?',
    profile: 'normal',
    questions: ['What did the regulator file about the Sigma safety review?'],
    pages: [
      page('https://regulator.example.gov/sigma-filing', 'Sigma safety filing', 'The regulator filed a Sigma safety review notice that requires a response within 30 days. The filing states the review covers the Sigma safety record.', '2026-08-01T00:00:00Z', 'official'),
    ],
    expect: { minClaims: 1, primary: true },
  },
  {
    category: 'lengthy documents',
    objective: 'What are the Omega benchmark results?',
    profile: 'normal',
    questions: ['What are the Omega benchmark results?'],
    pages: [
      page('https://omega.example.org/benchmark', 'Omega benchmark report', [
        'The Omega benchmark results show a score of 98 points on the published evaluation.',
        'The Omega benchmark results include a latency of 40 milliseconds for the standard workload.',
        'The Omega benchmark results were reproduced on two independent clusters.',
        'The Omega benchmark results exclude the legacy configuration from the headline score.',
        'The Omega benchmark results report a memory footprint of 2 gigabytes.',
        'The Omega benchmark results are published with the evaluation harness.',
      ].join(' ')),
    ],
    expect: { minClaims: 3, minCoverage: 1 },
  },
  {
    category: 'multiple dependent steps',
    objective: 'Trace the Psi migration from planning through rollout.',
    profile: 'normal',
    questions: ['What was the Psi migration plan?', 'How was the Psi migration rolled out?', 'What was the Psi migration outcome?'],
    pages: [
      page('https://psi.example.org/plan', 'Psi migration plan', 'The Psi migration plan defined three phases and a rollback gate. The plan required a pilot before the general rollout.'),
      page('https://psi.example.org/rollout', 'Psi migration rollout', 'The Psi migration rollout started with the pilot and expanded after the rollback gate passed. The rollout completed in two regions.'),
      page('https://psi.example.org/outcome', 'Psi migration outcome', 'The Psi migration outcome was a 20 percent reduction in downtime. The outcome report attributes the reduction to the staged rollout.'),
    ],
    expect: { minClaims: 2, minCoverage: 0.6 },
  },
  {
    category: 'newly discovered subquestions',
    objective: 'Investigate the Theta research program and its emerging risks.',
    profile: 'deep',
    questions: ['What is the Theta research program?', 'What risks does the Theta research program face?'],
    pages: [
      page('https://theta.example.org/program', 'Theta research program', 'The Theta research program studies adaptive scheduling across three laboratories. The program risk register lists a dependency on shared compute.'),
      page('https://theta.example.org/risk', 'Theta research risk review', 'The Theta research program risk review identified a schedule risk and a compute dependency. The review recommends a contingency plan for the program risk.'),
    ],
    expect: { minClaims: 2, deepExpansion: true },
  },
];

class BenchmarkPort implements ResearchToolPort {
  searches: string[] = [];
  opens: string[] = [];
  constructor(private readonly scenario: Scenario) {}

  async search(input: ResearchSearchOptions): Promise<ResearchPortResult<{ query: string; hits: Array<{ title: string; url: string; snippet: string; published?: string; trust: ResearchTrustTier; source: string }>; warnings: string[] }>> {
    this.searches.push(...input.queries);
    const queryTerms = new Set(
      input.queries
        .join(' ')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((term) => term.length >= 3),
    );
    const scored = this.scenario.pages.map((item) => {
      const text = `${item.title} ${item.text}`.toLowerCase();
      const overlap = [...queryTerms].filter((term) => text.includes(term)).length;
      return { item, overlap };
    });
    const best = Math.max(0, ...scored.map((entry) => entry.overlap));
    const selected = best > 0 ? scored.filter((entry) => entry.overlap >= best - 1) : scored;
    const hits = selected.slice(0, 4).map(({ item }) => ({
      title: item.title,
      url: item.url,
      snippet: item.text.slice(0, 120),
      ...(item.publishedAt ? { published: item.publishedAt } : {}),
      trust: item.trust ?? 'primary',
      source: new URL(item.url).hostname,
    }));
    return { ok: true, value: { query: input.queries.join(' · '), hits, warnings: [] }, warnings: [] };
  }

  async open(input: { url?: string; handle?: string }): Promise<ResearchPortResult<ResearchDocument>> {
    const url = input.url ?? input.handle ?? '';
    this.opens.push(url);
    const fixture = this.scenario.pages.find((item) => item.url === url);
    if (!fixture || fixture.fail) {
      return { ok: false, code: 'not_found', message: `fixture unavailable for ${url}`, warnings: [] };
    }
    return {
      ok: true,
      value: {
        url: fixture.url,
        finalUrl: fixture.url,
        title: fixture.title,
        domain: new URL(fixture.url).hostname,
        ...(fixture.publishedAt ? { publishedAt: fixture.publishedAt } : {}),
        fetchedAt: 1,
        trust: fixture.trust ?? 'primary',
        text: fixture.text,
        passages: [{ chunkId: 'c_0', text: fixture.text, charRange: [0, fixture.text.length] }],
        accessible: true,
      },
      warnings: [],
    };
  }
}

async function runScenario(scenario: Scenario): Promise<{ metrics: ResearchMetrics; dossier: unknown; stage: string }> {
  const port = new BenchmarkPort(scenario);
  const engine = new ResearchEngine({ tools: port, store: new MemoryResearchRunStore() });
  const outcome = await engine.start({
    objective: scenario.objective,
    profile: scenario.profile,
    ...(scenario.questions ? { questions: scenario.questions } : {}),
  });
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error(outcome.error);
  expect(outcome.run.dossier).toBeDefined();
  return { metrics: evaluateResearchRun(outcome.run), dossier: outcome.run.dossier, stage: outcome.run.stage };
}

describe('research benchmark — 15 task categories', () => {
  it('measures every category with mechanical claim and citation checks', async () => {
    const results: Array<{ category: string; metrics: ResearchMetrics; stage: string }> = [];

    for (const scenario of scenarios) {
      const { metrics, stage } = await runScenario(scenario);
      results.push({ category: scenario.category, metrics, stage });

      expect(metrics.claimSupport).toBe(1);
      expect(metrics.citationIntegrity).toBe(1);
      expect(metrics.seconds).toBeGreaterThanOrEqual(0);
      expect(metrics.searches).toBeLessThanOrEqual(30);
      expect(stage).toBe('completed');

      const minClaims = scenario.expect.minClaims ?? 0;
      expect(metrics.supportedClaims, scenario.category).toBeGreaterThanOrEqual(minClaims);
      if (scenario.expect.minCoverage !== undefined) {
        expect(metrics.questionCoverage, scenario.category).toBeGreaterThanOrEqual(scenario.expect.minCoverage);
      }
      if (scenario.expect.contradictions) {
        expect(metrics.contradictions, scenario.category).toBeGreaterThan(0);
      }
      if (scenario.expect.sharedOrigin) {
        expect(metrics.sharedOriginSources, scenario.category).toBeGreaterThan(0);
        expect(metrics.independentOrigins, scenario.category).toBeLessThan(metrics.sources);
      }
      if (scenario.expect.sparse) {
        expect(metrics.supportedClaims, scenario.category).toBe(0);
        expect(metrics.complete, scenario.category).toBe(false);
      }
      if (scenario.expect.primary) {
        expect(metrics.independentOrigins, scenario.category).toBeGreaterThan(0);
      }
      if (scenario.expect.deepExpansion) {
        expect(scenario.profile).toBe('deep');
      }
    }

    expect(results).toHaveLength(15);
    const measured = results.filter((result) => result.metrics.claims > 0);
    expect(measured.length).toBeGreaterThanOrEqual(14);
    expect(results.every((result) => result.metrics.claimSupport === 1)).toBe(true);
    expect(results.every((result) => result.metrics.citationIntegrity === 1)).toBe(true);
  }, 30_000);

  it('separates reproduced sources from independent evidence in the comparative task', async () => {
    const scenario = scenarios.find((item) => item.category === 'comparative')!;
    const { metrics } = await runScenario(scenario);
    expect(metrics.sharedOriginSources).toBeGreaterThan(0);
    expect(metrics.independentOrigins).toBeLessThan(metrics.sources);
  });

  it('records an honest gap instead of findings for inaccessible sources', async () => {
    const scenario = scenarios.find((item) => item.category === 'sparse or inaccessible sources')!;
    const { metrics, stage } = await runScenario(scenario);
    expect(stage).toBe('completed');
    expect(metrics.claims).toBe(0);
    expect(metrics.complete).toBe(false);
    expect(metrics.citationIntegrity).toBe(1);
  });
});
