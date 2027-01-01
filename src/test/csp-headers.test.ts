import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import {
  DOCUMENT_CSP,
  DEV_DOCUMENT_CSP,
  WORKER_CSP,
  API_CSP,
  contentSecurityPolicyFor,
  createSecurityHeadersMiddleware,
} from '../server/security/security-headers';

import { JS_WORKER_SOURCE } from '../sandbox/js-worker-source';

describe('CSP boundaries', () => {
  it('keeps unsafe-eval out of the document CSP', () => {
    expect(DOCUMENT_CSP).not.toContain('unsafe-eval');
    expect(DOCUMENT_CSP).toContain("script-src 'self'");
  });

  it('allows AI Studio framing without X-Frame-Options blocking', () => {
    expect(DOCUMENT_CSP).toContain('https://aistudio.google.com');
    expect(DEV_DOCUMENT_CSP).toContain('https://aistudio.google.com');

    const headers = new Map<string, string>();
    const res = {
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value);
      },
    };
    const middleware = createSecurityHeadersMiddleware({ isDev: true });
    middleware({ path: '/' } as never, res as never, () => {});
    expect(headers.has('x-frame-options')).toBe(false);
    expect(headers.get('content-security-policy')).toBe(DEV_DOCUMENT_CSP);

    const prodHeaders = new Map<string, string>();
    const prodRes = {
      setHeader(name: string, value: string) {
        prodHeaders.set(name.toLowerCase(), value);
      },
    };
    const prodMiddleware = createSecurityHeadersMiddleware({ isDev: false });
    prodMiddleware({ path: '/' } as never, prodRes as never, () => {});
    expect(prodHeaders.has('x-frame-options')).toBe(false);
    expect(prodHeaders.get('content-security-policy')).toBe(DOCUMENT_CSP);
  });

  it('allows unsafe-eval only on isolated worker assets', () => {
    expect(WORKER_CSP).toContain("'unsafe-eval'");
    expect(contentSecurityPolicyFor({ path: '/ptc-worker.js' } as never)).toBe(WORKER_CSP);
    expect(contentSecurityPolicyFor({ path: '/js-sandbox-worker.js' } as never)).toBe(WORKER_CSP);
    expect(contentSecurityPolicyFor({ path: '/index.html' } as never)).toBe(DOCUMENT_CSP);
    expect(contentSecurityPolicyFor({ path: '/index.html' } as never, { isDev: true })).toBe(DEV_DOCUMENT_CSP);
    expect(contentSecurityPolicyFor({ path: '/api/news/trending' } as never)).toBe(API_CSP);
    expect(fs.readFileSync('public/js-sandbox-worker.js', 'utf8')).toBe(JS_WORKER_SOURCE.trimStart());
  });

  it('matches the deployed Vercel headers', () => {
    const vercel = JSON.parse(fs.readFileSync('vercel.json', 'utf8')) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const documentRule = vercel.headers.find((rule) => rule.source === '/((?!ptc-worker\\.js|js-sandbox-worker\\.js).*)');
    const ptcWorkerRule = vercel.headers.find((rule) => rule.source === '/ptc-worker.js');
    const jsWorkerRule = vercel.headers.find((rule) => rule.source === '/js-sandbox-worker.js');
    expect(documentRule).toBeDefined();
    expect(ptcWorkerRule).toBeDefined();
    expect(jsWorkerRule).toBeDefined();
    const documentCsp = documentRule?.headers.find((h) => h.key === 'Content-Security-Policy')?.value;
    const ptcWorkerCsp = ptcWorkerRule?.headers.find((h) => h.key === 'Content-Security-Policy')?.value;
    const jsWorkerCsp = jsWorkerRule?.headers.find((h) => h.key === 'Content-Security-Policy')?.value;
    expect(documentCsp).toBe(DOCUMENT_CSP);
    expect(ptcWorkerCsp).toBe(WORKER_CSP);
    expect(jsWorkerCsp).toBe(WORKER_CSP);
  });
});
