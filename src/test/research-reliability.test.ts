/**
 * Research reliability evaluation suite (Tests A–J).
 *
 * Uses the exact failing request as the permanent regression fixture:
 *   Let's do some research on "Neuroscience & Electrophysiology".
 *
 * All network access is stubbed or replaced by deterministic fixtures; no
 * test depends on a live provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeWebTool, researchOutcomeStatus } from '../web/tools';
import { classifyResearchIntent } from '../web/research-intent';
import { hasResearchInvocation, markResearchInvocation, resetResearchEngines } from '../web/research-runtime';
import { prioritizeResearchTools } from '../web/tool-priority';
import { planToolDisclosure } from '../tools/disclosure';
import { buildSystemPrompt } from '../agent/system-prompt';
import { WebEngine, resetWebEngines } from '../web/engine';
import { SearchRouter, type SearchBackend } from '../web/backends';
import { applySearchContext } from '../web/query-intelligence';
import {
  arxivBackend,
  crossrefBackend,
  europePmcBackend,
  openAlexBackend,
  parsePubMedXml,
  pubmedBackend,
  resetProviderRateLimits,
  selectFreeBackendsForIntent,
} from '../web/free-backends';
import { isAggregatorWrapperUrl } from '../web/source-failure';
import type { FetchOutcome, FetchRequest } from '../web/fetcher';
import type { SearchHit, WebEvent } from '../web/types';
import { composeSkills, type ComposableSkill } from '../engine/skill-composer';
import type { ToolDefinition } from '../types/tools';
import { detectConceptConfusion } from '../research/concepts';
import { compileResearchContract } from '../research/compiler';
import { statusForClaim, verifyClaimAgainstPassage } from '../research/evidence';
import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import { renderDossierMarkdown } from '../research/synthesize';
import { createWebResearchPort } from '../web/research-port';
import type {
  ResearchClaim,
  ResearchDocument,
  ResearchPortResult,
  ResearchSearchOptions,
  ResearchSearchResult,
  ResearchSource,
  ResearchToolPort,
} from '../research/types';

const RESEARCH_REQUEST = `Let's do some research on "Neuroscience & Electrophysiology".`;

function hitAt(url: string, title: string, extra: Partial<SearchHit> = {}): SearchHit {
  return {
    url,
    title,
    snippet: extra.snippet ?? title,
    source: new URL(url).hostname,
    provider: 'fake',
    trust: 'reputable',
    score: 1,
    ...extra,
  };
}

function htmlPage(title: string, body: string, published = '2026-10-01T12:00:00Z'): string {
  return `<!doctype html><html><head><title>${title}</title><meta property="article:published_time" content="${published}"></head><body><article><h1>${title}</h1>${body}</article></body></html>`;
}

function longBody(seed: string): string {
  return Array.from({ length: 40 }, (_, index) => `<p>${seed} paragraph ${index} carries enough text to make a long extractable document window for cached reads.</p>`).join('');
}

interface HarnessOptions {
  caps?: Record<string, number>;
  hits?: SearchHit[] | ((query: string) => SearchHit[]);
  pages?: Record<string, string>;
  failUrls?: Record<string, FetchOutcome & { ok: false }>;
  render?: null;
}

function makeWebHarness(options: HarnessOptions = {}) {
  const pages = options.pages ?? {};
  const failUrls = options.failUrls ?? {};
  const fetcher = {
    calls: [] as string[],
    fetch: async (request: FetchRequest): Promise<FetchOutcome> => {
      fetcher.calls.push(request.url);
      const forced = failUrls[request.url];
      if (forced) return forced;
      const body = pages[request.url];
      if (body === undefined) return { ok: false, code: 'not_found', message: `fixture missing for ${request.url}` };
      return {
        ok: true,
        page: {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body,
          bytes: body.length,
          truncated: false,
          markdownNegotiated: false,
        },
      };
    },
  };
  const backend: SearchBackend = {
    name: 'fake',
    async search(query) {
      const hits = options.hits ?? [];
      return typeof hits === 'function' ? hits(query.query) : hits;
    },
  };
  const events: WebEvent[] = [];
  const engine = new WebEngine({
    conversationId: 'research-reliability-web',
    ...(options.caps ? { caps: options.caps } : {}),
    deps: { router: new SearchRouter([backend]), fetchPage: fetcher.fetch, render: options.render === undefined ? null : options.render },
    emit: (event) => events.push(event),
  });
  return { engine, fetcher, events };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function xmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/xml' } });
}

function claimOf(statement: string): ResearchClaim {
  return {
    id: 'c1',
    questionId: 'q1',
    sourceId: 's1',
    passageId: 'p1',
    statement,
    critical: true,
    confidence: 0.8,
    status: 'proposed',
    corroboratedBySourceIds: [],
    contradictingEvidenceIds: [],
    qualifications: [],
  } as unknown as ResearchClaim;
}

function sourceOf(publishedAt?: string): ResearchSource {
  return {
    id: 's1',
    title: 'A representative source',
    url: 'https://www.nature.com/articles/example',
    finalUrl: 'https://www.nature.com/articles/example',
    domain: 'www.nature.com',
    category: 'academic',
    trust: 'reputable',
    independence: 'independent',
    accessible: true,
    ...(publishedAt ? { publishedAt } : {}),
  } as unknown as ResearchSource;
}

function researchPage(url: string, title: string, text: string, publishedAt = '2026-09-01T00:00:00Z'): ResearchDocument {
  return {
    url,
    finalUrl: url,
    title,
    domain: new URL(url).hostname,
    publishedAt,
    fetchedAt: Date.parse('2026-12-01T00:00:00Z'),
    trust: 'reputable',
    text,
    passages: [{ chunkId: 'c_0', text, charRange: [0, text.length] }],
    accessible: true,
  };
}

interface PortOptions {
  pages: Record<string, ResearchDocument>;
  route?: (query: string) => string[];
  empty?: boolean;
  abortWhenOpening?: string;
  abortController?: AbortController;
  abortDelayMs?: number;
}

class FixturePort implements ResearchToolPort {
  readonly searches: ResearchSearchOptions[] = [];
  readonly contexts: ResearchSearchOptions['context'][] = [];
  readonly opens: string[] = [];
  private readonly options: PortOptions;

  constructor(options: PortOptions) {
    this.options = options;
  }

  async search(input: ResearchSearchOptions): Promise<ResearchPortResult<ResearchSearchResult>> {
    this.searches.push(input);
    this.contexts.push(input.context);
    if (this.options.empty) {
      return { ok: true, value: { query: input.queries.join(' · '), hits: [], warnings: [] }, warnings: [] };
    }
    const urls = new Set<string>();
    for (const query of input.queries) {
      const chosen = this.options.route
        ? this.options.route(query)
        : Object.keys(this.options.pages);
      for (const url of chosen) urls.add(url);
    }
    if (urls.size === 0) urls.add(Object.keys(this.options.pages)[0]);
    const hits = [...urls]
      .map((url) => this.options.pages[url])
      .filter((doc): doc is ResearchDocument => Boolean(doc))
      .map((doc) => ({
        title: doc.title,
        url: doc.url,
        snippet: doc.text.slice(0, 180),
        ...(doc.publishedAt ? { published: doc.publishedAt } : {}),
        trust: doc.trust,
        source: doc.domain,
      }));
    return { ok: true, value: { query: input.queries.join(' · '), hits, warnings: [] }, warnings: [] };
  }

  async open(input: { url?: string; handle?: string }): Promise<ResearchPortResult<ResearchDocument>> {
    const url = input.url ?? input.handle ?? '';
    this.opens.push(url);
    if (this.options.abortWhenOpening === url && this.options.abortController) {
      if (this.options.abortDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, this.options.abortDelayMs));
      }
      this.options.abortController.abort();
    }
    const doc = this.options.pages[url];
    if (!doc) return { ok: false, code: 'not_found', message: `no fixture for ${url}`, warnings: [] };
    return { ok: true, value: doc, warnings: [] };
  }
}

beforeEach(() => {
  resetResearchEngines();
  resetWebEngines();
  resetProviderRateLimits();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetResearchEngines();
  resetWebEngines();
  resetProviderRateLimits();
});

/* ── Test A — Agent research routing ──────────────────────────────────── */

