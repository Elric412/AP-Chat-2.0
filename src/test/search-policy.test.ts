import { describe, expect, it } from 'vitest';
import {
  decideSearch,
  filterHitsForRelevance,
  planSearchQueries,
  validateSearchQuery,
} from '../web/search-policy';
import { SearchRouter, type SearchBackend } from '../web/backends';
import { WebEngine } from '../web/engine';
import type { SearchHit, WebEvent } from '../web/types';

const hit = (title: string, url: string, snippet: string, score = 1): SearchHit => ({
  title,
  url,
  snippet,
  source: new URL(url).hostname,
  provider: 'fake',
  trust: 'reputable',
  score,
});

describe('search decision policy', () => {
  it('does not search for supplied-text transforms or simple explanations', () => {
    expect(decideSearch({ request: 'Explain this code block: const x = 1', hasSuppliedContent: true }).shouldUseWeb).toBe(false);
    expect(decideSearch({ request: 'Summarize the following text about rust ownership.' }).shouldUseWeb).toBe(false);
    expect(decideSearch({ request: 'Explain how a hash map works.' }).shouldUseWeb).toBe(false);
    expect(decideSearch({ request: 'Refactor the auth helper in this repository.' })).toMatchObject({
      kind: 'repository',
      shouldUseWeb: false,
    });
    expect(decideSearch({ request: 'What did we discuss earlier in this conversation?' })).toMatchObject({
      kind: 'memory',
      shouldUseWeb: false,
    });
  });

  it('respects explicit no-web instructions even when current information is mentioned', () => {
    const decision = decideSearch({ request: 'Without searching the web, explain the latest release I pasted.' }, );
    expect(decision.shouldUseWeb).toBe(false);
    expect(decision.explicit).toBe(true);
    expect(decideSearch({ request: 'What is the latest Node release?', explicitNoWebSearch: true }).shouldUseWeb).toBe(false);
  });

  it('searches for explicit, current, external and research requests', () => {
    expect(decideSearch({ request: 'Search the web for the latest Node.js LTS release notes.' })).toMatchObject({
      shouldUseWeb: true,
      kind: 'web-single',
    });
    expect(decideSearch({ request: 'What is the current price of the RTX 5090?' }).shouldUseWeb).toBe(true);
    expect(decideSearch({ request: 'Research the current state of solid-state battery manufacturing.' })).toMatchObject({
      kind: 'research',
      shouldUseWeb: true,
    });
    expect(decideSearch({ request: 'Compare the latest React and Vue official documentation.' })).toMatchObject({
      shouldUseWeb: true,
      kind: 'web-multi',
    });
  });
});

describe('query planning and validation', () => {
  it('rejects a query that drops the subject and revises it to restore the entity', () => {
    const validation = validateSearchQuery('best pizza ovens', 'What changed in PostgreSQL 17 release notes?');
    expect(validation.ok).toBe(false);
    expect(validation.revised?.toLowerCase()).toContain('postgresql');
    expect(validation.revised?.toLowerCase()).toContain('17');
  });

  it('preserves the objective subject and rejects duplicate or unrelated proposals', () => {
    const plan = planSearchQueries({
      request: 'What changed in PostgreSQL 17 release notes?',
      proposed: [
        'PostgreSQL 17 release notes changes',
        'PostgreSQL 17 release notes changes',
        'best pizza ovens',
      ],
      maxQueries: 3,
    });
    expect(plan.queries).toHaveLength(2);
    expect(plan.queries[0]?.query).toBe('PostgreSQL 17 release notes changes');
    expect(plan.queries.every((entry) => entry.query.toLowerCase().includes('postgresql'))).toBe(true);
    expect(plan.rejected.some((entry) => /duplicate/i.test(entry.reasons.join(' ')))).toBe(true);
    expect(plan.revisions.some((entry) => /pizza/i.test(entry.from) && /postgresql/i.test(entry.to))).toBe(true);
  });

  it('splits multi-part requests and keeps each query tied to a sub-question', () => {
    const plan = planSearchQueries({
      request: 'Compare the latest React 19 and Svelte 5 release notes and also breaking changes for both.',
      maxQueries: 3,
    });
    expect(plan.queries.length).toBeGreaterThan(1);
    for (const entry of plan.queries) {
      expect(entry.question.length).toBeGreaterThan(0);
      expect(entry.reason).toContain('Answers:');
    }
    const text = plan.queries.map((entry) => entry.query.toLowerCase()).join(' ');
    expect(text).toContain('react');
    expect(text).toContain('svelte');
  });
});

describe('result relevance evaluation', () => {
  it('keeps genuinely relevant hits, sorts them first and rejects attractive irrelevant pages', () => {
    const hits = [
      hit('Top 10 gaming laptops of 2026', 'https://example.com/laptops', 'Compare RTX prices and release dates.'),
      hit('PostgreSQL 17 release notes', 'https://www.postgresql.org/docs/17/release-17.html', 'Changes in PostgreSQL 17.'),
      hit('PostgreSQL 17 release date and notes overview', 'https://news.example.org/postgres-17', 'PostgreSQL 17 changes.'),
    ];
    const result = filterHitsForRelevance(hits, 'PostgreSQL 17 release notes changes', 'Latest PostgreSQL 17 release notes changes');
    expect(result.kept.some((entry) => entry.url.includes('laptops'))).toBe(false);
    expect(result.kept[0]?.url).toContain('postgresql.org');
    expect(result.rejected).toHaveLength(1);
  });

  it('rejects an irrelevant duplicate-style result instead of treating provider rank as truth', () => {
    const result = filterHitsForRelevance(
      [hit('JavaScript framework documentation', 'https://example.com/js-frameworks', 'General framework docs.')],
      'Svelte 5 runes migration guide',
      'Latest Svelte 5 runes migration guide',
    );
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reasons.join(' ')).toMatch(/does not mention|shares no terms|covers too little/);
  });
});

describe('web engine search lifecycle events', () => {
  it('emits real planned, started, evaluated and finished events and serves only relevant hits', async () => {
    const backend: SearchBackend = {
      name: 'web-search',
      async search() {
        return [
          hit('PostgreSQL 17 release notes', 'https://www.postgresql.org/docs/17/release-17.html', 'PostgreSQL 17 changes and fixes.', 1),
          hit('Unrelated celebrity news today', 'https://example.com/celebrity', 'Latest celebrity gossip and photos.', 1),
        ];
      },
    };
    const events: WebEvent[] = [];
    const engine = new WebEngine({
      deps: { router: new SearchRouter([backend]), render: null },
      emit: (event) => events.push(event),
    });
    const outcome = await engine.search({
      queries: ['PostgreSQL 17 release notes changes'],
      objective: 'Latest PostgreSQL 17 release notes changes',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.hits.some((entry) => entry.url.includes('celebrity'))).toBe(false);

    const types = events.map((event) => event.type);
    expect(types).toContain('search.planned');
    expect(types).toContain('search.started');
    expect(types).toContain('search.results.received');
    expect(types).toContain('search.query.completed');
    expect(types).toContain('search.finished');
    const evaluated = events.find((event) => event.type === 'search.results.received');
    expect(evaluated).toMatchObject({ query: 'PostgreSQL 17 release notes changes', accepted: 1, rejected: 1 });
  });
});
