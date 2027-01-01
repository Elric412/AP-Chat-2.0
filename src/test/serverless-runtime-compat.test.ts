/**
 * Regression tests for the serverless (Vercel) entry point.
 *
 * Vercel's Node.js runtime attaches lazy request helpers, consumes the request
 * stream before the handler runs and overrides response helpers. The workspace
 * creation POST used to fail with FUNCTION_INVOCATION_FAILED in that
 * environment. These tests drive the real handler through a faithful helper
 * shim (the same stream replay and property overrides) and require normal JSON
 * responses instead.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkspaceRecord } from '../workspace/types';

function restoreBody(req: http.IncomingMessage, body: Buffer): void {
  const replicateBody = new PassThrough();
  const replayOn = replicateBody.on.bind(replicateBody);
  const originalOn = req.on.bind(req);
  req.read = replicateBody.read.bind(replicateBody);
  req.on = req.addListener = ((name: string, cb: (...args: unknown[]) => void) =>
    name === 'data' || name === 'end' ? replayOn(name, cb) : originalOn(name, cb)) as typeof req.on;
  replicateBody.write(body);
  replicateBody.end();
}

function setLazyProp(req: http.IncomingMessage, prop: string, getter: () => unknown): void {
  Object.defineProperty(req, prop, {
    configurable: true,
    enumerable: true,
    get: () => {
      const value = getter();
      Object.defineProperty(req, prop, { configurable: true, enumerable: true, writable: true, value });
      return value;
    },
    set: (value: unknown) => {
      Object.defineProperty(req, prop, { configurable: true, enumerable: true, writable: true, value });
    },
  });
}

function parseVercelBody(body: Buffer, contentType: string | undefined): unknown {
  const type = (contentType ?? 'text/plain').split(';')[0]?.trim().toLowerCase() ?? 'text/plain';
  if (type === 'application/json') {
    const text = body.toString('utf8');
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      const error = new Error('Invalid JSON') as Error & { statusCode: number };
      error.statusCode = 400;
      throw error;
    }
  }
  if (type === 'application/octet-stream') return body;
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(body.toString('utf8')));
  if (type === 'text/plain') return body.toString('utf8');
  return undefined;
}

/** Mirror Vercel's addHelpers: consume the stream, replay, override properties. */
async function addVercelHelpers(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  setLazyProp(req, 'query', () => {
    const query: Record<string, string | string[]> = {};
    new URL(req.url ?? '/', 'http://localhost').searchParams.forEach((value, key) => {
      const existing = query[key];
      query[key] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
    });
    return query;
  });
  setLazyProp(req, 'cookies', () => ({}));

  const contentType = req.headers['content-type'];
  let body = Buffer.from('');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    body = Buffer.concat(chunks);
    restoreBody(req, body);
  }
  setLazyProp(req, 'body', () => parseVercelBody(body, contentType));

  const response = res as http.ServerResponse & Record<string, unknown>;
  response.status = (code: number) => {
    res.statusCode = code;
    return response;
  };
  response.send = (payload: unknown) => {
    if (payload !== null && typeof payload === 'object' && !Buffer.isBuffer(payload)) {
      const responseJson = response.json as (value: unknown) => unknown;
      return responseJson(payload);
    }
    res.setHeader('content-type', 'text/html');
    res.end(Buffer.isBuffer(payload) ? payload : String(payload ?? ''));
    return response;
  };
  response.json = (payload: unknown) => {
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
    return response;
  };
  response.redirect = (url: string) => {
    res.statusCode = 307;
    res.setHeader('location', url);
    res.end();
    return response;
  };
}

let server: http.Server;
let origin = '';
let root = '';

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-vercel-helpers-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.SKILLS_DIR = path.join(root, 'skills');
  process.env.EXECUTION_DATA_DIR = path.join(root, 'execution');
  process.env.VERCEL = '1';

  const handler = (await import('../../api/_handler')).default;
  server = http.createServer((req, res) => {
    void addVercelHelpers(req, res)
      .then(() => handler(req, res))
      .catch((error: unknown) => {
        res.statusCode = 500;
        res.end(JSON.stringify({ harnessError: error instanceof Error ? error.message : String(error) }));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.VERCEL;
  fs.rmSync(root, { recursive: true, force: true });
});

const session = { 'x-session-id': 'sess_vercel-helpers-00001' };

describe('serverless runtime with Vercel request helpers', () => {
  it('creates an execution workspace from a POST JSON body', async () => {
    const res = await fetch(`${origin}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...session },
      body: JSON.stringify({ name: 'Vercel Helper Workspace', conversationId: 'conv_vercel_helpers' }),
    });
    const createText = await res.text();
    expect(res.status, createText).toBe(201);
    const payload = JSON.parse(createText) as { workspace: WorkspaceRecord };
    expect(payload.workspace.name).toBe('Vercel Helper Workspace');
    expect(payload.workspace.conversationIds).toContain('conv_vercel_helpers');

    const listRes = await fetch(`${origin}/api/workspaces`, { headers: session });
    expect(listRes.status).toBe(200);
    const listed = await listRes.json() as { workspaces: WorkspaceRecord[] };
    expect(listed.workspaces.some((item) => item.workspaceId === payload.workspace.workspaceId)).toBe(true);
  });

  it('returns a controlled 400 for malformed JSON instead of crashing', async () => {
    const res = await fetch(`${origin}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...session },
      body: '{"name": ',
    });
    expect(res.status).toBe(400);
    const payload = await res.json() as { error: { code: string; message: string } };
    expect(payload.error.code).toBe('INVALID_REQUEST_BODY');
    expect(payload.error.message.length).toBeGreaterThan(0);
  });

  it('keeps the cross-site write guard active after helpers are normalized', async () => {
    const res = await fetch(`${origin}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.test', ...session },
      body: JSON.stringify({ name: 'Nope' }),
    });
    expect(res.status).toBe(403);
    const payload = await res.json() as { error: { code: string } };
    expect(payload.error.code).toBe('CROSS_SITE_REQUEST');
  });

  it('reports capability probes as unavailable on serverless hosts without spawning', async () => {
    const { probePtySupport } = await import('../server/shell/server-shell-tasks');
    const { probeSandbox } = await import('../harness/permissions');
    expect(probePtySupport().available).toBe(false);
    expect(probeSandbox().enforced).toBe(false);
  });

  it('does not throw at construction when workspace storage is unwritable; create fails with a typed 503 error', async () => {
    const file = path.join(root, 'not-a-directory');
    fs.writeFileSync(file, 'x');
    const records: WorkspaceRecord[] = [];
    const { WorkspaceError } = await import('../workspace/types');
    const { WorkspaceService } = await import('../server/workspace/workspace-service');
    const registry = {
      load: () => records,
      put: (record: WorkspaceRecord) => { records.push(record); },
      remove: () => undefined,
    };
    const service = new WorkspaceService({
      baseDir: path.join(file, 'workspaces'),
      registry,
      sandbox: {
        bindWorkspace: (_conversationId, rootDir) => rootDir,
        unbindWorkspace: () => undefined,
        workspaceForConversation: () => null,
      },
    });
    let caught: unknown;
    try {
      service.create('user-a', { name: 'Broken storage' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkspaceError);
    expect(caught instanceof WorkspaceError ? caught.kind : null).toBe('sandbox_unavailable');
  });
});
