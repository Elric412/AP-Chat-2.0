/**
 * Search outages must not look like empty web results.
 *
 * The reported symptom was a research run that ended with "question coverage 0%
 * ... no source was successfully inspected" — the coverage audit describing the
 * consequence of zero searches while the actual cause (no search provider
 * configured) was discarded. These tests pin the cause at every layer: the
 * router reports who answered, the web engine reports an outage instead of an
 * empty success, and the research run stops with the real reason.
 */
import { describe, expect, it } from 'vitest';
import { SearchRouter, defaultBackends, type SearchBackend } from '../web/backends';
import { WebEngine } from '../web/engine';
import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import { NO_PROVIDER_MESSAGE } from '../engine/web-search-client';
import type { SearchHit } from '../web/types';

function failingProvider(): SearchBackend {
  return {
    name: 'web-search',
    async search() {
      throw new Error(NO_PROVIDER_MESSAGE);
    },
  };
}

function emptyProvider(): SearchBackend {
  return { name: 'web-search', async search() { return []; } };
}

function wikiHit(): SearchHit {
  return {
    title: 'Quantum error correction',
    url: 'https://en.wikipedia.org/wiki/Quantum_error_correction',
    snippet: 'Quantum error correction protects quantum information.',
    source: 'wikipedia',
    provider: 'wikipedia',
    trust: 'reputable',
    score: 1,
  };
}

const LONG_QUERY = 'quantum error correction surface codes';

describe('search router reporting', () => {
  it('distinguishes a failed backend from an empty answer', async () => {
    const failed = await new SearchRouter([failingProvider()]).search({ query: LONG_QUERY });
    const empty = await new SearchRouter([emptyProvider()]).search({ query: LONG_QUERY });

    expect(failed.answered).toEqual([]);
    expect(failed.warnings.join(' ')).toContain('No web-search provider is configured');
    // A provider that answered with nothing is not an outage.
    expect(empty.answered).toEqual(['web-search']);
  });
});

describe('web engine search outcome', () => {
  it('reports an unavailable backend instead of empty results', async () => {
    const web = new WebEngine({ deps: { router: new SearchRouter([failingProvider()]), render: null } });

    const outcome = await web.search({ queries: [LONG_QUERY] });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe('transport_unavailable');
    expect(outcome.error.message).toContain('No web-search provider is configured');
  });

  it('keeps an honest empty result when a provider answered with nothing', async () => {
    const web = new WebEngine({ deps: { router: new SearchRouter([emptyProvider()]), render: null } });

    const outcome = await web.search({ queries: [LONG_QUERY] });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.hits).toEqual([]);
  });

  it('discloses the encyclopedia fallback when no provider answered', async () => {
    const wiki: SearchBackend = { name: 'wikipedia', async search() { return [wikiHit()]; } };
    const web = new WebEngine({ deps: { router: new SearchRouter([failingProvider(), wiki]), render: null } });

    const outcome = await web.search({ queries: [LONG_QUERY] });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.hits.length).toBeGreaterThan(0);
    expect(outcome.value.warnings.join(' ')).toMatch(/Wikipedia fallback/i);
  });
});

describe('encyclopedia backend availability', () => {
  it('is opt-in per engine rather than always on', () => {
    expect(defaultBackends({ includeEncyclopedia: false }).map((backend) => backend.name)).toEqual(['web-search']);
    expect(defaultBackends({ includeEncyclopedia: true }).map((backend) => backend.name)).toEqual(['web-search', 'wikipedia']);
  });
});

describe('research run with no search provider', () => {
  it('fails with the real cause instead of a coverage complaint', async () => {
    let searches = 0;
    const engine = new ResearchEngine({
      store: new MemoryResearchRunStore(),
      tools: {
        async search() {
          searches += 1;
          return { ok: false as const, code: 'unavailable' as const, message: NO_PROVIDER_MESSAGE, warnings: [] };
        },
        async open() {
          throw new Error('open must not be called when no search result exists');
        },
      },
    });

    const outcome = await engine.start({ objective: 'Assess the state of quantum error correction', profile: 'normal' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toMatch(/search backend unavailable/i);
    expect(outcome.error).toContain('No web-search provider is configured');
    expect(outcome.error).not.toMatch(/coverage/i);
    // It stops early rather than spending the whole search budget on a backend
    // that cannot answer.
    expect(searches).toBeGreaterThan(0);
    expect(searches).toBeLessThanOrEqual(6);
    expect(outcome.run?.usage.opens).toBe(0);
    expect(outcome.run?.dossier?.sections ?? []).toHaveLength(0);
  });
});
