/**
 * Forensic diagnostics foundation regressions.
 *
 * These tests pin the contract behind the read-only "input" failure class:
 * AP-Chat domain objects stay frozen, provider/tool boundaries receive owned
 * mutable DTOs, and any real mutation failure carries structural evidence,
 * recovery classification and original stack/cause through normalization.
 */
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { runAgent } from '../agent/runner';
import type { AgentRunRequest, AgentTool } from '../agent/types';
import { createDiagnosticBridge } from '../diagnostics/bridge';
import { searchFailureContext } from '../web/research-port';
import type { ProviderAdapter } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import { normalizeError, classifyErrorCategory } from '../diagnostics/classify';
import { captureImmutableMutation, toMutableDto } from '../diagnostics/immutable';
import { classifyRecovery } from '../diagnostics/recovery';
import { createTracer } from '../diagnostics/trace';
import { createTraceContext } from '../diagnostics/ids';
import { DiagnosticCollector } from '../diagnostics/collector';
import type { DiagnosticRecord, DiagnosticStore, SpanRecord } from '../diagnostics/types';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value as object)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    }
  }
  return value;
}

function nonWritableInputObject() {
  const target: Record<string, unknown> = {};
  Object.defineProperty(target, 'input', {
    value: { prompt: 'original', nested: Object.freeze({ keep: true }) },
    writable: false,
    configurable: false,
    enumerable: true,
  });
  return target;
}

