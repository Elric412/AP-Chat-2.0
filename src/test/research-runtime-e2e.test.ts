/**
 * Real-runtime acceptance tests for Research.
 *
 * These run the real compiler, investigation/evidence graphs, frontier
 * scheduler, verification, persistence and dossier synthesis through
 * ResearchEngine. The only fakes are deterministic external boundaries: a
 * stateful search/open provider and a deterministic advisor model.
 */
import { describe, expect, it } from 'vitest';
import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import { renderDossierMarkdown } from '../research/synthesize';
import type {
  ResearchDocument,
  ResearchModel,
  ResearchPortResult,
  ResearchRunState,
  ResearchSearchOptions,
  ResearchSearchResult,
  ResearchToolPort,
} from '../research/types';

const FIXED_NOW = Date.parse('2026-11-07T12:00:00Z');

const PRICING_URL = 'https://solar.example.com/microgrid-controller-pricing';
const AUDIT_URL = 'https://audit.example.org/solar-controller-reliability';
const BENCH_URL = 'https://energy.example.edu/solar-controller-benchmark';
const CONFLICT_URL = 'https://critic.example.net/solar-controller-total-cost';

function page(
  url: string,
  title: string,
  text: string,
  trust: ResearchDocument['trust'] = 'primary',
  publishedAt = '2026-10-01T00:00:00Z',
): ResearchDocument {
  return {
    url,
    finalUrl: url,
    title,
    domain: new URL(url).hostname,
    publishedAt,
    fetchedAt: FIXED_NOW,
    trust,
    text,
    passages: [{ chunkId: 'c_0', text, charRange: [0, text.length] }],
    accessible: true,
  };
}

function buildPages(withConflict: boolean): Record<string, ResearchDocument> {
  const pages: Record<string, ResearchDocument> = {
    [PRICING_URL]: page(
      PRICING_URL,
      'Solar Microgrid Controller pricing and reliability',
      'The Solar Microgrid Controller pricing is 1200 dollars per unit for the standard tier. Solar Microgrid Controller reliability testing reported a failure rate of 2 percent across 500 deployments. A documented limitation is that the Solar Microgrid Controller requires a licensed installer for firmware updates.',
    ),
    [AUDIT_URL]: page(
      AUDIT_URL,
      'Solar Microgrid Controller independent audit',
      'An independent audit reviewed Solar Microgrid Controller reliability and measured a failure rate of 2 percent across 500 deployments. The audit also confirmed that Solar Microgrid Controller pricing is 1200 dollars per unit for the standard tier.',
      'reputable',
    ),
    [BENCH_URL]: page(
      BENCH_URL,
      'Solar Microgrid Controller benchmark study',
      'A benchmark study of the Solar Microgrid Controller measured performance across 500 deployments. The study documented a limitation that Solar Microgrid Controller firmware updates require a licensed installer.',
      'primary',
    ),
  };
  if (withConflict) {
    pages[CONFLICT_URL] = page(
      CONFLICT_URL,
      'Solar Microgrid Controller total cost review',
      'A total cost review found that Solar Microgrid Controller pricing is 1800 dollars per unit once installation and platform fees are included.',
      'reputable',
    );
  }
  return pages;
}

function documentHit(doc: ResearchDocument) {
  return {
    title: doc.title,
    url: doc.url,
    snippet: doc.text.slice(0, 180),
    published: doc.publishedAt,
    trust: doc.trust,
    source: doc.domain,
  };
}

interface PortOptions {
  withConflict?: boolean;
  failAllOpens?: boolean;
  onSearch?: () => void;
}

/** A deterministic but fully functional search + page-open provider. */
class FunctionalSearchProvider implements ResearchToolPort {
  searchCalls = 0;
  searchResponses = 0;
  searchFailures = 0;
  hitCount = 0;
  queries: string[] = [];
  openCalls = 0;
  openFailures = 0;
  openedUrls: string[] = [];
  readonly batches: ResearchSearchOptions[] = [];
  private readonly pages: Record<string, ResearchDocument>;
  private readonly failAllOpens: boolean;
  private readonly onSearch?: () => void;

  constructor(options: PortOptions = {}) {
    this.pages = buildPages(options.withConflict === true);
    this.failAllOpens = options.failAllOpens === true;
    this.onSearch = options.onSearch;
  }

