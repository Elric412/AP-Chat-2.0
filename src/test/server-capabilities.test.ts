import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApiApp } from '../server/api/app';
import { serverCapabilities, setServerCapabilities } from '../server/runtime/capabilities';

let server: Server | null = null;

async function listen(): Promise<string> {
  const app = createApiApp();
  return new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const { port } = server!.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

afterEach(async () => {
  setServerCapabilities({ durableRuns: false, geminiProxy: false, sandbox: 'none' });
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

describe('server capabilities', () => {
  it('reports no durable runs on the stateless app', async () => {
    const base = await listen();
    const response = await fetch(`${base}/api/health`);
    const body = (await response.json()) as { capabilities?: { durableRuns?: boolean } };
    expect(body.capabilities?.durableRuns).toBe(false);
  });

  it('refuses to enqueue a run no process will execute', async () => {
    const base = await listen();
    const response = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'c1', type: 'chat', input: { text: 'hi' } }),
    });
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('DURABLE_RUNS_UNAVAILABLE');
  });

  it('advertises scheduler ownership once a long-lived server starts', () => {
    setServerCapabilities({ durableRuns: true, geminiProxy: true, sandbox: 'driver' });
    expect(serverCapabilities.durableRuns).toBe(true);
  });
});