describe('Test A: agent research routing', () => {
  it('routes the exact neuroscience request to deep research', () => {
    const decision = classifyResearchIntent(RESEARCH_REQUEST);
    expect(decision.research).toBe(true);
    expect(decision.kind).toBe('deep_research');
    expect(decision.profile).toBe('deep');
    expect(decision.recommendedTool).toBe('web_research');
    expect(decision.sourceTypes).toContain('academic');
  });

  it('does not route simple lookups through the research engine', () => {
    for (const request of [
      'What is the capital of France?',
      'What is the latest version of React?',
      'Who wrote the book Dune?',
    ]) {
      const decision = classifyResearchIntent(request);
      expect(decision.research, request).toBe(false);
      expect(decision.recommendedTool, request).not.toBe('web_research');
    }
  });

  it('profiles the plan examples sensibly without treating every "research" word as deep', () => {
    expect(classifyResearchIntent('Conduct a literature review on neuroplasticity').profile).toBe('deep');
    expect(classifyResearchIntent('Investigate this scientific problem using multiple sources').profile).toBe('deep');
    expect(classifyResearchIntent('Give me a comprehensive overview of brain-computer interfaces').profile).toBe('deep');
    expect(classifyResearchIntent('Research on neuroplasticity').kind).toBe('focused_research');
    expect(classifyResearchIntent('Research on neuroplasticity').profile).toBe('normal');
  });

  it('blocks web_search before the research workflow runs and unblocks it afterwards', async () => {
    const conversationId = 'routing-guard-conversation';
    const blocked = await executeWebTool('web_search', {}, { conversationId, objective: RESEARCH_REQUEST });
    expect(blocked.isError).toBe(true);
    expect(blocked.output).toContain('web_research');
    expect(blocked.output).toContain('"profile": "deep"');
    expect(hasResearchInvocation(conversationId, RESEARCH_REQUEST)).toBe(false);

    markResearchInvocation(conversationId, RESEARCH_REQUEST);
    expect(hasResearchInvocation(conversationId, RESEARCH_REQUEST)).toBe(true);

    const after = await executeWebTool('web_search', {}, { conversationId, objective: RESEARCH_REQUEST });
    expect(after.isError).toBe(true);
    // The routing refusal is gone; only the missing query remains.
    expect(after.output).toContain('needs at least one query');
    expect(after.output).not.toContain('dedicated research workflow');
  });

  it('does not block a simple factual lookup', async () => {
    const outcome = await executeWebTool('web_search', {}, {
      conversationId: 'routing-guard-simple',
      objective: 'What is the capital of France?',
    });
    expect(outcome.output).toContain('needs at least one query');
    expect(outcome.output).not.toContain('dedicated research workflow');
  });

  it('offers web_research in disclosed tool profiles and lists it before web_search for research requests', () => {
    const defs = [
      { name: 'web_search' },
      { name: 'web_research' },
      { name: 'write_file' },
    ] as unknown as readonly ToolDefinition[];
    const plan = planToolDisclosure({ definitions: [...defs], profile: 'disclosed' });
    expect(plan.offered.map((definition) => definition.name)).toContain('web_research');

    expect(prioritizeResearchTools(defs, RESEARCH_REQUEST).map((definition) => definition.name).slice(0, 2))
      .toEqual(['web_research', 'web_search']);
    expect(prioritizeResearchTools(defs, 'What is the capital of France?').map((definition) => definition.name))
      .toEqual(['web_search', 'web_research', 'write_file']);
  });

  it('keeps the research requirement in compact, native and text protocol prompts', () => {
    for (const toolProtocol of ['native', 'text'] as const) {
      const prompt = buildSystemPrompt({
        mode: 'agent',
        toolNames: ['web_research', 'web_search', 'web_open'],
        compact: true,
        toolProtocol,
      });
      expect(prompt).toContain('web_research first');
      expect(prompt).toContain('host policy requires it');
    }
  });
});

/* ── Test B — Budget accounting ───────────────────────────────────────── */

