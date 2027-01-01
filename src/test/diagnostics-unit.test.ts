import { describe, expect, it, vi } from 'vitest';
import { buildEvidenceBundle, investigateIncident } from '../diagnostics/assist';
import { classifyErrorCategory, normalizeError } from '../diagnostics/classify';
import { createDiagnosticBridge } from '../diagnostics/bridge';
import { DiagnosticCollector } from '../diagnostics/collector';
import { computeFingerprint, normalizeMessageForFingerprint } from '../diagnostics/fingerprint';
import { createOrUpdateIncident } from '../diagnostics/incidents';
import {
  exportRecurringIncidentsForRsi,
  extractVerifiedRecoveryCandidate,
} from '../diagnostics/intelligence-hooks';
import { ProgressMonitor, stallRecordLevel } from '../diagnostics/progress';
import {
  redactExportBundle,
  redactText,
  redactValue,
  summarizePayload,
} from '../diagnostics/redact';
import type { DiagnosticRecord, DiagnosticStore, IncidentRecord, SpanRecord, TraceContext } from '../diagnostics/types';

function makeTrace(overrides: Partial<TraceContext> = {}): TraceContext {
  return {
    traceId: '0123456789abcdef0123456789abcdef',
    spanId: '0123456789abcdef',
    runId: 'run_1',
    source: 'browser',
    ...overrides,
  };
}

function makeIncident(overrides: Partial<IncidentRecord> = {}): IncidentRecord {
  return {
    fingerprint: 'fp_test_1',
    category: 'validation',
    level: 'error',
    severityScore: 70,
    title: 'tool-pipeline.tool.validated: Invalid args',
    component: 'tool-pipeline',
    operation: 'tool.validated',
    firstSeenAt: 1_000,
    lastSeenAt: 2_000,
    occurrenceCount: 2,
    affectedRuns: ['run_1', 'run_2'],
    affectedTraces: ['trace_1', 'trace_2'],
    affectedComponents: ['tool-pipeline'],
    status: 'open',
    sampleMessage: 'Invalid args for run_shell',
    linkedRecoveryAttempts: [],
    source: 'browser',
    ...overrides,
  };
}

describe('diagnostics redaction & payload summaries', () => {
  it('strips API keys, bearer headers, JWTs, query params, and private keys from text', () => {
    const raw = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_part_here',
      'OpenAI sk-proj-supersecretkey12345678',
      'Google AIzaSyD1234567890abcdefghij123456',
      'URL https://example.com/hook?api_key=secret999&safe=yes',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const safe = redactText(raw);
    expect(safe).not.toContain('supersecretkey12345678');
    expect(safe).not.toContain('AIzaSyD1234567890abcdefghij123456');
    expect(safe).not.toContain('secret999');
    expect(safe).not.toContain('MIIBOgIBAAJBAK');
    expect(safe).not.toContain('sig_part_here');
    expect(safe).toContain('safe=yes');
    expect(safe).toContain('[REDACTED_PRIVATE_KEY]');
  });

  it('redacts sensitive keys recursively across nested objects, arrays, and exports', () => {
    const circular: Record<string, unknown> = { ok: 'yes' };
    circular.self = circular;

    const input = {
      token: 'raw-token-value',
      nested: {
        apiKey: 'sk-ant-1234567890',
        headers: [{ authorization: 'Bearer abcdef123456' }, { trace: 'ok' }],
      },
      err: new Error('failed with password=hunter2'),
      circular,
    };

    const redacted = redactValue(input) as typeof input & { err: { message: string } };
    expect(redacted.token).toBe('[REDACTED]');
    expect(redacted.nested.apiKey).toBe('[REDACTED]');
    expect((redacted.nested.headers[0] as { authorization: string }).authorization).toBe('[REDACTED]');
    expect(redacted.err.message).not.toContain('hunter2');
    expect((redacted.circular as { self: string }).self).toBe('[Circular]');

    const exported = redactExportBundle({ secretKey: 'xyz', note: 'Bearer tok_1234567890' });
    expect(exported.secretKey).toBe('[REDACTED]');
    expect(exported.note).not.toContain('tok_1234567890');
  });

  it('summarizes payloads by length, hash, and bounded redacted excerpt', () => {
    const hugePrompt = `Bearer secret_token_123456 ${'A'.repeat(600)}`;
    const summary = summarizePayload(hugePrompt);
    expect(summary.chars).toBe(hugePrompt.length);
    expect(summary.hash).toMatch(/^[a-f0-9]+$/i);
    expect(summary.excerpt.length).toBeLessThanOrEqual(200);
    expect(summary.excerpt).not.toContain('secret_token_123456');
  });
});

