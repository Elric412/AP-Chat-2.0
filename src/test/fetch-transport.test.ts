// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchPage } from '../web/fetcher';
import { WebEngine } from '../web/engine';
import type { RenderBackend } from '../web/render';

beforeAll(() => {
  // The fetcher classifies a browser-side TypeError as `cors_blocked`; the
  // suite runs in jsdom, so `window` is present exactly as it is in the app.
  expect(typeof window).toBe('object');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('page fetch transport', () => {
  it('classifies a browser TypeError as a cross-origin block, not a dead host', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });

    const outcome = await fetchPage({ url: 'https://example.com/article' });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('cors_blocked');
  });

  it('falls back to the reader when the direct fetch is blocked', async () => {
    const render = vi.fn(async (url: string) => ({
      markdown: '# Example article\n\nThis is the body of the page, extracted by the reader transport.',
      title: 'Example article',
      finalUrl: url,
      via: 'reader',
      warning: 'Fetched through a reader service.',
    }));

    const engine = new WebEngine({
      conversationId: 'transport-1',
      deps: {
        fetchPage: async () => ({
          ok: false,
          code: 'cors_blocked',
          message: 'The site may block cross-origin requests.',
        }),
        render: { name: 'test-reader', render } as RenderBackend,
      },
    });
    engine.registerUserText('https://example.com/article');

    const outcome = await engine.open({ url: 'https://example.com/article' });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.doc.rendered).toBe(true);
      expect(outcome.value.text).toContain('body of the page');
      expect(outcome.warnings.join(' ')).toContain('reader');
    }
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('does not hand a refused URL to a third-party reader', async () => {
    const render = vi.fn(async (url: string) => ({
      markdown: 'secret',
      finalUrl: url,
      via: 'reader',
      warning: '',
    }));

    const engine = new WebEngine({
      conversationId: 'transport-2',
      deps: {
        fetchPage: async () => ({ ok: false, code: 'blocked_by_policy', message: 'refused' }),
        render: { name: 'test-reader', render } as RenderBackend,
      },
    });
    engine.registerUserText('http://127.0.0.1/admin');

    const outcome = await engine.open({ url: 'http://127.0.0.1/admin' });

    expect(outcome.ok).toBe(false);
    expect(render).not.toHaveBeenCalled();
  });

  it('reports the original failure when the reader also cannot read the page', async () => {
    const engine = new WebEngine({
      conversationId: 'transport-3',
      deps: {
        fetchPage: async () => ({
          ok: false,
          code: 'cors_blocked',
          message: 'The site may block cross-origin requests.',
        }),
        render: { name: 'test-reader', render: async () => null } as RenderBackend,
      },
    });
    engine.registerUserText('https://example.com/blocked');

    const outcome = await engine.open({ url: 'https://example.com/blocked' });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('cors_blocked');
  });
});
