// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeParseJson, stripReasoningBlocks } from '../agent/json-repair';
import { openaiAdapter } from '../adapters/openai/adapter';
import { createInitialAgentRunsState, normalizeServerRunEvent, reduceAgentRunsEvent } from '../lib/agent-runs';
import { runAgentLLM } from '../swarm/agent-llm';
import { OQRRuntime } from '../swarm/oqr/oqr-runtime';
import { resolveSwarmRoleModel } from '../swarm/preferences';
import { defaultSwarmConfig, Orchestrator } from '../swarm/orchestrator';
import { newGraphId, newMemoryId, newRunId, Ok } from '../types/swarm/ids';
import type { IMemoryStore } from '../types/swarm/memory';
import type { OracleSet } from '../types/swarm/oqr';
import type { StreamRequest } from '../adapters/types';

function openaiSse(text: string): Response {
  const payload =
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    'data: [DONE]\n\n';
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function memoryStub(): IMemoryStore {
  return {
    remember: vi.fn(async () => Ok(newMemoryId())),
    recall: vi.fn(async () => Ok([])),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

const minimalOracleSet: OracleSet = {
  specDigest: 'Task',
  oracles: [{
    id: 'oracle-1',
    kind: 'criterion',
    description: 'Satisfies request',
    weight: 1,
    required: true,
    deterministic: false,
    runnable: false,
    expectedBaseline: 'unknown',
    status: 'unrun',
    evidence: [],
    linkedTaskIds: [],
  }],
  createdAt: 0,
};

describe('swarm planning resilience and all-model compatibility', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('strips <think> reasoning blocks containing braces before parsing JSON', () => {
    const raw = `<think>Let me sketch {not: json} first.</think>\n\`\`\`json\n{"nodes":[{"tempId":"t1"}]}\n\`\`\``;
    expect(stripReasoningBlocks(raw)).toContain('"nodes"');
    const parsed = safeParseJson<{ nodes: Array<{ tempId: string }> }>(raw);
    expect(parsed.success).toBe(true);
    expect(parsed.parsed?.nodes[0]?.tempId).toBe('t1');
  });

  it('retries once without response_format when a model rejects json mode with HTTP 400', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'response_format json_object is not supported for this model' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return openaiSse('{"ok":true}');
    });

    const result = await runAgentLLM({
      provider: 'openrouter',
      model: 'some/unregistered-model:free',
      parameters: { responseFormat: 'json', temperature: 0.2 },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Plan' }] }],
      signal: new AbortController().signal,
      apiKey: 'test-key',
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.text).toBe('{"ok":true}');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.response_format).toEqual({ type: 'json_object' });
    expect(bodies[1]?.response_format).toBeUndefined();
  });

  it('retries once without temperature when a model rejects temperature with HTTP 400', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unsupported parameter: temperature only supports default value 1' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return openaiSse('done');
    });

    const result = await runAgentLLM({
      provider: 'openai',
      model: 'custom-fixed-temp-model',
      parameters: { temperature: 0.2 },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Plan' }] }],
      signal: new AbortController().signal,
      apiKey: 'test-key',
    });

    expect(result.ok).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.temperature).toBe(0.2);
    expect(bodies[1]?.temperature).toBeUndefined();
  });

  it('does not retry on HTTP 401 auth errors', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ error: { message: 'Invalid API key' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await runAgentLLM({
      provider: 'openai',
      model: 'gpt-4o-mini',
      parameters: { responseFormat: 'json' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      signal: new AbortController().signal,
      apiKey: 'bad-key',
    });

    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
  });

  it('omits unsupported sampling parameters for OpenAI o-series reasoning models', async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return openaiSse('ok');
    });

    const request: StreamRequest = {
      model: 'o3-2025-04-16',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      parameters: {
        temperature: 0.3,
        topP: 0.9,
        topK: null,
        minP: null,
        maxOutputTokens: 1024,
        frequencyPenalty: 0.5,
        presencePenalty: 0.5,
        repetitionPenalty: null,
        stopSequences: [],
        responseFormat: 'json',
        seed: null,
        thinkingEnabled: false,
        thinkingLevel: 'medium',
        logprobs: false,
        topLogprobs: 5,
        streamEnabled: true,
      },
      signal: new AbortController().signal,
    };

    for await (const _ of openaiAdapter.stream('test-key', request)) {
      // consume stream
    }

    expect(capturedBody.temperature).toBeUndefined();
    expect(capturedBody.top_p).toBeUndefined();
    expect(capturedBody.frequency_penalty).toBeUndefined();
    expect(capturedBody.presence_penalty).toBeUndefined();
    expect(capturedBody.response_format).toEqual({ type: 'json_object' });
  });

  it('skips OQR exploration when oracle compilation fails with a planning error', async () => {
    const explore = vi.fn(async () => ({
      summary: 'should not run',
      regions: [{ id: 'r1', title: 'Impl', objective: 'Do it', workScore: 5 }],
      boundaries: [],
      unresolvedQuestions: [],
    }));
    const runtime = new OQRRuntime({
      runId: newRunId(),
      provider: 'google',
      model: 'gemini-3-flash-preview',
      oracleCompiler: {
        compile: vi.fn(async (args) => {
          args.onError?.({
            kind: 'provider_error',
            classified: {
              type: 'network',
              message: 'Model call exceeded 60s timeout.',
              retryable: true,
              providerId: 'google',
            },
          });
          return minimalOracleSet;
        }),
      },
      explorer: { explore },
    });

    const plan = await runtime.plan('Build feature', () => undefined, new AbortController().signal);
    expect(explore).not.toHaveBeenCalled();
    expect(plan.planningError?.kind).toBe('provider_error');
  });

  it('falls back to deterministic roster without hanging through decomposer when OQR hits planningError', async () => {
    const runAgentStub = vi.fn(async () => ({
      ok: true as const,
      value: {
        text: 'Completed',
        tokenUsage: { inputTokens: 1, outputTokens: 1, thinkingTokens: 0, cachedTokens: 0, totalTokens: 2 },
      },
    }));
    vi.stubGlobal('fetch', async () => openaiSse('Completed'));

    const explore = vi.fn();
    const oqrRuntime = new OQRRuntime({
      runId: newRunId(),
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'test-key',
      oracleCompiler: {
        compile: vi.fn(async (args) => {
          args.onError?.({
            kind: 'provider_error',
            classified: {
              type: 'auth',
              message: 'Invalid API key',
              retryable: false,
              providerId: 'openai',
            },
          });
          return minimalOracleSet;
        }),
      },
      explorer: { explore },
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('openai', 'gpt-4o-mini', {
        executionMode: 'oqr',
        forceSwarm: true,
        enableVerification: false,
        maxRetriesPerTask: 0,
        apiKey: 'test-key',
      }),
      memoryStore: memoryStub(),
      oqrRuntime,
    });

    const events: string[] = [];
    for await (const ev of orchestrator.run('Analyze the architecture', new AbortController().signal)) {
      events.push(ev.type);
    }

    expect(explore).not.toHaveBeenCalled();
    expect(runAgentStub).not.toHaveBeenCalled();
    expect(orchestrator.getGraph()?.getAllNodes().length).toBeGreaterThanOrEqual(2);
    expect(events).toContain('graph_built');
  });

  it('allows multimodal text+image models and rejects image-only models for swarm roles', () => {
    expect(resolveSwarmRoleModel('gemini-2.0-flash', 'openai', 'gpt-4o-mini')).toEqual({
      provider: 'google',
      model: 'gemini-2.0-flash',
    });
    expect(resolveSwarmRoleModel('imagen-3.0-generate-002', 'openai', 'gpt-4o-mini')).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
    });
  });

  it('surfaces OQR planning progress in agent runs state and clears it on graph_updated', () => {
    const initial = createInitialAgentRunsState('r1', 'Test task', 1000);
    const ev = normalizeServerRunEvent({
      id: 'e1',
      runId: 'r1',
      sequence: 1,
      type: 'run_progress',
      createdAt: 1001,
      payload: { status: 'oqr', message: 'Exploring task structure…' },
    } as never, 'r1');
    expect(ev?.type).toBe('planning_progress');

    const planning = reduceAgentRunsEvent(initial, ev!);
    expect(planning.planningStatus).toBe('Exploring task structure…');

    const started = reduceAgentRunsEvent(planning, {
      type: 'graph_updated',
      graph: { id: newGraphId(), runId: newRunId(), nodes: [], edges: [] },
      sequence: 2,
      id: 'e2',
    });
    expect(started.planningStatus).toBeUndefined();
  });
});
