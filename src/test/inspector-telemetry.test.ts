import { describe, expect, it } from 'vitest';
import { buildInspectorViewFromEvents, listInspectorRunsFromEvents } from '../inspector/view';
import type { SessionEvent } from '../session/types';

describe('run-scoped inspector telemetry & parity', () => {
  it('never fabricates 0% when no context snapshot was recorded', () => {
    const events: SessionEvent[] = [
      {
        id: 'e1',
        sessionId: 's1',
        runId: 'run-1',
        seq: 1,
        at: 100,
        type: 'run/status',
        status: 'running',
      },
      {
        id: 'e2',
        sessionId: 's1',
        runId: 'run-1',
        seq: 2,
        at: 110,
        type: 'profile/selected',
        profileId: 'explore',
        profileVersion: 1,
        fingerprint: 'abc123def4567890',
        effective: 'Explore · model=auto (router) · effort=medium · authority=read_only · turns<=20',
      },
    ];

    const view = buildInspectorViewFromEvents(events, { runId: 'run-1' });
    expect(view.advanced.context.available).toBe(false);
    expect(view.advanced.context.pressurePct).toBeNull();
    expect(view.compact.contextLine).toBe('Context Not recorded');
  });

  it('scopes telemetry strictly by runId and lists runs newest-first', () => {
    const events: SessionEvent[] = [
      {
        id: 'r1-1',
        sessionId: 's1',
        runId: 'run-old',
        seq: 1,
        at: 100,
        type: 'profile/selected',
        profileId: 'explore',
        profileVersion: 1,
        fingerprint: '1111111111111111',
        effective: 'Explore · authority=read_only',
      },
      {
        id: 'r1-2',
        sessionId: 's1',
        runId: 'run-old',
        seq: 2,
        at: 120,
        type: 'context/snapshot',
        branchId: 'main',
        leafId: 'l1',
        epoch: 0,
        modelKey: 'google/gemini-3.8-flash',
        usableWindow: 100_000,
        totalTokens: 20_000,
        method: 'estimated',
        pressure: 0.2,
        byKind: { history: 20_000 },
        warnings: [],
      },
      {
        id: 'r1-3',
        sessionId: 's1',
        runId: 'run-old',
        seq: 3,
        at: 130,
        type: 'run/status',
        status: 'completed',
      },
      {
        id: 'r2-1',
        sessionId: 's1',
        runId: 'run-new',
        seq: 4,
        at: 200,
        type: 'profile/selected',
        profileId: 'review',
        profileVersion: 1,
        fingerprint: '2222222222222222',
        effective: 'Review · authority=read_only',
      },
      {
        id: 'r2-2',
        sessionId: 's1',
        runId: 'run-new',
        seq: 5,
        at: 210,
        type: 'tool/call',
        callId: 'call-1',
        toolName: 'write_file',
        args: { path: 'a.ts', token: 'sk-1234567890abcdefghijklmnop' },
      },
      {
        id: 'r2-3',
        sessionId: 's1',
        runId: 'run-new',
        seq: 6,
        at: 220,
        type: 'tool/result',
        callId: 'call-1',
        toolName: 'write_file',
        output: 'Tool "write_file" is blocked because profile "Review" enforces read_only authority.',
        isError: true,
      },
      {
        id: 'r2-4',
        sessionId: 's1',
        runId: 'run-new',
        seq: 7,
        at: 230,
        type: 'run/status',
        status: 'failed',
        error: 'Execution halted due to policy denial',
      },
    ];

    const runs = listInspectorRunsFromEvents(events);
    expect(runs.map((r) => r.runId)).toEqual(['run-new', 'run-old']);
    expect(runs[0]).toMatchObject({ status: 'failed', contextPct: null, errorCount: 2 });
    expect(runs[1]).toMatchObject({ status: 'completed', contextPct: 20, errorCount: 0 });

    const oldView = buildInspectorViewFromEvents(events, { runId: 'run-old' });
    expect(oldView.advanced.profile.id).toBe('explore');
    expect(oldView.advanced.context.pressurePct).toBe(20);
    expect(oldView.advanced.tools).toHaveLength(0);

    const newView = buildInspectorViewFromEvents(events, { runId: 'run-new' });
    expect(newView.advanced.profile.id).toBe('review');
    expect(newView.advanced.context.available).toBe(false);
    expect(newView.advanced.tools[0]).toMatchObject({
      toolName: 'write_file',
      outcome: 'error',
      isBlocked: true,
    });
    expect(newView.advanced.tools[0].argsPreview).not.toContain('sk-1234567890');
    expect(newView.advanced.run.error).toBe('Execution halted due to policy denial');
  });
});