describe('diagnostics classification & fingerprinting', () => {
  it('classifies deterministically from FailureClass, HTTP status, abort, branch, and toolStage before patterns', () => {
    expect(classifyErrorCategory({ failureClass: 'FORMAT_ERROR' })).toBe('protocol');
    expect(classifyErrorCategory({ failureClass: 'MISSING_ARGUMENT' })).toBe('validation');
    expect(classifyErrorCategory({ failureClass: 'PERMISSION_DENIED' })).toBe('permission');
    expect(classifyErrorCategory({ failureClass: 'TIMEOUT', branch: 'tool' })).toBe('tool');
    expect(classifyErrorCategory({ httpStatus: 401 })).toBe('permission');
    expect(classifyErrorCategory({ httpStatus: 429 })).toBe('network');
    expect(classifyErrorCategory({ httpStatus: 500 })).toBe('model');
    expect(classifyErrorCategory({ branch: 'persistence' })).toBe('persistence');
    expect(classifyErrorCategory({ toolStage: 'continuation_started' })).toBe('continuation');
    expect(classifyErrorCategory({ aborted: true, abortReason: 'stream stall' })).toBe('network');
    expect(classifyErrorCategory({ message: 'SQLite disk quota error' })).toBe('persistence');
  });

  it('normalizes run-specific noise for stable incident fingerprinting', () => {
    const a = computeFingerprint({
      category: 'network',
      component: 'agent-runner',
      operation: 'model.request',
      message: 'Timeout after 1234ms at /tmp/run-abc/file.ts:12:4 for 550e8400-e29b-41d4-a716-446655440000',
    });
    const b = computeFingerprint({
      category: 'network',
      component: 'agent-runner',
      operation: 'model.request',
      message: 'Timeout after 9876ms at /tmp/run-xyz/file.ts:99:1 for 660e8400-e29b-41d4-a716-446655449999',
    });
    expect(a).toBe(b);
    expect(normalizeMessageForFingerprint('2026-12-01T10:20:30Z failed in 42ms')).toBe('<iso_ts> failed in <n>');
  });

  it('normalizes errors while stripping credentials', () => {
    const err = normalizeError(new Error('HTTP 401 with key sk-proj-abcdefghijk'), {
      httpStatus: 401,
      failureClass: 'AUTHENTICATION_ERROR',
    });
    expect(err.httpStatus).toBe(401);
    expect(err.failureClass).toBe('AUTHENTICATION_ERROR');
    expect(err.message).not.toContain('abcdefghijk');
  });
});

