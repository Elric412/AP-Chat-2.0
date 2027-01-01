import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceRouter } from './routes';
import { WorkspaceService, type WorkspaceRegistryPort, type WorkspaceSandboxBindingPort } from './workspace-service';
import type { WorkspaceRecord } from '../../workspace/types';

class MemoryRegistry implements WorkspaceRegistryPort {
  records = new Map<string, WorkspaceRecord>();
  load(): WorkspaceRecord[] { return [...this.records.values()]; }
  put(record: WorkspaceRecord): void { this.records.set(record.workspaceId, record); }
  remove(workspaceId: string): void { this.records.delete(workspaceId); }
}

class FakeSandbox implements WorkspaceSandboxBindingPort {
  bindWorkspace(): string { return ''; }
  unbindWorkspace(): void {}
  workspaceForConversation(): { workspaceId: string; rootDir: string } | null { return null; }
}

let baseUrl = '';
let server: http.Server;
let baseDir = '';
let service: WorkspaceService;

async function api<T>(method: string, route: string, user: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'x-test-user': user,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed as T };
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 6000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error('Timed out waiting for route condition');
}

beforeAll(async () => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-ws-routes-'));
  service = new WorkspaceService({
    baseDir,
    registry: new MemoryRegistry(),
    sandbox: new FakeSandbox(),
    // These tests pin the local runtime so a configured remote sandbox never runs during unit tests.
    runtimeKind: () => 'local',
  });
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const user = req.headers['x-test-user'];
    (req as unknown as { user: { id: string; isAnonymous: boolean } }).user = { id: typeof user === 'string' && user ? user : 'user-a', isAnonymous: false };
    next();
  });
  app.use('/api', createWorkspaceRouter(service));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  service.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(baseDir, { recursive: true, force: true });
});

afterEach(() => {
  // Each test uses its own workspace and cleans up what it created.
});

