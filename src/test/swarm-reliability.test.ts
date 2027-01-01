// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { AgentPool } from '../swarm/agent-pool';
import { SubAgent, SPAWN_TAG_OPEN, SPAWN_TAG_CLOSE } from '../swarm/sub-agent';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { TaskGraph } from '../swarm/task-graph';
import { LLMVerifierEngine } from '../swarm/verification/llm-verifier';
import { Err, Ok, newAgentId, newGraphId, newMemoryId, newRunId, newTaskId } from '../types/swarm/ids';
import type { IMemoryStore } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import type { TaskNode } from '../types/swarm/task-graph';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { ProviderAdapter } from '../adapters/types';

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

const usage = { inputTokens: 10, outputTokens: 10, thinkingTokens: 0, cachedTokens: 0, totalTokens: 20 };

function memoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async () => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

function textOf(req: AgentLLMRequest): string {
  return req.messages
    .flatMap((m) => m.content.map((c) => ('text' in c && typeof c.text === 'string' ? c.text : '')))
    .join('\n');
}

function acceptVerdictXml(): string {
  return ['correctness', 'completeness', 'evidence', 'instruction_following']
    .map((id) => `<criterion id="${id}"><score>10</score><reasoning>ok</reasoning></criterion>`)
    .join('\n') + '\n<gaps>\nNone\n</gaps>\n<verdict_summary>accept</verdict_summary>';
}

function makeNativeAdapter(
  toolCall?: { id: string; toolName: string; arguments: Record<string, unknown> },
  finalText = 'Done with native turn.',
  onRequest?: (req: unknown) => void,
): ProviderAdapter & { requests: number } {
  const fake: ProviderAdapter & { requests: number } = {
    providerId: 'openai',
    requests: 0,
    async *stream(req) {
      fake.requests += 1;
      onRequest?.(req);
      if (fake.requests === 1 && toolCall) {
        yield {
          type: 'tool_call',
          toolCall: { ...toolCall, status: 'pending_approval' },
        };
        yield { type: 'message_end', finishReason: 'tool_calls' };
        return;
      }
      yield { type: 'delta_text', content: finalText };
      yield { type: 'message_end', finishReason: 'stop' };
    },
    async validateKey() {
      return true;
    },
  };
  return fake;
}

describe('AgentPool deadlock prevention', () => {
  it('yields parent slots during nested child execution without deadlocking', async () => {
    const pool = new AgentPool(2);
    let currentActive = 0;
    let maxObservedActive = 0;
    const enter = () => {
      currentActive++;
      if (currentActive > maxObservedActive) maxObservedActive = currentActive;
    };
    const leave = () => {
      currentActive--;
    };

    const parents = [1, 2].map((p) =>
      pool.submitWithSlot(async (slot) => {
        enter();
        await new Promise((r) => setTimeout(r, 15));
        leave();
        const children = await slot.yieldWhile(() =>
          Promise.all([1, 2].map((c) =>
            pool.submitWithSlot(async () => {
              enter();
              await new Promise((r) => setTimeout(r, 15));
              leave();
              return `p${p}-c${c}`;
            }),
          )),
        );
        enter();
        await new Promise((r) => setTimeout(r, 5));
        leave();
        return children;
      }),
    );

    const results = await Promise.all(parents);
    await pool.drain();

    expect(results).toEqual([
      ['p1-c1', 'p1-c2'],
      ['p2-c1', 'p2-c2'],
    ]);
    expect(maxObservedActive).toBeLessThanOrEqual(2);
    expect(pool.inFlight).toBe(0);
  });
});