describe('ProgressMonitor stall detection & recovery safety', () => {
  it('records only a genuine stall as an error', () => {
    // A run that is slow but moving, or waiting on a model or tool, is a
    // warning: treating it as an error filled the incident list with healthy
    // runs and hid the real failures.
    expect(stallRecordLevel('slow_but_progressing')).toBe('warn');
    expect(stallRecordLevel('waiting_model')).toBe('warn');
    expect(stallRecordLevel('waiting_tool')).toBe('warn');
    expect(stallRecordLevel('waiting_external')).toBe('warn');
    expect(stallRecordLevel('waiting_approval')).toBe('warn');
    expect(stallRecordLevel('heartbeat_lost')).toBe('error');
    expect(stallRecordLevel('repeating_operation')).toBe('error');
    expect(stallRecordLevel('deadlocked')).toBe('error');
    expect(stallRecordLevel('missing_continuation')).toBe('error');
  });

  it('classifies progress accurately and ignores token delta noise for heartbeats', () => {
    const now = 1_000;
    const monitor = new ProgressMonitor({
      traceContext: makeTrace(),
      deadlines: { model_stream: 10_000, tool_fast: 5_000, continuation: 4_000 },
      now: () => now,
    });

    monitor.recordTransition('model.turn_started', 'model_stream', { at: now });
    expect(monitor.evaluate(now + 2_000).classification).toBe('waiting_model');
    expect(monitor.evaluate(now + 6_000).classification).toBe('slow_but_progressing');
    expect(monitor.evaluate(now + 11_000).classification).toBe('heartbeat_lost');
    expect(monitor.evaluate(now + 11_000).heartbeats).toBe(1);
  });

  it('detects repeating calls, empty model turns, missing continuation, and blocks non-idempotent retries', () => {
    let now = 10_000;
    const monitor = new ProgressMonitor({
      traceContext: makeTrace(),
      deadlines: { continuation: 2_000 },
      now: () => now,
    });

    monitor.recordToolCallSignature('read_file', 'hash_a');
    monitor.recordToolCallSignature('read_file', 'hash_a');
    monitor.recordToolCallSignature('read_file', 'hash_a');
    expect(monitor.evaluate(now).classification).toBe('repeating_operation');

    const freshMonitor = new ProgressMonitor({
      traceContext: makeTrace(),
      deadlines: { continuation: 2_000 },
      now: () => now,
    });
    freshMonitor.markResultAddedToContext(now);
    now += 2_500;
    expect(freshMonitor.evaluate(now).classification).toBe('missing_continuation');

    const emptyTurnMonitor = new ProgressMonitor({ traceContext: makeTrace(), now: () => now });
    emptyTurnMonitor.recordModelTurnOutcome(false, now);
    emptyTurnMonitor.recordModelTurnOutcome(false, now + 10);
    emptyTurnMonitor.recordModelTurnOutcome(false, now + 20);
    expect(emptyTurnMonitor.evaluate(now + 30).classification).toBe('deadlocked');

    const unsafeMonitor = new ProgressMonitor({ traceContext: makeTrace(), now: () => now });
    unsafeMonitor.recordTransition('tool.started', 'tool_sandbox', {
      toolName: 'run_shell',
      toolEffect: 'non_idempotent_write',
      at: now,
    });
    now += 120_000;
    const stallResult = unsafeMonitor.handleStall(now);
    expect(stallResult.blockedNonIdempotent).toBe(true);
    expect(stallResult.decision?.action).toBe('reconcile');
  });
});

describe('DiagnosticCollector buffering, backpressure & fault isolation', () => {
  it('enforces level filtering, backpressure shedding priority, and never throws on failing store', async () => {
    const failingStore: DiagnosticStore = {
      writeRecords: vi.fn().mockRejectedValue(new Error('disk full')),
      writeSpans: vi.fn().mockRejectedValue(new Error('disk full')),
      upsertIncident: vi.fn().mockRejectedValue(new Error('disk full')),
      queryRecords: vi.fn(),
      querySpans: vi.fn(),
      queryIncidents: vi.fn(),
      getIncident: vi.fn().mockResolvedValue(null),
      updateIncident: vi.fn(),
      getMetrics: vi.fn(),
      listRuns: vi.fn(),
      sweepRetention: vi.fn(),
      clear: vi.fn(),
    };

    const collector = new DiagnosticCollector({
      store: failingStore,
      level: 'debug',
      maxBufferSize: 10,
      flushBatchSize: 50,
    });

    expect(
      collector.record({
        level: 'trace',
        category: 'runtime',
        event: 'trace.ignored',
        message: 'filtered out',
        traceId: 'trace_1',
        source: 'browser',
        component: 'test',
        operation: 'op',
      }),
    ).toBeNull();

    for (let i = 0; i < 8; i += 1) {
      collector.record({
        level: 'debug',
        category: 'runtime',
        event: 'debug.item',
        message: `debug ${i}`,
        traceId: 'trace_1',
        source: 'browser',
        component: 'test',
        operation: 'op',
      });
    }
    for (let i = 0; i < 5; i += 1) {
      collector.record({
        level: 'error',
        category: 'tool',
        event: 'err.item',
        message: `err ${i}`,
        traceId: 'trace_1',
        source: 'browser',
        component: 'test',
        operation: 'op',
      });
    }

    const shed = collector.getShedStats();
    expect(shed.byLevel.debug).toBeGreaterThan(0);
    expect(shed.droppedErrors).toBe(0);

    await expect(collector.flush()).resolves.toBeUndefined();
  });
});

