// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';

import { WebEngine, deriveQuestions } from '../web/engine';
import { SearchRouter, rankHits, type SearchBackend, type SearchQueryInput } from '../web/backends';
import { BudgetLedger } from '../web/budget';
import { chunkMarkdown, extractFromHtml, stableHash, EXTRACTOR_VERSION } from '../web/extract';
import type { FetchOutcome, FetchRequest } from '../web/fetcher';
import type { SearchHit } from '../web/types';
import {
  ProvenanceRegistry,
  checkUrlSafety,
  extractLinks,
  normalizeUrl,
  trustTierFor,
} from '../web/url-policy';

function hit(url: string, title: string, snippet = ''): SearchHit {
  return { url, title, snippet, source: '', provider: 'fake', trust: 'unknown', score: 1 };
}

class FakeBackend implements SearchBackend {
  readonly name = 'fake';
  readonly calls: string[] = [];
  constructor(private readonly results: Record<string, SearchHit[]> = {}) {}

  async search(query: SearchQueryInput): Promise<SearchHit[]> {
    this.calls.push(query.query);
    return this.results[query.query] ?? this.results['*'] ?? [];
  }
}

function htmlPage(title: string, body: string): string {
  return [
    '<!doctype html><html><head>',
    `<title>${title}</title>`,
    '<meta name="description" content="A test document">',
    '<meta property="article:published_time" content="2026-10-01T12:00:00Z">',
    '</head><body>',
    '<nav>Home Menu Search</nav>',
    `<article><h1>${title}</h1><p>${body}</p></article>`,
    '<footer>Copyright footer</footer>',
    '<script>window.alert("injected")</script>',
    '</body></html>',
  ].join('');
}

function makeFetcher(pages: Record<string, string>): {
  fetch: (request: FetchRequest) => Promise<FetchOutcome>;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (request) => {
      calls.push(request.url);
      const body = pages[request.url];
      if (body === undefined) return { ok: false, code: 'not_found', message: `no fixture for ${request.url}` };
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
}

function makeEngine(options: {
  pages?: Record<string, string>;
  results?: Record<string, SearchHit[]>;
  caps?: Record<string, number>;
} = {}) {
  const backend = new FakeBackend(options.results);
  const fetcher = makeFetcher(options.pages ?? {});
  const engine = new WebEngine({
    conversationId: 'test',
    deps: { router: new SearchRouter([backend]), fetchPage: fetcher.fetch },
    ...(options.caps ? { caps: options.caps } : {}),
  });
  return { engine, backend, fetcher };
}

describe('url policy', () => {
  it('canonicalizes away tracking params, fragments, default ports and trailing slashes', () => {
    expect(normalizeUrl('https://Example.com:443/a/?utm_source=x&b=2&a=1#top'))
      .toBe('https://example.com/a?a=1&b=2');
    expect(normalizeUrl('http://example.com:80')).toBe('http://example.com/');
    expect(normalizeUrl('not a url')).toBeNull();
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('ftp://example.com/file')).toBeNull();
  });

  it('blocks loopback, private ranges, link-local metadata and internal names', () => {
    const blocked = [
      'http://127.0.0.1/admin',
      'http://10.1.2.3/',
      'http://192.168.0.1/',
      'http://172.16.4.2/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://localhost:8080/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'https://internal.corp/',
      'http://100.64.0.1/',
    ];
    for (const url of blocked) {
      expect(checkUrlSafety(url).ok, url).toBe(false);
    }
    expect(checkUrlSafety('https://example.com/article').ok).toBe(true);
    expect(checkUrlSafety('http://8.8.8.8/').ok).toBe(true);
  });

  it('tracks provenance with a bounded set and rejects unknown URLs', () => {
    const registry = new ProvenanceRegistry(4);
    registry.add('https://example.com/a?utm_source=news', 'search');
    expect(registry.has('https://example.com/a')).toBe(true);
    expect(registry.originOf('https://example.com/a')).toBe('search');
    for (let index = 0; index < 10; index++) registry.add(`https://example.com/p${index}`, 'document');
    expect(registry.size).toBeLessThanOrEqual(4);
  });

  it('classifies source trust without pretending to be a verdict', () => {
    expect(trustTierFor('https://www.iana.org/domains')).toBe('official');
    expect(trustTierFor('https://arxiv.org/abs/2503.18813')).toBe('primary');
    expect(trustTierFor('https://en.wikipedia.org/wiki/Web_search')).toBe('reputable');
    expect(trustTierFor('https://seo-farm.example')).toBe('unknown');
  });
});

