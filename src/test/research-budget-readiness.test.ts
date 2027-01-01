import { describe, expect, it } from 'vitest';
import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import { adaptBudgetToQuestions, compileResearchContract, PROFILE_BUDGETS } from '../research/compiler';
import { assessSearchReadiness } from '../web/search-readiness';
import type {
  ResearchDocument,
  ResearchPortResult,
  ResearchSearchOptions,
  ResearchSearchResult,
  ResearchToolPort,
} from '../research/types';

describe('research budget coherence', () => {
  it('gives the normal profile enough budget to execute a multi-question investigation', async () => {
    const { contract } = await compileResearchContract({
      objective: 'Research the current state of open-source AI coding agents',
      profile: 'normal',
    });
    expect(contract.budget.maxSearches).toBeGreaterThanOrEqual(10);
    expect(contract.budget.maxOpens).toBeGreaterThanOrEqual(10);
    expect(contract.budget.maxWallMs).toBeGreaterThanOrEqual(4 * 60_000);
    expect(contract.subQuestions.length).toBeGreaterThanOrEqual(3);
  });

  it('scales budgets with question count inside profile limits', () => {
    const small = adaptBudgetToQuestions(PROFILE_BUDGETS.normal, 'normal', 2);
    const large = adaptBudgetToQuestions(PROFILE_BUDGETS.normal, 'normal', 6);
    expect(large.maxSearches).toBeGreaterThan(small.maxSearches);
    expect(large.maxSearches).toBeLessThanOrEqual(20);
    const deep = adaptBudgetToQuestions(PROFILE_BUDGETS.deep, 'deep', 12);
    expect(deep.maxSearches).toBeLessThanOrEqual(40);
    expect(deep.maxOpens).toBeLessThanOrEqual(48);
  });
});

describe('search readiness', () => {
  it('reports configured paid providers separately from free fallbacks', async () => {
    const readiness = await assessSearchReadiness({
      keyResolver: async (id) => (id === 'tavily' ? 'test-key' : null),
    });
    expect(readiness.ready).toBe(true);
    expect(readiness.paidProviders).toEqual(['tavily']);
    expect(readiness.missingCredentials).toEqual(['serper', 'brave']);
    expect(readiness.freeFallbacks.length).toBeGreaterThan(0);
  });

  it('stays ready through free fallback backends when no paid key is configured', async () => {
    const readiness = await assessSearchReadiness({ keyResolver: async () => null });
    expect(readiness.ready).toBe(true);
    expect(readiness.paidProviders).toEqual([]);
    expect(readiness.missingCapabilities).toContain('paid_search_credentials');
  });

  it('does not fail when the key resolver throws', async () => {
    const readiness = await assessSearchReadiness({
      keyResolver: async () => {
        throw new Error('vault locked');
      },
    });
    expect(readiness.ready).toBe(true);
    expect(readiness.missingCapabilities).not.toContain('free_search_backends');
  });
});

class FlakyPort implements ResearchToolPort {
  searchCalls = 0;
  openCalls = 0;
  private readonly pages = new Map<string, ResearchDocument>();

  async search(input: ResearchSearchOptions): Promise<ResearchPortResult<ResearchSearchResult>> {
    this.searchCalls += 1;
    if (this.searchCalls === 1) {
      return { ok: false, code: 'network', message: 'Search provider unavailable.', warnings: [] };
    }
    const url = `https://example.com/alpha-result-${this.searchCalls}`;
    const text = 'Alpha Widget reliability overview reports a documented reliability rate of 99 percent in production.';
    const doc: ResearchDocument = {
      url,
      finalUrl: url,
      title: 'Alpha Widget reliability overview',
      domain: 'example.com',
      fetchedAt: 1,
      trust: 'reputable',
      text,
      passages: [{ chunkId: 'c_0', text, charRange: [0, text.length] }],
      accessible: true,
    };
    this.pages.set(url, doc);
    return {
      ok: true,
      value: {
        query: input.queries.join(' · '),
        hits: [{
          title: doc.title,
          url,
          snippet: text,
          trust: 'reputable',
          source: 'example.com',
        }],
        warnings: [],
      },
      warnings: [],
    };
  }

  async open(input: { url?: string; handle?: string }): Promise<ResearchPortResult<ResearchDocument>> {
    this.openCalls += 1;
    const url = input.url ?? input.handle ?? '';
    const doc = this.pages.get(url);
    if (!doc) return { ok: false, code: 'not_found', message: `no page for ${url}`, warnings: [] };
    return { ok: true, value: doc, warnings: [] };
  }
}

describe('research search accounting and recovery', () => {
  it('separates failed search responses from successful ones and recovers a failed investigation', async () => {
    const port = new FlakyPort();
    const store = new MemoryResearchRunStore();
    const engine = new ResearchEngine({
      tools: port,
      store,
      now: () => Date.parse('2026-11-07T12:00:00Z'),
    });
    const outcome = await engine.start({
      objective: 'Alpha Widget reliability overview',
      profile: 'normal',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.run.usage.searches).toBeGreaterThanOrEqual(2);
    expect(outcome.run.usage.searchFailures).toBeGreaterThanOrEqual(1);
    expect(outcome.run.usage.searchResponses).toBeGreaterThanOrEqual(1);
    expect(outcome.run.usage.searchResultHits).toBeGreaterThanOrEqual(1);
    expect(outcome.run.evidence.sources.length).toBeGreaterThan(0);
    expect(outcome.run.evidence.claims.length).toBeGreaterThan(0);
  });
});
