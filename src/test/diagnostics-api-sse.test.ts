import express from 'express';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiagnosticCollector } from '../diagnostics/collector';
import { ServerDiagnosticStore } from '../diagnostics/store-server';
import { createDiagnosticsRouter } from '../server/api/diagnostics-routes';

let store: ServerDiagnosticStore;
let collector: DiagnosticCollector;
let server: http.Server;
let baseUrl: string;

async function fetchJson<T>(path: string, tenant = 'tenant_a', init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-tenant': tenant,
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

beforeAll(async () => {
  store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
  collector = new DiagnosticCollector({ store, level: 'debug' });

  const router = createDiagnosticsRouter({
    store: () => store,
    collector: () => collector,
    resolveActor: (req) => String(req.headers['x-tenant'] ?? 'tenant_a'),
    assistRunner: async () =>
      JSON.stringify({
        hypotheses: ['Rate limit triggered due to concurrent bursts'],
        actions: ['Inspect provider rate-limit metrics'],
      }),
  });

  const app = express();
  app.use(express.json());
  app.use('/api', router);

  server = await new Promise<http.Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind server');
  baseUrl = `http://127.0.0.1:${address.port}/api`;
});

afterAll(async () => {
  await collector.shutdown();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
});

describe('diagnostics HTTP API & SSE stream', () => {
  it('serves overview, records, runs, incidents, traces, assist, redacted export, and enforces tenant isolation', async () => {
    collector.record({
      level: 'info',
      category: 'runtime',
      event: 'run.started',
      message: 'Started run A',
      traceId: 'trace_api_a',
      spanId: 'span_root',
      runId: 'run_api_a',
      userId: 'tenant_a',
      source: 'server',
      component: 'chat-executor',
      operation: 'run.start',
      provider: 'openai',
      model: 'gpt-5.2',
    });
    const errRec = collector.record({
      level: 'error',
      category: 'network',
      event: 'model.request_failed',
      message: 'Provider 429 sk-proj-secret_in_api_test',
      traceId: 'trace_api_a',
      spanId: 'span_err',
      parentSpanId: 'span_root',
      runId: 'run_api_a',
      userId: 'tenant_a',
      source: 'server',
      component: 'agent-runner',
      operation: 'model.request',
      provider: 'openai',
      model: 'gpt-5.2',
      error: { name: 'RateLimitError', message: '429 rate limit', httpStatus: 429 },
    });
    collector.recordSpan({
      spanId: 'span_root',
      parentSpanId: null,
      traceId: 'trace_api_a',
      runId: 'run_api_a',
      userId: 'tenant_a',
      source: 'server',
      kind: 'run',
      name: 'agent.run',
      startTime: 100,
      endTime: 250,
      durationMs: 150,
      status: 'error',
    });
    collector.record({
      level: 'error',
      category: 'tool',
      event: 'tool.failed',
      message: 'Tenant B secret failure',
      traceId: 'trace_api_b',
      runId: 'run_api_b',
      userId: 'tenant_b',
      source: 'server',
      component: 'tool-pipeline',
      operation: 'tool.execute',
    });

    await collector.flush();
    const fp = errRec!.fingerprint!;

    const overviewA = await fetchJson<{ metrics: { openIncidents: number } }>('/diagnostics/overview', 'tenant_a');
    expect(overviewA.status).toBe(200);
    expect(overviewA.data.metrics.openIncidents).toBe(1);

    const recordsA = await fetchJson<{ items: Array<{ userId?: string; message: string }> }>(
      '/diagnostics/records?runId=run_api_a',
      'tenant_a',
    );
    expect(recordsA.data.items).toHaveLength(2);
    expect(recordsA.data.items.every((r) => r.userId === 'tenant_a')).toBe(true);
    expect(JSON.stringify(recordsA.data)).not.toContain('secret_in_api_test');

    // Tenant B cannot see Tenant A's run, incident, or trace
    const crossRun = await fetchJson('/diagnostics/runs/run_api_a', 'tenant_b');
    expect(crossRun.status).toBe(404);
    const crossInc = await fetchJson(`/diagnostics/incidents/${fp}`, 'tenant_b');
    expect(crossInc.status).toBe(404);
    const crossTrace = await fetchJson('/diagnostics/traces/trace_api_a', 'tenant_b');
    expect(crossTrace.status).toBe(404);

    // Patch incident notes (redacted) & status
    const patched = await fetchJson<{ incident: { status: string; developerNotes: string } }>(
      `/diagnostics/incidents/${fp}`,
      'tenant_a',
      {
        method: 'PATCH',
        body: JSON.stringify({ status: 'acknowledged', developerNotes: 'Checked Bearer secret_note_token' }),
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.data.incident.status).toBe('acknowledged');
    expect(patched.data.incident.developerNotes).not.toContain('secret_note_token');

    // Assist endpoint
    const assist = await fetchJson<{ assist: { confirmedObservations: string[]; plausibleHypotheses: string[]; usedModel: boolean } }>(
      '/diagnostics/assist',
      'tenant_a',
      { method: 'POST', body: JSON.stringify({ fingerprint: fp, useModel: true }) },
    );
    expect(assist.status).toBe(200);
    expect(assist.data.assist.usedModel).toBe(true);
    expect(assist.data.assist.confirmedObservations.length).toBeGreaterThan(0);
    expect(assist.data.assist.plausibleHypotheses).toContain('Rate limit triggered due to concurrent bursts');

    // Export endpoint
    const exported = await fetchJson<{ records: unknown[]; incidents: unknown[] }>(
      '/diagnostics/export?runId=run_api_a',
      'tenant_a',
    );
    expect(exported.status).toBe(200);
    expect(exported.data.records).toHaveLength(2);
    expect(JSON.stringify(exported.data)).not.toContain('secret_in_api_test');
  });

  it('streams SSE events and resumes with Last-Event-ID without duplicating prior frames', async () => {
    const controller1 = new AbortController();
    const res1 = await fetch(`${baseUrl}/diagnostics/stream?runId=run_api_a`, {
      headers: { 'x-tenant': 'tenant_a' },
      signal: controller1.signal,
    });
    expect(res1.status).toBe(200);
    const reader1 = res1.body!.getReader();
    const decoder = new TextDecoder();
    let buf1 = '';
    while (!buf1.includes('"run.started"') || !buf1.includes('"model.request_failed"')) {
      const chunk = await reader1.read();
      if (chunk.done) break;
      buf1 += decoder.decode(chunk.value, { stream: true });
    }
    controller1.abort();

    const seqMatches = [...buf1.matchAll(/^id:\s*(\d+)/gm)].map((m) => Number(m[1]));
    expect(seqMatches.length).toBeGreaterThanOrEqual(2);
    const lastSeenId = Math.max(...seqMatches);

    // Emit a third event while reconnecting with Last-Event-ID
    const controller2 = new AbortController();
    const res2 = await fetch(`${baseUrl}/diagnostics/stream?runId=run_api_a`, {
      headers: { 'x-tenant': 'tenant_a', 'last-event-id': String(lastSeenId) },
      signal: controller2.signal,
    });
    expect(res2.status).toBe(200);

    collector.record({
      level: 'info',
      category: 'runtime',
      event: 'run.resumed_event',
      message: 'Third frame after resume',
      traceId: 'trace_api_a',
      runId: 'run_api_a',
      userId: 'tenant_a',
      source: 'server',
      component: 'chat-executor',
      operation: 'run.step',
    });

    const reader2 = res2.body!.getReader();
    let buf2 = '';
    while (!buf2.includes('"run.resumed_event"')) {
      const chunk = await reader2.read();
      if (chunk.done) break;
      buf2 += decoder.decode(chunk.value, { stream: true });
    }
    controller2.abort();

    expect(buf2).toContain('run.resumed_event');
    expect(buf2).not.toContain('run.started');
    expect(buf2).not.toContain('model.request_failed');
  });

  it('deletes all diagnostics (records, spans, incidents, buffered items) only for the requesting tenant via DELETE /diagnostics', async () => {
    // Queue an unflushed record + span for tenant_a to verify buffered items do not re-appear after clear.
    collector.record({
      level: 'error',
      category: 'tool',
      event: 'tool.failed',
      message: 'Pending buffered error for tenant_a',
      traceId: 'trace_api_a_pending',
      runId: 'run_api_a_pending',
      userId: 'tenant_a',
      source: 'server',
      component: 'tool-pipeline',
      operation: 'tool.execute',
    });
    collector.recordSpan({
      spanId: 'span_pending_a',
      parentSpanId: null,
      traceId: 'trace_api_a_pending',
      runId: 'run_api_a_pending',
      userId: 'tenant_a',
      source: 'server',
      kind: 'tool',
      name: 'tool.pending',
      startTime: 300,
      endTime: 350,
      durationMs: 50,
      status: 'error',
    });

    const cleared = await fetchJson<{ cleared: boolean }>('/diagnostics', 'tenant_a', {
      method: 'DELETE',
    });
    expect(cleared.status).toBe(200);
    expect(cleared.data).toEqual({ cleared: true });

    await collector.flush();

    const recordsA = await fetchJson<{ items: unknown[] }>('/diagnostics/records', 'tenant_a');
    expect(recordsA.data.items).toHaveLength(0);
    const incidentsA = await fetchJson<{ items: unknown[] }>('/diagnostics/incidents', 'tenant_a');
    expect(incidentsA.data.items).toHaveLength(0);
    const runsA = await fetchJson<{ items: unknown[] }>('/diagnostics/runs', 'tenant_a');
    expect(runsA.data.items).toHaveLength(0);
    const traceA = await fetchJson('/diagnostics/traces/trace_api_a', 'tenant_a');
    expect(traceA.status).toBe(404);
    const pendingTraceA = await fetchJson('/diagnostics/traces/trace_api_a_pending', 'tenant_a');
    expect(pendingTraceA.status).toBe(404);

    // Tenant B diagnostics must remain untouched.
    const recordsB = await fetchJson<{ items: Array<{ userId?: string }> }>('/diagnostics/records', 'tenant_b');
    expect(recordsB.data.items.length).toBeGreaterThanOrEqual(1);
    expect(recordsB.data.items.every((r) => r.userId === 'tenant_b')).toBe(true);
  });
});
