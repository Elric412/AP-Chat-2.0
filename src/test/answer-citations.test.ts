import { describe, expect, it } from 'vitest';
import { sourceUrlSet, validateAnswerCitations } from '../web/answer-citations';

describe('answer citation validation', () => {
  it('keeps links to retrieved sources, including normalised variants', () => {
    const report = validateAnswerCitations(
      'Alpha costs 10 ([report](https://example.com/alpha?utm_source=x)).',
      ['https://example.com/alpha'],
    );
    expect(report.ok).toBe(true);
    expect(report.text).toContain('(https://example.com/alpha?utm_source=x)');
    expect(report.cited).toEqual(['https://example.com/alpha']);
    expect(report.removed).toEqual([]);
  });

  it('unlinks a fabricated markdown link but keeps its words', () => {
    const report = validateAnswerCitations(
      'Alpha costs 10 ([vendor claim](https://invented.example/pricing)).',
      ['https://example.com/alpha'],
    );
    expect(report.ok).toBe(false);
    expect(report.text).toBe('Alpha costs 10 (vendor claim).');
    expect(report.text).not.toContain('invented.example');
    expect(report.removed).toEqual(['https://invented.example/pricing']);
  });

  it('removes fabricated bare URLs and autolinks without a source', () => {
    const report = validateAnswerCitations(
      'See https://made-up.example/a and <https://also-fake.example/b>. Real: https://example.com/alpha.',
      ['https://example.com/alpha'],
    );
    expect(report.text).toContain('Real: https://example.com/alpha.');
    expect(report.text).not.toContain('made-up.example');
    expect(report.text).not.toContain('also-fake.example');
    expect(report.removed).toHaveLength(2);
  });

  it('drops images whose source was never retrieved', () => {
    const report = validateAnswerCitations(
      'Chart: ![sales](https://charts.example/sales.png)',
      [],
    );
    expect(report.text).toBe('Chart:');
    expect(report.removed).toEqual(['https://charts.example/sales.png']);
  });

  it('treats every URL as fabricated when nothing was retrieved', () => {
    const report = validateAnswerCitations(
      'Per [the docs](https://docs.example.org/guide), it works.',
      [],
    );
    expect(report.text).toBe('Per the docs, it works.');
    expect(report.ok).toBe(false);
  });

  it('canonicalises the allowed set', () => {
    const allowed = sourceUrlSet(['HTTPS://Example.com:443/a/?b=2&a=1#top']);
    expect(allowed.has('https://example.com/a?a=1&b=2')).toBe(true);
  });
});
