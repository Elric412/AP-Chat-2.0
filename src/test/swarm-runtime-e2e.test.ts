// @vitest-environment jsdom
/**
 * Real-runtime acceptance tests for Swarm execution.
 *
 * These drive the real Orchestrator, TaskGraph, AgentPool, SubAgent,
 * decomposer, verifier gate and synthesizer. Only the provider boundary
 * (`runAgentLLM`) is scripted, so a passing run proves that a plan became
 * distinct, executing child agents whose actual outputs reached synthesis.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { TelemetryRecorder } from '../swarm/telemetry/telemetry-recorder';
import { TaskGraph } from '../swarm/task-graph';
import {
  Err,
  Ok,
  newGraphId,
  newMemoryId,
  newRunId,
  newTaskId,
  type TaskId,
} from '../types/swarm/ids';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { IMemoryStore } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import type { TaskNode } from '../types/swarm/task-graph';

const { runAgentLLMMock } = vi.hoisted(() => ({ runAgentLLMMock: vi.fn() }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

const usage = {
  inputTokens: 12,
  outputTokens: 8,
  thinkingTokens: 0,
  cachedTokens: 0,
  totalTokens: 20,
};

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

async function collectRun(orchestrator: Orchestrator, task: string, signal?: AbortSignal) {
  const events: RunEvent[] = [];
  const generator = orchestrator.run(task, signal ?? new AbortController().signal);
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value as RunEvent);
  }
}

function plan(nodes: Array<Record<string, unknown>>) {
  return Ok({ text: JSON.stringify({ nodes }), tokenUsage: usage });
}

function plannerNode(
  tempId: string,
  title: string,
  role: string,
  instruction: string,
  dependsOn: string[] = [],
) {
  return {
    tempId,
    title,
    instruction,
    dependsOn,
    agentRole: role,
    agentSystemPrompt: `You are the ${role}. Return a concise, concrete result.`,
    suggestedSkillId: null,
  };
}

function taskNode(runId: ReturnType<typeof newRunId>, title: string, role: string, instruction: string): TaskNode {
  return {
    id: newTaskId(),
    runId,
    title,
    instruction,
    status: 'pending',
    depth: 0,
    dependsOn: [],
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: role,
    agentSystemPrompt: `You are the ${role}.`,
    result: null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
    contract: { objective: instruction, role, provenance: { createdBy: 'planner', depth: 0 } },
  };
}

const isPlanner = (text: string) => text.includes('ORCHESTRATOR of an autonomous agent swarm');
const isSynthesizer = (text: string) => text.includes('You are the synthesizer for an autonomous swarm');

beforeEach(() => {
  runAgentLLMMock.mockReset();
});

describe('Swarm real-runtime acceptance', () => {
  it('executes an explicit swarm with distinct real sub-agents and synthesizes their actual outputs', async () => {
    const requests: AgentLLMRequest[] = [];
    let reviewerPrompt = '';
    let synthesizerPrompt = '';

    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      requests.push(req);
      const text = promptText(req);
      if (isPlanner(text)) {
        return plan([
          plannerNode('t1', 'Scout market', 'Scout', 'SCOUT_TASK: collect market facts.'),
          plannerNode('t2', 'Research latency', 'Researcher', 'RESEARCH_TASK: measure latency.'),
          plannerNode('t3', 'Review findings', 'Reviewer', 'REVIEW_TASK: check both findings.', ['t1', 't2']),
        ]);
      }
      if (isSynthesizer(text)) {
        synthesizerPrompt = text;
        return Ok({ text: 'FINAL ANSWER: market is 42 units and latency is 12 ms.', tokenUsage: usage });
      }
      if (text.includes('SCOUT_TASK')) {
        return Ok({ text: 'SCOUT_FINDING: market size is 42 units.', tokenUsage: usage });
      }
      if (text.includes('RESEARCH_TASK')) {
        return Ok({ text: 'RESEARCH_FINDING: latency is 12 ms.', tokenUsage: usage });
      }
      if (text.includes('REVIEW_TASK')) {
        reviewerPrompt = text;
        return Ok({ text: 'REVIEW_FINDING: both findings are consistent.', tokenUsage: usage });
      }
      throw new Error(`Unexpected model request: ${text.slice(0, 160)}`);
    });

    const telemetry = new TelemetryRecorder();
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 3,
        enableVerification: false,
      }),
      memoryStore: memoryStub(),
      telemetryRecorder: telemetry,
    });

    const { events, result } = await collectRun(
      orchestrator,
      'Collect market and latency findings and review them.',
    );

    expect(result.ok).toBe(true);
    expect(orchestrator.getRun().status).toBe('done');

    const graph = orchestrator.getGraph();
    expect(graph).not.toBeNull();
    const nodes = graph!.getAllNodes();
    expect(nodes).toHaveLength(3);
    expect(nodes.every((node) => node.status === 'done')).toBe(true);
    expect(nodes.map((node) => node.result)).toEqual(
      expect.arrayContaining([
        'SCOUT_FINDING: market size is 42 units.',
        'RESEARCH_FINDING: latency is 12 ms.',
        'REVIEW_FINDING: both findings are consistent.',
      ]),
    );

    // Every planned node has a distinct, successfully initialized child agent.
    const agentIds = nodes.map((node) => String(node.assignedAgentId));
    expect(agentIds.every((id) => id !== 'null' && id !== 'undefined')).toBe(true);
    expect(new Set(agentIds).size).toBe(3);

    const spawned = events.filter(
      (event): event is Extract<RunEvent, { type: 'agent_spawned' }> => event.type === 'agent_spawned',
    );
    expect(spawned).toHaveLength(3);
    expect(new Set(spawned.map((event) => String(event.agentId))).size).toBe(3);
    expect(new Set(spawned.map((event) => String(event.taskId)))).toEqual(
      new Set(nodes.map((node) => String(node.id))),
    );
    expect(spawned.map((event) => event.role).sort()).toEqual(['Researcher', 'Reviewer', 'Scout']);

    // Planning is not spawning: the graph event precedes the first spawn.
    const graphIndex = events.findIndex((event) => event.type === 'graph_built');
    const firstSpawnIndex = events.findIndex((event) => event.type === 'agent_spawned');
    expect(graphIndex).toBeGreaterThanOrEqual(0);
    expect(firstSpawnIndex).toBeGreaterThan(graphIndex);

    // The provider was called for every worker and the dependent saw its inputs.
    for (const marker of ['SCOUT_TASK', 'RESEARCH_TASK', 'REVIEW_TASK']) {
      expect(requests.some((request) => promptText(request).includes(marker))).toBe(true);
    }
    expect(reviewerPrompt).toContain('SCOUT_FINDING');
    expect(reviewerPrompt).toContain('RESEARCH_FINDING');

    // The synthesizer consumed the real child outputs, and the final event is its answer.
    expect(synthesizerPrompt).toContain('SCOUT_FINDING');
    expect(synthesizerPrompt).toContain('RESEARCH_FINDING');
    expect(synthesizerPrompt).toContain('REVIEW_FINDING');
    const finalEvent = events.find(
      (event): event is Extract<RunEvent, { type: 'final' }> => event.type === 'final',
    );
    expect(finalEvent?.answer).toContain('FINAL ANSWER: market is 42 units and latency is 12 ms.');

    // Telemetry reports spawned agents, not just planned nodes.
    const [record] = telemetry.getHistory();
    expect(record.initialNodesCount).toBe(3);
    expect(record.spawnedNodesCount).toBe(3);
    expect(record.succeededNodesCount).toBe(3);
    expect(record.artifactsCount).toBe(3);
    expect(record.llmCallsCount).toBeGreaterThanOrEqual(4);
  });

  it('falls back to a real executable specialist roster when the planner fails', async () => {
    let plannerCalls = 0;
    const workerPrompts: string[] = [];
    let synthesizerPrompt = '';

    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        plannerCalls += 1;
        return Err({
          kind: 'provider_error',
          classified: {
            type: 'auth',
            message: 'Invalid API key',
            retryable: false,
            providerId: 'google',
          },
        });
      }
      if (isSynthesizer(text)) {
        synthesizerPrompt = text;
        return Ok({ text: 'FINAL: fallback roster completed the analysis.', tokenUsage: usage });
      }
      workerPrompts.push(text);
      if (text.includes('Research this task')) return Ok({ text: 'SCOUT_OUTPUT: market data collected.', tokenUsage: usage });
      if (text.includes('Independently draft')) return Ok({ text: 'BUILDER_OUTPUT: risk analysis drafted.', tokenUsage: usage });
      if (text.includes('Review and integrate')) return Ok({ text: 'REVIEWER_OUTPUT: integrated recommendation.', tokenUsage: usage });
      throw new Error(`Unexpected model request: ${text.slice(0, 160)}`);
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 3,
        enableVerification: false,
      }),
      memoryStore: memoryStub(),
    });

    const { events, result } = await collectRun(
      orchestrator,
      'Research the current widget market and draft an analysis.',
    );

    expect(result.ok).toBe(true);
    expect(plannerCalls).toBe(1);
    const nodes = orchestrator.getGraph()!.getAllNodes();
    expect(nodes).toHaveLength(3);
    expect(nodes.map((node) => node.agentRole).sort()).toEqual(['Builder', 'Reviewer', 'Scout']);
    expect(nodes.every((node) => node.status === 'done')).toBe(true);

    const spawned = events.filter((event) => event.type === 'agent_spawned');
    expect(spawned).toHaveLength(3);
    expect(new Set(spawned.map((event) => (event as { agentId?: string }).agentId)).size).toBe(3);
    expect(workerPrompts).toHaveLength(3);
    expect(synthesizerPrompt).toContain('SCOUT_OUTPUT');
    expect(synthesizerPrompt).toContain('BUILDER_OUTPUT');
    expect(synthesizerPrompt).toContain('REVIEWER_OUTPUT');
  });

  it('reports partial failure honestly and does not spawn a blocked dependent', async () => {
    let synthesizerPrompt = '';
    let dependentCalls = 0;

    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plan([
          plannerNode('t1', 'Good worker', 'Scout', 'OK_WORKER_TASK'),
          plannerNode('t2', 'Bad worker', 'Researcher', 'BAD_WORKER_TASK'),
          plannerNode('t3', 'Final dependent', 'Reviewer', 'DEPENDENT_TASK', ['t1', 't2']),
        ]);
      }
      if (isSynthesizer(text)) {
        synthesizerPrompt = text;
        return Ok({ text: 'PARTIAL_SYNTHESIS: only the good result is available.', tokenUsage: usage });
      }
      if (text.includes('OK_WORKER_TASK')) {
        return Ok({ text: 'GOOD_RESULT: verified figure 42.', tokenUsage: usage });
      }
      if (text.includes('BAD_WORKER_TASK')) {
        return Err({
          kind: 'provider_error',
          classified: {
            type: 'auth',
            message: 'Invalid API key',
            retryable: false,
            providerId: 'google',
          },
        });
      }
      if (text.includes('DEPENDENT_TASK')) {
        dependentCalls += 1;
        return Ok({ text: 'SHOULD NOT RUN', tokenUsage: usage });
      }
      throw new Error(`Unexpected model request: ${text.slice(0, 160)}`);
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
        maxRetriesPerTask: 0,
      }),
      memoryStore: memoryStub(),
    });

    const { events, result } = await collectRun(
      orchestrator,
      'Produce a result where one independent specialist fails.',
    );

    expect(result.ok).toBe(true);
    expect(dependentCalls).toBe(0);
    const nodes = orchestrator.getGraph()!.getAllNodes();
    const byTitle = new Map(nodes.map((node) => [node.title, node]));
    expect(byTitle.get('Good worker')?.status).toBe('done');
    expect(byTitle.get('Bad worker')?.status).toBe('failed');
    expect(byTitle.get('Final dependent')?.status).toBe('skipped');

    const spawned = events.filter((event) => event.type === 'agent_spawned');
    expect(spawned).toHaveLength(2);
    expect(events.some((event) => event.type === 'task_failed')).toBe(true);
    expect(events.some((event) => event.type === 'task_blocked')).toBe(true);

    expect(synthesizerPrompt).toContain('GOOD_RESULT: verified figure 42.');
    const finalEvent = events.find(
      (event): event is Extract<RunEvent, { type: 'final' }> => event.type === 'final',
    );
    expect(finalEvent?.answer).toContain('PARTIAL_SYNTHESIS');
    expect(finalEvent?.answer).toContain('Unverified or incomplete work');
    expect(finalEvent?.answer).toContain('Bad worker (failed)');
    expect(finalEvent?.answer).toContain('Final dependent (skipped)');
    expect(finalEvent?.answer).toContain('Good worker (unverified)');
  });

  it('repairs an invalid dependency from the planner graph before dispatch', async () => {
    const graphRunId = newRunId();
    const graph = new TaskGraph(newGraphId(), graphRunId);
    const alpha = taskNode(graphRunId, 'Alpha task', 'Scout', 'ALPHA_TASK');
    const beta = taskNode(graphRunId, 'Beta task', 'Builder', 'BETA_TASK');
    graph.addNode(alpha);
    graph.addNode(beta);
    // Simulate a planner/restoration defect: a dependency on a missing node.
    graph.updateNode(beta.id, { dependsOn: ['ghost-task' as TaskId] });

    let synthesizerPrompt = '';
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isSynthesizer(text)) {
        synthesizerPrompt = text;
        return Ok({ text: 'FINAL: both repaired branches completed.', tokenUsage: usage });
      }
      if (text.includes('ALPHA_TASK')) return Ok({ text: 'ALPHA_OUTPUT', tokenUsage: usage });
      if (text.includes('BETA_TASK')) return Ok({ text: 'BETA_OUTPUT', tokenUsage: usage });
      throw new Error(`Unexpected model request: ${text.slice(0, 160)}`);
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        executionMode: 'oqr',
        maxConcurrency: 2,
        enableVerification: false,
      }),
      memoryStore: memoryStub(),
      oqrRuntime: {
        plan: async (task) => ({
          graph,
          oracleSet: { specDigest: task, oracles: [], createdAt: 0 } as never,
          beliefState: { residualRisk: () => 0 } as never,
          exploration: { summary: 'forked', regions: [], boundaries: [], unresolvedQuestions: [] } as never,
          partition: { kind: 'fork', regions: [], contracts: [], reason: 'test fork' } as never,
        }),
      },
    });

    const { events, result } = await collectRun(orchestrator, 'Run two independent specialist tasks.');

    expect(result.ok).toBe(true);
    expect(orchestrator.getRun().status).toBe('done');
    const nodes = orchestrator.getGraph()!.getAllNodes();
    expect(nodes.every((node) => node.status === 'done')).toBe(true);
    expect(orchestrator.getGraph()!.getNode(beta.id)?.dependsOn).toEqual([]);
    expect(events.filter((event) => event.type === 'agent_spawned')).toHaveLength(2);
    expect(events.some((event) => JSON.stringify(event).includes('Removed invalid dependency'))).toBe(true);
    expect(events.some((event) => event.type === 'error' && JSON.stringify(event).includes('stalled'))).toBe(false);
    expect(synthesizerPrompt).toContain('ALPHA_OUTPUT');
    expect(synthesizerPrompt).toContain('BETA_OUTPUT');
  });

  it('cancels real running workers and terminates without synthesis', async () => {
    let workerCalls = 0;
    let signalBothStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      signalBothStarted = resolve;
    });
    let synthesizerCalled = false;

    runAgentLLMMock.mockImplementation((req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return Promise.resolve(plan([
          plannerNode('t1', 'Slow one', 'Scout', 'SLOW_ONE_TASK'),
          plannerNode('t2', 'Slow two', 'Builder', 'SLOW_TWO_TASK'),
        ]));
      }
      if (isSynthesizer(text)) {
        synthesizerCalled = true;
        return Promise.resolve(Ok({ text: 'SHOULD NOT SYNTHESIZE', tokenUsage: usage }));
      }
      if (text.includes('SLOW_ONE_TASK') || text.includes('SLOW_TWO_TASK')) {
        workerCalls += 1;
        if (workerCalls === 2) signalBothStarted();
        return new Promise((resolve) => {
          const abort = () => resolve(Err({ kind: 'aborted' as const, runId: '' as never }));
          if (req.signal.aborted) abort();
          else req.signal.addEventListener('abort', abort, { once: true });
        });
      }
      return Promise.resolve(Ok({ text: 'unexpected', tokenUsage: usage }));
    });

    const controller = new AbortController();
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
      }),
      memoryStore: memoryStub(),
    });

    const running = collectRun(orchestrator, 'Run two slow tasks that will be cancelled.', controller.signal);
    await bothStarted;
    controller.abort();
    const { events, result } = await running;

    expect(result.ok).toBe(false);
    expect(orchestrator.getRun().status).toBe('aborted');
    expect(workerCalls).toBe(2);
    expect(synthesizerCalled).toBe(false);
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(events.some((event) => event.type === 'run_status' && event.status === 'aborted')).toBe(true);
  }, 15_000);
});
