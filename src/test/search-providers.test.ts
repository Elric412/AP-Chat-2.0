// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bingRssBackend,
  googleNewsRssBackend,
  mdnSearchBackend,
  npmRegistryBackend,
  openAlexBackend,
  pypiBackend,
  stackExchangeBackend,
  selectFreeBackendsForIntent,
} from '../web/free-backends';
import { classifySearchIntent } from '../web/query-intelligence';
import type { SearchIntent } from '../web/query-intelligence';

/**
 * Offline provider tests. `fetch` is stubbed for every call; no test opens a
 * socket, and the fixtures are the shapes the public APIs actually document.
 */

const INTENTS: SearchIntent[] = ['news', 'academic', 'code', 'package', 'reference', 'comparison', 'general'];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('query classification', () => {
  it('routes version questions to the registries instead of news', () => {
    expect(classifySearchIntent('latest stable Node.js version').intent).toBe('package');
    expect(classifySearchIntent('which version of requests should I use').intent).toBe('package');
    expect(classifySearchIntent('npm install zod').intent).toBe('package');
  });

  it('leaves the other intents alone', () => {
    expect(classifySearchIntent('latest arXiv paper on sparse attention').intent).toBe('academic');
    expect(classifySearchIntent('TypeScript React error boundary documentation').intent).toBe('code');
    expect(classifySearchIntent('who is the CEO of Anthropic?').intent).toBe('reference');
    expect(classifySearchIntent('compare PostgreSQL vs DuckDB').intent).toBe('comparison');
    expect(classifySearchIntent('breaking news on the tariff vote').intent).toBe('news');
  });
});

describe('backend selection', () => {
  it('sends package intent to npm and PyPI', () => {
    const names = selectFreeBackendsForIntent('package', true).map((entry) => entry.backend.name);
    expect(names).toContain('npm');
    expect(names).toContain('pypi');
  });

  it('never selects an HTML result-page scraper', () => {
    for (const intent of INTENTS) {
      for (const server of [true, false]) {
        const names = selectFreeBackendsForIntent(intent, server).map((entry) => entry.backend.name);
        expect(names, `${intent}/${server}`).not.toContain('duckduckgo-web');
        expect(names, `${intent}/${server}`).not.toContain('google');
        expect(names, `${intent}/${server}`).not.toContain('bing');
      }
    }
  });

  it('weights registry data above a generic encyclopedia page for package intent', () => {
    const weights = new Map(
      selectFreeBackendsForIntent('package', true).map((entry) => [entry.backend.name, entry.weight]),
    );
    expect(weights.get('npm')!).toBeGreaterThan(weights.get('wikipedia')!);
    expect(weights.get('pypi')!).toBeGreaterThan(weights.get('wikipedia')!);
  });
});

describe('npm provider', () => {
  it('parses registry results and identifies itself honestly', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      objects: [
        {
          package: {
            name: 'zod',
            version: '4.1.0',
            description: 'TypeScript-first schema validation',
            date: '2026-10-01T00:00:00.000Z',
            links: { npm: 'https://www.npmjs.com/package/zod' },
          },
        },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const hits = await npmRegistryBackend().search({ query: 'zod', limit: 3 });

    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe('https://www.npmjs.com/package/zod');
    expect(hits[0].title).toContain('4.1.0');
    expect(hits[0].provider).toBe('npm');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('registry.npmjs.org/-/v1/search');
    expect((init.headers as Record<string, string>)['User-Agent']).toMatch(/^BYOKChatBot\//);
  });

  it('returns nothing when the registry fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })));
    expect(await npmRegistryBackend().search({ query: 'zod' })).toEqual([]);
  });
});

