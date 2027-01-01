import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter } from '../adapters/types';
import { runAgent } from '../agent/runner';
import type { AgentRunRequest, AgentTool } from '../agent/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { createDiagnosticBridge } from '../diagnostics/bridge';
import { DiagnosticCollector } from '../diagnostics/collector';
import { registerErrorListener } from '../diagnostics/error-mirror';
import { createTraceContext, spawnWorkerTraceContext } from '../diagnostics/ids';
import { redactExportBundle } from '../diagnostics/redact';
import { ServerDiagnosticStore } from '../diagnostics/store-server';
import type { DiagnosticStore } from '../diagnostics/types';
import { recordError, resetErrorLogForTests } from '../lib/error-log';
import { SubAgent } from '../swarm/sub-agent';
import type { AgentId, TaskId } from '../types/swarm/ids';
import type { NormalizedStreamEvent } from '../types/adapters';
import { getToolDefinition } from '../tools/registry';

function makeEchoTool(overrides: Partial<AgentTool['definition']> = {}, fn?: AgentTool['execute']): AgentTool {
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
      ...overrides,
    },
    execute:
      fn ??
      (async (call) => ({
        toolCallId: call.id,
        output: `contents:${String(call.arguments.path ?? '')}`,
        isError: false,
      })),
  };
}

function scriptedAdapter(
  turns: Array<() => AsyncGenerator<NormalizedStreamEvent, void, undefined>>,
): ProviderAdapter {
  let index = 0;
  return {
    providerId: 'openai',
    async *stream() {
      const handler = turns[index] ?? turns[turns.length - 1];
      index += 1;
      yield* handler();
    },
    async validateKey() {
      return true;
    },
  };
}

function baseRequest(
  adapter: ProviderAdapter,
  bridge: ReturnType<typeof createDiagnosticBridge>,
  overrides: Partial<AgentRunRequest> = {},
): AgentRunRequest {
  return {
    provider: 'openai',
    model: 'gpt-5.2',
    parameters: { ...DEFAULT_PARAMETERS },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Do the task' }] }],
    tools: [makeEchoTool()],
    maxIterations: 4,
    nativeTools: true,
    adapter,
    resolveApiKey: async () => 'sk-proj-secretkey12345678',
    signal: new AbortController().signal,
    ...overrides,
    context: {
      conversationId: 'conv_test',
      signal: overrides.signal ?? new AbortController().signal,
      traceId: bridge.traceContext.traceId,
      runId: bridge.traceContext.runId,
      emit: (ev) => {
        bridge.handleEvent(ev);
      },
      ...(overrides.context ?? {}),
    },
  };
}