  async search(
    input: ResearchSearchOptions,
    _signal?: AbortSignal,
  ): Promise<ResearchPortResult<ResearchSearchResult>> {
    this.searchCalls += 1;
    this.batches.push(input);
    this.queries.push(...input.queries);
    this.onSearch?.();
    const text = input.queries.join(' ').toLowerCase();
    const urls = new Set<string>();
    if (/pric|cost|dollar|standard tier/.test(text)) {
      urls.add(PRICING_URL);
      urls.add(AUDIT_URL);
    }
    if (/reliab|audit|failure|percent|benchmark|performance|quantitative/.test(text)) {
      urls.add(AUDIT_URL);
      urls.add(BENCH_URL);
    }
    if (/limitation|risk|critic|contradict|compare|comparison|problem|challenge/.test(text)) {
      urls.add(BENCH_URL);
      urls.add(PRICING_URL);
    }
    if (
      this.pages[CONFLICT_URL]
      && /limitation|risk|critic|contradict|compare|comparison|problem|challenge|pric|cost|total cost|fee/.test(text)
    ) {
      urls.add(CONFLICT_URL);
    }
    if (urls.size === 0) {
      urls.add(PRICING_URL);
      urls.add(AUDIT_URL);
      urls.add(BENCH_URL);
    }
    const hits = [...urls]
      .filter((url) => Boolean(this.pages[url]))
      .map((url) => documentHit(this.pages[url]));
    this.hitCount += hits.length;
    this.searchResponses += 1;
    return {
      ok: true,
      value: { query: input.queries.join(' · '), hits, warnings: [] },
      warnings: [],
    };
  }

  async open(
    input: { url?: string; handle?: string },
    _signal?: AbortSignal,
  ): Promise<ResearchPortResult<ResearchDocument>> {
    this.openCalls += 1;
    const url = input.url ?? input.handle ?? '';
    this.openedUrls.push(url);
    if (this.failAllOpens) {
      this.openFailures += 1;
      return { ok: false, code: 'not_found', message: `page unavailable: ${url}`, warnings: [] };
    }
    const doc = this.pages[url];
    if (!doc) {
      this.openFailures += 1;
      return { ok: false, code: 'not_found', message: `no fixture for ${url}`, warnings: [] };
    }
    return { ok: true, value: doc, warnings: [] };
  }
}

class DeterministicResearchModel implements ResearchModel {
  readonly prompts: Array<{ system: string; prompt: string }> = [];

  async complete(input: { system: string; prompt: string }): Promise<string> {
    this.prompts.push({ system: input.system, prompt: input.prompt });
    if (input.system.includes('compile research plans')) {
      return JSON.stringify({
        primaryQuestion: 'How do Solar Microgrid Controllers compare on pricing and reliability?',
        subQuestions: [
          {
            question: 'What is the Solar Microgrid Controller pricing per unit?',
            importance: 0.95,
            evidence: ['official pricing page'],
          },
          {
            question: 'What reliability and failure rate has the Solar Microgrid Controller shown in deployments?',
            importance: 0.9,
            evidence: ['independent audit'],
          },
          {
            question: 'What documented limitations or risks affect the Solar Microgrid Controller?',
            importance: 0.8,
            evidence: ['benchmark study'],
          },
        ],
        temporalBoundary: 'As of 2026',
        sourceRequirements: [{ kind: 'primary', minimum: 1 }],
      });
    }
    const firstClaim = input.prompt.match(/\[(clm_[a-zA-Z0-9_-]+)\]/)?.[1];
    return `MODEL SUMMARY: Independent sources agree on the Solar Microgrid Controller pricing and reliability${firstClaim ? ` [${firstClaim}]` : ''}, with documented installer limitations.`;
  }
}

function fixedClock(port?: FunctionalSearchProvider, advanceMs?: number) {
  let now = FIXED_NOW;
  if (port && advanceMs) {
    const originalSearch = port.search.bind(port);
    port.search = async (input: ResearchSearchOptions, signal?: AbortSignal) => {
      const outcome = await originalSearch(input, signal);
      now += advanceMs;
      return outcome;
    };
  }
  return { now: () => now };
}

