// @vitest-environment jsdom
/**
 * Fan-out guarantees for the agent swarm.
 *
 * Two regressions used to make every swarm look like a single agent:
 *  - the router (or OQR's conservative width gate) downgraded an explicitly
 *    requested swarm to one worker;
 *  - a sub-agent's delegation form was only parsed when the run granted tools,
 *    so a tool-less specialist could never spawn children.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { decompose } from '../swarm/decomposer';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { SubAgent } from '../swarm/sub-agent';
import { TaskGraph } from '../swarm/task-graph';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { IMemoryStore, MemoryRecord } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import type { TaskNode } from '../types/swarm/task-graph';
import type { AgentId, TaskId } from '../types/swarm/ids';
import { Ok, newAgentId, newGraphId, newMemoryId, newRunId, newTaskId } from '../types/swarm/ids';

const { runAgentLLMMock } = vi.hoisted(() => ({
  runAgentLLMMock: vi.fn(),
}));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return {
    ...actual,
    runAgentLLM: runAgentLLMMock,
  };
});

function usage() {
  return {
    inputTokens: 10,
    outputTokens: 10,
    thinkingTokens: 0,
    cachedTokens: 0,
    totalTokens: 20,
  };
}

function createMemoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async (_query): Promise<ReturnType<typeof Ok<MemoryRecord[]>>> => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

function systemText(request: AgentLLMRequest): string {
  return request.messages
    .flatMap((message) => message.content)
    .filter((content): content is { type: 'text'; text: string } => content.type === 'text')
    .map((content) => content.text)
    .join('\n');
}

async function collectRun(
  orchestrator: Orchestrator,
  task: string,
): Promise<{ events: RunEvent[]; result: Awaited<ReturnType<ReturnType<Orchestrator['run']>['next']>> }> {
  const events: RunEvent[] = [];
  const generator = orchestrator.run(task, new AbortController().signal);
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next };
    events.push(next.value as RunEvent);
  }
}

function oqrNode(task: string): TaskNode {
  return {
    id: newTaskId(),
    runId: newRunId(),
    title: 'OQR Implementation',
    instruction: task,
    status: 'pending',
    depth: 0,
    dependsOn: [],
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: 'OQR Implementer',
    agentSystemPrompt: 'You are an implementation worker inside OQR.',
    result: null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
  };
}

describe('SubAgent delegation without a tool hook', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  it('spawns every requested child from a delegation call even when no tools are granted', async () => {
    runAgentLLMMock
      .mockResolvedValueOnce(Ok({
        text: [
          'Delegating to two specialists:',
          '```tool',
          '{"tool":"spawn_subagents","args":{"agents":[{"role":"Researcher","instruction":"Gather pricing data"},{"role":"Critic","instruction":"Stress-test the assumptions"}]}}',
          '```',
        ].join('\n'),
        tokenUsage: usage(),
      }))
      .mockResolvedValueOnce(Ok({ text: 'Combined answer.', tokenUsage: usage() }));

    const spawnHook = vi.fn(async (
      _parentAgentId: AgentId,
      _parentTaskId: TaskId,
      instruction: string,
      role?: string,
    ) => Ok({
      agentId: newAgentId(),
      taskId: newTaskId(),
      output: `${role ?? 'child'}: ${instruction}`,
    }));

    const agent = new SubAgent({
      spec: {
        id: newAgentId(),
        name: 'Parent',
        role: 'Lead',
        systemPrompt: 'You are a test agent.',
        skillId: null,
        toolNames: [],
        provider: 'google',
        model: 'gemini-3-flash-preview',
        parameters: { ...DEFAULT_PARAMETERS },
      },
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      instruction: 'Compare two vendors',
      spawnHook,
      // Deliberately no toolHook: the run granted no tools.
    });

    const result = await agent.run(new AbortController().signal);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(spawnHook).toHaveBeenCalledTimes(2);
    expect(spawnHook.mock.calls.map((call) => call[2])).toEqual([
      'Gather pricing data',
      'Stress-test the assumptions',
    ]);
    expect(agent.runtime.childAgentIds).toHaveLength(2);
    expect(result.value.text).toBe('Combined answer.');
  });
});

describe('decompose roster quality', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  it('repairs missing roles, keeps the planner tool grant, and records real DAG depth', async () => {
    runAgentLLMMock.mockResolvedValueOnce(Ok({
      text: JSON.stringify({
        nodes: [
          {
            tempId: 't1',
            title: 'Research',
            instruction: 'Find the pricing facts',
            dependsOn: [],
            agentRole: null,
            agentSystemPrompt: null,
            suggestedSkillId: null,
            expectedArtifactType: 'research.findings',
            capabilities: ['web_search', 'nonsense'],
          },
          {
            tempId: 't2',
            title: 'Write',
            instruction: 'Write the recommendation',
            dependsOn: ['t1'],
            agentRole: 'Writer',
            agentSystemPrompt: 'You are the writer. Return the final recommendation as prose.',
            suggestedSkillId: null,
          },
        ],
      }),
      tokenUsage: usage(),
    }));

    const result = await decompose({
      task: 'Research prices and write a recommendation',
      runId: newRunId(),
      provider: 'google',
      model: 'gemini-3-flash-preview',
      apiKey: 'test-key',
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const nodes = result.value.graph.getAllNodes();
    expect(nodes).toHaveLength(2);

    const research = nodes.find((node) => node.title === 'Research')!;
    const writer = nodes.find((node) => node.title === 'Write')!;

    // A blank planner role must never produce an anonymous agent.
    expect(research.agentRole).toBeTruthy();
    expect(research.agentSystemPrompt).toBeTruthy();
    // Planner capabilities are validated against the known grant set.
    expect(research.contract?.capabilities).toEqual(['web_search']);
    expect(research.contract?.expectedOutputSchema).toBe('research.findings');
    expect(writer.agentRole).toBe('Writer');
    // Depth follows the DAG instead of being flat 0.
    expect(research.depth).toBe(0);
    expect(writer.depth).toBe(1);
  });
});

describe('forced swarm fan-out', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  it('defaults forceSwarm off and honours an explicit request', () => {
    expect(defaultSwarmConfig('google', 'gemini-3-flash-preview').forceSwarm).toBe(false);
    expect(defaultSwarmConfig('google', 'gemini-3-flash-preview', { forceSwarm: true }).forceSwarm).toBe(true);
  });

  it('falls back to a specialist roster when OQR declines to fork', async () => {
    runAgentLLMMock.mockImplementation(async (request: AgentLLMRequest) => {
      if (systemText(request).includes('ORCHESTRATOR of an autonomous agent swarm')) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              {
                tempId: 't1',
                title: 'Research the market',
                instruction: 'Collect market facts',
                dependsOn: [],
                agentRole: 'Researcher',
                agentSystemPrompt: 'You are the researcher. Return the key market facts as bullets.',
                suggestedSkillId: null,
              },
              {
                tempId: 't2',
                title: 'Draft the risks',
                instruction: 'List the launch risks',
                dependsOn: [],
                agentRole: 'Risk Analyst',
                agentSystemPrompt: 'You are the risk analyst. Return the launch risks ranked by severity.',
                suggestedSkillId: null,
              },
              {
                tempId: 't3',
                title: 'Final plan',
                instruction: 'Write the final launch plan',
                dependsOn: ['t1', 't2'],
                agentRole: 'Editor',
                agentSystemPrompt: 'You are the editor. Produce the final launch plan for the user.',
                suggestedSkillId: null,
              },
            ],
          }),
          tokenUsage: usage(),
        });
      }
      return Ok({ text: 'Specialist output.', tokenUsage: usage() });
    });

    const singleBranchGraph = new TaskGraph(newGraphId(), newRunId());
    singleBranchGraph.addNode(oqrNode('Draft a product launch plan'));

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        executionMode: 'oqr',
        enableVerification: false,
      }),
      memoryStore: createMemoryStub(),
      oqrRuntime: {
        plan: async (task) => ({
          graph: singleBranchGraph,
          oracleSet: { specDigest: task, oracles: [], createdAt: 0 },
          beliefState: { residualRisk: () => 0 } as never,
          exploration: { summary: 'one region', regions: [], boundaries: [], unresolvedQuestions: [] },
          partition: { kind: 'single', reason: 'Explorer found one region.' },
        }),
      },
    });

    const { events } = await collectRun(orchestrator, 'Draft a product launch plan');

    const graphEvents = events.filter(
      (event): event is Extract<RunEvent, { type: 'graph_built' }> => event.type === 'graph_built',
    );
    expect(graphEvents.length).toBeGreaterThan(0);
    expect(graphEvents.at(-1)?.graph.nodes.length).toBeGreaterThanOrEqual(2);

    const startedAgents = new Set(
      events
        .filter((event): event is Extract<RunEvent, { type: 'task_started' }> => event.type === 'task_started')
        .map((event) => event.agentId),
    );
    expect(startedAgents.size).toBeGreaterThanOrEqual(2);
    expect(orchestrator.getRun().status).toBe('done');
  });
});
