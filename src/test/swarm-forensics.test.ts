// @vitest-environment jsdom
/**
 * Swarm forensic regression tests.
 *
 * Only the provider boundary (`runAgentLLM`) is scripted; the real
 * Orchestrator, planner fallback, graph validation, pool and SubAgent worker
 * runtime execute. Tests pin root-error preservation, immutable no-retry
 * behavior, planning progress ordering, delegation and trace span integrity.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { TelemetryRecorder } from '../swarm/telemetry/telemetry-recorder';
import { SPAWN_TAG_CLOSE, SPAWN_TAG_OPEN } from '../swarm/sub-agent';
import { Err, Ok, newMemoryId } from '../types/swarm/ids';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { IMemoryStore } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import type { DiagnosticCollector } from '../diagnostics/collector';
import type { DiagnosticRecord, SpanRecord } from '../diagnostics/types';
import { createTraceContext } from '../diagnostics/ids';
import { normalizeError } from '../diagnostics/classify';

const { runAgentLLMMock } = vi.hoisted(() => ({ runAgentLLMMock: vi.fn() }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

const usage = { inputTokens: 12, outputTokens: 8, thinkingTokens: 0, cachedTokens: 0, totalTokens: 20 };

function memoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async () => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

function promptText(req: AgentLLMRequest): string {
  return req.messages
    .flatMap((message) => message.content)
    .filter((content): content is { type: 'text'; text: string } => content.type === 'text')
    .map((content) => content.text)
    .join('\n');
}

function plan(nodes: Array<Record<string, unknown>>) {
  return Ok({ text: JSON.stringify({ nodes }), tokenUsage: usage });
}

function plannerNode(tempId: string, title: string, role: string, instruction: string, dependsOn: string[] = []) {
  return {
    tempId,
    title,
    instruction,
    dependsOn,
    agentRole: role,
    agentSystemPrompt: `You are the ${role}. Return a concise result.`,
    suggestedSkillId: null,
  };
}

async function collectRun(orchestrator: Orchestrator, task: string) {
  const events: RunEvent[] = [];
  const generator = orchestrator.run(task, new AbortController().signal);
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value as RunEvent);
  }
}

const isPlanner = (text: string) => text.includes('ORCHESTRATOR of an autonomous agent swarm');
const isSynthesizer = (text: string) => text.includes('You are the synthesizer for an autonomous swarm');

function captureCollector() {
  const records: DiagnosticRecord[] = [];
  const spans: SpanRecord[] = [];
  const collector = {
    record: (input: DiagnosticRecord) => { records.push(input); },
    recordSpan: (input: SpanRecord) => { spans.push(input); },
    flush: async () => undefined,
  } as unknown as DiagnosticCollector;
  return { collector, records, spans };
}

beforeEach(() => {
  runAgentLLMMock.mockReset();
});

describe('Swarm failure forensics', () => {
  it('preserves the planner root error/stack/cause in a structured fallback diagnostic and exposes planning progress', async () => {
    const rootCause = Object.assign(new Error('provider socket closed'), { code: 'ECONNRESET' });
    const plannerError = new Error('planner request failed');
    Object.defineProperty(plannerError, 'cause', { value: rootCause, enumerable: false, configurable: true, writable: true });
    const plannerFailure = normalizeError(plannerError, {
      component: 'swarm-planner',
      operation: 'swarm.planner.model_call',
      stage: 'planning',
      details: { provider: 'google', model: 'gemini-3-flash-preview' },
    });
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return Err({
          kind: 'internal' as const,
          message: plannerFailure.message,
          normalized: plannerFailure,
        });
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'FINAL: consolidated findings from the deterministic roster.', tokenUsage: usage });
      }
      return Ok({ text: 'Worker finding from fallback roster.', tokenUsage: usage });
    });

    const { collector, records, spans } = captureCollector();
    const trace = createTraceContext({ runId: 'swarm_planner_failure', source: 'server' });
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 3,
        enableVerification: false,
        maxRetriesPerTask: 0,
      }),
      memoryStore: memoryStub(),
      telemetryRecorder: new TelemetryRecorder(),
      traceContext: trace,
      diagnosticCollector: collector,
    });

    const { events, result } = await collectRun(orchestrator, 'Analyze market sizing and reliability.');
    expect(result.ok).toBe(true);
    expect(orchestrator.getGraph()?.getAllNodes().length).toBeGreaterThan(1);

    // The failure is surfaced, not silently swallowed.
    const fallbackRecord = records.find((record) => record.event === 'swarm.planning_fallback');
    expect(fallbackRecord).toBeDefined();
    expect(fallbackRecord?.error?.stack).toContain('planner request failed');
    expect(fallbackRecord?.error?.cause).toContain('provider socket closed');
    expect(fallbackRecord?.error?.component).toBe('swarm-planner');
    expect(fallbackRecord?.error?.operation).toBe('swarm.planner.model_call');

    // Planning progress is timestamped by real phases, in order.
    const progress = events.filter(
      (event): event is Extract<RunEvent, { type: 'planning_progress' }> => event.type === 'planning_progress',
    );
    const stages = progress.map((event) => event.stage);
    expect(stages.indexOf('planning_started')).toBeGreaterThanOrEqual(0);
    expect(stages.indexOf('planning_model_call_started')).toBeGreaterThan(stages.indexOf('planning_started'));
    expect(stages.indexOf('planning_model_call_completed')).toBeGreaterThan(stages.indexOf('planning_model_call_started'));
    expect(stages.indexOf('graph_compiled')).toBeGreaterThan(stages.indexOf('planning_model_call_completed'));
    expect(stages.indexOf('graph_validated')).toBeGreaterThan(stages.indexOf('graph_compiled'));
    expect(stages.indexOf('workers_queued')).toBeGreaterThan(stages.indexOf('graph_validated'));
    expect(stages.indexOf('first_worker_started')).toBeGreaterThan(stages.indexOf('workers_queued'));
    expect(progress.every((event) => typeof event.timestamp === 'number' && (event.elapsedMs ?? -1) >= 0)).toBe(true);
    expect(progress.some((event) => event.stage === 'worker_initialized')).toBe(true);
    expect(progress.some((event) => event.stage === 'initial_fanout_completed')).toBe(true);

    // Planning spans are ended and explain the time before the first worker.
    const ended = spans.filter((span) => span.status !== 'running');
    expect(ended.some((span) => span.name === 'swarm.planning')).toBe(true);
    expect(ended.some((span) => span.name === 'swarm.planner.model_call')).toBe(true);
    expect(ended.some((span) => span.name === 'swarm.agent_pool.allocate' && typeof span.attributes?.queueWaitMs === 'number')).toBe(true);
    expect(ended.some((span) => span.name === 'swarm.agent.execute')).toBe(true);
    expect(ended.some((span) => span.name === 'swarm.synthesis')).toBe(true);
  });

  it('preserves a worker failure root error and reports the failed task', async () => {
    const workerFailure = normalizeError(
      (() => {
        const error = new Error('worker model failed');
        Object.defineProperty(error, 'cause', { value: new Error('upstream 502'), enumerable: false, configurable: true, writable: true });
        return Object.assign(error, { status: 502 });
      })(),
      { component: 'swarm-worker', operation: 'swarm.agent.model_call', stage: 'model_call' },
    );
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plan([
          plannerNode('t1', 'Healthy work', 'Researcher', 'HEALTHY_BRANCH'),
          plannerNode('t2', 'Broken work', 'Engineer', 'BROKEN_BRANCH'),
        ]);
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'FINAL: partial answer with caveat.', tokenUsage: usage });
      }
      if (text.includes('BROKEN_BRANCH')) {
        return Err({ kind: 'internal' as const, message: workerFailure.message, normalized: workerFailure });
      }
      return Ok({ text: 'Healthy sibling result.', tokenUsage: usage });
    });

    const { collector, records } = captureCollector();
    const trace = createTraceContext({ runId: 'swarm_worker_failure', source: 'server' });
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
        maxRetriesPerTask: 0,
      }),
      memoryStore: memoryStub(),
      traceContext: trace,
      diagnosticCollector: collector,
    });

    const { events } = await collectRun(orchestrator, 'Run two independent branches.');
    const failedEvent = events.find(
      (event): event is Extract<RunEvent, { type: 'task_failed' }> => event.type === 'task_failed',
    );
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.error.normalized?.stack).toContain('worker model failed');
    expect(failedEvent?.error.normalized?.cause).toContain('upstream 502');
    expect(failedEvent?.error.normalized?.component).toBe('swarm-worker');

    const failedRecord = records.find((record) => record.event === 'swarm.task_failed');
    expect(failedRecord?.error?.stack).toContain('worker model failed');
    expect(failedRecord?.error?.operation).toBe('swarm.agent.model_call');

    // Completed sibling work is retained.
    const graph = orchestrator.getGraph();
    expect(graph?.getAllNodes().some((node) => node.status === 'done')).toBe(true);
    expect(graph?.getAllNodes().some((node) => node.status === 'failed')).toBe(true);
  });

  it('never retries a worker failure classified as immutable-mutation contract failure', async () => {
    const target: Record<string, unknown> = {};
    Object.defineProperty(target, 'input', { value: 1, writable: false, enumerable: true });
    let mutationError: unknown;
    try {
      (target as { input: number }).input = 2;
    } catch (error) {
      mutationError = error;
    }
    const immutableFailure = normalizeError(mutationError, {
      component: 'swarm-worker',
      operation: 'swarm.agent.execute',
      stage: 'model_call',
    });
    expect(immutableFailure.category).toBe('immutable_mutation');
    expect(immutableFailure.recovery?.action).toBe('fix_contract');

    let brokenWorkerCalls = 0;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plan([
          plannerNode('t1', 'Mutable work', 'Researcher', 'MUTABLE_BRANCH'),
          plannerNode('t2', 'Frozen work', 'Engineer', 'IMMUTABLE_BRANCH'),
        ]);
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'FINAL: answer without retrying the immutable failure.', tokenUsage: usage });
      }
      if (text.includes('IMMUTABLE_BRANCH')) {
        brokenWorkerCalls += 1;
        return Err({ kind: 'internal' as const, message: immutableFailure.message, normalized: immutableFailure });
      }
      return Ok({ text: 'Other branch done.', tokenUsage: usage });
    });

    const { collector, records } = captureCollector();
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
        maxRetriesPerTask: 3,
      }),
      memoryStore: memoryStub(),
      traceContext: createTraceContext({ runId: 'swarm_immutable_no_retry', source: 'server' }),
      diagnosticCollector: collector,
    });

    await collectRun(orchestrator, 'Run two branches; one hits an immutable mutation contract error.');
    expect(brokenWorkerCalls).toBe(1);
    const failed = records.find((record) => record.event === 'swarm.task_failed');
    expect(failed?.error?.recovery?.action).toBe('fix_contract');
    expect(failed?.error?.retryable).toBe(false);
    expect(failed?.error?.stack).toContain("Cannot assign to read only property 'input'");
  });

  it('traces dynamic delegation request, spawn, execute and join with parent linkage', async () => {
    let childRan = false;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plan([
          plannerNode('root', 'Research root', 'Researcher', 'RESEARCH_DELEGATE_ROOT'),
          plannerNode('summary', 'Summarize', 'Analyst', 'SUMMARY_DELEGATE_NODE', ['root']),
        ]);
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'FINAL: delegated child findings included.', tokenUsage: usage });
      }
      if (text.includes('RESEARCH_DELEGATE_ROOT') && !childRan) {
        return Ok({
          text: `Delegating.\n${SPAWN_TAG_OPEN}CHILD_DELEGATED_CHECK${SPAWN_TAG_CLOSE}`,
          tokenUsage: usage,
        });
      }
      if (text.includes('CHILD_DELEGATED_CHECK')) {
        childRan = true;
        return Ok({ text: 'Delegated child finding.', tokenUsage: usage });
      }
      return Ok({ text: 'Summary result.', tokenUsage: usage });
    });

    const { collector, spans } = captureCollector();
    const trace = createTraceContext({ runId: 'swarm_delegation_trace', source: 'server' });
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
      }),
      memoryStore: memoryStub(),
      traceContext: trace,
      diagnosticCollector: collector,
    });

    const { events, result } = await collectRun(orchestrator, 'Delegate a verification check to a child.');
    expect(result.ok).toBe(true);
    expect(childRan).toBe(true);
    expect(events.some((event) => event.type === 'delegation_accepted')).toBe(true);

    const ended = spans.filter((span) => span.status !== 'running');
    const names = ended.map((span) => span.name);
    expect(names).toContain('swarm.delegation.request');
    expect(names).toContain('swarm.delegation.spawn');
    expect(names).toContain('swarm.delegation.join');
    expect(names).toContain('swarm.agent.execute');

    const spawnSpan = ended.find((span) => span.name === 'swarm.delegation.spawn');
    const joinSpan = ended.find((span) => span.name === 'swarm.delegation.join');
    const workerSpan = ended.find((span) => span.name === 'swarm.agent.execute');
    expect(typeof spawnSpan?.attributes?.enqueueMs).toBe('number');
    expect(spawnSpan?.attributes?.dispatch).toBe('scheduler');
    expect(typeof joinSpan?.attributes?.waitMs).toBe('number');
    expect(joinSpan?.status).toBe('ok');
    expect(workerSpan?.parentSpanId).not.toBeNull();
    expect(workerSpan?.parentTraceId).toBe(trace.traceId);
    expect(workerSpan?.endTime).not.toBeNull();
    expect(ended.every((span) => span.endTime !== null && span.durationMs !== null)).toBe(true);
  });
});
