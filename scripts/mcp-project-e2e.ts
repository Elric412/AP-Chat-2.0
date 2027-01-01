/**
 * End-to-end smoke: a real MCP server → hub API → APX generation, and a real
 * workspace → Project Brain API → indexed search.
 *
 * Run against a development host:
 *   npx tsx scripts/mcp-project-e2e.ts
 *
 * It starts its own app server on a spare port with a throwaway data directory,
 * so it never touches `data/` or a running instance.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeMcpServer } from '../src/test/support/fake-mcp-server';

const PORT = Number(process.env.E2E_PORT ?? 4321);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'ap-e2e-'));

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api<T>(method: string, route: string, body?: unknown): Promise<{ status: number; payload: T }> {
  const response = await fetch(`${BASE}${route}`, {
    method,
    headers: { 'content-type': 'application/json', origin: BASE },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, payload: (text ? JSON.parse(text) : {}) as T };
}

async function main(): Promise<void> {
  const fake = await startFakeMcpServer();
  // Run the entry point in one process (`node --import tsx`) so SIGTERM reaches
  // the server itself; an `npx` wrapper would leave an orphan behind.
  const server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT), DATA_DIR, AP_EXECUTION_SCHEDULER: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (chunk: Buffer) => {
    log += chunk.toString();
  });
  server.stderr.on('data', (chunk: Buffer) => {
    log += chunk.toString();
  });

  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const health = await fetch(`${BASE}/api/health`);
        if (health.ok) break;
      } catch {
        await wait(500);
      }
      if (attempt === 59) throw new Error(`server did not start:\n${log}`);
    }

    const created = await api<{ server: { id: string } }>('POST', '/api/mcp/servers', {
      name: 'Fake MCP',
      transport: 'streamable-http',
      url: fake.url,
      allowPrivateNetwork: true,
    });
    console.log(`add server: ${created.status} ${created.payload.server?.id}`);
    const serverId = created.payload.server.id;

    const connected = await api<{ server: { status: string; counts: { tools: number } } }>('POST', `/api/mcp/servers/${serverId}/connect`);
    console.log(`connect: ${connected.status} status=${connected.payload.server?.status} tools=${connected.payload.server?.counts?.tools}`);

    const approved = await api<{ approval: { capabilities: number } }>('POST', `/api/mcp/servers/${serverId}/approve`);
    console.log(`approve: ${approved.status} capabilities=${approved.payload.approval?.capabilities}`);

    const installed = await api<{ result: { ok: boolean; instanceId: string; generationId: string; capabilityCount: number; reasons: string[] } }>(
      'POST',
      `/api/mcp/servers/${serverId}/install`,
    );
    console.log(
      `install: ${installed.status} ok=${installed.payload.result?.ok} instance=${installed.payload.result?.instanceId} capabilities=${installed.payload.result?.capabilityCount} generation=${installed.payload.result?.generationId}`,
    );
    if (!installed.payload.result?.ok) console.log('install reasons:', installed.payload.result?.reasons);

    const apx = await api<{ generation: { providers: Array<{ capabilityId: string; providerId: string }> } | null }>('GET', '/api/apx/state');
    const providers = apx.payload.generation?.providers ?? [];
    console.log(`apx providers: ${providers.map((provider) => provider.capabilityId).join(', ') || 'none'}`);

    const project = await api<{ project: { id: string } }>('POST', '/api/projects', {
      name: 'ap-chat (script only)',
      source: { kind: 'server', locator: process.cwd() },
    });
    console.log(`create project: ${project.status} ${project.payload.project?.id}`);
    const projectId = project.payload.project.id;
    const indexed = await api<{ summary: { fileCount: number; symbolCount: number; durationMs: number } }>('POST', `/api/projects/${projectId}/index`);
    console.log(
      `index: ${indexed.status} files=${indexed.payload.summary?.fileCount} symbols=${indexed.payload.summary?.symbolCount} in ${indexed.payload.summary?.durationMs}ms`,
    );
    const search = await api<{ hits: Array<{ path: string; name: string }> }>('GET', `/api/projects/${projectId}/search?q=${encodeURIComponent('execution kernel')}`);
    console.log(`search: ${search.status} hits=${search.payload.hits?.length}`);
    console.log(`  top: ${search.payload.hits?.slice(0, 3).map((hit) => `${hit.name} (${hit.path})`).join(', ')}`);
    const impact = await api<{ confidence: string; directDependents: unknown[] }>('GET', `/api/projects/${projectId}/impact?ref=${encodeURIComponent('src/execution/kernel.ts')}&kind=file`);
    console.log(`impact: ${impact.status} dependents=${impact.payload.directDependents?.length} confidence=${impact.payload.confidence}`);
  } finally {
    server.kill('SIGTERM');
    await fake.close();
    await wait(700);
    server.kill('SIGKILL');
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

const guard = setTimeout(() => {
  console.error('e2e timed out');
  process.exit(2);
}, 180_000);
guard.unref();

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
