// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

const VERCEL_NOT_FOUND = 'The page could not be found\n\nNOT_FOUND\n\nbom1::nrt28-1794724876148-396151c269f7';

describe('Execution Studio static-host / Vercel 404 fallback', () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls back cleanly when /api/health returns Vercel NOT_FOUND', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(VERCEL_NOT_FOUND, { status: 404, headers: { 'Content-Type': 'text/plain' } })),
    );

    const { apiClient } = await import('../lib/api-client');
    const runs = await apiClient.listExecutionRuns();
    expect(runs).toEqual([]);

    const created = await apiClient.createExecutionRun({
      request: 'Write reports/release.md containing blockers and owners',
      deliverables: [
        {
          path: 'reports/release.md',
          content: '# Release\n\nblockers: none\nowners: platform',
          criterion: 'contains: blockers, owners',
        },
      ],
    });
    expect(created.runId).toBeTruthy();
    expect(created.snapshot?.run.status).toBe('SUCCEEDED');
    expect(created.snapshot?.run.verdict).toBe('VERIFIED');

    const listed = await apiClient.listExecutionRuns();
    expect(listed.length).toBe(1);
    expect(listed[0].id).toBe(created.runId);

    const trace = await apiClient.getExecutionTrace(created.runId!);
    expect(trace.compatibility.status).toBe('compatible');
    expect(trace.timeline.length).toBeGreaterThan(0);

    const sim = await apiClient.simulateExecutionRun(created.runId!);
    expect(sim.verdict).toBe('VERIFIED');
    expect(sim.executedToolCalls).toBe(0);

    const forked = await apiClient.forkExecutionRun(created.runId!, 'test alternative');
    expect(forked.fork.runId).toBeTruthy();
    expect(forked.fork.runId).not.toBe(created.runId);
  });

  it('falls back when /api/health succeeds but /api/execution/runs returns Vercel NOT_FOUND', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/health')) {
          return new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(VERCEL_NOT_FOUND, { status: 404, headers: { 'Content-Type': 'text/plain' } });
      }),
    );

    const { apiClient } = await import('../lib/api-client');
    const runs = await apiClient.listExecutionRuns();
    expect(runs).toEqual([]);
  });

  it('supports approval gate workflow in browser fallback mode', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(VERCEL_NOT_FOUND, { status: 404, headers: { 'Content-Type': 'text/plain' } })),
    );

    const { apiClient } = await import('../lib/api-client');
    const created = await apiClient.createExecutionRun({
      request: 'Write reports/approval.md',
      approvalsRequired: true,
      deliverables: [
        {
          path: 'reports/approval.md',
          content: 'approved artifact',
        },
      ],
    });
    expect(created.snapshot?.run.status).toBe('WAITING');
    expect(created.snapshot?.approvals.length).toBe(1);

    const approvalId = created.snapshot!.approvals[0].id;
    const decided = await apiClient.decideExecutionApproval(created.runId!, approvalId, 'approved');
    expect(decided.ok).toBe(true);
    expect(decided.snapshot?.run.status).toBe('SUCCEEDED');
    expect(decided.snapshot?.run.verdict).toBe('VERIFIED');
  });

  it('propagates genuine server JSON domain errors without swallowing them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/health')) {
          return new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: { message: 'run not found', code: 'RUN_NOT_FOUND' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const { apiClient } = await import('../lib/api-client');
    await expect(apiClient.getExecutionSnapshot('run_missing')).rejects.toThrow('run not found');
  });
});
