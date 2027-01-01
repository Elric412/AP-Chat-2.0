/**
 * Regression tests for the Vercel entry point.
 *
 * `api/[...path].js` is the handler production actually serves, but the
 * cross-site write guard was only exercised through the middleware in
 * isolation. This drives the real handler over HTTP: a cross-site POST must be
 * refused, a same-origin one must reach the router, and the baseline security
 * headers must be present on both entry points.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let server: http.Server;
let origin = '';
let tempDirs: string[] = [];

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  method: string,
  route: string,
  headers: Record<string, string>,
  body?: string,
): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const req = http.request(`${origin}${route}`, { method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

beforeAll(async () => {
  // A serverless filesystem is read-only except /tmp; keep this test out of the
  // checked-in data directory too.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-entrypoint-'));
  tempDirs = [root];
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.SKILLS_DIR = path.join(root, 'skills');
  process.env.EXECUTION_DATA_DIR = path.join(root, 'execution');

  const handler = (await import('../../api/[...path]')).default;
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe('serverless entry point', () => {
  it('refuses a cross-site write before any route runs', async () => {
    const reply = await request(
      'POST',
      '/api/runs',
      {
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.test',
      },
      JSON.stringify({ conversationId: 'conv_x', type: 'chat', input: { text: 'hi' } }),
    );

    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body).error.code).toBe('CROSS_SITE_REQUEST');
  });

  it('refuses a write whose Origin names another host', async () => {
    const reply = await request('POST', '/api/conversations', {
      'content-type': 'application/json',
      origin: 'https://evil.test',
    }, JSON.stringify({ id: 'conv_attacker' }));

    expect(reply.status).toBe(403);
  });

  it('lets a same-origin write reach the router', async () => {
    const reply = await request(
      'POST',
      '/api/not-a-route',
      { 'content-type': 'application/json', origin },
      '{}',
    );

    // The guard passed and the API's own 404 answered; a guard rejection would
    // be 403 with CROSS_SITE_REQUEST.
    expect(reply.status).toBe(404);
    expect(reply.body).toContain('API endpoint not found');
  });

  it('serves the baseline security headers', async () => {
    const reply = await request('GET', '/api/health', {});

    expect(reply.status).toBe(200);
    expect(reply.headers['x-content-type-options']).toBe('nosniff');
    expect(reply.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(reply.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    const parsed = JSON.parse(reply.body) as {
      geminiProxy?: boolean;
      capabilities?: { durableRuns?: boolean; geminiProxy?: boolean };
    };
    expect(parsed.geminiProxy).toBe(true);
    expect(parsed.capabilities?.geminiProxy).toBe(true);
    expect(parsed.capabilities?.durableRuns).toBe(false);
  });

  it('handles GET /api/runs and mounts /api/gemini/stream without invocation failure', async () => {
    const runsReply = await request('GET', '/api/runs?conversationId=conv_stateless', {});
    expect(runsReply.status).toBe(200);

    const streamReply = await request(
      'POST',
      '/api/gemini/stream',
      { 'content-type': 'application/json', origin },
      JSON.stringify({ model: 'gemini-3.1-flash-lite', payload: { contents: [] } }),
    );
    expect(streamReply.status).toBe(401);
    expect(JSON.parse(streamReply.body).error?.code).toBe('AUTH_KEY_MISSING');
  });

  it('ships plain ESM api entrypoints whose relative imports resolve under Node', () => {
    // Vercel runs api/index.js as-is without rewriting relative specifiers, so
    // the entrypoints must stay plain JavaScript and import sibling files with
    // explicit extensions. Extensionless TS imports caused the deployed
    // function to exit with ERR_MODULE_NOT_FOUND (FUNCTION_INVOCATION_FAILED).
    const apiDir = path.join(process.cwd(), 'api');
    for (const entry of ['index.js', '[...path].js']) {
      const entryPath = path.join(apiDir, entry);
      expect(fs.existsSync(entryPath), entry).toBe(true);
      const source = fs.readFileSync(entryPath, 'utf8');
      expect(source, entry).toContain("from './_handler.js'");
    }
    const handlerPath = path.join(apiDir, '_handler.js');
    expect(fs.existsSync(handlerPath)).toBe(true);
    const handlerSource = fs.readFileSync(handlerPath, 'utf8');
    expect(handlerSource).toContain("import('./_app.mjs')");
    for (const name of ['index.ts', '[...path].ts', '_handler.ts']) {
      expect(fs.existsSync(path.join(apiDir, name)), name).toBe(false);
    }
  });

  it('ships the on-disk skill library with the serverless function', () => {
    // The loader discovers skills from `.agents/skills` on the function's own
    // filesystem, and the deployment shipped none of that directory: the catalog
    // was empty and `load_skill` failed there. Vercel only copies what
    // `includeFiles` names.
    const config = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8'),
    ) as { functions?: Record<string, { includeFiles?: string }> };
    const includeFiles = config.functions?.['api/**/*.js']?.includeFiles ?? '';
    expect(includeFiles).toContain('node_modules/node-unrar-js/js/**');
    expect(includeFiles).toContain('.agents/skills/**');

    const skillsRoot = path.join(process.cwd(), '.agents/skills');
    const discovered = fs
      .readdirSync(skillsRoot, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && fs.existsSync(path.join(skillsRoot, entry.name, 'SKILL.md')),
      );
    expect(discovered.length).toBeGreaterThan(0);
  });

  it('rewrites all /api/* paths to /api/index on Vercel and handles workspace creation', async () => {
    const config = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8'),
    ) as { rewrites?: Array<{ source?: string; destination?: string }> };
    const apiRewrite = config.rewrites?.find((rule) => rule.source === '/api/(.*)');
    expect(apiRewrite?.destination).toBe('/api/index');

    const indexHandler = (await import('../../api/index')).default;
    const wsServer = http.createServer(indexHandler);
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = wsServer.address() as AddressInfo;
      const wsOrigin = `http://127.0.0.1:${port}`;
      const sessionHeader = { 'x-session-id': 'sess_vercel-workspace-00001' };
      const createRes = await fetch(`${wsOrigin}/api/workspaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: wsOrigin, ...sessionHeader },
        body: JSON.stringify({ name: 'Vercel Workspace' }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { workspace: { workspaceId: string; name: string } };
      expect(created.workspace.name).toBe('Vercel Workspace');

      const listRes = await fetch(`${wsOrigin}/api/workspaces`, { headers: sessionHeader });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { workspaces: Array<{ workspaceId: string }> };
      expect(listed.workspaces.some((w) => w.workspaceId === created.workspace.workspaceId)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    }
  });

  it('resolves storage directories into /tmp when VERCEL=1 and explicit env vars are unset', async () => {
    const { resolveDataDir, resolveExecutionDataDir, resolveSandboxDir } = await import('../server/storage/paths');
    const prevVercel = process.env.VERCEL;
    const prevData = process.env.DATA_DIR;
    const prevExec = process.env.EXECUTION_DATA_DIR;
    const prevSandbox = process.env.SANDBOX_DATA_DIR;
    try {
      process.env.VERCEL = '1';
      delete process.env.DATA_DIR;
      delete process.env.EXECUTION_DATA_DIR;
      delete process.env.SANDBOX_DATA_DIR;
      expect(resolveDataDir()).toBe(path.join(os.tmpdir(), 'byok-data'));
      expect(resolveExecutionDataDir()).toBe(path.join(os.tmpdir(), 'byok-execution'));
      expect(resolveSandboxDir()).toBe(path.join(os.tmpdir(), 'byok-data', 'sandboxes'));
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevData === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevData;
      if (prevExec === undefined) delete process.env.EXECUTION_DATA_DIR;
      else process.env.EXECUTION_DATA_DIR = prevExec;
      if (prevSandbox === undefined) delete process.env.SANDBOX_DATA_DIR;
      else process.env.SANDBOX_DATA_DIR = prevSandbox;
    }
  });
});