describe('SubAgent delegation lifecycle', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  it('keeps awaiting_child status across overlapping parallel spawnChild calls', async () => {
    const parentId = newAgentId();
    const taskId = newTaskId();
    const observedStatuses: string[] = [];
    const resolvers: Array<() => void> = [];

    const spawnHook = vi.fn(async (_p, _t, instruction) => {
      await new Promise<void>((resolve) => resolvers.push(resolve));
      return Ok({ agentId: newAgentId(), taskId: newTaskId(), output: `done:${instruction}` });
    });

    runAgentLLMMock
      .mockResolvedValueOnce(Ok({
        text: `${SPAWN_TAG_OPEN}Task one${SPAWN_TAG_CLOSE}\n${SPAWN_TAG_OPEN}Task two${SPAWN_TAG_CLOSE}`,
        tokenUsage: usage,
      }))
      .mockResolvedValueOnce(Ok({
        text: 'Synthesized parallel results.',
        tokenUsage: usage,
      }));

    const agent = new SubAgent({
      spec: {
        id: parentId,
        name: 'Coordinator',
        role: 'coordinator',
        systemPrompt: 'Coordinate work.',
        skillId: null,
        toolNames: [],
        provider: 'google',
        model: 'gemini-3-flash-preview',
        parameters: { ...DEFAULT_PARAMETERS },
      },
      taskId,
      parentAgentId: null,
      depth: 0,
      instruction: 'Do two tasks',
      spawnHook,
      onRuntimeEvent: (ev) => {
        if (ev.type === 'agent_status' && ev.status) observedStatuses.push(ev.status);
      },
    });

    const runPromise = agent.run(new AbortController().signal);
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    expect(agent.runtime.status).toBe('awaiting_child');
    resolvers[0]();
    await new Promise((r) => setTimeout(r, 15));
    expect(agent.runtime.status).toBe('awaiting_child');
    resolvers[1]();

    const result = await runPromise;
    expect(result.ok).toBe(true);
    expect(observedStatuses).not.toContain('failed');
  });

  it('allows native spawn_subagents during calling_tool and deduplicates instructions', async () => {
    const spawnHook = vi.fn(async (_p, _t, instruction) =>
      Ok({ agentId: newAgentId(), taskId: newTaskId(), output: `ok:${instruction}` }),
    );

    const fake = makeNativeAdapter(
      {
        id: 'tc-spawn',
        toolName: 'spawn_subagents',
        arguments: {
          agents: [
            { instruction: 'Inspect module A', role: 'Scout' },
            { instruction: 'Inspect module A', role: 'Scout' },
            { instruction: 'Inspect module B', role: 'Builder' },
          ],
        },
      },
      'Done with native spawns.',
    );

    const agent = new SubAgent({
      spec: {
        id: newAgentId(),
        name: 'Lead',
        role: 'lead',
        systemPrompt: 'Delegate when useful.',
        skillId: null,
        toolNames: [],
        provider: 'openai',
        model: 'gpt-5.2',
        parameters: { ...DEFAULT_PARAMETERS },
      },
      apiKey: 'test-key',
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      canDelegate: true,
      maxDepth: 2,
      instruction: 'Inspect modules A and B',
      spawnHook,
      nativeRunner: true,
      adapter: fake,
    });

    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.text).toBe('Done with native spawns.');
    }
    expect(spawnHook).toHaveBeenCalledTimes(2);
    expect(agent.runtime.childAgentIds).toHaveLength(2);
  });

  it('hides spawn_subagents from native tools when canDelegate is false', async () => {
    let seenTools: string[] = [];
    const fake = makeNativeAdapter(undefined, 'Leaf answer.', (req) => {
      const r = req as { tools?: Array<{ name: string }> };
      seenTools = (r.tools ?? []).map((t) => t.name);
    });

    const agent = new SubAgent({
      spec: {
        id: newAgentId(),
        name: 'Leaf',
        role: 'worker',
        systemPrompt: 'Work directly.',
        skillId: null,
        toolNames: [],
        provider: 'openai',
        model: 'gpt-5.2',
        parameters: { ...DEFAULT_PARAMETERS },
      },
      apiKey: 'test-key',
      taskId: newTaskId(),
      parentAgentId: newAgentId(),
      depth: 1,
      canDelegate: false,
      maxDepth: 2,
      instruction: 'Finish leaf task',
      spawnHook: async () => Err({ kind: 'internal', message: 'not allowed' }),
      nativeRunner: true,
      adapter: fake,
    });

    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(true);
    expect(seenTools).not.toContain('spawn_subagents');
  });
});