describe('PyPI provider', () => {
  it('looks up the project name and skips question words', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/requests/')) {
        return jsonResponse({
          info: { name: 'requests', version: '2.34.0', summary: 'HTTP for Humans', project_url: 'https://pypi.org/project/requests/' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const hits = await pypiBackend().search({ query: 'latest version of requests' });

    expect(hits).toHaveLength(1);
    expect(hits[0].title).toContain('requests');
    expect(hits[0].provider).toBe('pypi');
    const calledUrls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(calledUrls.some((url) => url.includes('/pypi/latest/'))).toBe(false);
  });

  it('returns nothing when the project does not exist', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    expect(await pypiBackend().search({ query: 'definitely not a real package xyzzy' })).toEqual([]);
  });
});

describe('StackExchange provider', () => {
  it('parses questions into hits with their real link', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      items: [
        {
          question_id: 11227809,
          title: 'Why is processing a sorted array faster?',
          link: 'https://stackoverflow.com/q/11227809',
          score: 25000,
          is_answered: true,
          creation_date: 1_700_000_000,
        },
      ],
    })));

    const hits = await stackExchangeBackend().search({ query: 'sorted array branch prediction' });

    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe('https://stackoverflow.com/q/11227809');
    expect(hits[0].snippet).toContain('Answered');
    expect(hits[0].provider).toBe('stackoverflow');
    expect(hits[0].published).toBeTruthy();
  });
});

describe('RSS and open JSON web providers', () => {
  it('selects google-news-rss on server only and excludes unreliable bing-rss and npm from general', () => {
    const serverGeneral = selectFreeBackendsForIntent('general', true).map((entry) => entry.backend.name);
    const browserGeneral = selectFreeBackendsForIntent('general', false).map((entry) => entry.backend.name);
    expect(serverGeneral).toContain('google-news-rss');
    expect(serverGeneral).not.toContain('bing-rss');
    expect(serverGeneral).not.toContain('npm');
    expect(browserGeneral).not.toContain('google-news-rss');
  });

  it('parses Bing RSS items with canonical URLs and dates', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      '<rss><channel><item><title>React 19</title><link>https://react.dev/blog/2024/12/05/react-19</link><description>Release overview &amp; notes.</description><pubDate>Fri, 18 Dec 2026 15:18:00 GMT</pubDate></item></channel></rss>',
      { status: 200, headers: { 'Content-Type': 'application/rss+xml' } },
    )));

    const hits = await bingRssBackend().search({ query: 'React 19 release notes', limit: 3 });
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe('https://react.dev/blog/2024/12/05/react-19');
    expect(hits[0].snippet).toBe('Release overview & notes.');
    expect(hits[0].provider).toBe('bing-rss');
  });

  it('strips publisher suffix in Google News RSS titles', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      '<rss><channel><item><title>React 19 ships - The Verge</title><link>https://news.google.com/rss/articles/abc</link><source url="https://www.theverge.com">The Verge</source><description>Short summary</description><pubDate>Fri, 18 Dec 2026 12:00:00 GMT</pubDate></item></channel></rss>',
      { status: 200, headers: { 'Content-Type': 'application/rss+xml' } },
    )));

    const hits = await googleNewsRssBackend().search({ query: 'React 19', limit: 2 });
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toBe('React 19 ships');
    expect(hits[0].source).toBe('The Verge');
  });

  it('parses MDN and OpenAlex JSON results', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('developer.mozilla.org')) {
        return jsonResponse({
          documents: [{ mdn_url: '/en-US/docs/Web/API/AbortController', title: 'AbortController', summary: 'Cancel web requests.' }],
        });
      }
      return jsonResponse({
        results: [{
          doi: 'https://doi.org/10.48550/arXiv.1706.03762',
          title: 'Attention Is All You Need',
          publication_date: '2017-06-12',
          cited_by_count: 100000,
          abstract_inverted_index: { Attention: [0], is: [1], all: [2] },
        }],
      });
    }));

    const mdnHits = await mdnSearchBackend().search({ query: 'AbortController' });
    expect(mdnHits[0].url).toBe('https://developer.mozilla.org/en-US/docs/Web/API/AbortController');

    const oaHits = await openAlexBackend().search({ query: 'attention' });
    expect(oaHits[0].snippet).toContain('Attention is all');
  });
});

