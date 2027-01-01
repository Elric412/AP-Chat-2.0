// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  isBlockedAddress,
  isPathAllowed,
  parseRobots,
  resetSafeFetchCaches,
  safeFetchPage,
  USER_FETCH_LIMIT,
  consumeUserFetchQuota,
  type DnsAnswer,
} from '../server/web/safe-fetch';

/**
 * All of these run offline against a local server. The SSRF policy is exercised
 * with the REAL address blocklist; only the resolver and the port allowlist are
 * injected, which is how production resolves names too.
 */

let server: http.Server;
let basePort = 0;
let hits: string[] = [];

let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body><h1>ok</h1></body></html>');
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  basePort = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  resetSafeFetchCaches();
  hits = [];
  handler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>ok</h1></body></html>');
  };
});

const localUrl = (path = '/') => `http://public.test:${basePort}${path}`;

/** The local test server stands in for a public host; everything else keeps
 *  the real blocklist, so a test never accidentally disables SSRF defence. */
const testPolicy = (address: string) => (address === '127.0.0.1' ? false : isBlockedAddress(address));

function deps(options: {
  answers?: Record<string, DnsAnswer[]>;
  onLookup?: (hostname: string) => void;
  skipRobots?: boolean;
} = {}) {
  const answers = options.answers ?? { 'public.test': [{ address: '127.0.0.1', family: 4 }] };
  return {
    isBlockedAddress: testPolicy,
    allowedPorts: new Set([basePort]),
    skipRobots: options.skipRobots,
    lookup: async (hostname: string): Promise<DnsAnswer[]> => {
      options.onLookup?.(hostname);
      return answers[hostname] ?? [];
    },
  };
}

const html = (body: string) => `<!doctype html><html><body>${body}</body></html>`;