describe('Research real-runtime acceptance', () => {
  it('executes a full normal investigation from contract and searches to a persisted cited report', async () => {
    const port = new FunctionalSearchProvider();
    const model = new DeterministicResearchModel();
    const store = new MemoryResearchRunStore();
    const engine = new ResearchEngine({
      tools: port,
      store,
      model,
      now: () => FIXED_NOW,
    });

    const objective = 'Compare the pricing and reliability of Solar Microgrid Controllers';
    const outcome = await engine.start({ objective, profile: 'normal' });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;

    // Contract compiled (model refinement applied inside the deterministic floor).
    expect(run.contract.id).toMatch(/^rc_/);
    expect(run.contract.subQuestions.length).toBeGreaterThanOrEqual(3);
    expect(run.contract.primaryQuestion).toBe('How do Solar Microgrid Controllers compare on pricing and reliability?');
    expect(model.prompts.some((entry) => entry.prompt.includes('Solar Microgrid Controller'))).toBe(true);

    // Every planned investigation reached a terminal state; real work executed.
    // A normal early stop must block remaining nodes with a documented reason,
    // never leave them pending or running.
    expect(run.investigation.nodes.length).toBeGreaterThanOrEqual(3);
    expect(run.investigation.nodes.every((node) => !['pending', 'ready', 'running'].includes(node.status))).toBe(true);
    expect(run.investigation.nodes.filter((node) => node.status === 'completed').length).toBeGreaterThanOrEqual(2);
    for (const node of run.investigation.nodes.filter((item) => item.status === 'blocked')) {
      expect(node.lastOutcome ?? '').not.toBe('');
    }
    expect(run.usage.investigations).toBeGreaterThanOrEqual(2);

    // Search queries reached the provider, returned results, and accounting matches.
    expect(port.searchCalls).toBeGreaterThan(0);
    expect(port.queries.length).toBeGreaterThan(0);
    expect(port.batches.every((batch) => batch.queries.length > 0 && (batch.maxResults ?? 0) > 0)).toBe(true);
    expect(run.usage.searches).toBe(port.queries.length);
    expect(run.usage.searchResponses).toBe(port.searchResponses);
    expect(run.usage.searchFailures ?? 0).toBe(0);
    expect(run.usage.searchResultHits).toBe(port.hitCount);
    expect(port.hitCount).toBeGreaterThan(0);

    // Pages were opened; opens and failures are counted separately and exactly.
    expect(port.openCalls).toBeGreaterThan(0);
    expect(run.usage.opens).toBe(port.openCalls - port.openFailures);
    expect(run.usage.openFailures ?? 0).toBe(port.openFailures);
    expect(run.evidence.sources.length).toBeGreaterThan(0);
    expect(run.evidence.sources.every((source) => port.openedUrls.includes(source.url))).toBe(true);

    // Claims retain provenance back to the stored passage they quote.
    expect(run.evidence.claims.length).toBeGreaterThanOrEqual(2);
    const supported = run.evidence.claims.filter(
      (claim) => claim.status === 'verified' || claim.status === 'supported',
    );
    expect(supported.length).toBeGreaterThan(0);
    for (const claim of run.evidence.claims) {
      const source = run.evidence.sources.find((item) => item.id === claim.sourceId);
      const passage = run.evidence.passages.find((item) => item.id === claim.passageId);
      expect(source).toBeDefined();
      expect(passage).toBeDefined();
      expect(passage!.text.slice(claim.charRange[0], claim.charRange[1])).toBe(claim.statement);
    }
    expect(run.evidence.claims.some((claim) => /1200 dollars|2 percent/.test(claim.statement))).toBe(true);

    // Dossier and markdown are synthesized from the evidence, with valid citations.
    expect(run.dossier).toBeDefined();
    expect(run.dossier!.keyFindings.length).toBeGreaterThan(0);
    const evidenceUrls = new Set(run.evidence.sources.map((source) => source.url));
    expect(run.dossier!.sources.length).toBeGreaterThan(0);
    expect(run.dossier!.sources.every((source) => evidenceUrls.has(source.url))).toBe(true);
    for (const finding of run.dossier!.keyFindings) {
      expect(finding.sourceIds.length).toBeGreaterThan(0);
      for (const cited of finding.sources) expect(evidenceUrls.has(cited.url)).toBe(true);
    }
    const markdown = renderDossierMarkdown(run.dossier!);
    expect(markdown).toContain('## Key findings');
    expect(markdown).toContain('## Sources');
    expect(markdown).toMatch(/1200 dollars|2 percent/);
    expect(markdown).toContain(PRICING_URL);

    // Run completed with a durable checkpoint that matches the returned state.
    expect(run.stage).toBe('completed');
    const saved = await store.load(run.runId);
    expect(saved).toBeDefined();
    expect(saved!.stage).toBe('completed');
    expect(saved!.checkpoint).toBe(run.checkpoint);
    expect(saved!.evidence.claims.length).toBe(run.evidence.claims.length);
    expect(saved!.evidence.sources.length).toBe(run.evidence.sources.length);
    expect(saved!.dossier?.sources.length).toBe(run.dossier?.sources.length);
    expect(saved!.events.length).toBeGreaterThan(0);

    // Event stream is ordered and records the full pipeline, not just a plan.
    expect(run.events.every((event, index) => index === 0 || event.seq > run.events[index - 1].seq)).toBe(true);
    const types = new Set(run.events.map((event) => event.type));
    for (const expected of [
      'RESEARCH_CREATED',
      'CONTRACT_COMPILED',
      'INVESTIGATION_NODE_CREATED',
      'FRONTIER_UPDATED',
      'WORKER_STARTED',
      'QUERY_EXECUTED',
      'SOURCE_DISCOVERED',
      'SOURCE_INSPECTED',
      'EVIDENCE_EXTRACTED',
      'CLAIM_CREATED',
      'CLAIM_VERIFIED',
      'REPORT_GENERATED',
      'RESEARCH_COMPLETED',
    ]) {
      expect(types.has(expected as never)).toBe(true);
    }
    expect(types.has('RESEARCH_FAILED' as never)).toBe(false);
  });

  it('runs deep research with an adversarial challenge and a model-refined summary', async () => {
    const port = new FunctionalSearchProvider({ withConflict: true });
    const model = new DeterministicResearchModel();
    const store = new MemoryResearchRunStore();
    const engine = new ResearchEngine({
      tools: port,
      store,
      model,
      now: () => FIXED_NOW,
    });

    const outcome = await engine.start({
      objective: 'Compare the pricing and reliability of Solar Microgrid Controllers',
      profile: 'deep',
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;

    expect(run.stage).toBe('completed');
    expect(run.profile).toBe('deep');
    expect(run.evidence.sources.some((source) => source.url === CONFLICT_URL)).toBe(true);
    expect(run.challenges.length).toBeGreaterThan(0);
    expect(run.challenges.every((challenge) => challenge.status !== 'open')).toBe(true);
    expect(run.evidence.claims.length).toBeGreaterThan(0);

    expect(run.usage.modelCalls).toBe(1);
    expect(run.dossier?.executiveSummary).toContain('MODEL SUMMARY: Independent sources agree on the Solar Microgrid Controller pricing and reliability');
    expect(run.dossier?.executiveSummary).toMatch(/\[clm_[a-zA-Z0-9_-]+\]/);
    expect(run.warnings.some((warning) => /Model summary was rejected/i.test(warning))).toBe(false);
    const summaryPrompts = model.prompts.filter((entry) => !entry.system.includes('compile research plans'));
    expect(summaryPrompts.length).toBe(1);
    expect(summaryPrompts[0].prompt).toContain('Solar Microgrid Controller');

    const saved = await store.load(run.runId);
    expect(saved?.stage).toBe('completed');
    expect(saved?.dossier?.executiveSummary).toBe(run.dossier?.executiveSummary);
    expect(run.events.some((event) => event.type === 'ADVERSARIAL_CHALLENGE')).toBe(true);
    expect(run.events.some((event) => event.type === 'REPORT_GENERATED')).toBe(true);
  });

  it('reserves synthesis time and returns an honest partial report when the clock budget runs out', async () => {
    const port = new FunctionalSearchProvider();
    const clock = fixedClock(port, 26_000);
    const store = new MemoryResearchRunStore();
    const engine = new ResearchEngine({
      tools: port,
      store,
      now: clock.now,
      config: { budgets: { normal: { maxWallMs: 60_000 } } },
    });

    const outcome = await engine.start({
      objective: 'Compare the pricing and reliability of Solar Microgrid Controllers',
      profile: 'normal',
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;

    // Exploration stopped before the hard deadline to leave time for synthesis.
    expect(run.warnings.some((warning) => /reserve time for evidence evaluation and synthesis/i.test(warning))).toBe(true);
    expect(run.warnings.some((warning) => /wall-clock budget was exhausted/i.test(warning))).toBe(false);
    expect(run.usage.searches).toBeLessThan(run.contract.budget.maxSearches);
    expect(run.usage.finishedAt).toBeDefined();
    expect((run.usage.finishedAt ?? 0) - run.usage.startedAt).toBeGreaterThanOrEqual(26_000);

    // Evidence already gathered is preserved in a labelled partial report.
    expect(run.dossier).toBeDefined();
    expect(run.dossier!.sources.length).toBeGreaterThan(0);
    expect(run.dossier!.keyFindings.length).toBeGreaterThan(0);
    expect(run.stage).toBe('completed');
    expect(run.completion?.complete).toBe(false);
    expect(run.completion?.gaps.length ?? 0).toBeGreaterThan(0);
    expect(run.warnings.some((warning) => /Audit:/i.test(warning))).toBe(true);
    const unfinished = run.investigation.nodes.filter(
      (node) => node.status === 'pending' || node.status === 'ready' || node.status === 'blocked',
    );
    expect(unfinished.length).toBeGreaterThan(0);

    const saved = await store.load(run.runId);
    expect(saved?.dossier?.sources.length).toBe(run.dossier?.sources.length);
    expect(saved?.warnings.some((warning) => /reserve time/i.test(warning))).toBe(true);
  });

  it('keeps page-open failures visible and never fabricates claims or sources', async () => {
    const port = new FunctionalSearchProvider({ failAllOpens: true });
    const store = new MemoryResearchRunStore();
    const engine = new ResearchEngine({
      tools: port,
      store,
      now: () => FIXED_NOW,
    });

    const outcome = await engine.start({
      objective: 'Compare the pricing and reliability of Solar Microgrid Controllers',
      profile: 'normal',
    });

    expect(port.searchCalls).toBeGreaterThan(0);
    expect(port.openCalls).toBeGreaterThan(0);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;

    expect(run.usage.opens).toBe(0);
    expect(run.usage.openFailures).toBe(port.openFailures);
    expect(run.usage.openFailures).toBeGreaterThan(0);
    expect(run.evidence.sources).toHaveLength(0);
    expect(run.evidence.claims).toHaveLength(0);
    expect(run.stage).toBe('completed');
    expect(run.completion?.complete).toBe(false);
    expect(run.warnings.some((warning) => /Could not open/i.test(warning))).toBe(true);
    expect(run.dossier).toBeDefined();
    expect(run.dossier!.sources).toHaveLength(0);
    expect(run.dossier!.keyFindings).toHaveLength(0);
    const saved = await store.load(run.runId);
    expect(saved?.evidence.claims).toHaveLength(0);
    expect(saved?.warnings.some((warning) => /Could not open/i.test(warning))).toBe(true);
  });

  it('recovers a failed investigation within bounds and stores only verified quotations', async () => {
    let failedOnce = false;
    const basePort = new FunctionalSearchProvider();
    const port = basePort;
    const originalSearch = port.search.bind(port);
    port.search = async (input: ResearchSearchOptions, signal?: AbortSignal) => {
      if (!failedOnce) {
        failedOnce = true;
        port.searchCalls += 1;
        port.queries.push(...input.queries);
        port.searchFailures += 1;
        return { ok: false, code: 'network' as const, message: 'transient provider outage', warnings: [] };
      }
      return originalSearch(input, signal);
    };
    const store = new MemoryResearchRunStore();
    const engine = new ResearchEngine({
      tools: port,
      store,
      now: () => FIXED_NOW,
    });

    const outcome = await engine.start({
      objective: 'Compare the pricing and reliability of Solar Microgrid Controllers',
      profile: 'normal',
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;
    expect(run.usage.searchFailures).toBe(1);
    expect(run.usage.searchResponses).toBeGreaterThan(0);
    expect(run.evidence.sources.length).toBeGreaterThan(0);
    expect(run.evidence.claims.length).toBeGreaterThan(0);
    expect(run.stage).toBe('completed');
    expect(run.events.some((event) => event.type === 'INVESTIGATION_FAILED')).toBe(true);
    expect(run.events.some((event) => event.type === 'INVESTIGATION_COMPLETED')).toBe(true);

    const saved: ResearchRunState | undefined = await store.load(run.runId);
    expect(saved?.stage).toBe('completed');
    expect(saved?.evidence.claims.length).toBe(run.evidence.claims.length);
  });
});
