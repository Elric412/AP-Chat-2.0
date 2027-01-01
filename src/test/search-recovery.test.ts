import { afterEach, describe, expect, it, vi } from 'vitest';

import { executeServerFederatedSearch } from '../server/web/search-service';

/**
 * Offline tests for the sparse-result retry. `fetch` is stubbed per host; no
 * test opens a socket and no provider key is configured.
 *
 * A query with more than five key terms produces a compacted expansion query,
 * which is what the retry uses.
 */

const SPARSE_QUERY = 'zorblat ingress controller nginx traefik deployment production';
const SPARSE_EXPANSION = 'zorblat ingress controller nginx traefik';

const RICH_QUERY = 'quorblat ingress controller nginx traefik rollout production';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestedQuery(url: string): string {
  try {
    return new URL(url).searchParams.get('query') ?? '';
  } catch {
    return '';
  }
}

/**
 * Answers every free engine the general intent selects. Only Hacker News has a
 * hit, and only for the compacted expansion query, so the primary pass is
 * sparse and recovery has to ask more than the Instant Answer endpoint.
 */
function stubFreeEngines(options: {
  primarySparse: boolean;
  storyUrls: string[];
}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);

    if (url.includes('hn.algolia.com')) {
      const query = requestedQuery(url);
      const answered = options.primarySparse
        ? !query.includes('production')
        : query.includes('production');
      if (!answered) return json({ hits: [] });
      return json({
        hits: options.storyUrls.map((storyUrl, index) => ({
          objectID: `${index}`,
          title: `Ingress controller deployment note ${index}`,
          url: storyUrl,
          points: 10 + index,
          num_comments: index,
          created_at: '2026-11-01T00:00:00.000Z',
        })),
      });
    }
    if (url.includes('api.duckduckgo.com')) return json({ RelatedTopics: [] });
    if (url.includes('en.wikipedia.org')) return json({ query: { search: [] } });
    if (url.includes('export.arxiv.org')) return new Response('<feed></feed>', { status: 200 });
    if (url.includes('api.github.com')) return json({ items: [] });
    if (url.includes('api.stackexchange.com')) return json({ items: [] });
    if (url.includes('registry.npmjs.org')) return json({ objects: [] });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sparse-result recovery', () => {
  it('re-asks the intent engines with the expansion query and fuses the new hits', async () => {
    const fetchMock = stubFreeEngines({
      primarySparse: true,
      storyUrls: [
        'https://engineering.example/zorblat-ingress-guide',
        'https://ops.example/zorblat-traefik-migration',
      ],
    });

    const result = await executeServerFederatedSearch({ query: SPARSE_QUERY, limit: 8 });

    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.map((hit) => hit.url)).toContain(
      'https://engineering.example/zorblat-ingress-guide',
    );
    expect(result.providers).toContain('hackernews');

    // The retry used the compacted query, not the original one.
    const hnQueries = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.includes('hn.algolia.com'))
      .map(requestedQuery);
    expect(hnQueries).toContain(SPARSE_EXPANSION);
    expect(hnQueries).toContain(SPARSE_QUERY);
  });

  it('does not retry when the primary pass already found enough', async () => {
    const fetchMock = stubFreeEngines({
      primarySparse: false,
      storyUrls: [
        'https://one.example/quorblat-a',
        'https://two.example/quorblat-b',
        'https://three.example/quorblat-c',
      ],
    });

    const result = await executeServerFederatedSearch({ query: RICH_QUERY, limit: 8 });

    expect(result.hits.length).toBeGreaterThanOrEqual(3);

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    // Every Hacker News request carries the full query: no expansion retry ran.
    const hnQueries = urls.filter((url) => url.includes('hn.algolia.com')).map(requestedQuery);
    expect(hnQueries.length).toBe(1);
    expect(hnQueries[0]).toBe(RICH_QUERY);

    // GitHub is a general-intent engine too, and it was asked exactly once.
    expect(urls.filter((url) => url.includes('api.github.com'))).toHaveLength(1);
  });
});
