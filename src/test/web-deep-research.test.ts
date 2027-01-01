// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';

import { WebEngine } from '../web/engine';
import { SearchRouter, type SearchBackend, type SearchQueryInput } from '../web/backends';
import { fetchPage, type FetchOutcome, type FetchRequest } from '../web/fetcher';
import { extractPdfText, isPdfBytes } from '../web/pdf';
import { looksLikeJavaScriptShell } from '../web/render';
import type { RenderBackend } from '../web/render';
import type { SearchHit } from '../web/types';
import {
  buildResearchPlan,
  type ResearchCheckpoint,
  type ResearchCheckpointStore,
} from '../web/deep-research';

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

class FakeResearchStore implements ResearchCheckpointStore {
  readonly runs = new Map<string, ResearchCheckpoint>();

  async save(checkpoint: ResearchCheckpoint): Promise<void> {
    this.runs.set(checkpoint.runId, JSON.parse(JSON.stringify(checkpoint)) as ResearchCheckpoint);
  }

  async load(runId: string): Promise<ResearchCheckpoint | undefined> {
    const run = this.runs.get(runId);
    return run ? (JSON.parse(JSON.stringify(run)) as ResearchCheckpoint) : undefined;
  }

  async list(): Promise<ResearchCheckpoint[]> {
    return [...this.runs.values()].map((run) => JSON.parse(JSON.stringify(run)) as ResearchCheckpoint);
  }
}

function deepEngine(options: {
  pages: Record<string, string>;
  backend: SearchBackend;
  store: FakeResearchStore;
  render?: RenderBackend | null;
  caps?: Record<string, number>;
  failures?: string[];
}) {
  const fetcher = makeFetcher(options.pages, options.failures ?? []);
  const engine = new WebEngine({
    conversationId: 'deep-test',
    deps: {
      router: new SearchRouter([options.backend]),
      fetchPage: fetcher.fetch,
      researchStore: options.store,
      render: options.render === undefined ? null : options.render,
    },
    ...(options.caps ? { caps: options.caps } : {}),
  });
  return { engine, fetcher };
}

const ALPHA = 'https://example.com/alpha';
const BETA = 'https://another.example.net/beta';
const GAMMA = 'https://third.example.org/gamma';

const pages: Record<string, string> = {
  [ALPHA]: htmlPage(
    'Alpha pricing report',
    'Alpha pricing is ten dollars per seat for the standard tier, according to the report. Alpha enterprise pricing includes volume discounts for larger teams.',
  ),
  [BETA]: htmlPage(
    'Beta pricing report',
    'Beta pricing is twenty dollars per seat for the standard tier, according to the vendor. Beta pricing is ten dollars cheaper than alpha pricing at scale.',
  ),
  [GAMMA]: htmlPage(
    'Gamma pricing report',
    'Gamma pricing starts at fifteen dollars per seat for the standard tier, according to the vendor documentation.',
  ),
};

const backend: SearchBackend = {
  name: 'fake',
  async search(query: SearchQueryInput) {
    const text = query.query.toLowerCase();
    if (text.includes('gamma')) return [hit(GAMMA, 'Gamma pricing report', 'gamma pricing')];
    if (text.includes('beta')) return [hit(BETA, 'Beta pricing report', 'beta pricing')];
    return [hit(ALPHA, 'Alpha pricing report', 'alpha pricing')];
  },
};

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
      deps: { router: new SearchRouter([backend]), fetchPage: fetcher.fetch, render, researchStore: new FakeResearchStore() },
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

describe('deep research', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs parallel workers over an edited plan, checkpoints, and audits claims', async () => {
    const store = new FakeResearchStore();
    const { engine } = deepEngine({ pages, backend, store });

    const outcome = await engine.deepResearch({
      task: 'compare alpha pricing and beta pricing',
      questions: ['alpha pricing', 'beta pricing'],
      maxWorkers: 2,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.value.status).toBe('done');
    expect(outcome.value.plan.questions.map((question) => question.question)).toEqual(['alpha pricing', 'beta pricing']);
    expect(outcome.value.workers).toBe(2);
    expect(outcome.value.claims.length).toBeGreaterThanOrEqual(2);
    expect(outcome.value.supported).toBe(outcome.value.claims.length);
    expect(outcome.value.report).toContain('## Claim audit');
    expect(outcome.value.report).toContain('span verified');

    const saved = store.runs.get(outcome.value.runId);
    expect(saved).toBeDefined();
    expect(saved?.completedQuestionIds).toHaveLength(2);
    expect(saved?.plan.questions).toHaveLength(2);
  });

  it('resumes a checkpointed run and only researches the pending question', async () => {
    const store = new FakeResearchStore();
    const plan = buildResearchPlan('alpha pricing and beta pricing', ['alpha pricing', 'beta pricing']);
    const checkpoint: ResearchCheckpoint = {
      runId: 'dr_resume',
      task: 'alpha pricing and beta pricing',
      plan,
      status: 'paused',
      completedQuestionIds: [plan.questions[0].id],
      claims: [],
      sources: [],
      warnings: [],
      steering: [],
      workers: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await store.save(checkpoint);

    const calls: string[] = [];
    const tracking: SearchBackend = {
      name: 'tracking',
      async search(query) {
        calls.push(query.query);
        return backend.search(query);
      },
    };
    const { engine } = deepEngine({ pages, backend: tracking, store });

    const outcome = await engine.deepResearch({ task: '', runId: 'dr_resume' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(calls).toHaveLength(1);
    expect(calls[0].toLowerCase()).toContain('beta');
    expect(outcome.value.status).toBe('done');
    expect(outcome.value.unresolved.map((question) => question.id)).toEqual([plan.questions[0].id]);
  });

  it('applies a steering note to the remaining questions', async () => {
    const store = new FakeResearchStore();
    const plan = buildResearchPlan('alpha pricing', ['alpha pricing']);
    await store.save({
      runId: 'dr_steer',
      task: 'alpha pricing',
      plan,
      status: 'paused',
      completedQuestionIds: [],
      claims: [],
      sources: [],
      warnings: [],
      steering: [],
      workers: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const queries: string[] = [];
    const tracking: SearchBackend = {
      name: 'tracking',
      async search(query) {
        queries.push(query.query);
        return backend.search(query);
      },
    };
    const { engine } = deepEngine({ pages, backend: tracking, store });

    const outcome = await engine.deepResearch({ task: 'alpha pricing', runId: 'dr_steer', steer: 'focus on enterprise tiers' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(queries.join(' ')).toContain('focus on enterprise tiers');
    expect(store.runs.get('dr_steer')?.steering).toEqual(['focus on enterprise tiers']);
    expect(outcome.value.report).toContain('## Steering applied');
  });

  it('pauses instead of inventing evidence when no page can be opened', async () => {
    const store = new FakeResearchStore();
    const failingBackend: SearchBackend = {
      name: 'fake',
      async search() { return [hit('https://unreachable.example.com/a', 'Unreachable')]; },
    };
    const { engine } = deepEngine({
      pages: {},
      backend: failingBackend,
      store,
      failures: ['https://unreachable.example.com/a'],
    });

    const outcome = await engine.deepResearch({ task: 'alpha pricing', questions: ['alpha pricing'], maxWorkers: 1 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.status).toBe('paused');
    expect(outcome.value.claims).toHaveLength(0);
    expect(outcome.value.report).toMatch(/resume with/i);
    expect(store.runs.get(outcome.value.runId)?.completedQuestionIds).toHaveLength(0);
  });
});