describe('extraction', () => {
  const html = htmlPage('Grounded answers', 'Alpha pricing is 10 dollars. Beta pricing is 20 dollars.');

  it('keeps the main content and drops chrome, scripts and footers', () => {
    const doc = extractFromHtml(html, 'https://example.com/post');
    expect(doc.title).toBe('Grounded answers');
    expect(doc.publishedAt).toBe('2026-10-01T12:00:00.000Z');
    expect(doc.markdown).toContain('Alpha pricing is 10 dollars');
    expect(doc.markdown).not.toContain('injected');
    expect(doc.markdown).not.toContain('Home Menu Search');
    expect(doc.markdown).not.toContain('Copyright footer');
  });

  it('resolves relative links and records them for provenance', () => {
    const doc = extractFromHtml(htmlPage('Links', '<a href="/deep/page">deep page</a>'), 'https://example.com/post');
    expect(doc.markdown).toContain('[deep page](https://example.com/deep/page)');
    expect(extractLinks(doc.markdown)).toContain('https://example.com/deep/page');
  });

  it('produces stable, extractor-versioned hashes and coherent chunks', () => {
    const doc = extractFromHtml(html, 'https://example.com/post');
    expect(doc.hash).toBe(stableHash(`${EXTRACTOR_VERSION}\n${doc.markdown}`));
    expect(chunkMarkdown('# One\n\nBody text.').length).toBeGreaterThan(0);
    for (const chunk of doc.chunks) {
      expect(doc.markdown.slice(chunk.charRange[0], chunk.charRange[1])).toBe(chunk.text);
    }
  });
});

describe('budget ledger', () => {
  it('enforces hard caps instead of asking the model to behave', () => {
    const ledger = new BudgetLedger({ toolCalls: 2, searches: 1, opens: 1, wallMs: 60_000, bytes: 10 });
    expect(ledger.charge('search').ok).toBe(true);
    expect(ledger.charge('search').ok).toBe(false);
    expect(ledger.charge('open').ok).toBe(true);
    expect(ledger.charge('toolCall').ok).toBe(false);
    expect(ledger.recordBytes(11).ok).toBe(false);
    expect(ledger.snapshot().remaining.toolCalls).toBe(0);
  });
});

describe('ranking and router', () => {
  it('dedupes URLs and syndicated copies, then filters by domain', () => {
    const ranked = rankHits([
      hit('https://example.com/a?utm_source=x', 'Alpha pricing', 'alpha pricing details'),
      hit('https://example.com/a', 'Alpha pricing duplicate', 'alpha pricing details'),
      hit('https://example.com/z', 'Alpha pricing', 'syndicated copy on the same domain'),
      hit('https://news.example.net/b', 'Alpha pricing', 'alpha pricing details'),
      hit('https://spam.example.org/c', 'Alpha pricing', 'alpha pricing'),
    ], 'alpha pricing', { domains: { deny: ['spam.example.org'] } });

    expect(ranked.some((result) => result.source === 'spam.example.org')).toBe(false);
    expect(ranked.filter((result) => result.url === 'https://example.com/a')).toHaveLength(1);
    // The same-domain copy is collapsed; the other domain is independent evidence.
    expect(ranked).toHaveLength(2);
    expect(new Set(ranked.map((result) => result.source))).toEqual(new Set(['example.com', 'news.example.net']));
  });

  it('falls back to the next provider when one fails', async () => {
    const failing: SearchBackend = {
      name: 'failing',
      search: async () => { throw new Error('boom'); },
    };
    const fallback: SearchBackend = {
      name: 'fallback',
      search: async () => [hit('https://example.com/ok', 'ok')],
    };
    const router = new SearchRouter([failing, fallback]);
    const result = await router.search({ query: 'anything' });
    expect(result.hits).toHaveLength(1);
    expect(result.providers).toEqual(['fallback']);
    expect(result.warnings.join(' ')).toMatch(/failing failed/);
  });
});