describe('immutable boundary contracts', () => {
  it('copies a frozen request with a non-writable input property into an owned mutable DTO', () => {
    const original = deepFreeze(nonWritableInputObject());
    const dto = toMutableDto(original);

    expect(dto).not.toBe(original);
    expect(dto.input).not.toBe(original.input);
    expect(Object.isFrozen(dto)).toBe(false);
    expect(Object.isFrozen(dto.input)).toBe(false);

    // A provider SDK is free to normalize the DTO it owns.
    (dto.input as { nested: { keep: boolean } }).nested.keep = false;
    (dto as Record<string, unknown>).input = { prompt: 'normalized' };
    (dto as Record<string, unknown>).extra = 'added';

    // The AP-Chat domain snapshot remains untouched and frozen.
    expect(Object.isFrozen(original)).toBe(true);
    expect((original.input as { prompt: string }).prompt).toBe('original');
    expect((original.input as { nested: { keep: boolean } }).nested.keep).toBe(true);
    expect(Object.getOwnPropertyDescriptor(original, 'input')?.writable).toBe(false);
    expect('extra' in original).toBe(false);
  });

  it('clones nested arrays, maps and provider tool-call shapes without sharing references', () => {
    const toolCall = deepFreeze({
      id: 'call_1',
      toolName: 'read_file',
      arguments: { path: '/tmp/frozen.txt', nested: { flags: ['a', 'b'] } },
    });
    const payload = deepFreeze({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      toolCalls: [toolCall],
      state: new Map([['k', { v: 1 }]]),
      seen: new Set(['x']),
    });
    const dto = toMutableDto(payload);

    dto.messages[0]!.content.push({ type: 'text', text: 'more' });
    dto.toolCalls[0]!.arguments.nested.flags.push('c');
    dto.state.get('k')!.v = 2;
    dto.seen.add('y');

    expect(payload.messages[0]!.content).toHaveLength(1);
    expect(payload.toolCalls[0]!.arguments.nested.flags).toEqual(['a', 'b']);
    expect(payload.state.get('k')!.v).toBe(1);
    expect(payload.seen.has('y')).toBe(false);
  });

  it('captures structural evidence instead of a generic internal error for a real read-only input mutation', () => {
    const target = nonWritableInputObject();
    let thrown: unknown;
    try {
      (target as { input: unknown }).input = { prompt: 'replacement' };
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TypeError);

    const capture = captureImmutableMutation(thrown, {
      component: 'test-boundary',
      operation: 'assign_input',
      boundaries: [{ label: 'request', value: target }],
    });
    expect(capture).toMatchObject({
      immutableMutation: true,
      property: 'input',
    });
    expect(capture?.boundaries[0]).toMatchObject({
      label: 'request',
      found: true,
      input: {
        present: true,
        own: true,
        onPrototype: false,
        writable: false,
        configurable: false,
      },
    });

    const normalized = normalizeError(thrown, {
      component: 'test-boundary',
      operation: 'assign_input',
      stage: 'request_preparation',
      details: { immutableCapture: capture },
    });
    expect(normalized.category).toBe('immutable_mutation');
    expect(normalized.recovery?.action).toBe('fix_contract');
    expect(normalized.retryable).toBe(false);
    expect(normalized.stack).toContain('TypeError');
    expect(normalized.message).toContain("Cannot assign to read only property 'input'");
    // No payload values are included in structure capture.
    expect(JSON.stringify(capture)).not.toContain('original');
  });

  it('provider adapter receives mutable request DTOs when the agent request is deeply frozen', async () => {
    let observedMutable = false;
    const adapter: ProviderAdapter = {
      providerId: 'openai',
      async *stream(_apiKey, request): AsyncGenerator<NormalizedStreamEvent> {
        // These mutations model a provider SDK normalizing its request. They
        // must target the boundary-owned DTO, not frozen AP-Chat state.
        (request.messages as unknown as unknown[]).push({ role: 'user', content: [{ type: 'text', text: 'normalized' }] });
        request.parameters.temperature = 0.25;
        (request.messages[0] as { content: unknown[] }).content.push({ type: 'text', text: 'extra' });
        observedMutable = Object.isFrozen(request.messages) === false && Object.isFrozen(request.parameters) === false;
        yield { type: 'delta_text', content: 'ok' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
      async validateKey() {
        return true;
      },
    };

    const messages = deepFreeze([{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }]);
    const parameters = deepFreeze({ ...DEFAULT_PARAMETERS });
    const request: AgentRunRequest = {
      provider: 'openai',
      model: 'gpt-5.2',
      parameters,
      messages,
      tools: [],
      maxIterations: 1,
      nativeTools: true,
      adapter,
      resolveApiKey: async () => 'test-key',
      signal: new AbortController().signal,
      context: {
        conversationId: 'conv_frozen',
        signal: new AbortController().signal,
        emit: () => undefined,
      },
    };

    const result = await runAgent(request);
    expect(result.text).toBe('ok');
    expect(observedMutable).toBe(true);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toHaveLength(1);
    expect(parameters.temperature).toBe(DEFAULT_PARAMETERS.temperature);
  });
});

function caused(message: string, cause: unknown, extra: Record<string, unknown> = {}): Error {
  const error = new Error(message);
  Object.defineProperty(error, 'cause', { value: cause, enumerable: false, configurable: true, writable: true });
  return Object.assign(error, extra);
}

function toolFixture(fn: AgentTool['execute']): AgentTool {
  return {
    definition: {
      name: 'read_file',
      description: 'Read a file.',
      requiresApproval: false,
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Path' } },
        required: ['path'],
      },
    },
    execute: fn,
  };
}

describe('tool failure preservation through the diagnostics bridge', () => {
  it('keeps stack and root cause when a tool throws instead of recording message text only', async () => {
    const root = Object.assign(new Error('permission denied by sandbox'), { code: 'EACCES' });
    const thrown = caused('tool execution crashed', root);
    const records: DiagnosticRecord[] = [];
    const collector = {
      record: (input: DiagnosticRecord) => { records.push(input); },
      recordSpan: () => undefined,
      flush: async () => undefined,
    } as unknown as DiagnosticCollector;
    const trace = createTraceContext({ runId: 'run_tool_failure', source: 'server' });
    const bridge = createDiagnosticBridge({ traceContext: trace, collector });
    bridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 1 });

    let turn = 0;
    const adapter: ProviderAdapter = {
      providerId: 'openai',
      async *stream(): AsyncGenerator<NormalizedStreamEvent> {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', toolCall: { id: 'call_boom', toolName: 'read_file', arguments: { path: '/secret' }, status: 'pending_approval' } };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'delta_text', content: 'Recovered after tool failure.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
      async validateKey() {
        return true;
      },
    };

    const result = await runAgent({
      provider: 'openai',
      model: 'gpt-5.2',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read the file' }] }],
      tools: [toolFixture(async () => { throw thrown; })],
      maxIterations: 3,
      maxToolCalls: 3,
      nativeTools: true,
      adapter,
      resolveApiKey: async () => 'test-key',
      signal: new AbortController().signal,
      taskId: 'task_tool_failure',
      agentId: 'agent_tool_failure',
      context: {
        conversationId: 'conv_tool_failure',
        signal: new AbortController().signal,
        traceId: trace.traceId,
        runId: trace.runId ?? undefined,
        emit: (event) => bridge.handleEvent(event),
      },
    });
    bridge.finishRun({ status: 'ok', iterations: turn });
    expect(result.text).toBe('Recovered after tool failure.');

    const failed = records.find((record) => record.toolStage === 'failed' && record.level === 'error');
    expect(failed).toBeDefined();
    expect(failed?.toolName).toBe('read_file');
    expect(failed?.toolCallId).toBe('call_boom');
    expect(failed?.error?.message).toContain('tool execution crashed');
    expect(failed?.error?.stack).toContain('tool execution crashed');
    expect(failed?.error?.cause).toContain('permission denied by sandbox');
    expect(failed?.error?.causeChain?.some((node) => node.message.includes('permission denied'))).toBe(true);
    expect(failed?.error?.component).toBe('agent-runner');
    expect(failed?.error?.operation).toBe('tool.read_file.execute');
  });

  it('derives provider, status, retry-after and fallback facts from search-port evidence', () => {
    const limited = searchFailureContext(
      'rate_limited',
      'ExampleSearch failed: HTTP 429 Too Many Requests; Retry-After: 3s',
      ['fallback provider already attempted'],
      'search',
    );
    expect(limited).toMatchObject({
      operation: 'search',
      provider: 'ExampleSearch',
      providerCode: 'rate_limited',
      httpStatus: 429,
      retryAfterMs: 3_000,
      retryable: true,
      fallbackAttempted: true,
    });

    const auth = searchFailureContext('provider_error', 'ExampleSearch failed: HTTP 401 Unauthorized', [], 'search');
    expect(auth.httpStatus).toBe(401);
    expect(auth.retryable).toBe(false);
    expect(auth.fallbackAttempted).toBe(false);
  });
});