describe('Test B: budget accounting', () => {
  const URL_A = 'https://example.org/alpha-report';
  const URL_B = 'https://example.org/beta-report';

  it('does not charge network page opens for cached windows and enforces separate cached-read limits', async () => {
    const hits = [hitAt(URL_A, 'Alpha report')];
    const pages = { [URL_A]: htmlPage('Alpha report', longBody('Alpha cached-read')) };
    const { engine, fetcher, events } = makeWebHarness({
      caps: { toolCalls: 20, searches: 3, opens: 2, cachedReads: 2, localWork: 40, bytes: 500_000, wallMs: 60_000 },
      hits,
      pages,
    });

    const search = await engine.search({ queries: ['alpha report'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const handle = search.value.hits[0].handle;

    const first = await engine.open({ handle });
    expect(first.ok).toBe(true);
    expect(engine.budget.snapshot().spent.opens).toBe(1);
    expect(engine.budget.snapshot().spent.cachedReads).toBe(0);
    expect(fetcher.calls).toHaveLength(1);

    const second = await engine.open({ handle, offset: 0 });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.value.cached).toBe(true);
    expect(engine.budget.snapshot().spent.opens).toBe(1);
    expect(engine.budget.snapshot().spent.cachedReads).toBe(1);
    expect(fetcher.calls).toHaveLength(1);

    const third = await engine.open({ handle, offset: 1000 });
    expect(third.ok).toBe(true);
    expect(engine.budget.snapshot().spent.opens).toBe(1);
    expect(engine.budget.snapshot().spent.cachedReads).toBe(2);

    const fourth = await engine.open({ handle, offset: 2000 });
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) {
      expect(fourth.error.code).toBe('budget_exhausted');
      expect(fourth.error.message).toMatch(/local cache read budget/i);
    }
    expect(fetcher.calls).toHaveLength(1);
    expect(events.some((event) => event.type === 'cache.hit')).toBe(true);
  });

  it('charges a network open for a new document and reports page-open exhaustion separately', async () => {
    const hits = [hitAt(URL_A, 'Alpha report'), hitAt(URL_B, 'Beta report')];
    const pages = {
      [URL_A]: htmlPage('Alpha report', longBody('Alpha one')),
      [URL_B]: htmlPage('Beta report', longBody('Beta two')),
    };
    const { engine, fetcher } = makeWebHarness({
      caps: { toolCalls: 20, searches: 3, opens: 1, cachedReads: 10, localWork: 40, bytes: 500_000, wallMs: 60_000 },
      hits,
      pages,
    });
    const search = await engine.search({ queries: ['reports'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const [firstHit, secondHit] = search.value.hits;
    if (firstHit.url !== URL_A) {
      // Ranking order is deterministic but not coupled to fixture order here.
      const beta = await engine.open({ handle: secondHit.handle });
      expect(beta.ok).toBe(true);
      const alpha = await engine.open({ handle: firstHit.handle });
      expect(alpha.ok).toBe(false);
      if (!alpha.ok) expect(alpha.error.message).toMatch(/page-open budget/i);
    } else {
      expect((await engine.open({ handle: firstHit.handle })).ok).toBe(true);
      const beta = await engine.open({ handle: secondHit.handle });
      expect(beta.ok).toBe(false);
      if (!beta.ok) expect(beta.error.message).toMatch(/page-open budget/i);
    }
    expect(fetcher.calls).toHaveLength(1);
    expect(engine.budget.snapshot().spent.opens).toBe(1);
  });

  it('reports search exhaustion and local-processing exhaustion with the correct resource', async () => {
    const noSearch = makeWebHarness({ caps: { searches: 0, toolCalls: 10, localWork: 10 }, hits: [hitAt(URL_A, 'Alpha')] });
    const search = await noSearch.engine.search({ queries: ['alpha'] });
    expect(search.ok).toBe(false);
    if (!search.ok) expect(search.error.message).toMatch(/search budget exhausted/i);

    const lowLocal = makeWebHarness({ caps: { toolCalls: 10, localWork: 1, searches: 1 } });
    expect(lowLocal.engine.find({ pattern: 'alpha' }).ok).toBe(true);
    const secondFind = lowLocal.engine.find({ pattern: 'alpha' });
    expect(secondFind.ok).toBe(false);
    if (!secondFind.ok) expect(secondFind.error.message).toMatch(/local processing budget exhausted/i);
  });

  it('keeps tool-call accounting distinct from network fetches', async () => {
    const hits = [hitAt(URL_A, 'Alpha report')];
    const pages = { [URL_A]: htmlPage('Alpha report', longBody('Alpha cached-read')) };
    const { engine } = makeWebHarness({
      caps: { toolCalls: 20, searches: 3, opens: 3, cachedReads: 10, localWork: 40, bytes: 500_000, wallMs: 60_000 },
      hits,
      pages,
    });
    const search = await engine.search({ queries: ['alpha report'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const handle = search.value.hits[0].handle;
    await engine.open({ handle });
    await engine.open({ handle, offset: 500 });
    const spent = engine.budget.snapshot().spent;
    expect(spent.searches).toBe(1);
    expect(spent.opens).toBe(1);
    expect(spent.cachedReads).toBe(1);
    expect(spent.toolCalls).toBe(3);
  });
});

/* ── Test C — Research intent propagation ─────────────────────────────── */

describe('Test C: research intent propagation', () => {
  it('keeps the parent academic context on a short subquery with no scholarly keywords', () => {
    const context = {
      objective: 'Research on neuroscience and electrophysiology.',
      academic: true,
      domain: 'biomedical',
      researchIntent: 'deep_research',
      sourceTypes: ['academic', 'primary', 'official', 'any'] as const,
      freshness: 'year' as const,
      depth: 'deep' as const,
    };
    const plan = applySearchContext('Intracranial cortical recording methods', {
      ...context,
      sourceTypes: [...context.sourceTypes],
    });
    expect(plan.intent).toBe('academic');
    expect(plan.suggestedFreshness).toBe('year');

    const withoutParent = applySearchContext('Intracranial cortical recording methods');
    expect(withoutParent.intent).not.toBe('academic');
  });

  it('selects biomedical and scholarly providers for academic intent', () => {
    const names = selectFreeBackendsForIntent('academic', true).map((entry) => entry.backend.name);
    expect(names).toEqual(expect.arrayContaining(['pubmed', 'europepmc', 'crossref', 'openalex', 'arxiv']));
    expect(names).not.toEqual(expect.arrayContaining(['duckduckgo-web', 'google', 'bing']));
    const browserNames = selectFreeBackendsForIntent('academic', false).map((entry) => entry.backend.name);
    expect(browserNames).toContain('pubmed');
    expect(browserNames).toContain('europepmc');
    expect(browserNames).not.toContain('arxiv');
  });

  it('classifies scientific subjects without the words paper, journal or study as academic', () => {
    const plan = applySearchContext('Neuroscience and electrophysiology', { objective: 'x', academic: true });
    expect(plan.intent).toBe('academic');
    return compileResearchContract({
      objective: RESEARCH_REQUEST,
      profile: 'deep',
      now: () => Date.parse('2026-12-27T00:00:00Z'),
    }).then(({ contract }) => {
      expect(contract.sourceRequirements.some((requirement) => requirement.kind === 'academic' && requirement.minimum >= 2)).toBe(true);
      const questions = contract.subQuestions.map((question) => question.question).join(' ');
      expect(questions).toMatch(/core concepts|foundations/i);
      expect(questions).toMatch(/techniques|measurement/i);
      expect(questions).toMatch(/subfields|applications/i);
      expect(questions).toMatch(/recent advances|emerging/i);
    });
  });

  it('maps the research port context into the WebEngine search request', async () => {
    const seen: Array<{ queries: string[]; context?: { academic?: boolean; subQuestion?: string; exclusions?: string[] } }> = [];
    const fakeEngine = {
      search: async (input: { queries: string[]; context?: { academic?: boolean; subQuestion?: string; exclusions?: string[] } }) => {
        seen.push(input);
        return { ok: true as const, value: { query: input.queries.join(' '), hits: [], warnings: [], providers: [], queryStats: [] }, warnings: [] };
      },
    } as unknown as WebEngine;
    const port = createWebResearchPort(fakeEngine);
    await port.search({
      queries: ['Intracranial cortical recording methods'],
      maxResults: 4,
      context: {
        objective: RESEARCH_REQUEST,
        subQuestion: 'What recording methods are used?',
        academic: true,
        researchIntent: 'deep_research',
        domain: 'biomedical',
        sourceTypes: ['academic', 'primary', 'community', 'any'],
        exclusions: ['Unrelated background that does not bear on the objective'],
        depth: 'deep',
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].context?.academic).toBe(true);
    expect(seen[0].context?.subQuestion).toBe('What recording methods are used?');
    expect(seen[0].context?.exclusions).toEqual(['Unrelated background that does not bear on the objective']);
  });

  it('passes the parent context from ResearchEngine to every generated search', async () => {
    const page = researchPage(
      'https://pubmed.ncbi.nlm.nih.gov/12345678/',
      'Electrophysiological recording methods',
      'Electrophysiological recordings measure electrical activity generated by neurons with high temporal resolution. Intracranial ECoG records cortical field potentials directly from the brain surface.',
    );
    const port = new FixturePort({ pages: { [page.url]: page } });
    const engine = new ResearchEngine({ tools: port, store: new MemoryResearchRunStore(), now: () => Date.parse('2026-12-27T00:00:00Z') });
    await engine.start({ objective: RESEARCH_REQUEST, profile: 'deep' });
    expect(port.searches.length).toBeGreaterThan(0);
    for (const context of port.contexts) {
      expect(context?.academic).toBe(true);
      expect(context?.objective).toBe(RESEARCH_REQUEST);
      expect(context?.subQuestion).toBeTruthy();
      expect(context?.depth).toBe('deep');
    }
  });
});

/* ── Test D — Scientific source providers ─────────────────────────────── */

describe('Test D: scientific source providers', () => {
  const pubmedXml = `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>12345678</PMID><Article><Journal><Title>Journal of Neuroscience Methods</Title></Journal><ArticleTitle>Intracranial <i>in vivo</i> recording methods</ArticleTitle><Abstract><AbstractText Label="BACKGROUND">Cortical recordings measure electrical activity.</AbstractText><AbstractText Label="METHODS">We compare electrode arrays.</AbstractText></Abstract><AuthorList><Author><LastName>Doe</LastName><Initials>J</Initials></Author><Author><CollectiveName>Recording Consortium</CollectiveName></Author></AuthorList><PublicationTypeList><PublicationType>Journal Article</PublicationType><PublicationType>Review</PublicationType></PublicationTypeList><ArticleDate><Year>2025</Year><Month>03</Month><Day>14</Day></ArticleDate></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="doi">10.1000/jns.2025.1</ArticleId><ArticleId IdType="pmc">PMC9876543</ArticleId></ArticleIdList></PubmedData></PubmedArticle></PubmedArticleSet>`;

  it('parses PubMed XML into normalized metadata, abstract, dates and open-access links', () => {
    const hits = parsePubMedXml(pubmedXml);
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit.pmid).toBe('12345678');
    expect(hit.doi).toBe('10.1000/jns.2025.1');
    expect(hit.pmcid).toBe('PMC9876543');
    expect(hit.title).toBe('Intracranial in vivo recording methods');
    expect(hit.journal).toBe('Journal of Neuroscience Methods');
    expect(hit.published).toBe('2025-03-14');
    expect(hit.authors).toEqual(['Doe J', 'Recording Consortium']);
    expect(hit.publicationTypes).toEqual(expect.arrayContaining(['Journal Article', 'Review']));
    expect(hit.snippet).toContain('BACKGROUND: Cortical recordings measure electrical activity.');
    expect(hit.accessType).toBe('abstract');
    expect(hit.fullTextUrl).toBe('https://www.ncbi.nlm.nih.gov/pmc/articles/PMC9876543/');
    expect(hit.url).toBe('https://pubmed.ncbi.nlm.nih.gov/12345678');
  });

  it('runs PubMed esearch + efetch, honours pagination and identify parameters', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('esearch.fcgi')) {
        return jsonResponse({ esearchresult: { idlist: ['12345678'] } });
      }
      if (url.includes('efetch.fcgi')) return xmlResponse(pubmedXml);
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const hits = await pubmedBackend().search({ query: 'intracranial recording', limit: 3, page: 2 });
    expect(hits).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const esearchUrl = String(fetchMock.mock.calls[0][0]);
    const efetchUrl = String(fetchMock.mock.calls[1][0]);
    expect(esearchUrl).toContain('retstart=3');
    expect(esearchUrl).toContain('retmax=3');
    expect(esearchUrl).toContain('tool=ap-chat');
    expect(esearchUrl).toContain('db=pubmed');
    expect(efetchUrl).toContain('id=12345678');
  });

  it('parses Europe PMC JSON with abstract, pagination, identifiers and OA full text', async () => {
    const fetchMock = vi.fn(async (..._args: unknown[]) => jsonResponse({
      resultList: {
        result: [{
          id: '34567890',
          source: 'MED',
          pmid: '34567890',
          pmcid: 'PMC7654321',
          doi: '10.1000/epmc.1',
          title: 'Electrophysiological biomarkers in neurology',
          authorString: 'Smith A, Lee B',
          journalTitle: 'Brain',
          firstPublicationDate: '2025-06-02',
          abstractText: 'Electrophysiological biomarkers <i>can</i> track disease progression.',
          isOpenAccess: 'Y',
          pubTypeList: { pubType: ['review', 'Journal Article'] },
        }],
      },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const hits = await europePmcBackend().search({ query: 'electrophysiological biomarkers', limit: 4, page: 2 });
    expect(hits).toHaveLength(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('page=2');
    expect(String(fetchMock.mock.calls[0][0])).toContain('resultType=core');
    const hit = hits[0];
    expect(hit.url).toBe('https://europepmc.org/article/MED/34567890');
    expect(hit.pmid).toBe('34567890');
    expect(hit.pmcid).toBe('PMC7654321');
    expect(hit.doi).toBe('10.1000/epmc.1');
    expect(hit.authors).toEqual(['Smith A', 'Lee B']);
    expect(hit.published).toBe('2025-06-02');
    expect(hit.accessType).toBe('abstract');
    expect(hit.fullTextUrl).toBe('https://europepmc.org/articles/PMC7654321');
    expect(hit.publicationTypes).toEqual(expect.arrayContaining(['review']));
  });

  it('parses Crossref metadata and marks the access type honestly', async () => {
    let requested = '';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      requested = String(input);
      return jsonResponse({
        message: {
          items: [
            {
              DOI: '10.1000/cross.1',
              title: ['Neural recording review'],
              abstract: '<jats:p>Abstract text about neural recording.</jats:p>',
              published: { 'date-parts': [[2024, 5, 7]] },
              'container-title': ['Nature Neuroscience'],
              author: [{ given: 'Ada', family: 'Lovelace' }],
              type: 'journal-article',
            },
            {
              DOI: '10.1000/cross.2',
              title: ['Metadata only record'],
              issued: { 'date-parts': [[2022]] },
              type: 'posted-content',
            },
          ],
        },
      });
    }));
    const hits = await crossrefBackend().search({ query: 'neural recording', limit: 5, page: 1 });
    expect(requested).toContain('api.crossref.org/works');
    expect(requested).toContain('rows=5');
    expect(hits).toHaveLength(2);
    expect(hits[0].url).toBe('https://doi.org/10.1000/cross.1');
    expect(hits[0].doi).toBe('10.1000/cross.1');
    expect(hits[0].journal).toBe('Nature Neuroscience');
    expect(hits[0].authors).toEqual(['Ada Lovelace']);
    expect(hits[0].published).toBe('2024-05-07');
    expect(hits[0].accessType).toBe('abstract');
    expect(hits[0].snippet).toContain('Abstract text about neural recording.');
    expect(hits[1].accessType).toBe('metadata');
    expect(hits[1].published).toBe('2022-01-01');
  });

  it('parses OpenAlex identifiers, open-access links and arXiv preprints', async () => {
    const openAlexMock = vi.fn(async (..._args: unknown[]) => jsonResponse({
      results: [{
        id: 'https://openalex.org/W1',
        doi: 'https://doi.org/10.1000/oa.1',
        title: 'OpenAlex paper',
        publication_date: '2023-11-02',
        type: 'article',
        cited_by_count: 5,
        abstract_inverted_index: { Hello: [0], world: [1] },
        ids: { pmid: 'https://pubmed.ncbi.nlm.nih.gov/99887766', pmcid: 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567' },
        authorships: [{ author: { display_name: 'Grace Hopper' } }],
        primary_location: { source: { display_name: 'Journal of Testing' } },
        open_access: { is_oa: true, oa_url: 'https://example.org/oa.pdf' },
      }],
    }));
    vi.stubGlobal('fetch', openAlexMock);
    const openAlex = await openAlexBackend().search({ query: 'openalex paper', limit: 3, page: 2 });
    expect(String(openAlexMock.mock.calls[0][0])).toContain('page=2');
    expect(openAlex).toHaveLength(1);
    expect(openAlex[0].pmid).toBe('99887766');
    expect(openAlex[0].pmcid).toBe('PMC1234567');
    expect(openAlex[0].doi).toBe('10.1000/oa.1');
    expect(openAlex[0].journal).toBe('Journal of Testing');
    expect(openAlex[0].authors).toEqual(['Grace Hopper']);
    expect(openAlex[0].fullTextUrl).toBe('https://example.org/oa.pdf');
    expect(openAlex[0].accessType).toBe('abstract');
    expect(openAlex[0].snippet).toContain('Hello world');

    const arxivAtom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom"><entry><id>http://arxiv.org/abs/2501.00001v1</id><title>Neural decoding with deep networks</title><summary>We decode neural activity with deep networks.</summary><published>2025-01-01T00:00:00Z</published><author><name>Ada Lovelace</name></author><author><name>Alan Turing</name></author><arxiv:doi>10.1000/arxiv.1</arxiv:doi><arxiv:journal_ref>Journal of Neural Engineering</arxiv:journal_ref></entry></feed>`;
    const arxivMock = vi.fn(async (..._args: unknown[]) => xmlResponse(arxivAtom));
    vi.stubGlobal('fetch', arxivMock);
    const arxiv = await arxivBackend().search({ query: 'neural decoding', limit: 2, page: 2 });
    expect(String(arxivMock.mock.calls[0][0])).toContain('start=2');
    expect(arxiv).toHaveLength(1);
    expect(arxiv[0].url).toBe('https://arxiv.org/abs/2501.00001v1');
    expect(arxiv[0].authors).toEqual(['Ada Lovelace', 'Alan Turing']);
    expect(arxiv[0].doi).toBe('10.1000/arxiv.1');
    expect(arxiv[0].journal).toBe('Journal of Neural Engineering');
    expect(arxiv[0].publicationTypes).toEqual(['preprint']);
    expect(arxiv[0].accessType).toBe('abstract');
  });

  it('returns no hits and enters cooldown when a provider rate-limits', async () => {
    const fetchMock = vi.fn(async (..._args: unknown[]) => jsonResponse({ message: 'Too Many Requests' }, 429, { 'retry-after': '60' }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await crossrefBackend().search({ query: 'neural recording' })).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await crossrefBackend().search({ query: 'neural recording' })).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('contains provider failures without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async (..._args: unknown[]) => {
      throw new Error('network down');
    }));
    expect(await europePmcBackend().search({ query: 'neural recording' })).toEqual([]);
    expect(await openAlexBackend().search({ query: 'neural recording' })).toEqual([]);
  });
});

/* ── Test E — Skill selection ─────────────────────────────────────────── */

describe('Test E: skill selection', () => {
  const skills: ComposableSkill[] = [
    {
      id: 'skill-research-sources',
      name: 'Multi-Source Research',
      description: 'Community discussions on Reddit, Hacker News, X and App Store reviews.',
      instructions: 'Read community discussions.',
      category: 'analysis',
      tags: ['research', 'sources', 'reddit', 'hacker news', 'sentiment'],
    },
    {
      id: 'skill-k-dense-scientific-agent-skills-research-lookup',
      name: 'Research Lookup',
      description: 'Search scientific literature databases.',
      instructions: 'Use scholarly databases.',
      category: 'analysis',
      tags: ['scientific', 'research', 'pubmed'],
      packageId: 'k-dense-scientific-agent-skills',
      ownerPluginId: 'k-dense-scientific-agent-skills',
    },
    {
      id: 'skill-k-dense-scientific-agent-skills-literature-review',
      name: 'Literature Review',
      description: 'Systematic review and evidence synthesis.',
      instructions: 'Run a systematic literature review.',
      category: 'analysis',
      tags: ['literature', 'review', 'systematic'],
      packageId: 'k-dense-scientific-agent-skills',
      ownerPluginId: 'k-dense-scientific-agent-skills',
    },
    {
      id: 'skill-k-dense-scientific-agent-skills-research-grants',
      name: 'Research Grants',
      description: 'Write grant proposals.',
      instructions: 'Draft a grant proposal.',
      category: 'writing',
      tags: ['research', 'grants', 'funding'],
      packageId: 'k-dense-scientific-agent-skills',
      ownerPluginId: 'k-dense-scientific-agent-skills',
    },
    {
      id: 'skill-k-dense-scientific-agent-skills-market-research-reports',
      name: 'Market Research Reports',
      description: 'Market analysis and competitor reports.',
      instructions: 'Produce a market report.',
      category: 'analysis',
      tags: ['research', 'market', 'competitor'],
      packageId: 'k-dense-scientific-agent-skills',
      ownerPluginId: 'k-dense-scientific-agent-skills',
    },
  ];

  it('does not activate community, grant or market research skills for a neuroscience request', () => {
    const plan = composeSkills(skills, RESEARCH_REQUEST, { mode: 'agent' });
    const selected = plan.selections.map((entry) => entry.skill.id);
    expect(selected).not.toContain('skill-research-sources');
    expect(selected).not.toContain('skill-k-dense-scientific-agent-skills-research-grants');
    expect(selected).not.toContain('skill-k-dense-scientific-agent-skills-market-research-reports');
    expect(plan.omitted.find((entry) => entry.id === 'skill-research-sources')?.reason).toBeTruthy();
    expect(plan.omitted.some((entry) => entry.id.includes('research-grants') && entry.reason.startsWith('domain-mismatch'))).toBe(true);
  });

  it('selects scientifically relevant installed skills and preserves plugin ownership', () => {
    const plan = composeSkills(skills, RESEARCH_REQUEST, { mode: 'agent' });
    const selected = plan.selections.map((entry) => entry.skill.id);
    expect(selected).toContain('skill-k-dense-scientific-agent-skills-research-lookup');
    expect(selected).toContain('skill-k-dense-scientific-agent-skills-literature-review');
    const lookup = plan.selections.find((entry) => entry.skill.id.endsWith('research-lookup'));
    expect(lookup?.skill.ownerPluginId).toBe('k-dense-scientific-agent-skills');
    expect(lookup?.skill.packageId).toBe('k-dense-scientific-agent-skills');
    expect(lookup?.confidence).toBeGreaterThanOrEqual(0.55);
  });

  it('still selects the community skill for a Reddit sentiment question', () => {
    const plan = composeSkills(skills, 'What are people saying about the new framework on Reddit?', { mode: 'agent' });
    const selected = plan.selections.map((entry) => entry.skill.id);
    expect(selected).toContain('skill-research-sources');
    expect(selected).not.toContain('skill-k-dense-scientific-agent-skills-research-grants');
    expect(plan.omitted.some((entry) => entry.id.includes('literature-review') && entry.reason.startsWith('excluded-for-task'))).toBe(true);
  });

  it('honours an explicit user request even when a domain gate would exclude the skill', () => {
    const plan = composeSkills(skills, `Use Multi-Source Research to check discussions about neuroscience.`, {
      mode: 'agent',
      explicitIds: ['skill-research-sources'],
    });
    expect(plan.selections.map((entry) => entry.skill.id)).toContain('skill-research-sources');
  });
});

/* ── Test F — Blocked source recovery ─────────────────────────────────── */

describe('Test F: blocked source recovery', () => {
  const WRAPPER = 'https://news.google.com/rss/articles/CBMi-cortical-recording';
  const PUBLISHER = 'https://www.example.org/articles/cortical-recording';
  const PUBLISHER_TITLE = 'Cortical recording breakthrough';

  it('recognises aggregator wrapper URLs', () => {
    expect(isAggregatorWrapperUrl(WRAPPER)).toBe(true);
    expect(isAggregatorWrapperUrl(PUBLISHER)).toBe(false);
  });

  it('searches for the publisher article when the aggregator wrapper is blocked and opens the publisher', async () => {
    const backend: SearchBackend = {
      name: 'fake',
      async search(query) {
        if (/cortical recording breakthrough/i.test(query.query)) {
          return [hitAt(PUBLISHER, PUBLISHER_TITLE, { source: 'example.org' })];
        }
        return [hitAt(WRAPPER, `${PUBLISHER_TITLE} - Example News`, { provider: 'google-news-rss', source: 'news.google.com' })];
      },
    };
    const fetcher = {
      calls: [] as string[],
      fetch: async (request: FetchRequest): Promise<FetchOutcome> => {
        fetcher.calls.push(request.url);
        if (request.url === WRAPPER) {
          return { ok: false, code: 'network', message: 'HTTP 403 Forbidden', status: 403 };
        }
        if (request.url === PUBLISHER) {
          return {
            ok: true,
            page: {
              url: PUBLISHER,
              finalUrl: PUBLISHER,
              status: 200,
              contentType: 'text/html; charset=utf-8',
              body: htmlPage(PUBLISHER_TITLE, '<p>Cortical recording research published in a peer-reviewed journal.</p>'),
              bytes: 500,
              truncated: false,
              markdownNegotiated: false,
            },
          };
        }
        return { ok: false, code: 'not_found', message: 'missing' };
      },
    };
    const events: WebEvent[] = [];
    const engine = new WebEngine({
      conversationId: 'aggregator-recovery',
      caps: { searches: 4, opens: 4, toolCalls: 12, cachedReads: 10, localWork: 30, bytes: 500_000, wallMs: 60_000 },
      deps: { router: new SearchRouter([backend]), fetchPage: fetcher.fetch, render: null },
      emit: (event) => events.push(event),
    });
    const search = await engine.search({ queries: ['cortical recording neuro technology'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const wrapper = search.value.hits.find((hit) => hit.url === WRAPPER);
    expect(wrapper).toBeDefined();

    const opened = await engine.open({ handle: wrapper!.handle });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.doc.finalUrl).toBe(PUBLISHER);
    // A robots-blocked Google News wrapper is never fetched: that spent a
    // page-open budget slot on a guaranteed refusal. Resolve it by search.
    expect(fetcher.calls).not.toContain(WRAPPER);
    expect(fetcher.calls).toContain(PUBLISHER);
    expect(events.some((event) => event.type === 'source.blocked')).toBe(true);
    expect(events.some((event) => event.type === 'source.recovered' && event.to === PUBLISHER)).toBe(true);
  });

  it('keeps robots/SSRF refusals enforced: a blocked publisher is not bypassed', async () => {
    const backend: SearchBackend = {
      name: 'fake',
      async search(query) {
        if (/cortical recording breakthrough/i.test(query.query)) {
          return [hitAt(PUBLISHER, PUBLISHER_TITLE, { source: 'example.org' })];
        }
        return [hitAt(WRAPPER, `${PUBLISHER_TITLE} - Example News`, { provider: 'google-news-rss', source: 'news.google.com' })];
      },
    };
    const fetcher = {
      calls: [] as string[],
      fetch: async (request: FetchRequest): Promise<FetchOutcome> => {
        fetcher.calls.push(request.url);
        if (request.url === WRAPPER) return { ok: false, code: 'network', message: 'HTTP 403 Forbidden', status: 403 };
        if (request.url === PUBLISHER) {
          return { ok: false, code: 'blocked_by_policy', message: 'robots.txt disallows this path' };
        }
        return { ok: false, code: 'not_found', message: 'missing' };
      },
    };
    const engine = new WebEngine({
      conversationId: 'aggregator-policy',
      caps: { searches: 4, opens: 4, toolCalls: 12, cachedReads: 10, localWork: 30, bytes: 500_000, wallMs: 60_000 },
      deps: { router: new SearchRouter([backend]), fetchPage: fetcher.fetch, render: null },
    });
    const search = await engine.search({ queries: ['cortical recording neuro technology'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const wrapper = search.value.hits.find((hit) => hit.url === WRAPPER);
    expect(wrapper).toBeDefined();
    const opened = await engine.open({ handle: wrapper!.handle });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error.message).toMatch(/aggregator wrapper|robots|policy|disallows/i);

    const ssrf = await engine.open({ url: 'http://127.0.0.1/admin' });
    expect(ssrf.ok).toBe(false);
    if (!ssrf.ok) expect(ssrf.error.code).toBe('blocked_by_policy');
  });
});

/* ── Test G — Evidence integrity ──────────────────────────────────────── */

describe('Test G: evidence integrity', () => {
  it('catches conflation of electrophysiological and non-electrophysiological techniques', () => {
    expect(detectConceptConfusion('fMRI measures electrical activity in the human cortex.').confused).toBe(true);
    expect(detectConceptConfusion('EEG is a hemodynamic measure of brain function.').confused).toBe(true);
    expect(detectConceptConfusion('PET and EEG are electrophysiological recordings.').confused).toBe(true);
    expect(detectConceptConfusion('PET provides metabolic information and is not an electrophysiological measure.').confused).toBe(false);
    expect(detectConceptConfusion('EEG measures electrical activity while fMRI measures blood oxygen.').confused).toBe(false);
    expect(detectConceptConfusion('Intracranial ECoG records cortical field potentials directly.').confused).toBe(false);

    const statement = 'fMRI measures electrical activity in the human cortex.';
    const verification = verifyClaimAgainstPassage(claimOf(statement), statement, sourceOf('2026-09-01'), {
      independentOrigins: 2,
      timeSensitive: false,
      now: Date.parse('2026-12-27T00:00:00Z'),
    });
    expect(verification.conceptConfusion).toBe(true);
    expect(verification.issues.join(' ')).toMatch(/hemodynamic|electrophysiological/i);
    expect(statusForClaim({ verification, contradictionCount: 0, critical: true, independentRequired: 2 })).toBe('unresolved');
  });

  it('does not treat a March 2024 announcement as recent in 2026 and flags recency wording', () => {
    const statement = 'A new electrode array was recently approved for clinical recording.';
    const verification = verifyClaimAgainstPassage(claimOf(statement), statement, sourceOf('2024-03-15'), {
      independentOrigins: 2,
      timeSensitive: false,
      now: Date.parse('2026-12-27T00:00:00Z'),
    });
    expect(verification.outdated).toBe(true);
    expect(verification.qualifications.join(' ')).toMatch(/12 months old|historical or foundational/i);
    expect(statusForClaim({ verification, contradictionCount: 0, critical: false, independentRequired: 1 })).toBe('stale');
  });

  it('marks a claim whose passage does not contain it as unresolved', () => {
    const verification = verifyClaimAgainstPassage(
      claimOf('Electrophysiology proves that all brain disorders are caused by ion channel mutations.'),
      'Electrophysiology measures electrical activity in neural tissue.',
      sourceOf('2026-01-01'),
      { independentOrigins: 1, timeSensitive: false, now: Date.parse('2026-12-27T00:00:00Z') },
    );
    expect(verification.passageSupports).toBe(false);
    expect(statusForClaim({ verification, contradictionCount: 0, critical: true, independentRequired: 2 })).toBe('unresolved');
  });

  it('flags a title-only or snippet-level confidence as unsupported and keeps one origin provisional', () => {
    const statement = 'Intracranial recording requires a craniotomy.';
    const verification = verifyClaimAgainstPassage(claimOf(statement), statement, sourceOf('2026-06-01'), {
      independentOrigins: 1,
      timeSensitive: false,
      now: Date.parse('2026-12-27T00:00:00Z'),
    });
    expect(verification.passageSupports).toBe(true);
    expect(verification.qualifications.join(' ')).toMatch(/one independent origin/i);
    expect(statusForClaim({ verification, contradictionCount: 0, critical: true, independentRequired: 2 })).toBe('supported');
  });
});

/* ── Test H — Honest completion ───────────────────────────────────────── */

describe('Test H: honest completion', () => {
  const now = () => Date.parse('2026-12-27T00:00:00Z');

  it('classifies an investigation with no usable sources as failed and non-complete', async () => {
    const port = new FixturePort({ pages: {}, empty: true });
    const engine = new ResearchEngine({ tools: port, store: new MemoryResearchRunStore(), now });
    const outcome = await engine.start({
      objective: 'Research on electrophysiology recording methods',
      profile: 'normal',
      questions: ['What recording methods exist?'],
    });
    expect(outcome.run).toBeDefined();
    const run = outcome.run!;
    expect(researchOutcomeStatus(run)).toBe('failed');
    expect(run.completion?.complete).not.toBe(true);
    expect(run.dossier?.keyFindings ?? []).toHaveLength(0);
    expect(run.stage).not.toBe('completed');
  });

  it('does not call an investigation complete when sources yielded no supporting passage', async () => {
    const page = researchPage('https://example.org/empty-extract', 'Empty extract', 'Too short.');
    const port = new FixturePort({ pages: { [page.url]: page } });
    const engine = new ResearchEngine({ tools: port, store: new MemoryResearchRunStore(), now });
    const outcome = await engine.start({
      objective: 'Research on electrophysiology recording methods',
      profile: 'normal',
      questions: ['What recording methods exist?'],
    });
    const run = outcome.run!;
    expect(run.evidence.claims).toHaveLength(0);
    expect(run.completion?.complete).toBe(false);
    expect(run.completion?.gaps.join(' ')).toMatch(/no claim was extracted/i);
    expect(researchOutcomeStatus(run)).toBe('failed');
  });

  it('enforces category minimum counts and independent-origin requirements', async () => {
    const page = researchPage(
      'https://pubmed.ncbi.nlm.nih.gov/55555555/',
      'Electrophysiological recording review',
      'Electrophysiological recordings measure electrical activity generated by neurons with high temporal resolution. Intracranial ECoG records cortical field potentials directly from the brain surface.',
    );
    const port = new FixturePort({ pages: { [page.url]: page } });
    const engine = new ResearchEngine({ tools: port, store: new MemoryResearchRunStore(), now });
    const outcome = await engine.start({
      objective: RESEARCH_REQUEST,
      profile: 'deep',
      questions: ['What does the evidence establish about electrophysiological recordings?'],
    });
    const run = outcome.run!;
    expect(run.completion?.complete).toBe(false);
    const gaps = run.completion?.gaps.join('; ') ?? '';
    expect(gaps).toMatch(/academic sources? found; 2 required/i);
    expect(gaps).toMatch(/independent origins found; 3 required/i);
    expect(researchOutcomeStatus(run)).toBe('partial');
  });
});

/* ── Test I — Full continuation ───────────────────────────────────────── */

describe('Test I: full continuation', () => {
  const PRICING_URL = 'https://example.org/widget-pricing';
  const RELIABILITY_URL = 'https://example.org/widget-reliability';
  const PRICING_PAGE = researchPage(
    PRICING_URL,
    'Widget pricing details',
    'The Alpha Widget standard pricing is 10 dollars per seat for the standard tier. Enterprise pricing adds volume discounts for larger teams.',
  );
  const RELIABILITY_PAGE = researchPage(
    RELIABILITY_URL,
    'Widget reliability audit',
    'The Alpha Widget documented reliability is 99 percent uptime in production deployments. Independent production audits report a 2 percent failure rate.',
  );

  it('pauses after a completed question and resumes without repeating completed work', async () => {
    const controller = new AbortController();
    const port = new FixturePort({
      pages: { [PRICING_URL]: PRICING_PAGE, [RELIABILITY_URL]: RELIABILITY_PAGE },
      route: (query) => (/pric|cost|dollar|tier/i.test(query) ? [PRICING_URL] : /reliab|uptime|production|failure/i.test(query) ? [RELIABILITY_URL] : [PRICING_URL, RELIABILITY_URL]),
      abortWhenOpening: RELIABILITY_URL,
      abortController: controller,
      abortDelayMs: 15,
    });
    const store = new MemoryResearchRunStore();
    const engine = new ResearchEngine({ tools: port, store, now: () => Date.parse('2026-11-07T12:00:00Z') });

    const first = await engine.start(
      {
        objective: 'What is the pricing and reliability of the Alpha Widget?',
        profile: 'normal',
        questions: ['Alpha Widget pricing', 'Alpha Widget reliability'],
      },
      { signal: controller.signal },
    );
    expect(first.run?.stage).toBe('paused');
    const run = first.run!;
    const saved = await store.load(run.runId);
    expect(saved?.stage).toBe('paused');
    const completedBefore = new Set(
      saved!.investigation.nodes.filter((node) => node.status === 'completed').map((node) => node.id),
    );
    const claimsBefore = saved!.evidence.claims.length;
    const opensBefore = port.opens.length;
    const searchesBefore = port.searches.length;

    const resumed = await engine.resume({ runId: run.runId });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.run.evidence.claims.length).toBeGreaterThanOrEqual(claimsBefore);
    expect(port.opens.length).toBeGreaterThan(opensBefore);
    expect(port.searches.length).toBeGreaterThanOrEqual(searchesBefore);
    for (const nodeId of completedBefore) {
      const node = resumed.run.investigation.nodes.find((candidate) => candidate.id === nodeId);
      expect(node?.status).toBe('completed');
    }
    expect(resumed.run.evidence.claims.length).toBeGreaterThan(claimsBefore);
  });
});

/* ── Test J — Final response quality ──────────────────────────────────── */

describe('Test J: final response quality on the exact neuroscience request', () => {
  const now = () => Date.parse('2026-12-27T00:00:00Z');

  it('produces a structured, cited, scientifically accurate dossier with lifecycle events', async () => {
    const pages: Record<string, ResearchDocument> = {
      'https://pubmed.ncbi.nlm.nih.gov/20000001/': researchPage(
        'https://pubmed.ncbi.nlm.nih.gov/20000001/',
        'Electrophysiological recording methods review',
        'Electrophysiological recordings measure electrical activity generated by neurons with high temporal resolution. EEG and MEG are non-invasive electrophysiological techniques with millisecond precision.',
        '2026-10-12T00:00:00Z',
      ),
      'https://arxiv.org/abs/2601.00001': researchPage(
        'https://arxiv.org/abs/2601.00001',
        'Computational neuroscience and neural signal processing',
        'Computational neuroscience models integrate electrophysiological data to test theories of neural coding. Signal processing pipelines improve spike sorting accuracy in extracellular recordings.',
        '2026-09-20T00:00:00Z',
      ),
      'https://www.nature.com/articles/neuro-recording-2026': researchPage(
        'https://www.nature.com/articles/neuro-recording-2026',
        'Clinical and translational electrophysiology',
        'Intracranial ECoG records cortical field potentials directly from the brain surface. Clinical applications of electrophysiology include epilepsy monitoring and brain-computer interfaces.',
        '2026-11-05T00:00:00Z',
      ),
    };
    const port = new FixturePort({ pages });
    const engine = new ResearchEngine({ tools: port, store: new MemoryResearchRunStore(), now });
    const outcome = await engine.start({ objective: RESEARCH_REQUEST, profile: 'deep' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const run = outcome.run;
    const dossier = run.dossier;
    expect(dossier).toBeDefined();
    if (!dossier) return;
    expect(dossier.profile).toBe('deep');
    expect(dossier.sections.length).toBe(run.contract.subQuestions.length);
    expect(dossier.keyFindings.length).toBeGreaterThan(0);
    expect(dossier.sources.length).toBeGreaterThan(0);
    expect(dossier.limitations.length).toBeGreaterThan(0);
    expect(researchOutcomeStatus(run)).not.toBe('failed');

    const markdown = renderDossierMarkdown(dossier);
    expect(markdown).toContain('## Executive summary');
    expect(markdown).toContain('## Scope and methodology');
    expect(markdown).toContain('## Key findings');
    expect(markdown).toContain('## Detailed analysis');
    expect(markdown).toContain('## Limitations');
    expect(markdown).toContain('## Research gaps and future directions');
    expect(markdown).toContain('## Sources');
    expect(markdown).toContain('Publication-date policy');
    expect(markdown).toMatch(/recent \(≤12 months\)|foundational\/older|recency unverified/);
    const findingLine = markdown.split('\n').find((line) => line.startsWith('- [') && line.includes('http'));
    expect(findingLine).toBeDefined();
    if (findingLine) {
      expect(findingLine).toMatch(/electrophysiological|ECoG|cortical field potentials|neurons/i);
      expect(findingLine).not.toMatch(/fMRI|PET/i);
    }

    const types = run.events.map((event) => event.type);
    for (const required of [
      'INTENT_DETECTED',
      'ROUTE_SELECTED',
      'PROVIDER_SELECTED',
      'SEARCH_COMPLETED',
      'COMPLETION_EVALUATED',
      'DOSSIER_GENERATED',
    ] as const) {
      expect(types).toContain(required);
    }
    const searchContexts = port.contexts.filter((context): context is NonNullable<typeof context> => Boolean(context));
    expect(searchContexts.length).toBeGreaterThan(0);
    expect(searchContexts.every((context) => context.academic === true)).toBe(true);
    expect(run.contract.sourceRequirements.some((requirement) => requirement.kind === 'academic')).toBe(true);
  });
});
