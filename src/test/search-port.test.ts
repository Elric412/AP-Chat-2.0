// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSearchBackend, defaultBackends } from '../web/backends';
import { configuredSearchPorts, createSearchPort, searchWithPorts } from '../web/search-port';
import { writeLegacyWikiFallback } from '../lib/search-settings';

const TAVILY_BODY = {
  results: [
    { title: 'Node.js releases', url: 'https://nodejs.org/en/about/previous-releases', content: 'LTS schedule', published_date: '2026-10-01' },
    { title: 'Node v24', url: 'https://example.com/node-24', content: 'Current release' },
  ],
};

let calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  calls = [];
  writeLegacyWikiFallback(false);
  vi.stubGlobal('fetch', async (input: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
    const url = typeof input === 'string' ? input : String(input);
    calls.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    if (url.includes('tavily.com')) return ok(TAVILY_BODY);
    if (url.includes('brave.com')) {
      return ok({ web: { results: [{ title: 'Brave hit', url: 'https://brave.example/a', description: 'd' }] } });
    }
    if (url.includes('serper.dev')) {
      return ok({ organic: [{ title: 'Serper hit', link: 'https://serper.example/a', snippet: 's' }] });
    }
    if (url.includes('wikipedia.org')) {
      return ok({ query: { search: [{ title: 'Wikipedia', snippet: 'w' }] } });
    }
    return new Response('', { status: 401 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const keyFor = (wanted: string) => async (id: string) => (id === wanted ? 'test-key-1234' : null);

describe('search ports', () => {
  it('lists only providers the user holds a key for', async () => {
    const ports = await configuredSearchPorts(keyFor('tavily'));
    expect(ports.map((port) => port.id)).toEqual(['tavily']);
  });

  it('maps a Tavily response to evidence hits with provenance', async () => {
    const outcome = await searchWithPorts([createSearchPort('tavily', 'test-key-1234')], { query: 'node lts' });

    expect(outcome.hits).toHaveLength(2);
    expect(outcome.hits[0].title).toBe('Node.js releases');
    expect(outcome.hits[0].source).toBe('nodejs.org');
    expect(outcome.hits[0].published).toBe('2026-10-01');
    expect(outcome.providers).toEqual(['tavily']);
    expect(calls[0].headers.Authorization).toBe('Bearer test-key-1234');
  });

  it('never falls back to Wikipedia when a provider is configured', async () => {
    await appSearchBackend('web-search', keyFor('tavily')).search({ query: 'node lts' });

    expect(calls.some((call) => call.url.includes('wikipedia.org'))).toBe(false);
  });

  it('reports a missing provider instead of answering from an encyclopedia', async () => {
    const backend = appSearchBackend('web-search', async () => null);

    await expect(backend.search({ query: 'node lts' })).rejects.toThrow(/Add a Tavily, Brave or Serper API key/);
    expect(calls).toHaveLength(0);
  });

  it('keeps the encyclopedia only as an explicit opt-in', () => {
    expect(defaultBackends()).toHaveLength(1);
    writeLegacyWikiFallback(true);
    expect(defaultBackends()).toHaveLength(2);
    writeLegacyWikiFallback(false);
  });

  it('sends provider-native headers for Brave and Serper', async () => {
    await searchWithPorts([createSearchPort('brave', 'brave-key-1234')], { query: 'q' });
    await searchWithPorts([createSearchPort('serper', 'serper-key-1234')], { query: 'q' });

    expect(calls[0].headers['X-Subscription-Token']).toBe('brave-key-1234');
    expect(calls[1].headers['X-API-KEY']).toBe('serper-key-1234');
  });

  it('surfaces a provider rejection instead of an empty result set', async () => {
    vi.stubGlobal('fetch', async () => new Response('invalid key', { status: 401 }));

    const outcome = await searchWithPorts([createSearchPort('tavily', 'bad')], { query: 'q' });

    expect(outcome.hits).toHaveLength(0);
    expect(outcome.warnings.join(' ')).toMatch(/401/);
  });
});