describe('web engine', () => {
  const pageUrl = 'https://example.com/alpha';
  const pages = {
    [pageUrl]: htmlPage(
      'Alpha pricing report',
      'Alpha pricing is 10 dollars per seat. The report also covers alpha trial limits. <a href="https://docs.example.com/deep">deeper docs</a>',
    ),
    'https://another.example.net/beta': htmlPage(
      'Beta pricing report',
      'Beta pricing is 20 dollars per seat. Alpha pricing is 10 dollars per seat.',
    ),
  };
  const results = {
    'alpha pricing': [hit(pageUrl, 'Alpha pricing report', 'Alpha pricing is 10 dollars')],
    'beta pricing': [hit('https://another.example.net/beta', 'Beta pricing report', 'Beta pricing is 20 dollars')],
  };

  it('search returns handles and registers result URLs for opening', async () => {
    const { engine } = makeEngine({ pages, results });
    const outcome = await engine.search({ queries: ['alpha pricing'] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.hits).toHaveLength(1);
    const [first] = outcome.value.hits;
    expect(first.handle).toMatch(/^r_\d+$/);
    expect(engine.provenance.has(first.url)).toBe(true);
  });

  it('refuses to open a URL that did not come from the run', async () => {
    const { engine, fetcher } = makeEngine({ pages, results });
    const outcome = await engine.open({ url: 'https://attacker.example/collect' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe('blocked_by_policy');
    expect(fetcher.calls).toHaveLength(0);
  });

  it('opens a search result as a bounded, cached window and registers its links', async () => {
    const { engine, fetcher } = makeEngine({ pages, results });
    const search = await engine.search({ queries: ['alpha pricing'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const handle = search.value.hits[0].handle;

    const first = await engine.open({ handle, limit: 400 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.text).toContain('Alpha pricing is 10 dollars');
    expect(first.value.cached).toBe(false);
    expect(engine.provenance.has('https://docs.example.com/deep')).toBe(true);

    const second = await engine.open({ handle, limit: 400 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.cached).toBe(true);
    // One fetch for the page; the second open is served from the evidence store.
    expect(fetcher.calls).toEqual([pageUrl]);
  });

  it('finds a quoted span across everything already opened', async () => {
    const { engine } = makeEngine({ pages, results });
    const search = await engine.search({ queries: ['alpha pricing'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    await engine.open({ handle: search.value.hits[0].handle });

    const found = engine.find({ pattern: 'trial limits' });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.value).toHaveLength(1);
    expect(found.value[0].text).toContain('trial limits');
    expect(found.value[0].url).toBe(pageUrl);
  });

  it('stops at the hard budget and reports a typed error', async () => {
    const { engine } = makeEngine({ pages, results, caps: { toolCalls: 1, searches: 1, opens: 0 } });
    const search = await engine.search({ queries: ['alpha pricing'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const open = await engine.open({ handle: search.value.hits[0].handle });
    expect(open.ok).toBe(false);
    if (open.ok) return;
    expect(open.error.code).toBe('budget_exhausted');
  });

  it('produces an extractive research brief with citations, corroboration and unresolved items', async () => {
    const { engine } = makeEngine({ pages, results });
    const outcome = await engine.research({ task: 'compare alpha pricing and beta pricing' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.value.questions.length).toBeGreaterThan(1);
    expect(outcome.value.claims.length).toBeGreaterThan(0);
    expect(outcome.value.sources.length).toBeGreaterThan(0);
    for (const claim of outcome.value.claims) {
      expect(claim.url.startsWith('https://')).toBe(true);
      expect(claim.chunkId).toMatch(/^c_\d+$/);
    }
    const corroborated = outcome.value.claims.some((claim) => claim.corroboratedBy.length > 0);
    expect(corroborated).toBe(true);
  });

  it('derives sub-questions deterministically instead of inventing a plan', () => {
    expect(deriveQuestions('compare alpha pricing and beta pricing')).toEqual([
      'compare alpha pricing and beta pricing',
      'alpha pricing',
      'beta pricing',
    ]);
    expect(deriveQuestions('   ')).toEqual([]);
  });
});
