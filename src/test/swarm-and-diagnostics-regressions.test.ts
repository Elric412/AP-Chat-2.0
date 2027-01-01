// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { OQRRuntime } from '../swarm/oqr/oqr-runtime';
import { EMPTY_COST, cloneCostRollup, emptyCostRollup, type RunEvent } from '../types/swarm/run';
import { Err, Ok, newMemoryId, newRunId, type AgentId } from '../types/swarm/ids';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { IMemoryStore } from '../types/swarm/memory';
import type { DiagnosticCollector } from '../diagnostics/collector';
import type { DiagnosticRecord, SpanRecord } from '../diagnostics/types';
import { DiagnosticCollector as RealDiagnosticCollector } from '../diagnostics/collector';
import { createTraceContext } from '../diagnostics/ids';
import { classifyFailure } from '../agent/recovery';
import { classifyRecovery } from '../diagnostics/recovery';
import { compileBehaviourPolicy } from '../apni/compile';
import { createOpenAICompatAdapter } from '../adapters/openai-compat/create-adapter';
import { DEFAULT_CONSENT, DEFAULT_LEARNING_POLICY, GLOBAL_SCOPE } from '../apni/types';

const { runAgentLLMMock } = vi.hoisted(() => ({ runAgentLLMMock: vi.fn() }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

function memoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async () => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

function captureCollector() {
  const records: DiagnosticRecord[] = [];
  const spans: SpanRecord[] = [];
  const collector = {
    record: (input: DiagnosticRecord) => { records.push(input); },
    recordSpan: (input: SpanRecord) => {
      const idx = spans.findIndex((s) => s.spanId === input.spanId);
      if (idx >= 0) spans[idx] = input;
      else spans.push(input);
    },
    flush: async () => undefined,
  } as unknown as DiagnosticCollector;
  return { collector, records, spans };
}

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

function promptText(req: AgentLLMRequest): string {
  return req.messages
    .flatMap((message) => message.content)
    .filter((content): content is { type: 'text'; text: string } => content.type === 'text')
    .map((content) => content.text)
    .join('\n');
}

const isPlanner = (text: string) => text.includes('ORCHESTRATOR of an autonomous agent swarm');
const isSynthesizer = (text: string) => text.includes('You are the synthesizer for an autonomous swarm');

beforeEach(() => {
  runAgentLLMMock.mockReset();
  vi.unstubAllGlobals();
});

describe('Swarm & diagnostics incident regressions', () => {
  it('never throws on addUsage when emitted usage payloads are deep-frozen by Immer', () => {
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('openai', 'gpt-4o-mini'),
      memoryStore: memoryStub(),
    });
    const emitted: RunEvent[] = [];
    const push = (ev: RunEvent) => {
      deepFreeze(ev);
      emitted.push(ev);
    };
    const addUsage = (orchestrator as unknown as {
      addUsage: (
        agentId: AgentId,
        usage: { inputTokens: number; outputTokens: number; thinkingTokens: number; cachedTokens: number; totalTokens: number },
        push?: (event: RunEvent) => void,
      ) => void;
    }).addUsage.bind(orchestrator);

    const agentId = 'agent-frozen-1' as AgentId;
    addUsage(agentId, { inputTokens: 100, outputTokens: 25, thinkingTokens: 5, cachedTokens: 10, totalTokens: 140 }, push);
    expect(() => {
      addUsage(agentId, { inputTokens: 200, outputTokens: 50, thinkingTokens: 10, cachedTokens: 20, totalTokens: 280 }, push);
    }).not.toThrow();

    expect(orchestrator.getRun().cost.tokenCounts).toEqual({
      input: 300,
      output: 75,
      thinking: 15,
      cached: 30,
    });
    expect(orchestrator.getRun().cost.perAgent[agentId]).toEqual({
      input: 300,
      output: 75,
      thinking: 15,
      cached: 30,
    });
    expect(EMPTY_COST.tokenCounts.input).toBe(0);
    expect(emptyCostRollup().tokenCounts).not.toBe(EMPTY_COST.tokenCounts);
    const cloned = cloneCostRollup(orchestrator.getRun().cost);
    expect(cloned.perAgent[agentId]).not.toBe(orchestrator.getRun().cost.perAgent[agentId]);
    expect(emitted.length).toBe(2);
  });

  it('fails the swarm honestly and skips synthesis when every task fails', async () => {
    const degradedMessage = 'Provider returned error: {"status":400,"title":"Bad Request","detail":"Function id \'abc\': DEGRADED function cannot be invoked"}';
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              { tempId: 't1', title: 'Gather facts', instruction: 'Gather facts', dependsOn: [], agentRole: 'Scout', agentSystemPrompt: 'Scout', suggestedSkillId: null },
              { tempId: 't2', title: 'Draft analysis', instruction: 'Draft analysis', dependsOn: [], agentRole: 'Builder', agentSystemPrompt: 'Builder', suggestedSkillId: null },
            ],
          }),
          tokenUsage: { inputTokens: 10, outputTokens: 10, thinkingTokens: 0, cachedTokens: 0, totalTokens: 20 },
        });
      }
      if (isSynthesizer(text)) {
        throw new Error('Synthesis must not run when zero tasks completed.');
      }
      return Err({
        kind: 'provider_error' as const,
        classified: {
          type: 'server' as const,
          message: degradedMessage,
          retryable: false,
          httpStatus: 400,
          providerId: 'openrouter' as const,
        },
      });
    });

    const { collector, records, spans } = captureCollector();
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
        maxRetriesPerTask: 0,
        apiKey: 'test-key',
      }),
      memoryStore: memoryStub(),
      traceContext: createTraceContext({ runId: 'swarm_all_failed', source: 'browser' }),
      diagnosticCollector: collector,
    });

    const events: RunEvent[] = [];
    const gen = orchestrator.run('Compare options', new AbortController().signal);
    let step = await gen.next();
    while (!step.done) {
      events.push(step.value as RunEvent);
      step = await gen.next();
    }

    expect(step.value.ok).toBe(false);
    expect(orchestrator.getRun().status).toBe('failed');
    expect(events.some((e) => e.type === 'synthesis_started')).toBe(false);
    expect(events.some((e) => e.type === 'run_status' && e.status === 'failed')).toBe(true);
    expect(spans.find((s) => s.name === 'swarm.run')?.status).toBe('error');
    expect(records.some((r) => r.event === 'swarm.failed')).toBe(true);
  });

  it('marks swarm.graph.compile span as error when OQR planning fails', async () => {
    const oqrRuntime = new OQRRuntime({
      runId: newRunId(),
      provider: 'openrouter',
      model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
      oracleCompiler: {
        compile: vi.fn(async (args) => {
          args.onError?.({
            kind: 'provider_error',
            classified: {
              type: 'server',
              message: 'DEGRADED function cannot be invoked',
              retryable: false,
              httpStatus: 400,
              providerId: 'openrouter',
            },
          });
          return {
            specDigest: 'Analyze architecture',
            oracles: [{
              id: 'o1',
              kind: 'criterion' as const,
              description: 'Complete task',
              required: true,
              weight: 1,
              deterministic: false,
              runnable: false,
              expectedBaseline: 'unknown' as const,
              status: 'unrun' as const,
              evidence: [],
              linkedTaskIds: [],
            }],
            createdAt: 0,
          };
        }),
      },
      explorer: {
        explore: vi.fn(),
      },
    });

    runAgentLLMMock.mockResolvedValue(Ok({
      text: 'Worker ok',
      tokenUsage: { inputTokens: 5, outputTokens: 5, thinkingTokens: 0, cachedTokens: 0, totalTokens: 10 },
    }));

    const { collector, spans } = captureCollector();
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free', {
        executionMode: 'oqr',
        forceSwarm: true,
        enableVerification: false,
        maxRetriesPerTask: 0,
        apiKey: 'test-key',
      }),
      memoryStore: memoryStub(),
      oqrRuntime,
      diagnosticCollector: collector,
    });

    const gen = orchestrator.run('Analyze architecture', new AbortController().signal);
    let step = await gen.next();
    while (!step.done) step = await gen.next();

    const compileSpan = spans.find((s) => s.name === 'swarm.graph.compile');
    expect(compileSpan?.status).toBe('error');
    expect(compileSpan?.attributes?.planningFallback).toBe(true);
  });

  it('never withholds control-plane tools like update_plan via APNI failure counts', () => {
    const now = Date.now();
    const snapshot = compileBehaviourPolicy({
      context: {
        userId: 'u1',
        tenantId: 't1',
        conversationId: 'c1',
        projectId: null,
        missionId: null,
        surface: 'agent',
        stage: 'build',
        taskType: 'general',
        complexity: 'medium',
        prompt: 'Plan and build a page',
        modelId: 'gpt-4o-mini',
        providerId: 'openai',
        profileId: 'default',
        at: now,
      },
      mode: 'adaptive',
      consent: DEFAULT_CONSENT,
      disabledDimensions: [],
      beliefs: [],
      relationships: [
        {
          id: 'rel-update-plan',
          ownerId: 'u1',
          type: 'INVALIDATED_BY',
          from: { kind: 'task', id: 'general', label: 'general' },
          to: { kind: 'tool', id: 'update_plan', label: 'update_plan' },
          scope: GLOBAL_SCOPE,
          evidenceIds: ['e1'],
          observations: 5,
          successes: 0,
          failures: 5,
          strength: 0.9,
          confidence: 0.95,
          causal: 'association',
          status: 'active',
          validFrom: now - 10_000,
          validUntil: null,
          lastEvaluatedAt: now,
          history: [],
        },
        {
          id: 'rel-web-search',
          ownerId: 'u1',
          type: 'INVALIDATED_BY',
          from: { kind: 'task', id: 'general', label: 'general' },
          to: { kind: 'tool', id: 'web_search', label: 'web_search' },
          scope: GLOBAL_SCOPE,
          evidenceIds: ['e2'],
          observations: 5,
          successes: 0,
          failures: 5,
          strength: 0.9,
          confidence: 0.95,
          causal: 'association',
          status: 'active',
          validFrom: now - 10_000,
          validUntil: null,
          lastEvaluatedAt: now,
          history: [],
        },
      ],
      competence: [],
      recipes: [],
      friction: [],
      learningPolicy: DEFAULT_LEARNING_POLICY,
      constraints: {
        authorizationCeiling: 'standard',
        memoryConsent: true,
        explicitInstructionCount: 0,
        baseMemoryBudgetChars: 2000,
        availableTools: ['update_plan', 'web_search', 'read_file', 'find_tools'],
        baseProfileId: 'default',
        baseModelId: 'gpt-4o-mini',
        candidateModelIds: ['gpt-4o-mini'],
      },
      version: 1,
      parentPolicyId: null,
      now,
    });

    expect(snapshot.execution.withheldTools).not.toContain('update_plan');
    expect(snapshot.execution.withheldTools).toContain('web_search');
  });

  it('classifies web_open provenance blocks as PERMISSION_DENIED instead of TOOL_IMPLEMENTATION_DEFECT', () => {
    const cls = classifyFailure({
      toolName: 'web_open',
      contractHash: 'hash',
      effect: 'read_only',
      error: "Could not open the page (blocked_by_policy): URL provenance check failed: https://example.com did not come from the user's message, a search result, or a previously opened page.",
    });
    expect(cls).toBe('PERMISSION_DENIED');
  });

  it('classifies upstream HTTP 400 degraded function errors as non-retryable server outage and fallback_provider recovery', async () => {
    const rawDetail = '{"status":400,"title":"Bad Request","detail":"Function id \'948fe171\': DEGRADED function cannot be invoked"}';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw: rawDetail } } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    )));

    const adapter = createOpenAICompatAdapter({
      providerId: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      authHeader: (k) => ({ Authorization: `Bearer ${k}` }),
    });
    const events = [];
    for await (const ev of adapter.stream('key', {
      model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: { temperature: 0.7, topP: null, frequencyPenalty: null, presencePenalty: null, maxTokens: 128, stopSequences: [] },
    } as never)) {
      events.push(ev);
    }
    const errEvent = events.find((e) => e.type === 'error');
    expect(errEvent?.type).toBe('error');
    if (errEvent?.type === 'error') {
      expect(errEvent.error).toBeDefined();
      expect(errEvent.error?.type).toBe('server');
      expect(errEvent.error?.retryable).toBe(false);
      expect(errEvent.error?.httpStatus).toBe(400);
    }

    const recovery = classifyRecovery(
      new Error(`Provider returned error: ${rawDetail}`),
      { httpStatus: 400, category: 'worker_execution' },
    );
    expect(recovery.action).toBe('fallback_provider');
    expect(recovery.retryable).toBe(false);
  });

  it('clears self-parenting parentSpanId cycles in DiagnosticCollector.recordSpan', () => {
    const seen: SpanRecord[] = [];
    const collector = new RealDiagnosticCollector();
    collector.subscribe((ev) => {
      if (ev.type === 'span') seen.push(ev.span);
    });
    collector.recordSpan({
      spanId: '46a555988a33027f',
      parentSpanId: '46a555988a33027f',
      traceId: '79375ec5aa60b4beeb8df9a6c422c9a7',
      source: 'browser',
      kind: 'run',
      name: 'agent.run',
      startTime: 1000,
      endTime: 2000,
      durationMs: 1000,
      status: 'ok',
    });
    expect(seen[0]?.parentSpanId).toBeNull();
  });

  it('classifies read-before-write refusals as PRECONDITION_MISSING with repair_plan recovery', () => {
    for (const msg of [
      'stale_revision: "index.html" is at revision 0:ztntfp, not 0.',
      'unobserved_file: "notes.md" already exists.',
      'partial_observation: you saw lines 1-3 of 40.',
    ]) {
      const cls = classifyFailure({
        toolName: 'write_file',
        contractHash: 'hash',
        effect: 'non_idempotent_write',
        error: msg,
      });
      expect(cls).toBe('PRECONDITION_MISSING');
    }

    const recovery = classifyRecovery(
      new Error('stale_revision: "index.html" is at revision 0:ztntfp, not 0.'),
      { failureClass: 'PRECONDITION_MISSING', category: 'planning' },
    );
    expect(recovery.action).toBe('repair_plan');
    expect(recovery.retryable).toBe(false);
  });

  it('classifies create_plugin validation rejections as non-retryable SCHEMA_ERROR without matching "installed" as stalled', () => {
    const err = [
      'The plugin was not installed. Fix these and call create_plugin again:',
      '- contributions.panels.0.sections: Required',
      '- contributions.prompt.0: Expected object, received string',
    ].join('\n');
    const cls = classifyFailure({
      toolName: 'create_plugin',
      contractHash: 'hash',
      effect: 'non_idempotent_write',
      error: err,
    });
    expect(cls).toBe('SCHEMA_ERROR');

    const recovery = classifyRecovery(new Error(err), { failureClass: cls, category: 'tool' });
    expect(recovery.action).toBe('repair_plan');
    expect(recovery.retryable).toBe(false);
  });

  it('classifies web_search policy refusals instead of TOOL_IMPLEMENTATION_DEFECT', () => {
    expect(classifyFailure({
      toolName: 'web_search',
      contractHash: 'hash',
      effect: 'read_only',
      error: 'Web search was not run: The request can be answered from reasoning or the current context; no external lookup is needed. Answer from the current context or use the right local tool instead (no-search).',
    })).toBe('PERMISSION_DENIED');

    expect(classifyFailure({
      toolName: 'web_search',
      contractHash: 'hash',
      effect: 'read_only',
      error: 'Web search was not run because no proposed query matched the objective: "foo" (off-topic).',
    })).toBe('SEMANTIC_ARGUMENT_ERROR');
  });
});