describe('TaskGraph adaptive remediation', () => {
  it('allows replanner remediation nodes to run after a rejected parent finishes', () => {
    const runId = newRunId();
    const graph = new TaskGraph(newGraphId(), runId);
    const parentId = newTaskId();
    const remediationId = newTaskId();
    const regularDependentId = newTaskId();

    const base: Omit<TaskNode, 'id' | 'title' | 'dependsOn' | 'status'> = {
      runId,
      instruction: 'Do work',
      depth: 0,
      assignedAgentId: null,
      suggestedSkillId: null,
      agentRole: 'Worker',
      agentSystemPrompt: 'Work',
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
    };

    graph.addNode({
      ...base,
      id: parentId,
      title: 'Initial draft',
      dependsOn: [],
      status: 'done',
      verificationState: 'rejected',
      result: 'incomplete draft',
    });
    graph.addNode({
      ...base,
      id: remediationId,
      title: 'Fix draft gaps',
      dependsOn: [parentId],
      status: 'pending',
      contract: { objective: 'Fix gaps', role: 'Worker', provenance: { createdBy: 'replanner', depth: 1 } },
    });
    graph.addNode({
      ...base,
      id: regularDependentId,
      title: 'Regular downstream',
      dependsOn: [parentId],
      status: 'pending',
      contract: { objective: 'Consume draft', role: 'Worker', provenance: { createdBy: 'planner', depth: 0 } },
    });

    const readyIds = graph.getReadyNodes().map((n) => n.id);
    expect(readyIds).toEqual([remediationId]);
  });
});

describe('LLMVerifierEngine abort handling', () => {
  it('returns an aborted fallback result instead of throwing when signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const engine = new LLMVerifierEngine({
      provider: 'google',
      model: 'gemini-3-flash-preview',
    });

    const result = await engine.verify({
      taskId: newTaskId(),
      runId: newRunId(),
      problem: 'Verify output quality',
      candidate: { content: 'Some output' },
      options: { strictness: 'balanced' },
      signal: controller.signal,
    });

    expect(result.status).toBe('needs_followup');
    expect(result.unverified).toBe(true);
    expect(result.feedback.toLowerCase()).toContain('abort');
  });
});

