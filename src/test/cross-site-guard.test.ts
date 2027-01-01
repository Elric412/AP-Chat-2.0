/**
 * Regression tests for the cross-site write guard.
 *
 * `/api` had no Origin or `Sec-Fetch-Site` check anywhere, so any state-changing
 * route accepted a request a hostile page had caused the browser to send.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { rejectCrossSiteMutation } from '../server/security/auth-middleware';

function call(method: string, headers: Record<string, string>) {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockReturnValue(res);
  const next = vi.fn();

  rejectCrossSiteMutation(
    { method, headers } as unknown as Request,
    res as unknown as Response,
    next,
  );

  return { res, next };
}

describe('cross-site write guard', () => {
  it('lets a safe method through even when another site sent it', () => {
    const { next, res } = call('GET', { 'sec-fetch-site': 'cross-site' });

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('refuses a POST the browser marked cross-site', () => {
    const { next, res } = call('POST', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.test' });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: expect.objectContaining({ code: 'CROSS_SITE_REQUEST' }),
    });
  });

  it('refuses a write whose Origin names another host', () => {
    const { next, res } = call('POST', { host: 'app.test', origin: 'https://evil.test' });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('refuses an opaque Origin, which can never match the app host', () => {
    const { next, res } = call('POST', { host: 'app.test', origin: 'null' });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('allows a same-origin write', () => {
    const { next, res } = call('POST', { host: 'app.test', origin: 'https://app.test' });

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('allows a non-browser client, which carries no ambient credentials', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const { next, res } = call(method, { host: 'app.test' });

      expect(next).toHaveBeenCalledOnce();
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  it('allows a reverse-proxied same-origin write matching X-Forwarded-Host', () => {
    const { next, res } = call('POST', {
      host: '127.0.0.1:3000',
      'x-forwarded-host': 'ais-dev.run.app, proxy.internal',
      origin: 'https://ais-dev.run.app',
    });

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('still refuses cross-site writes even when X-Forwarded-Host matches Origin', () => {
    const { next, res } = call('POST', {
      host: '127.0.0.1:3000',
      'x-forwarded-host': 'ais-dev.run.app',
      'sec-fetch-site': 'cross-site',
      origin: 'https://ais-dev.run.app',
    });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });
});
