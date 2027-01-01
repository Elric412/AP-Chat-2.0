import { describe, expect, it } from 'vitest';
import { normalizeDomainList, normalizeSearchQueries } from '../web/tool-inputs';

describe('normalizeSearchQueries', () => {
  it('merges query and queries, trims whitespace and drops duplicates', () => {
    expect(normalizeSearchQueries({
      query: '  solid   state batteries ',
      queries: ['Solid State Batteries', 'sodium ion', ''],
    })).toEqual(['Solid State Batteries', 'sodium ion']);
  });

  it('caps fan-out at four queries and ignores non-strings', () => {
    expect(normalizeSearchQueries({
      queries: ['a', 'b', 'c', 'd', 'e', 7, null],
    })).toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns nothing for a missing or empty query', () => {
    expect(normalizeSearchQueries({})).toEqual([]);
    expect(normalizeSearchQueries({ query: '   ' })).toEqual([]);
  });
});

describe('normalizeDomainList', () => {
  it('reduces URLs, wildcards, ports and case to bare hostnames', () => {
    expect(normalizeDomainList([
      'https://docs.python.org/3/library/',
      '*.Example.COM',
      'python.org:443',
      'docs.python.org',
    ])).toEqual({
      domains: ['docs.python.org', 'example.com', 'python.org'],
      invalid: [],
    });
  });

  it('reports invalid entries instead of silently narrowing the filter', () => {
    expect(normalizeDomainList(['not a domain', 'ok.example.org'])).toEqual({
      domains: ['ok.example.org'],
      invalid: ['not a domain'],
    });
  });
});