describe('diagnostics runtime integration', () => {
  afterEach(() => {
    registerErrorListener(null);
    resetErrorLogForTests();
  });

  it('distinguishes model-never-called-tool vs fallback markup parser failure, validation, unknown tool, approval denial, and checkpoint persistence failure', async () => {
    const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
    const collector = new DiagnosticCollector({ store, level: 'debug' });
    try {
      // 1. Clean text without tool calls ("model never called a tool")
      const cleanCtx = createTraceContext({ runId: 'run_no_tool', source: 'server' });
      const cleanBridge = createDiagnosticBridge({ traceContext: cleanCtx, collector });
      cleanBridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 1 });
      const cleanAdapter = scriptedAdapter([
        async function* () {
          yield { type: 'delta_text', content: 'Plain text answer without tools.' };
          yield { type: 'message_end', finishReason: 'stop' };
        },
      ]);
      await runAgent(baseRequest(cleanAdapter, cleanBridge));
      cleanBridge.finishRun({ status: 'ok', iterations: 1 });
      await collector.flush();

      const cleanRecs = await store.queryRecords({ runId: 'run_no_tool', order: 'asc', limit: 50 });
      expect(cleanRecs.items.some((r) => r.toolStage === 'parsed')).toBe(false);

      // 2. Malformed fallback tool markup -> FORMAT_ERROR at parsed/failed stage
      const parseCtx = createTraceContext({ runId: 'run_parse_fail', source: 'server' });
      const parseBridge = createDiagnosticBridge({ traceContext: parseCtx, collector });
      parseBridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 1 });
      const malformedAdapter = scriptedAdapter([
        async function* () {
          yield { type: 'delta_text', content: '<tool_call>{broken json' };
          yield { type: 'message_end', finishReason: 'stop' };
        },
      ]);
      await runAgent(baseRequest(malformedAdapter, parseBridge, { nativeTools: false }));
      parseBridge.finishRun({ status: 'ok', iterations: 1 });
      await collector.flush();

      const parseRecs = await store.queryRecords({ runId: 'run_parse_fail', order: 'asc', limit: 50 });
      expect(
        parseRecs.items.some((r) => r.toolStage === 'parsed' && r.category === 'protocol' && r.level === 'error'),
      ).toBe(true);

      // 3. Unknown tool, invalid args, approval denial, and checkpoint persistence failure
      const pipeCtx = createTraceContext({ runId: 'run_pipe_edges', source: 'server' });
      const pipeBridge = createDiagnosticBridge({ traceContext: pipeCtx, collector });
      pipeBridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 2 });

      const approvalTool = makeEchoTool({ name: 'danger_op', requiresApproval: true });
      const pipeAdapter = scriptedAdapter([
        async function* () {
          yield {
            type: 'tool_call',
            toolCall: { id: 'c_unknown', toolName: 'nonexistent_tool', arguments: {}, status: 'pending_approval' },
          };
          yield {
            type: 'tool_call',
            toolCall: { id: 'c_invalid', toolName: 'read_file', arguments: {}, status: 'pending_approval' },
          };
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'c_denied',
              toolName: 'danger_op',
              arguments: { path: 'x.txt' },
              status: 'pending_approval',
            },
          };
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'c_ok',
              toolName: 'read_file',
              arguments: { path: 'a.txt', apiKey: 'sk-proj-secrettoolarg12345' },
              status: 'pending_approval',
            },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
        },
        async function* () {
          yield { type: 'delta_text', content: 'Finished with Bearer secret_answer_token_999' };
          yield { type: 'message_end', finishReason: 'stop' };
        },
      ]);

      await runAgent(
        baseRequest(pipeAdapter, pipeBridge, {
          tools: [makeEchoTool(), approvalTool],
          requestApproval: async () => false,
          onCheckpoint: () => {
            throw new Error('SQLite disk write error sk-proj-checkpointsecret123');
          },
        }),
      );
      pipeBridge.finishRun({ status: 'ok', iterations: 2 });
      await collector.flush();

      const pipeRecs = await store.queryRecords({ runId: 'run_pipe_edges', order: 'asc', limit: 200 });
      expect(pipeRecs.items.some((r) => r.toolCallId === 'c_unknown' && r.category === 'validation')).toBe(true);
      expect(pipeRecs.items.some((r) => r.toolCallId === 'c_invalid' && r.toolStage === 'validated' && r.level === 'error')).toBe(true);
      expect(pipeRecs.items.some((r) => r.toolCallId === 'c_denied' && r.category === 'permission')).toBe(true);
      expect(pipeRecs.items.some((r) => r.toolStage === 'persisted' && r.category === 'persistence' && r.level === 'error')).toBe(true);
      expect(pipeRecs.items.some((r) => r.toolStage === 'added_to_context')).toBe(true);
      expect(pipeRecs.items.some((r) => r.toolStage === 'continuation_started')).toBe(true);

      const exported = JSON.stringify(
        redactExportBundle({
          records: pipeRecs.items,
          incidents: (await store.queryIncidents({ limit: 50 })).items,
        }),
      );
      expect(exported).not.toContain('secrettoolarg12345');
      expect(exported).not.toContain('checkpointsecret123');
      expect(exported).not.toContain('secretkey12345678');
    } finally {
      await collector.shutdown();
      store.close();
    }
  });

  it('records model request_failed, missing continuation, and isolates concurrent trace contexts', async () => {
    const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
    const collector = new DiagnosticCollector({ store, level: 'debug' });
    try {
      // Missing continuation: tool result added to context, then run finishes without continuation_started
      const contCtx = createTraceContext({ runId: 'run_missing_cont', source: 'browser' });
      const contBridge = createDiagnosticBridge({ traceContext: contCtx, collector });
      contBridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 1 });
      contBridge.handleEvent({
        type: 'tool_stage',
        stage: 'added_to_context',
        turnIndex: 0,
        callId: 'c_last',
        toolName: 'read_file',
        protocol: 'native',
      });
      contBridge.finishRun({ status: 'ok', iterations: 1 });

      // Concurrent runs A & B
      const ctxA = createTraceContext({ runId: 'run_conc_a', source: 'browser' });
      const ctxB = createTraceContext({ runId: 'run_conc_b', source: 'browser' });
      const bridgeA = createDiagnosticBridge({ traceContext: ctxA, collector });
      const bridgeB = createDiagnosticBridge({ traceContext: ctxB, collector });

      const failAdapter = scriptedAdapter([
        async function* () {
          yield {
            type: 'error',
            error: {
              type: 'auth',
              message: 'Invalid API key sk-proj-leaktest12345',
              httpStatus: 401,
              retryable: false,
              providerId: 'openai',
            },
          };
        },
      ]);
      const okAdapter = scriptedAdapter([
        async function* () {
          yield { type: 'delta_text', content: 'Concurrent OK' };
          yield { type: 'message_end', finishReason: 'stop' };
        },
      ]);

      await Promise.allSettled([
        runAgent(baseRequest(failAdapter, bridgeA)).catch((err) => {
          bridgeA.finishRun({ status: 'error', error: err });
        }),
        runAgent(baseRequest(okAdapter, bridgeB)).then(() => {
          bridgeB.finishRun({ status: 'ok', iterations: 1 });
        }),
      ]);

      await collector.flush();

      const contRecs = await store.queryRecords({ runId: 'run_missing_cont' });
      expect(contRecs.items.some((r) => r.event === 'continuation.missing')).toBe(true);

      const recsA = await store.queryRecords({ runId: 'run_conc_a' });
      const recsB = await store.queryRecords({ runId: 'run_conc_b' });
      expect(recsA.items.every((r) => r.traceId === ctxA.traceId)).toBe(true);
      expect(recsB.items.every((r) => r.traceId === ctxB.traceId)).toBe(true);
      expect(recsA.items.some((r) => r.event === 'model.request_failed')).toBe(true);
      expect(JSON.stringify(recsA.items)).not.toContain('leaktest12345');
    } finally {
      await collector.shutdown();
      store.close();
    }
  });

  it('propagates parentTraceId into swarm workers and mirrors error-log without breaking runs on store failure', async () => {
    const brokenStore: DiagnosticStore = {
      writeRecords: vi.fn().mockRejectedValue(new Error('IO failure')),
      writeSpans: vi.fn().mockRejectedValue(new Error('IO failure')),
      upsertIncident: vi.fn().mockRejectedValue(new Error('IO failure')),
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
    const brokenCollector = new DiagnosticCollector({ store: brokenStore, level: 'debug' });
    const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
    const collector = new DiagnosticCollector({ store, level: 'debug' });

    try {
      // Failing diagnostic store must never break runAgent
      const brokenTrace = createTraceContext({ runId: 'run_broken_store', source: 'browser' });
      const brokenBridge = createDiagnosticBridge({ traceContext: brokenTrace, collector: brokenCollector });
      brokenBridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 1 });
      const okAdapter = scriptedAdapter([
        async function* () {
          yield { type: 'delta_text', content: 'Still succeeds' };
          yield { type: 'message_end', finishReason: 'stop' };
        },
      ]);
      const res = await runAgent(baseRequest(okAdapter, brokenBridge));
      expect(res.text).toBe('Still succeeds');
      brokenBridge.finishRun({ status: 'ok', iterations: 1 });
      await expect(brokenCollector.flush()).resolves.toBeUndefined();

      // Swarm worker parentTraceId propagation
      const parentTrace = createTraceContext({ runId: 'swarm_run_1', source: 'server' });
      const workerTrace = spawnWorkerTraceContext(parentTrace, {
        taskId: 'task_w1',
        runId: 'swarm_run_1',
      });
      const failingWorkerAdapter = scriptedAdapter([
        async function* () {
          yield {
            type: 'error',
            error: {
              type: 'network',
              message: 'Worker upstream failure',
              httpStatus: 503,
              retryable: false,
              providerId: 'openai',
            },
          };
        },
      ]);
      const worker = new SubAgent({
        spec: {
          id: 'agent_w1' as AgentId,
          name: 'Worker',
          role: 'worker',
          systemPrompt: 'Work',
          skillId: null,
          toolNames: [],
          model: 'gpt-5.2',
          provider: 'openai',
          parameters: { ...DEFAULT_PARAMETERS },
        },
        apiKey: 'test-key',
        taskId: 'task_w1' as TaskId,
        parentAgentId: null,
        depth: 0,
        instruction: 'Check',
        spawnHook: async () => ({ ok: false, error: { kind: 'internal', message: 'unused' } }) as never,
        nativeRunner: true,
        adapter: failingWorkerAdapter,
        traceContext: workerTrace,
        diagnosticCollector: collector,
      });

      const workerResult = await worker.run(new AbortController().signal);
      expect(workerResult.ok).toBe(false);

      // Error-log boundary mirror into Diagnostics collector
      registerErrorListener(collector);
      recordError({
        source: 'api',
        error: new Error('Unhandled API error with Bearer secret_mirror_token'),
        context: { traceId: parentTrace.traceId, runId: 'swarm_run_1' },
      });

      await collector.flush();

      const workerRecs = await store.queryRecords({ traceId: workerTrace.traceId });
      expect(workerRecs.items.length).toBeGreaterThan(0);
      expect(workerRecs.items[0].parentTraceId).toBe(parentTrace.traceId);

      const mirrored = await store.queryRecords({ traceId: parentTrace.traceId });
      const uncaught = mirrored.items.find((r) => r.event === 'browser.uncaught.api');
      expect(uncaught).toBeDefined();
      expect(uncaught?.message).not.toContain('secret_mirror_token');
    } finally {
      await collector.shutdown();
      await brokenCollector.shutdown();
      store.close();
    }
  });

  it('nudges unfinished update_plan even without work tool calls and formats verification_failed cleanly', async () => {
    const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
    const collector = new DiagnosticCollector({ store, level: 'debug' });
    try {
      const ctx = createTraceContext({ runId: 'run_plan_nudge', source: 'browser' });
      const bridge = createDiagnosticBridge({ traceContext: ctx, collector });
      bridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 1 });

      let seenNudge = false;
      let turn = 0;
      const updatePlanTool: AgentTool = {
        definition: getToolDefinition('update_plan')!,
        execute: async (call) => ({
          toolCallId: call.id,
          output: 'Plan updated',
          isError: false,
        }),
      };

      const adapter: ProviderAdapter = {
        providerId: 'openai',
        validateKey: async () => true,
        async *stream(_key, streamReq) {
          turn += 1;
          if (turn === 1) {
            yield {
              type: 'tool_call',
              toolCall: {
                id: 'c_plan_1',
                toolName: 'update_plan',
                arguments: {
                  steps: [{ id: 's1', title: 'Design architecture', status: 'active' }],
                },
              },
            };
            yield { type: 'message_end', finishReason: 'tool_calls' };
            return;
          }
          if (turn === 2) {
            yield { type: 'delta_text', content: 'Initial answer before closing plan.' };
            yield { type: 'message_end', finishReason: 'stop' };
            return;
          }
          const lastUser = [...streamReq.messages].reverse().find((m) => m.role === 'user');
          const promptText = lastUser?.content.map((c) => (c.type === 'text' ? c.text : '')).join('') ?? '';
          if (promptText.includes('[plan incomplete]')) seenNudge = true;
          yield { type: 'delta_text', content: 'Final answer after nudge.' };
          yield { type: 'message_end', finishReason: 'stop' };
        },
      };

      await runAgent(baseRequest(adapter, bridge, { tools: [updatePlanTool], taskId: 'task_plan_nudge' }));
      expect(seenNudge).toBe(true);

      bridge.handleEvent({
        type: 'plan_stage',
        stage: 'verification_failed',
        taskId: 'task_plan_nudge',
        issues: ['Plan step "Design architecture" was never completed.'],
      });
      await collector.flush();

      const recs = await store.queryRecords({ runId: 'run_plan_nudge' });
      const failRec = recs.items.find((r) => r.event === 'plan.verification_failed');
      expect(failRec?.message).toMatch(/^Plan verification failed:/);
      expect(failRec?.message).not.toContain('verification_failed failed');

      const spans = await store.querySpans({ runId: 'run_plan_nudge' });
      const runSpan = spans.items.find((s) => s.name === 'agent.run');
      expect(runSpan?.parentSpanId).toBeNull();
    } finally {
      await collector.shutdown();
      store.close();
    }
  });

  it('deduplicates incidents across validated and failed stages and closes dangling spans on finishRun', async () => {
    const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
    const collector = new DiagnosticCollector({ store, level: 'debug' });
    try {
      const ctx = createTraceContext({ runId: 'run_dedup_spans', source: 'browser' });
      const bridge = createDiagnosticBridge({ traceContext: ctx, collector });
      bridge.startRun({ provider: 'openai', model: 'gpt-5.2', toolCount: 1 });
      bridge.handleEvent({
        type: 'turn_started',
        turnIndex: 0,
        provider: 'openai',
        model: 'gpt-5.2',
        toolCount: 1,
      });
      bridge.handleEvent({
        type: 'tool_stage',
        stage: 'validated',
        turnIndex: 0,
        callId: 'c_val_once',
        toolName: 'write_file',
        validationStatus: 'rejected_unrecoverable',
        isError: true,
        failureClass: 'SCHEMA_ERROR',
        error: '"path" must be a string, received object',
        protocol: 'native',
      });
      bridge.handleEvent({
        type: 'tool_stage',
        stage: 'failed',
        turnIndex: 0,
        callId: 'c_val_once',
        toolName: 'write_file',
        validationStatus: 'rejected_unrecoverable',
        isError: true,
        failureClass: 'SCHEMA_ERROR',
        error: '"path" must be a string, received object',
        protocol: 'native',
      });
      bridge.finishRun({ status: 'ok', stopReason: 'stuck', iterations: 1 });
      await collector.flush();

      const recs = await store.queryRecords({ runId: 'run_dedup_spans', order: 'asc', limit: 50 });
      const errorRecs = recs.items.filter((r) => r.toolCallId === 'c_val_once' && r.level === 'error');
      expect(errorRecs).toHaveLength(1);
      expect(errorRecs[0]!.toolStage).toBe('validated');

      const failedStageRec = recs.items.find((r) => r.toolCallId === 'c_val_once' && r.toolStage === 'failed');
      expect(failedStageRec?.level).toBe('info');

      const incidents = await store.queryIncidents({ limit: 20 });
      expect(incidents.items).toHaveLength(1);

      const spans = await store.querySpans({ traceId: ctx.traceId });
      const turnSpan = spans.items.find((s) => s.name === 'model.turn.0');
      expect(turnSpan?.status).toBe('ok');
      expect(turnSpan?.endTime).not.toBeNull();
    } finally {
      await collector.shutdown();
      store.close();
    }
  });
});