describe('Orchestrator scheduling & delegation reliability', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  it('allows Researcher role nodes to spawn sub-agents without deadlock at maxConcurrency 1', async () => {
    let spawnedChildRan = false;
    let call = 0;

    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      call++;
      const text = textOf(req);
      if (call === 1) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              {
                tempId: 'r1',
                title: 'Research topic',
                instruction: 'RESEARCH_ROOT',
                dependsOn: [],
                agentRole: 'Researcher',
                agentSystemPrompt: 'You are a researcher.',
                suggestedSkillId: null,
              },
              {
                tempId: 'r2',
                title: 'Summarize notes',
                instruction: 'SUMMARY_NODE',
                dependsOn: ['r1'],
                agentRole: 'Analyst',
                agentSystemPrompt: 'Summarize clearly.',
                suggestedSkillId: null,
              },
            ],
          }),
          tokenUsage: usage,
        });
      }
      if (text.includes('Verifier') || text.includes('verifier')) {
        return Ok({ text: acceptVerdictXml(), tokenUsage: usage });
      }
      if (text.includes('RESEARCH_ROOT') && !spawnedChildRan) {
        return Ok({
          text: `Delegating now.\n${SPAWN_TAG_OPEN}CHILD_FACT_CHECK${SPAWN_TAG_CLOSE}`,
          tokenUsage: usage,
        });
      }
      if (text.includes('CHILD_FACT_CHECK')) {
        spawnedChildRan = true;
        return Ok({ text: 'Verified child finding.', tokenUsage: usage });
      }
      return Ok({ text: 'Final synthesized answer.', tokenUsage: usage });
    });

    const cfg = {
      ...defaultSwarmConfig('google', 'gemini-3-flash-preview'),
      forceSwarm: true,
      maxConcurrency: 1,
      maxDepth: 3 as const,
      enableVerification: false,
    };

    const orchestrator = new Orchestrator({ config: cfg, memoryStore: memoryStub() });
    const events: RunEvent[] = [];
    for await (const ev of orchestrator.run('Research something complex and verify facts.', new AbortController().signal)) {
      events.push(ev);
    }

    expect(spawnedChildRan).toBe(true);
    expect(events.some((e) => e.type === 'delegation_accepted')).toBe(true);
    expect(events.some((e) => e.type === 'final')).toBe(true);
  });

  it('starts a downstream node on a fast branch before a slow sibling branch completes', async () => {
    let slowFinished = false;
    let downstreamSawSlowPending = false;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let call = 0;

    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      call++;
      const text = textOf(req);
      if (call === 1) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              { tempId: 'fast', title: 'Fast root', instruction: 'FAST_ROOT', dependsOn: [], agentRole: 'Scout', agentSystemPrompt: 'Fast', suggestedSkillId: null },
              { tempId: 'slow', title: 'Slow root', instruction: 'SLOW_ROOT', dependsOn: [], agentRole: 'Builder', agentSystemPrompt: 'Slow', suggestedSkillId: null },
              { tempId: 'down', title: 'Downstream fast', instruction: 'DOWN_FAST', dependsOn: ['fast'], agentRole: 'Analyst', agentSystemPrompt: 'Down', suggestedSkillId: null },
            ],
          }),
          tokenUsage: usage,
        });
      }
      if (text.includes('FAST_ROOT')) return Ok({ text: 'fast result', tokenUsage: usage });
      if (text.includes('SLOW_ROOT')) {
        await slowGate;
        slowFinished = true;
        return Ok({ text: 'slow result', tokenUsage: usage });
      }
      if (text.includes('DOWN_FAST')) {
        downstreamSawSlowPending = !slowFinished;
        releaseSlow();
        return Ok({ text: 'downstream result', tokenUsage: usage });
      }
      return Ok({ text: 'synthesized answer', tokenUsage: usage });
    });

    const cfg = defaultSwarmConfig('google', 'gemini-3-flash-preview');
    cfg.forceSwarm = true;
    cfg.maxConcurrency = 2;
    cfg.enableVerification = false;

    const orchestrator = new Orchestrator({ config: cfg, memoryStore: memoryStub() });
    const events: RunEvent[] = [];
    for await (const ev of orchestrator.run('Run parallel branches and merge results.', new AbortController().signal)) {
      events.push(ev);
    }

    expect(downstreamSawSlowPending).toBe(true);
    expect(slowFinished).toBe(true);
    expect(events.some((e) => e.type === 'final')).toBe(true);
  });

  it('fails fast on non-retryable provider errors without retrying', async () => {
    let workerAttempts = 0;
    let call = 0;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      call++;
      const text = textOf(req);
      if (call === 1) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              { tempId: 'n1', title: 'Auth failing task', instruction: 'NON_RETRY_TASK', dependsOn: [], agentRole: 'Worker', agentSystemPrompt: 'Work', suggestedSkillId: null },
              { tempId: 'n2', title: 'Independent ok task', instruction: 'OK_TASK', dependsOn: [], agentRole: 'Worker', agentSystemPrompt: 'Work', suggestedSkillId: null },
            ],
          }),
          tokenUsage: usage,
        });
      }
      if (text.includes('NON_RETRY_TASK')) {
        workerAttempts++;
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
      return Ok({ text: 'fallback synthesis', tokenUsage: usage });
    });

    const cfg = defaultSwarmConfig('google', 'gemini-3-flash-preview');
    cfg.forceSwarm = true;
    cfg.maxRetriesPerTask = 3;
    cfg.enableVerification = false;

    const orchestrator = new Orchestrator({ config: cfg, memoryStore: memoryStub() });
    for await (const _ of orchestrator.run('Run task with invalid auth key.', new AbortController().signal)) {
      // consume run events
    }

    expect(workerAttempts).toBe(1);
  });
});