describe('diagnostics assist & intelligence hooks', () => {
  it('quarantines model hypotheses from deterministic confirmed/supported observations', async () => {
    const incident = makeIncident({
      rootCauseTiers: [
        {
          tier: 'confirmed',
          summary: 'Validation rejected missing command field',
          evidenceIds: ['rec_1'],
          category: 'validation',
          confidence: 1,
        },
      ],
    });
    const records: DiagnosticRecord[] = [
      {
        id: 'rec_1',
        seq: 1,
        timestamp: 1_500,
        level: 'error',
        category: 'validation',
        event: 'tool.stage.validated',
        message: 'Failed with Bearer secret_abc12345',
        traceId: 'trace_1',
        source: 'browser',
        component: 'tool-pipeline',
        operation: 'tool.validated',
      },
    ];
    const spans: SpanRecord[] = [
      {
        spanId: 'span_1',
        parentSpanId: null,
        traceId: 'trace_1',
        source: 'browser',
        kind: 'validate',
        name: 'tool.run_shell.validated',
        startTime: 1_400,
        endTime: 1_500,
        durationMs: 100,
        status: 'error',
      },
    ];

    const bundle = buildEvidenceBundle({ incident, records, spans });
    expect(JSON.stringify(bundle)).not.toContain('secret_abc12345');

    const result = await investigateIncident(bundle, {
      runner: async () =>
        JSON.stringify({
          hypotheses: ['Model omitted command field while using sk-proj-secret12345678'],
          actions: ['Check run_shell parameter schema'],
        }),
    });

    expect(result.usedModel).toBe(true);
    expect(result.confirmedObservations).toContain('Validation rejected missing command field');
    expect(result.confirmedObservations.some((line) => line.includes('Model omitted'))).toBe(false);
    expect(result.plausibleHypotheses.some((line) => line.includes('Model omitted'))).toBe(true);
    expect(result.plausibleHypotheses.join(' ')).not.toContain('secret12345678');
  });

  it('exports recurring RSI weaknesses and emits pending lessons only on verified resolved recoveries', () => {
    const single = makeIncident({ fingerprint: 'fp_single', occurrenceCount: 1 });
    const recurring = makeIncident({ fingerprint: 'fp_rec', occurrenceCount: 3 });
    const resolvedUnverified = makeIncident({
      fingerprint: 'fp_unver',
      status: 'resolved',
      verifiedRecovery: false,
      linkedRecoveryAttempts: [{ at: 100, strategy: 'backoff_retry', outcome: 'recovered' }],
    });
    const resolvedVerified = makeIncident({
      fingerprint: 'fp_ver',
      status: 'resolved',
      verifiedRecovery: true,
      linkedRecoveryAttempts: [{ at: 100, strategy: 'repair_arguments', outcome: 'recovered', reason: 'fixed schema' }],
    });

    const weaknesses = exportRecurringIncidentsForRsi([single, recurring, resolvedVerified], 2);
    expect(weaknesses).toHaveLength(1);
    expect(weaknesses[0].id).toBe('diag_wk_fp_rec');

    expect(extractVerifiedRecoveryCandidate(recurring)).toBeNull();
    expect(extractVerifiedRecoveryCandidate(resolvedUnverified)).toBeNull();

    const lesson = extractVerifiedRecoveryCandidate(resolvedVerified, 'project');
    expect(lesson).not.toBeNull();
    expect(lesson?.status).toBe('pending');
    expect(lesson?.rule).toContain('repair_arguments');
  });

  it('produces targeted hypothesis and actions for unfinished planning verification failures', async () => {
    const rec: DiagnosticRecord = {
      id: 'rec_plan_fail',
      seq: 1,
      timestamp: 5_000,
      level: 'error',
      category: 'planning',
      event: 'plan.verification_failed',
      message: 'Plan verification failed: Plan step "Design rate limiting architecture" was never completed.',
      traceId: 'trace_plan_1',
      runId: 'run_plan_1',
      source: 'browser',
      component: 'task-runtime',
      operation: 'plan.verification_failed',
    };

    const incident = createOrUpdateIncident(null, rec);
    const hypothesis = incident.rootCauseTiers?.find((t) => t.tier === 'hypothesis');
    expect(hypothesis?.summary).toMatch(/active or pending without closing them via update_plan/i);

    const assist = await investigateIncident(buildEvidenceBundle({ incident, records: [rec], spans: [] }));
    expect(assist.suggestedActions.join(' ')).toMatch(/update_plan/i);
  });

  it('clears buffered diagnostics selectively by userId or globally via DiagnosticCollector.clearPending', async () => {
    const collector = new DiagnosticCollector({ level: 'debug', flushIntervalMs: 5_000 });
    collector.record({
      level: 'error',
      category: 'network',
      event: 'model.failed',
      message: 'Tenant A error',
      traceId: 'trace_a',
      userId: 'tenant_a',
      source: 'server',
      component: 'agent-runner',
      operation: 'model.request',
    });
    collector.recordSpan({
      spanId: 'span_a',
      parentSpanId: null,
      traceId: 'trace_a',
      userId: 'tenant_a',
      source: 'server',
      kind: 'model',
      name: 'model.turn.0',
      startTime: 10,
      endTime: 20,
      durationMs: 10,
      status: 'error',
    });
    collector.record({
      level: 'error',
      category: 'tool',
      event: 'tool.failed',
      message: 'Tenant B error',
      traceId: 'trace_b',
      userId: 'tenant_b',
      source: 'server',
      component: 'tool-pipeline',
      operation: 'tool.execute',
    });

    expect(collector.getBufferedCounts()).toEqual({ records: 2, spans: 1, incidents: 2 });

    await collector.clearPending('tenant_a');
    expect(collector.getBufferedCounts()).toEqual({ records: 1, spans: 0, incidents: 1 });

    await collector.clearPending();
    expect(collector.getBufferedCounts()).toEqual({ records: 0, spans: 0, incidents: 0 });
    await collector.shutdown();
  });

  it('logs budget-stopped plan verification failures as warn with timeout span and accurate root-cause guidance', async () => {
    const collector = new DiagnosticCollector({ level: 'debug', flushIntervalMs: 5_000 });
    const records: DiagnosticRecord[] = [];
    const spans: SpanRecord[] = [];
    collector.subscribe((ev) => {
      if (ev.type === 'record') records.push(ev.record);
      if (ev.type === 'span') spans.push(ev.span);
    });
    const bridge = createDiagnosticBridge({ traceContext: makeTrace({ runId: 'run_budget_plan' }), collector });
    bridge.startRun({ provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free', toolCount: 1 });
    bridge.handleEvent({
      type: 'plan_stage',
      stage: 'verification_failed',
      taskId: 'task_budget_plan',
      issues: ['Plan step "Draft component specs" was never completed.'],
      stopReason: 'budget',
    });

    const failRec = records.find((r) => r.event === 'plan.verification_failed');
    expect(failRec?.level).toBe('warn');
    expect(failRec?.message).toContain('(run stopped: budget)');
    expect(failRec?.metadata?.stopReason).toBe('budget');

    const failSpan = spans.find((s) => s.name === 'plan.verification_failed');
    expect(failSpan?.status).toBe('timeout');
    expect(failSpan?.attributes?.stopReason).toBe('budget');

    const budgetIncident = createOrUpdateIncident(null, { ...failRec!, level: 'error' });
    expect(budgetIncident.rootCauseTiers?.find((t) => t.tier === 'hypothesis')?.summary).toMatch(/stopped early \(budget\)/i);
    const budgetAssist = await investigateIncident(buildEvidenceBundle({ incident: budgetIncident, records: [failRec!], spans: [] }));
    expect(budgetAssist.suggestedActions.join(' ')).toMatch(/budget|resume/i);

    const staleRec: DiagnosticRecord = {
      id: 'rec_stale_1',
      seq: 2,
      timestamp: 6_000,
      level: 'error',
      category: 'planning',
      event: 'tool.stage.failed',
      message: 'Tool "write_file" failed at stage failed: stale_revision: "index.html" is at revision 0:ztntfp, not 0.',
      traceId: 'trace_stale_1',
      runId: 'run_stale_1',
      source: 'browser',
      component: 'tool-pipeline',
      operation: 'tool.failed',
      error: normalizeError('stale_revision: "index.html" is at revision 0:ztntfp, not 0.', {
        failureClass: 'PRECONDITION_MISSING',
      }),
    };
    const staleIncident = createOrUpdateIncident(null, staleRec);
    expect(staleIncident.rootCauseTiers?.find((t) => t.tier === 'hypothesis')?.summary).toMatch(/precondition|expected_revision/i);
    const staleAssist = await investigateIncident(buildEvidenceBundle({ incident: staleIncident, records: [staleRec], spans: [] }));
    expect(staleAssist.suggestedActions.join(' ')).toMatch(/read_file|expected_revision/i);

    await collector.shutdown();
  });
});