describe('address policy', () => {
  it('refuses loopback, private, CGNAT, metadata and reserved ranges', () => {
    for (const address of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1',
      '100.64.0.1', '169.254.169.254', '0.0.0.0', '224.0.0.1',
      '198.18.0.1', '255.255.255.255',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    for (const address of ['::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '2001:db8::1']) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    // IPv4-mapped IPv6 is unwrapped and checked against the v4 table.
    expect(isBlockedAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedAddress('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedAddress('::ffff:8.8.8.8')).toBe(false);
  });

  it('allows public addresses and fails closed on values it cannot classify', () => {
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('2606:4700:4700::1111')).toBe(false);
    expect(isBlockedAddress('not-an-ip')).toBe(true);
  });
});

describe('robots.txt', () => {
  it('honors the longest matching rule and the wildcard group', () => {
    const rules = parseRobots([
      'User-agent: *',
      'Disallow: /private',
      'Allow: /private/public',
      '',
      'User-agent: otherbot',
      'Disallow: /',
    ].join('\n'));
    expect(isPathAllowed('/blog', rules)).toBe(true);
    expect(isPathAllowed('/private/secret', rules)).toBe(false);
    expect(isPathAllowed('/private/public/ok', rules)).toBe(true);
  });

  it('supports wildcard and end-anchor patterns', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*');
    expect(isPathAllowed('/doc.pdf', rules)).toBe(false);
    expect(isPathAllowed('/doc.pdf.html', rules)).toBe(true);
    expect(isPathAllowed('/tmp/anything', rules)).toBe(false);
  });
});

describe('safe fetch', () => {
  it('returns the page on the happy path', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('<h1>Hello</h1>'));
    };
    const outcome = await safeFetchPage({ url: localUrl('/page') }, deps());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.status).toBe(200);
    expect(outcome.page.redirects).toBe(0);
    expect(outcome.page.body).toContain('Hello');
    expect(outcome.page.finalUrl).toBe(localUrl('/page'));
  });

  it('refuses a host that resolves to a private address without connecting', async () => {
    const outcome = await safeFetchPage(
      { url: 'http://metadata.test/latest/meta-data/' },
      {
        allowedPorts: new Set([basePort]),
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      },
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('blocked_by_policy');
    expect(hits).toHaveLength(0);
  });

  it('refuses when any resolved answer is blocked, not just the first', async () => {
    const outcome = await safeFetchPage(
      { url: localUrl('/mixed') },
      {
        allowedPorts: new Set([basePort]),
        skipRobots: true,
        lookup: async () => [
          { address: '8.8.8.8', family: 4 },
          { address: '10.0.0.7', family: 4 },
        ],
      },
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('blocked_by_policy');
    expect(hits).toHaveLength(0);
  });

  it('pins the connection to the address it validated (DNS rebinding)', async () => {
    let lookups = 0;
    // First answer is the vetted public host; a second resolution would return
    // a private address. Pinning means the connection never asks again.
    const outcome = await safeFetchPage(
      { url: localUrl('/pin') },
      {
        isBlockedAddress: testPolicy,
        allowedPorts: new Set([basePort]),
        skipRobots: true,
        lookup: async () => {
          lookups += 1;
          return lookups === 1
            ? [{ address: '127.0.0.1', family: 4 }]
            : [{ address: '10.0.0.9', family: 4 }];
        },
      },
    );
    expect(outcome.ok).toBe(true);
    expect(lookups).toBe(1);
    expect(hits).toEqual(['/pin']);
  });

  it('re-validates redirects and blocks one that targets a private address', async () => {
    handler = (req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('no robots');
        return;
      }
      res.writeHead(302, { Location: `http://internal.test:${basePort}/secret` });
      res.end();
    };
    const outcome = await safeFetchPage(
      { url: localUrl('/start') },
      {
        isBlockedAddress: testPolicy,
        allowedPorts: new Set([basePort]),
        lookup: async (hostname) => (hostname === 'public.test'
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '10.0.0.5', family: 4 }]),
      },
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('blocked_by_policy');
    // The first hop was requested; the private destination never was.
    expect(hits).toContain('/start');
    expect(hits).not.toContain('/secret');
  });

  it('follows a safe redirect and counts it', async () => {
    handler = (req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/next' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html('<p>next</p>'));
    };
    const outcome = await safeFetchPage({ url: localUrl('/start') }, deps());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.redirects).toBe(1);
    expect(outcome.page.finalUrl).toBe(localUrl('/next'));
  });

  it('refuses a redirect loop', async () => {
    handler = (req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('no robots');
        return;
      }
      const count = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('n') ?? '0');
      res.writeHead(302, { Location: `/loop?n=${count + 1}` });
      res.end();
    };
    const outcome = await safeFetchPage({ url: localUrl('/loop?n=0') }, deps());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message).toMatch(/redirects/i);
  });

  it('truncates an oversized body at the byte cap', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('x'.repeat(20_000));
    };
    const outcome = await safeFetchPage({ url: localUrl('/big'), maxBytes: 1024 }, deps());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.truncated).toBe(true);
    expect(outcome.page.body.length).toBeLessThanOrEqual(1024);
  });

  it('reports a timeout instead of hanging', async () => {
    handler = (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('late');
      }, 1_500);
    };
    const outcome = await safeFetchPage({ url: localUrl('/slow'), timeoutMs: 1_000 }, deps());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('timeout');
  });

  it('refuses a disallowed content type', async () => {
    handler = (req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('no robots');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from([0, 1, 2, 3]));
    };
    const outcome = await safeFetchPage({ url: localUrl('/bin') }, deps());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('unsupported_type');
  });

  it('honors robots.txt and refuses a disallowed path', async () => {
    handler = (req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('User-agent: *\nDisallow: /private\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html('<p>secret</p>'));
    };
    const outcome = await safeFetchPage({ url: localUrl('/private/secret') }, deps());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('blocked_by_policy');
    expect(outcome.message).toMatch(/robots\.txt/);
    expect(hits).not.toContain('/private/secret');
  });

  it('allows a path robots.txt permits', async () => {
    handler = (req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('User-agent: *\nDisallow: /private\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html('<p>public</p>'));
    };
    const outcome = await safeFetchPage({ url: localUrl('/blog') }, deps());
    expect(outcome.ok).toBe(true);
  });

  it('refuses schemes, ports, credentials and non-canonical numeric hosts', async () => {
    expect((await safeFetchPage({ url: 'ftp://public.test/x' }, deps())).ok).toBe(false);
    expect((await safeFetchPage({ url: 'http://public.test:22/x' }, deps())).ok).toBe(false);
    expect((await safeFetchPage({ url: 'http://user:pass@public.test/x' }, deps())).ok).toBe(false);
    const numeric = await safeFetchPage({ url: 'http://2130706433/x' }, deps());
    expect(numeric.ok).toBe(false);
    if (numeric.ok) return;
    expect(numeric.code).toBe('blocked_by_policy');
    expect(hits).toHaveLength(0);
  });

  it('serves a repeat request from the cache', async () => {
    const request = { url: localUrl('/cached') };
    const first = await safeFetchPage(request, deps());
    const second = await safeFetchPage(request, deps());
    expect(first.ok && second.ok).toBe(true);
    // robots.txt is fetched once, the page once: the second call is cached.
    expect(hits.filter((hit) => hit !== '/robots.txt')).toEqual(['/cached']);
  });
});

describe('per-tenant fetch quota', () => {
  it('stops at the limit inside the window and refills afterwards', () => {
    const userId = 'quota-user';
    const start = 1_000_000;
    for (let index = 0; index < USER_FETCH_LIMIT; index++) {
      expect(consumeUserFetchQuota(userId, start + index)).toBe(true);
    }
    expect(consumeUserFetchQuota(userId, start + USER_FETCH_LIMIT)).toBe(false);
    expect(consumeUserFetchQuota(userId, start + 61_000)).toBe(true);
  });
});