describe('workspace HTTP API', () => {
  it('scopes workspaces to the tenant and enforces the isolated profile by default', async () => {
    const created = await api<{ workspace: WorkspaceRecord }>('POST', '/api/workspaces', 'user-a', { name: 'API workspace' });
    expect(created.status).toBe(201);
    const id = created.body.workspace.workspaceId;
    expect(created.body.workspace.policy.executionProfile).toBe('isolated');

    const listA = await api<{ workspaces: WorkspaceRecord[] }>('GET', '/api/workspaces', 'user-a');
    expect(listA.body.workspaces.map((item) => item.workspaceId)).toContain(id);
    const listB = await api<{ workspaces: WorkspaceRecord[] }>('GET', '/api/workspaces', 'user-b');
    expect(listB.body.workspaces).toHaveLength(0);

    const foreign = await api<{ error: string }>('GET', `/api/workspaces/${id}`, 'user-b');
    expect(foreign.status).toBe(404);
    expect((await api('GET', `/api/workspaces/${id}/files`, 'user-b')).status).toBe(404);
    expect((await api('POST', `/api/workspaces/${id}/exec`, 'user-b', { command: 'echo no' })).status).toBe(404);
    expect((await api('DELETE', `/api/workspaces/${id}`, 'user-b')).status).toBe(404);

    const detail = await api<{ isolation: { enforced: boolean; canExecute: boolean } }>('GET', `/api/workspaces/${id}`, 'user-a');
    expect(detail.status).toBe(200);
    if (!detail.body.isolation.enforced) {
      const refused = await api<{ result: { status: string; errorKind: string; isolation: string } }>('POST', `/api/workspaces/${id}/exec`, 'user-a', { command: 'echo hi' });
      expect(refused.status).toBe(200);
      expect(refused.body.result.errorKind).toBe('sandbox_unavailable');
      expect(refused.body.result.isolation).toBe('refused');
    }
  });

  it('edits files, executes in trusted-local mode and reports changed files', async () => {
    const created = await api<{ workspace: WorkspaceRecord }>('POST', '/api/workspaces', 'user-a', { name: 'Files' });
    const id = created.body.workspace.workspaceId;
    const denied = await api<{ result: { errorKind: string } }>('POST', `/api/workspaces/${id}/exec`, 'user-a', { command: 'echo nope' });
    expect(denied.status).toBe(200);
    expect(denied.body.result.errorKind).toBe('sandbox_unavailable');

    const patched = await api<{ workspace: WorkspaceRecord }>('PATCH', `/api/workspaces/${id}`, 'user-a', {
      policy: { executionProfile: 'trusted-local' },
      limits: { maxProcesses: 4 },
    });
    expect(patched.body.workspace.policy.executionProfile).toBe('trusted-local');
    expect(patched.body.workspace.limits.maxProcesses).toBe(4);

    const write = await api<{ file: { revision: string; bytes: number } }>('PUT', `/api/workspaces/${id}/file`, 'user-a', {
      path: 'src/hello.txt',
      content: 'hello workspace\n',
    });
    expect(write.status).toBe(200);
    expect(write.body.file.bytes).toBe(16);

    const listing = await api<{ entries: { name: string; kind: string }[] }>('GET', `/api/workspaces/${id}/files?path=src`, 'user-a');
    expect(listing.body.entries.map((entry) => entry.name)).toEqual(['hello.txt']);
    const read = await api<{ file: { binary: false; content: string } }>('GET', `/api/workspaces/${id}/file?path=src/hello.txt`, 'user-a');
    expect(read.body.file.content).toBe('hello workspace\n');
    const search = await api<{ search: { matches: { path: string }[] } }>('GET', `/api/workspaces/${id}/search?q=workspace`, 'user-a');
    expect(search.body.search.matches[0]?.path).toBe('src/hello.txt');

    const traversal = await api<{ errorKind: string }>('GET', `/api/workspaces/${id}/file?path=../escaped.txt`, 'user-a');
    expect(traversal.status).toBe(400);
    expect(traversal.body.errorKind).toBe('invalid_path');

    const exec = await api<{ result: { status: string; stdout: string; changedFiles: string[] } }>('POST', `/api/workspaces/${id}/exec`, 'user-a', { command: 'echo generated > out.txt' });
    expect(exec.body.result.status).toBe('success');
    expect(exec.body.result.changedFiles).toContain('out.txt');

    const events = await api<{ events: { type: string }[] }>('GET', `/api/workspaces/${id}/events`, 'user-a');
    expect(events.body.events.some((event) => event.type === 'file.written')).toBe(true);
    expect(events.body.events.some((event) => event.type === 'command.completed')).toBe(true);
  });

  it('starts background processes, streams their log, controls lifecycle and proxies an exposed preview', async () => {
    const created = await api<{ workspace: WorkspaceRecord }>('POST', '/api/workspaces', 'user-a', {
      name: 'Preview',
      policy: { executionProfile: 'trusted-local' },
    });
    const id = created.body.workspace.workspaceId;
    await api('PUT', `/api/workspaces/${id}/file`, 'user-a', {
      path: 'preview.mjs',
      content: [
        "import http from 'node:http';",
        "const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<html><body><a href=\"/next\">ready</a><img src=\"/logo.png\"></body></html>'); });",
        "server.listen(0, '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + server.address().port));",
        '',
      ].join('\n'),
    });
    const started = await api<{ process: { processId: string; status: string } }>('POST', `/api/workspaces/${id}/processes`, 'user-a', {
      command: 'node preview.mjs',
      timeoutMs: 20_000,
    });
    expect(started.status).toBe(201);
    const pid = started.body.process.processId;

    const preview = await waitFor(async () => {
      const res = await api<{ previews: { port: number; exposed: boolean }[] }>('GET', `/api/workspaces/${id}/processes`, 'user-a');
      return res.body.previews[0] ?? null;
    });
    expect(preview.exposed).toBe(false);

    const log = await waitFor(async () => {
      const res = await api<{ log: { text: string; nextOffset: number } }>('GET', `/api/workspaces/${id}/processes/${pid}/log?offset=0&limit=4000`, 'user-a');
      return res.body.log.text.includes('listening on') ? res.body.log : null;
    });
    expect(log.nextOffset).toBeGreaterThan(0);

    const blockedProxy = await fetch(`${baseUrl}/api/workspaces/${id}/previews/${preview.port}/`);
    expect(blockedProxy.status).toBe(403);

    const exposed = await api<{ preview: { exposed: boolean } }>('POST', `/api/workspaces/${id}/previews/${preview.port}/expose`, 'user-a', { exposed: true });
    expect(exposed.body.preview.exposed).toBe(true);

    const proxied = await fetch(`${baseUrl}/api/workspaces/${id}/previews/${preview.port}/`);
    expect(proxied.status).toBe(200);
    const html = await proxied.text();
    expect(html).toContain('ready');
    expect(html).toContain(`href="/api/workspaces/${id}/previews/${preview.port}/next"`);
    expect(html).toContain(`src="/api/workspaces/${id}/previews/${preview.port}/logo.png"`);
    // Another tenant cannot use the proxy for this workspace.
    const foreignProxy = await fetch(`${baseUrl}/api/workspaces/${id}/previews/${preview.port}/`, { headers: { 'x-test-user': 'user-b' } });
    expect(foreignProxy.status).toBe(404);

    const stopped = await api<{ process: { status: string } }>('POST', `/api/workspaces/${id}/processes/${pid}/stop`, 'user-a', {});
    expect(stopped.status).toBe(200);
    expect(['cancelled', 'exited', 'signaled']).toContain(stopped.body.process.status);
    await api('DELETE', `/api/workspaces/${id}`, 'user-a');
  });

  it('registers and invokes workspace script tools through the API and refuses policy-gated actions', async () => {
    const created = await api<{ workspace: WorkspaceRecord }>('POST', '/api/workspaces', 'user-a', {
      name: 'Tools',
      policy: { executionProfile: 'trusted-local', allowDependencyInstall: false },
    });
    const id = created.body.workspace.workspaceId;
    await api('PUT', `/api/workspaces/${id}/file`, 'user-a', {
      path: 'scripts/count.py',
      content: "import json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps({'count': len(data['items'])}))\n",
    });
    const installDenied = await api<{ errorKind: string }>('POST', `/api/workspaces/${id}/install`, 'user-a', {});
    expect(installDenied.status).toBe(403);
    expect(installDenied.body.errorKind).toBe('permission_denied');
    const gitDenied = await api<{ errorKind: string }>('POST', `/api/workspaces/${id}/git/commit`, 'user-a', { message: 'nope' });
    expect(gitDenied.status).toBe(403);
    expect(gitDenied.body.errorKind).toBe('permission_denied');

    const registered = await api<{ tool: { id: string; version: number } }>('POST', `/api/workspaces/${id}/tools`, 'user-a', {
      name: 'item-counter',
      description: 'Counts items.',
      runtime: 'python',
      implementationPath: 'scripts/count.py',
      inputSchema: {
        type: 'object',
        properties: { items: { type: 'array', items: { type: 'string' } } },
        required: ['items'],
        additionalProperties: false,
      },
      capabilities: ['compute'],
      tests: [{ name: 'counts', input: { items: ['a', 'b'] }, expect: { jsonEquals: { count: 2 } } }],
    });
    expect(registered.status).toBe(201);
    const toolId = registered.body.tool.id;

    const tested = await api<{ report: { passed: boolean; results: unknown[] } }>('POST', `/api/workspaces/${id}/tools/${toolId}/test`, 'user-a', {});
    expect(tested.body.report.passed).toBe(true);
    const invoked = await api<{ result: { status: string; output: { count: number } } }>('POST', `/api/workspaces/${id}/tools/${toolId}/run`, 'user-a', {
      input: { items: ['x', 'y', 'z'] },
    });
    expect(invoked.body.result.status).toBe('success');
    expect(invoked.body.result.output).toEqual({ count: 3 });

    // Broken v2: regression test catches the defect, v3 repairs it, and
    // rollback restores the verified v1 implementation by hash.
    await api('PUT', `/api/workspaces/${id}/file`, 'user-a', {
      path: 'scripts/count_bad.py',
      content: "import json, sys\njson.load(sys.stdin)\nprint(json.dumps({'count': -1}))\n",
    });
    const registeredBroken = await api<{ tool: { id: string; version: number } }>('POST', `/api/workspaces/${id}/tools`, 'user-a', {
      id: toolId,
      name: 'item-counter',
      runtime: 'python',
      implementationPath: 'scripts/count_bad.py',
    });
    expect(registeredBroken.body.tool.version).toBe(2);
    const brokenTest = await api<{ report: { passed: boolean } }>('POST', `/api/workspaces/${id}/tools/${toolId}/test`, 'user-a', {});
    expect(brokenTest.body.report.passed).toBe(false);
    const brokenRun = await api<{ result: { output: { count: number } } }>('POST', `/api/workspaces/${id}/tools/${toolId}/run`, 'user-a', {
      input: { items: ['x', 'y', 'z'] },
    });
    expect(brokenRun.body.result.output).toEqual({ count: -1 });

    await api('PUT', `/api/workspaces/${id}/file`, 'user-a', {
      path: 'scripts/count_fixed.py',
      content: "import json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps({'count': len(data['items'])}))\n",
    });
    const registeredFixed = await api<{ tool: { version: number } }>('POST', `/api/workspaces/${id}/tools`, 'user-a', {
      id: toolId,
      name: 'item-counter',
      runtime: 'python',
      implementationPath: 'scripts/count_fixed.py',
    });
    expect(registeredFixed.body.tool.version).toBe(3);
    const fixedTest = await api<{ report: { passed: boolean } }>('POST', `/api/workspaces/${id}/tools/${toolId}/test`, 'user-a', {});
    expect(fixedTest.body.report.passed).toBe(true);

    const rolledBack = await api<{ tool: { version: number; versions: unknown[] } }>('POST', `/api/workspaces/${id}/tools/${toolId}/rollback`, 'user-a', { version: 1 });
    expect(rolledBack.status).toBe(200);
    expect(rolledBack.body.tool.version).toBe(1);
    expect(rolledBack.body.tool.versions).toHaveLength(3);
    const afterRollback = await api<{ result: { status: string; output: { count: number } } }>('POST', `/api/workspaces/${id}/tools/${toolId}/run`, 'user-a', {
      input: { items: ['x', 'y', 'z'] },
    });
    expect(afterRollback.body.result.status).toBe('success');
    expect(afterRollback.body.result.output).toEqual({ count: 3 });
    const persisted = await api<{ tools: { id: string; version: number }[] }>('GET', `/api/workspaces/${id}/tools`, 'user-a');
    expect(persisted.body.tools.find((tool) => tool.id === toolId)?.version).toBe(1);

    const disabled = await api<{ tool: { enabled: boolean } }>('POST', `/api/workspaces/${id}/tools/${toolId}/enable`, 'user-a', { enabled: false });
    expect(disabled.body.tool.enabled).toBe(false);
    const refused = await api<{ errorKind: string }>('POST', `/api/workspaces/${id}/tools/${toolId}/run`, 'user-a', { input: { items: [] } });
    expect(refused.status).toBe(403);
    expect(refused.body.errorKind).toBe('policy_blocked');

    const foreign = await api('GET', `/api/workspaces/${id}/tools`, 'user-b');
    expect(foreign.status).toBe(404);
    await api('DELETE', `/api/workspaces/${id}`, 'user-a');
  });
});
