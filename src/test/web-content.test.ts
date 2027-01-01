// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';

import { WebEngine } from '../web/engine';
import { SearchRouter, type SearchBackend, type SearchQueryInput } from '../web/backends';
import { fetchPage, type FetchOutcome, type FetchRequest } from '../web/fetcher';
import { extractPdfText, isPdfBytes } from '../web/pdf';
import { looksLikeJavaScriptShell } from '../web/render';
import type { RenderBackend } from '../web/render';
import type { SearchHit } from '../web/types';

function hit(url: string, title: string, snippet = ''): SearchHit {
  return { url, title, snippet, source: '', provider: 'fake', trust: 'unknown', score: 1 };
}

function htmlPage(title: string, body: string): string {
  return `<!doctype html><html><head><title>${title}</title><meta property="article:published_time" content="2026-10-01T12:00:00Z"></head><body><article><h1>${title}</h1><p>${body}</p></article></body></html>`;
}

function makeFetcher(pages: Record<string, string>, failures: string[] = []) {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (request: FetchRequest): Promise<FetchOutcome> => {
      calls.push(request.url);
      const body = pages[request.url];
      if (failures.includes(request.url) || body === undefined) {
        return { ok: false, code: 'not_found', message: `fixture missing for ${request.url}` };
      }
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

describe('PDF extraction', () => {
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog >> endobj',
    '2 0 obj << /Type /Page >> endobj',
    '3 0 obj << /Length 90 >>',
    'stream',
    'BT /F1 12 Tf 72 712 Td (Hello PDF) Tj T* (Second line of the paper) Tj ET',
    'endstream',
    'endobj',
    'trailer << /Root 1 0 R >>',
    '%%EOF',
  ].join('\n');

  it('extracts text from an uncompressed content stream', async () => {
    const bytes = new TextEncoder().encode(pdf);
    expect(isPdfBytes(bytes, '', '')).toBe(true);
    const result = await extractPdfText(bytes);
    expect(result.text).toContain('Hello PDF');
    expect(result.text).toContain('Second line of the paper');
    expect(result.pages).toBeGreaterThanOrEqual(1);
  });

  it('reads a PDF response through the safe fetcher', async () => {
    const bytes = new TextEncoder().encode(pdf);
    vi.stubGlobal('fetch', async () => new Response(bytes, {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    }));

    try {
      const outcome = await fetchPage({ url: 'https://example.com/paper.pdf' });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.page.body).toContain('Hello PDF');
      expect(outcome.page.contentType).toContain('text-extracted');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('JavaScript rendering fallback', () => {
  it('only treats markup as a shell when static extraction is genuinely empty', () => {
    const shell = `<html><body><div id="root"></div><script src="/app.js"></script>${'<!-- padding -->'.repeat(200)}</body></html>`;
    expect(looksLikeJavaScriptShell(shell, 'short')).toBe(true);
    expect(looksLikeJavaScriptShell(shell, 'x'.repeat(900))).toBe(false);
    expect(looksLikeJavaScriptShell('<html><body><article><p>Enough real text here to be useful.</p></article></body></html>', 'Enough real text here to be useful.')).toBe(false);
  });

  it('uses the reader and labels the document when a page needs JavaScript', async () => {
    const shellUrl = 'https://spa.example.com/page';
    const shell = `<html><body><div id="root"></div><script src="/app.js"></script>${'<!-- padding -->'.repeat(200)}</body></html>`;
    const fetcher = makeFetcher({ [shellUrl]: shell });
    const backend: SearchBackend = {
      name: 'fake',
      async search() { return [hit(shellUrl, 'SPA page', 'spa')]; },
    };
    const render: RenderBackend = {
      name: 'fake-reader',
      async render(url) {
        return {
          markdown: `# Rendered page\n\nThis content only exists after JavaScript runs, and it answers the question about the page. URL: ${url}`,
          title: 'Rendered page',
          finalUrl: url,
          via: 'fake-reader',
          warning: 'Rendered through the fake reader.',
        };
      },
    };
    const engine = new WebEngine({
      conversationId: 'render-test',
      deps: { router: new SearchRouter([backend]), fetchPage: fetcher.fetch, render },
    });

    const search = await engine.search({ queries: ['page'] });
    expect(search.ok).toBe(true);
    if (!search.ok) return;

    const opened = await engine.open({ handle: search.value.hits[0].handle });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.doc.rendered).toBe(true);
    expect(opened.value.text).toContain('only exists after JavaScript runs');
    expect(opened.warnings.join(' ')).toMatch(/reader/i);
  });
});