describe('structured error normalization and recovery', () => {
  it('preserves stack, nested causes, provider code, HTTP status and classification', () => {
    const root = Object.assign(new Error('socket hang up ECONNRESET'), { code: 'ECONNRESET' });
    const middle = caused('upstream gateway failed', root, { status: 503 });
    const top = caused('provider request failed', middle, {
      code: 'provider_error',
      providerCode: 'upstream_unavailable',
      httpStatus: 503,
    });
    const normalized = normalizeError(top, {
      component: 'swarm-worker',
      operation: 'swarm.agent.model_call',
      stage: 'model_call',
      details: { provider: 'openai', model: 'gpt-5.2' },
    });

    expect(normalized.name).toBe('Error');
    expect(normalized.message).toBe('provider request failed');
    expect(normalized.stack).toContain('provider request failed');
    expect(normalized.cause).toContain('upstream gateway failed');
    expect(normalized.causeChain?.length).toBeGreaterThanOrEqual(3);
    expect(normalized.providerCode).toBe('upstream_unavailable');
    expect(normalized.httpStatus).toBe(503);
    expect(normalized.provider).toBe('openai');
    expect(normalized.model).toBe('gpt-5.2');
    expect(normalized.category).toBe('network');
    expect(normalized.retryable).toBe(true);
  });

  it('handles AggregateError, non-Error throws and auth/rate-limit recovery directives', () => {
    const AggregateErrorCtor = (globalThis as unknown as {
      AggregateError: new (errors: unknown[], message?: string) => Error;
    }).AggregateError;
    const aggregate = new AggregateErrorCtor(
      [new Error('first failure'), Object.assign(new Error('second failure 401'), { status: 401 })],
      'all providers failed',
    );
    const normalized = normalizeError(aggregate, { component: 'router', operation: 'fallback' });
    expect(normalized.name).toBe('AggregateError');
    expect(normalized.causeChain?.length).toBeGreaterThanOrEqual(2);

    const nonError = normalizeError('plain string failure', { component: 'worker', operation: 'op' });
    expect(nonError.name).toBe('Error');
    expect(nonError.message).toBe('plain string failure');
    expect(nonError.category).toBeDefined();

    expect(classifyErrorCategory({ httpStatus: 401 })).toBe('permission');
    expect(normalizeError(Object.assign(new Error('Unauthorized'), { status: 401 })).recovery?.action)
      .toBe('configure_credentials');
    expect(normalizeError(Object.assign(new Error('Unauthorized'), { status: 401 })).retryable).toBe(false);

    const limited = normalizeError(
      Object.assign(new Error('Too many requests'), { status: 429, retryAfterMs: 2_000 }),
      { component: 'search', operation: 'search', recoveryContext: { nonIdempotent: true } },
    );
    expect(limited.recovery?.action).toBe('stop');
    expect(limited.retryAfterMs).toBe(2_000);
    expect(limited.retryable).toBe(false);

    const idempotentLimit = normalizeError(
      Object.assign(new Error('Too many requests'), { status: 429, retryAfterMs: 2_000 }),
      { component: 'provider', operation: 'model_call' },
    );
    expect(idempotentLimit.recovery?.action).toBe('respect_retry_after');
    expect(idempotentLimit.retryable).toBe(true);
    expect(idempotentLimit.recovery?.maxAttempts).toBe(3);

    const plannerTimeout = classifyRecovery(new Error('planner timed out'), {
      category: 'planning',
      timedOut: true,
      plannerTimeout: true,
    });
    expect(plannerTimeout.action).toBe('repair_plan');
    expect(plannerTimeout.retryable).toBe(false);

    const cancelled = classifyRecovery(new Error('aborted'), { aborted: true });
    expect(cancelled.action).toBe('stop');
    expect(cancelled.retryable).toBe(false);

    const checkpoint = classifyRecovery(new Error('disk write failed'), {
      category: 'checkpoint',
      durableProgress: true,
    });
    expect(checkpoint.safeToResume).toBe(true);
  });
});

describe('trace integrity and diagnostic resilience', () => {
  it('links parent/child spans with a fake clock and measures queue wait separately from execution', () => {
    let now = 1_000;
    const records: DiagnosticRecord[] = [];
    const spans: SpanRecord[] = [];
    const collector = {
      record: (input: DiagnosticRecord) => { records.push(input); },
      recordSpan: (input: SpanRecord) => { spans.push(input); },
      flush: async () => undefined,
    } as unknown as DiagnosticCollector;
    const trace = createTraceContext({ runId: 'run_trace', source: 'server' });
    const tracer = createTracer(collector, trace, { now: () => now, component: 'test' });

    const root = tracer.startSpan('swarm.run', 'run', { attributes: { phase: 'planning' } });
    const planning = tracer.startSpan('swarm.planning', 'plan', { parent: root });
    now = 1_100;
    tracer.endSpan(planning, 'ok', { modelCalls: 1 });

    const queued = tracer.startSpan('swarm.agent_pool.allocate', 'queue', { parent: root });
    const queueStarted = now;
    now = 1_140;
    tracer.endSpan(queued, 'ok', { queueWaitMs: now - queueStarted });

    const execute = tracer.startSpan('swarm.agent.execute', 'worker', { parent: queued, taskId: 'task_1' });
    now = 1_240;
    tracer.endSpan(execute, 'ok', { durationMs: 100 });
    now = 1_300;
    tracer.endSpan(root, 'ok', { workers: 1 });

    const finishedSpans = spans.filter((span) => span.status !== 'running');
    expect(finishedSpans).toHaveLength(4);
    expect(finishedSpans.every((span) => span.endTime !== null)).toBe(true);
    expect(finishedSpans.every((span) => span.durationMs !== null)).toBe(true);
    const byName = new Map(finishedSpans.map((span) => [span.name, span]));
    expect(byName.get('swarm.planning')?.durationMs).toBe(100);
    expect(byName.get('swarm.planning')?.parentSpanId).toBe(byName.get('swarm.run')?.spanId);
    expect(byName.get('swarm.agent_pool.allocate')?.attributes?.queueWaitMs).toBe(40);
    expect(byName.get('swarm.agent.execute')?.durationMs).toBe(100);
    expect(byName.get('swarm.agent.execute')?.parentSpanId).toBe(byName.get('swarm.agent_pool.allocate')?.spanId);
    expect(records.some((record) => record.level === 'error')).toBe(false);
  });

  it('never throws when the collector fails and records persistence failures separately', async () => {
    const writeRecords = vi.fn().mockRejectedValue(new Error('disk full'));
    const store: DiagnosticStore = {
      writeRecords,
      writeSpans: vi.fn().mockRejectedValue(new Error('disk full')),
      upsertIncident: vi.fn().mockRejectedValue(new Error('disk full')),
      queryRecords: vi.fn(),
      querySpans: vi.fn(),
      queryIncidents: vi.fn(),
      getIncident: vi.fn(),
      updateIncident: vi.fn(),
      getMetrics: vi.fn(),
      listRuns: vi.fn(),
      sweepRetention: vi.fn(),
      clear: vi.fn(),
    };
    const collector = new DiagnosticCollector({ store, level: 'debug', flushBatchSize: 2 });
    const trace = createTraceContext({ runId: 'run_broken', source: 'server' });
    collector.record({
      level: 'error',
      category: 'runtime',
      event: 'test.failure',
      message: 'original execution failure',
      traceId: trace.traceId,
      source: 'server',
      component: 'test',
      operation: 'op',
    });
    await expect(collector.flush()).resolves.toBeUndefined();
    expect(collector.getPersistenceFailureCount()).toBeGreaterThanOrEqual(1);
    expect(collector.getPersistenceFailures()[0]?.operation).toBe('writeRecords');
    expect(collector.getPersistenceFailures()[0]?.message).toContain('disk full');

    const throwingCollector = {
      record: () => { throw new Error('collector offline'); },
      recordSpan: () => { throw new Error('collector offline'); },
      flush: async () => { throw new Error('collector offline'); },
    } as unknown as DiagnosticCollector;
    const tracer = createTracer(throwingCollector, trace, { component: 'test' });
    const span = tracer.startSpan('safe.span', 'run');
    expect(() => tracer.endSpan(span, 'ok')).not.toThrow();
    expect(() => tracer.record({
      level: 'error',
      category: 'runtime',
      event: 'safe.record',
      message: 'must not throw',
    })).not.toThrow();
  });
});
