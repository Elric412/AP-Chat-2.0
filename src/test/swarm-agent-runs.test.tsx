import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { RunEvent } from '../types/swarm/run';
import type { RunEvent as ServerRunEvent } from '../server/types';
import {
  newAgentId,
  newGraphId,
  newMemoryId,
  newRunId,
  newTaskId,
  Ok,
  Err,
} from '../types/swarm/ids';
import type { IMemoryStore } from '../types/swarm/memory';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { Blackboard } from '../swarm/blackboard';
import { TaskGraph } from '../swarm/task-graph';
import {
  createInitialAgentRunsState,
  hydrateAgentRunsFromEvents,
  hydrateAgentRunsFromLegacy,
  normalizeServerRunEvent,
  reduceAgentRunsEvent,
} from '../lib/agent-runs';
import { useAppStore } from '../store';
import { AgentRunsCard } from '../components/swarm/AgentRunsCard';
import { SwarmTrace } from '../components/swarm/SwarmTrace';
import { AgentActivityDashboard } from '../components/swarm/AgentActivityDashboard';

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

function usage(inputTokens = 120, outputTokens = 80) {
  return {
    inputTokens,
    outputTokens,
    thinkingTokens: 0,
    cachedTokens: 0,
    totalTokens: inputTokens + outputTokens,
  };
}

function requestText(req: AgentLLMRequest): string {
  const parts: string[] = [];
  for (const m of req.messages) {
    for (const c of m.content) {
      if (c.type === 'text') parts.push(c.text);
    }
  }
  return parts.join('\n');
}

function createMemoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async () => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

async function collectOrchestratorEvents(
  orchestrator: Orchestrator,
  task: string,
  signal = new AbortController().signal,
): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  const gen = orchestrator.run(task, signal);
  while (true) {
    const next = await gen.next();
    if (next.done) return events;
    events.push(next.value);
  }
}

describe('Orchestrator real lifecycle & Agent Runs event stream', () => {
  beforeEach(() => {
    runAgentLLMMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits queued, spawned, activity, aggregation, synthesis, and completion events', async () => {
    let callIndex = 0;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      callIndex++;
      const textBody = requestText(req);
      if (callIndex === 1 || textBody.includes('ORCHESTRATOR of an autonomous agent swarm')) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              {
                tempId: 't1',
                title: 'Audit auth',
                agentRole: 'Security',
                agentSystemPrompt: 'Inspect auth middleware carefully and report concise findings.',
                instruction: 'Inspect auth middleware',
                dependsOn: [],
                suggestedSkillId: null,
              },
              {
                tempId: 't2',
                title: 'Check tests',
                agentRole: 'QA',
                agentSystemPrompt: 'Inspect test coverage carefully and report concise findings.',
                instruction: 'Inspect test coverage',
                dependsOn: [],
                suggestedSkillId: null,
              },
              {
                tempId: 't3',
                title: 'Summarize diff',
                agentRole: 'Reviewer',
                agentSystemPrompt: 'Inspect recent changes carefully and report concise findings.',
                instruction: 'Inspect recent changes',
                dependsOn: [],
                suggestedSkillId: null,
              },
            ],
          }),
          tokenUsage: usage(),
        });
      }
      if (textBody.toLowerCase().includes('you are the synthesizer for an autonomous swarm')) {
        return Ok({
          text: 'Merged findings across auth, tests, and diffs.',
          tokenUsage: usage(),
        });
      }
      // Small delay so third ready task hits maxConcurrency: 2 queue path.
      await new Promise((r) => setTimeout(r, 25));
      return Ok({
        text: `Completed subtask`,
        tokenUsage: usage(),
      });
    });

    const config = {
      ...defaultSwarmConfig('google', 'gemini-3-flash', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
      }),
      enableAdaptiveReplanning: false,
    };

    const orch = new Orchestrator({
      config,
      memoryStore: createMemoryStub(),
    });

    const events = await collectOrchestratorEvents(orch, 'Run comprehensive repo review');
    const types = events.map((e) => e.type);

    expect(types).toContain('run_started');
    expect(types).toContain('graph_built');
    expect(types).toContain('agent_queued');
    expect(types).toContain('agent_spawned');
    expect(types).toContain('agent_activity');
    expect(types).toContain('result_submitted');
    expect(types).toContain('result_aggregated');
    expect(types).toContain('synthesis_started');
    expect(types).toContain('synthesis_completed');
    expect(types).toContain('run_status');
  });

  it('tracks retries on the same logical task/agent entry and reports real cancellation status', async () => {
    let attemptsSeen = 0;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const textBody = requestText(req).toLowerCase();
      if (textBody.includes('orchestrator of an autonomous agent swarm')) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              {
                tempId: 't1',
                title: 'Fetch schema',
                agentRole: 'Engineer',
                agentSystemPrompt: 'Fetch schema safely',
                instruction: 'Read schema safely',
                dependsOn: [],
                suggestedSkillId: null,
              },
            ],
          }),
          tokenUsage: usage(),
        });
      }
      if (textBody.includes('you are the synthesizer for an autonomous swarm')) {
        return Ok({ text: 'Final schema report', tokenUsage: usage() });
      }
      attemptsSeen++;
      if (attemptsSeen === 1) {
        throw new Error('Transient timeout');
      }
      return Ok({ text: 'Schema fetched on retry', tokenUsage: usage() });
    });

    const config = {
      ...defaultSwarmConfig('google', 'gemini-3-flash', {
        forceSwarm: true,
        maxRetriesPerTask: 1,
        enableVerification: false,
      }),
      enableAdaptiveReplanning: false,
    };

    const orch = new Orchestrator({
      config,
      memoryStore: createMemoryStub(),
    });

    const events = await collectOrchestratorEvents(orch, 'Fetch schema');
    expect(events.some((e) => e.type === 'task_retrying')).toBe(true);

    // Cancel scenario: abort while task is running
    const abortCtrl = new AbortController();
    runAgentLLMMock.mockReset();
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const textBody = requestText(req).toLowerCase();
      if (textBody.includes('orchestrator of an autonomous agent swarm')) {
        return Ok({
          text: JSON.stringify({
            nodes: [
              {
                tempId: 't1',
                title: 'Fetch schema',
                agentRole: 'Engineer',
                agentSystemPrompt: 'Fetch schema safely',
                instruction: 'Read schema safely',
                dependsOn: [],
                suggestedSkillId: null,
              },
              {
                tempId: 't2',
                title: 'Summarize schema',
                agentRole: 'Reviewer',
                agentSystemPrompt: 'Summarize schema safely',
                instruction: 'Summarize schema safely',
                dependsOn: ['t1'],
                suggestedSkillId: null,
              },
            ],
          }),
          tokenUsage: usage(),
        });
      }
      setTimeout(() => abortCtrl.abort(), 15);
      await new Promise<void>((_, reject) => {
        if (abortCtrl.signal.aborted) {
          reject(new DOMException('Cancelled', 'AbortError'));
          return;
        }
        abortCtrl.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
      });
      return Ok({ text: '', tokenUsage: usage() });
    });

    const cancelOrch = new Orchestrator({
      config,
      memoryStore: createMemoryStub(),
    });
    const cancelEvents = await collectOrchestratorEvents(cancelOrch, 'Cancel test', abortCtrl.signal);
    const agentStatuses = cancelEvents.filter((e) => e.type === 'agent_status');
    expect(agentStatuses.some((e) => e.type === 'agent_status' && e.status === 'cancelled')).toBe(true);
    expect(cancelEvents.some((e) => e.type === 'run_status' && e.status === 'aborted')).toBe(true);
  });
});

describe('Agent Runs reducer invariants, deduplication, and hydration', () => {
  it('excludes pending planned tasks from spawnedAgentCount and prevents retry inflation', () => {
    const runId = newRunId();
    const graphId = newGraphId();
    const t1 = newTaskId();
    const t2 = newTaskId();
    let state = createInitialAgentRunsState(String(runId), 'Multi-part analysis', 1000);

    state = reduceAgentRunsEvent(state, {
      type: 'graph_updated',
      sequence: 1,
      id: 'ev-1',
      timestamp: 1010,
      graph: {
        id: graphId,
        runId,
        nodes: [
          {
            id: t1,
            runId,
            title: 'Research API',
            instruction: 'Inspect endpoints',
            status: 'pending',
            depth: 0,
            dependsOn: [],
            assignedAgentId: null,
            suggestedSkillId: null,
            agentRole: 'Researcher',
            agentSystemPrompt: null,
            result: null,
            error: null,
            tokenUsage: null,
            startedAt: null,
            finishedAt: null,
          },
          {
            id: t2,
            runId,
            title: 'Write tests',
            instruction: 'Author integration tests',
            status: 'pending',
            depth: 0,
            dependsOn: [t1],
            assignedAgentId: null,
            suggestedSkillId: null,
            agentRole: 'Engineer',
            agentSystemPrompt: null,
            result: null,
            error: null,
            tokenUsage: null,
            startedAt: null,
            finishedAt: null,
          },
        ],
        edges: [{ from: t1, to: t2, kind: 'depends_on' }],
      },
    });

    expect(state.spawnedAgentCount).toBe(0);
    expect(state.plannedTaskCount).toBe(2);
    expect(state.tasksTotalCount).toBe(2);

    state = reduceAgentRunsEvent(state, {
      type: 'agent_spawned',
      sequence: 2,
      id: 'ev-2',
      timestamp: 1100,
      taskId: String(t1),
      agentId: 'agent-1',
      name: 'Research API',
      role: 'Researcher',
      taskDescription: 'Inspect endpoints',
      attemptIndex: 1,
      depth: 0,
    });
    expect(state.spawnedAgentCount).toBe(1);
    expect(state.plannedTaskCount).toBe(1);

    state = reduceAgentRunsEvent(state, {
      type: 'task_retrying',
      sequence: 3,
      id: 'ev-3',
      timestamp: 1200,
      taskId: String(t1),
      attemptIndex: 1,
      error: 'Rate limited',
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_spawned',
      sequence: 4,
      id: 'ev-4',
      timestamp: 1300,
      taskId: String(t1),
      agentId: 'agent-1b',
      name: 'Research API',
      role: 'Researcher',
      taskDescription: 'Inspect endpoints',
      attemptIndex: 2,
      depth: 0,
    });

    expect(state.spawnedAgentCount).toBe(1);
    expect(state.agentsByTaskId[String(t1)].attempts).toBe(2);
    expect(state.taskIdByAgentId['agent-1']).toBe(String(t1));
    expect(state.taskIdByAgentId['agent-1b']).toBe(String(t1));
  });

  it('guarantees idempotency, ignores stale sequence numbers, and protects terminal states', () => {
    let state = createInitialAgentRunsState('run-2', 'Guard test', 2000);
    state = reduceAgentRunsEvent(state, {
      type: 'agent_spawned',
      sequence: 2,
      id: 'ev-spawn',
      timestamp: 2010,
      taskId: 'task-a',
      agentId: 'agent-a',
      name: 'Inspector',
      role: 'Auditor',
      taskDescription: 'Check auth',
      attemptIndex: 1,
      depth: 0,
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_tool_start',
      sequence: 5,
      id: 'ev-tool-1',
      timestamp: 2050,
      taskId: 'task-a',
      agentId: 'agent-a',
      callId: 'call-1',
      toolName: 'read_file',
      summary: 'src/auth.ts',
    });
    const afterDup = reduceAgentRunsEvent(state, {
      type: 'agent_tool_start',
      sequence: 5,
      id: 'ev-tool-1',
      timestamp: 2050,
      taskId: 'task-a',
      agentId: 'agent-a',
      callId: 'call-1',
      toolName: 'read_file',
      summary: 'src/auth.ts',
    });
    expect(afterDup.agentsByTaskId['task-a'].toolCalls).toHaveLength(1);

    state = reduceAgentRunsEvent(afterDup, {
      type: 'agent_status',
      sequence: 10,
      id: 'ev-done',
      timestamp: 2500,
      taskId: 'task-a',
      agentId: 'agent-a',
      status: 'done',
    });
    expect(state.agentsByTaskId['task-a'].status).toBe('completed');

    const afterStale = reduceAgentRunsEvent(state, {
      type: 'agent_status',
      sequence: 4,
      id: 'ev-late',
      timestamp: 2040,
      taskId: 'task-a',
      agentId: 'agent-a',
      status: 'thinking',
    });
    expect(afterStale.agentsByTaskId['task-a'].status).toBe('completed');
    expect(afterStale.runningCount).toBe(0);
    expect(afterStale.completedCount).toBe(1);
  });

  it('distinguishes child completion from Swarm validation and synthesis stages', () => {
    let state = createInitialAgentRunsState('run-3', 'Synthesis distinction', 3000);
    state = reduceAgentRunsEvent(state, {
      type: 'agent_spawned',
      sequence: 1,
      id: 's1',
      timestamp: 3010,
      taskId: 't1',
      agentId: 'a1',
      name: 'Researcher',
      taskDescription: 'Gather docs',
      attemptIndex: 1,
      depth: 0,
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_status',
      sequence: 2,
      id: 'd1',
      timestamp: 3200,
      taskId: 't1',
      agentId: 'a1',
      status: 'done',
    });
    state = reduceAgentRunsEvent(state, {
      type: 'verification_started',
      sequence: 3,
      id: 'v1',
      timestamp: 3250,
      taskId: 't1',
    });
    expect(state.stage).toBe('validating');
    expect(state.completedCount).toBe(1);
    expect(state.agentsByTaskId['t1'].status).toBe('completed');

    state = reduceAgentRunsEvent(state, {
      type: 'synthesis_started',
      sequence: 4,
      id: 'syn1',
      timestamp: 3300,
    });
    expect(state.stage).toBe('synthesizing');

    state = reduceAgentRunsEvent(state, {
      type: 'run_completed',
      sequence: 5,
      id: 'rc1',
      timestamp: 3600,
      output: { finalAnswer: 'Synthesized conclusion' },
    });
    expect(state.stage).toBe('completed');
    expect(state.synthesis.finalAnswer).toBe('Synthesized conclusion');
  });

  it('hydrates accurately from replayed SSE events and legacy IndexedDB records', () => {
    const serverEvents: ServerRunEvent[] = [
      {
        id: 'e1',
        runId: 'srv-1',
        sequence: 1,
        schemaVersion: 1,
        type: 'agent_spawned',
        createdAt: 1000,
        payload: {
          taskId: 't1',
          agentId: 'a1',
          name: 'Auth Auditor',
          role: 'Security',
          taskDescription: 'Check middleware',
          attemptIndex: 1,
          depth: 0,
        },
      },
      {
        id: 'e2',
        runId: 'srv-1',
        sequence: 2,
        schemaVersion: 1,
        type: 'agent_waiting',
        createdAt: 1200,
        payload: {
          taskId: 't1',
          agentId: 'a1',
          reason: 'approval',
          detail: 'Waiting for run_shell approval',
        },
      },
    ];

    const rehydrated = hydrateAgentRunsFromEvents('srv-1', serverEvents, {
      rootTask: 'Audit auth',
      startedAt: 950,
    });
    expect(rehydrated.spawnedAgentCount).toBe(1);
    expect(rehydrated.agentsByTaskId['t1'].status).toBe('waiting');
    expect(rehydrated.agentsByTaskId['t1'].waitingReason).toBe('approval');

    const normalized = normalizeServerRunEvent({
      id: 'e3',
      runId: 'srv-1',
      sequence: 3,
      schemaVersion: 1,
      type: 'run_completed',
      createdAt: 1900,
      payload: { output: { finalAnswer: 'Done!' } },
    });
    expect(normalized).not.toBeNull();
    const afterResume = reduceAgentRunsEvent(rehydrated, normalized!);
    expect(afterResume.stage).toBe('completed');
    expect(afterResume.synthesis.finalAnswer).toBe('Done!');

    const rid = newRunId();
    const g = new TaskGraph(newGraphId(), rid);
    const tid = newTaskId();
    const aid = newAgentId();
    g.addNode({
      id: tid,
      runId: rid,
      title: 'Legacy specialist',
      instruction: 'Reconstructed task',
      status: 'done',
      depth: 0,
      dependsOn: [],
      assignedAgentId: aid,
      suggestedSkillId: null,
      agentRole: 'Analyst',
      agentSystemPrompt: null,
      result: 'Done output',
      error: null,
      tokenUsage: null,
      startedAt: 100,
      finishedAt: 500,
    });
    const bb = new Blackboard(rid);
    bb.write(`agent:${aid}:tool:c1`, { tool: 'web_search', ok: true, summary: '2 results' }, 0, aid);

    const legacy = hydrateAgentRunsFromLegacy({
      runId: String(rid),
      swarmRun: { id: rid, rootTask: 'Legacy run', status: 'done', createdAt: 90, finishedAt: 600, finalAnswer: 'Legacy final' },
      graph: g.toJSON(),
      blackboard: bb.snapshot(),
      messages: [],
    });
    expect(legacy.spawnedAgentCount).toBe(1);
    expect(legacy.agentsByTaskId[String(tid)].toolCalls).toHaveLength(1);
    expect(legacy.synthesis.finalAnswer).toBe('Legacy final');
  });
});

describe('Agent Runs UI components', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(10_000));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('auto-morphs into merged view -> Show/Hide runs -> detail -> Back -> child alert flow', () => {
    const runId = newRunId();
    const graphId = newGraphId();
    const t1 = newTaskId();
    const t2 = newTaskId();
    const a1 = newAgentId();
    const a2 = newAgentId();

    let state = createInitialAgentRunsState(String(runId), 'Audit codebase', 1000);
    state = reduceAgentRunsEvent(state, {
      type: 'graph_updated',
      sequence: 1,
      id: 'g1',
      timestamp: 1050,
      graph: {
        id: graphId,
        runId,
        nodes: [
          {
            id: t1,
            runId,
            title: 'Auth reviewer',
            instruction: 'Harden token validation',
            status: 'done',
            depth: 0,
            dependsOn: [],
            assignedAgentId: a1,
            suggestedSkillId: null,
            agentRole: 'Security',
            agentSystemPrompt: null,
            result: 'Token checks passed',
            error: null,
            tokenUsage: null,
            startedAt: 1100,
            finishedAt: 5100,
          },
          {
            id: t2,
            runId,
            title: 'Route tester',
            instruction: 'Test login handler',
            status: 'failed',
            depth: 1,
            dependsOn: [],
            assignedAgentId: a2,
            suggestedSkillId: null,
            agentRole: 'QA',
            agentSystemPrompt: null,
            result: null,
            error: { kind: 'agent_failed', agentId: a2, taskId: t2, cause: 'Timeout on /login' },
            tokenUsage: null,
            startedAt: 2000,
            finishedAt: 6000,
          },
        ],
        edges: [{ from: t1, to: t2, kind: 'spawned' }],
      },
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_tool_result',
      sequence: 2,
      id: 'tr1',
      timestamp: 3000,
      taskId: String(t1),
      agentId: String(a1),
      callId: 'c1',
      toolName: 'read_file',
      ok: true,
      durationMs: 240,
      summary: 'src/auth.ts',
    });
    state = reduceAgentRunsEvent(state, {
      type: 'run_completed',
      sequence: 3,
      id: 'rc',
      timestamp: 8000,
      output: { finalAnswer: 'Auth hardening verified with one route caveat.' },
    });

    render(<AgentRunsCard state={state} compact />);

    expect(screen.getByText('Completed with caveats')).toBeInTheDocument();
    expect(screen.getByText('1/2 tasks')).toBeInTheDocument();
    expect(screen.getByText('Auth hardening verified with one route caveat.')).toBeInTheDocument();
    expect(screen.getByText(/Task did not complete:.*Route tester/i)).toBeInTheDocument();

    const showRunsBtn = screen.getByRole('button', { name: /Show runs/i });
    fireEvent.click(showRunsBtn);
    expect(screen.getByRole('button', { name: /Hide runs/i })).toBeInTheDocument();

    const authRow = screen.getByRole('button', { name: /Auth reviewer/i });
    fireEvent.click(authRow);

    expect(screen.getByText('Assigned task')).toBeInTheDocument();
    expect(screen.getByText('Harden token validation')).toBeInTheDocument();
    expect(screen.getByText('read_file')).toBeInTheDocument();
    expect(screen.getAllByText(/src\/auth\.ts/).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/^Reasoning$/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Back to agent list/i }));
    const childRow = screen.getByRole('button', { name: /Route tester/i });
    fireEvent.click(childRow);
    expect(screen.getByText(/Subagent of/i)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Timeout on /login');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('button', { name: /Hide runs/i })).toBeInTheDocument();
  });

  it('streams live reasoning, live per-agent token usage, and elapsed timers', () => {
    const onCancel = vi.fn();
    let state = createInitialAgentRunsState('live-run', 'Live test', 5000);
    state = reduceAgentRunsEvent(state, {
      type: 'agent_spawned',
      sequence: 1,
      id: 's1',
      timestamp: 5000,
      taskId: 't1',
      agentId: 'a1',
      name: 'Live Worker',
      taskDescription: 'Running work',
      attemptIndex: 1,
      depth: 0,
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_status',
      sequence: 2,
      id: 'st1',
      timestamp: 5000,
      taskId: 't1',
      agentId: 'a1',
      status: 'thinking',
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_reasoning',
      sequence: 3,
      id: 'rs1',
      timestamp: 5200,
      taskId: 't1',
      agentId: 'a1',
      delta: 'Checking auth verify call sites.',
    });
    state = reduceAgentRunsEvent(state, {
      type: 'usage',
      sequence: 4,
      id: 'u1',
      timestamp: 5400,
      inputTokens: 400,
      outputTokens: 120,
      totalCost: 0.01,
      cost: {
        tokenCounts: { input: 400, output: 120, thinking: 0, cached: 0 },
        perAgent: { a1: { input: 300, output: 90, thinking: 0, cached: 0 } },
        costEstimate: { inputCost: 0.004, outputCost: 0.006, thinkingCost: 0, cachedDiscount: 0, totalCost: 0.01 },
      },
    });

    expect(state.agentsByTaskId.t1.tokensUsed).toBe(390);
    expect(state.agentsByTaskId.t1.reasoning).toBe('Checking auth verify call sites.');

    render(<AgentRunsCard state={state} defaultExpanded onCancelRun={onCancel} />);
    expect(screen.getAllByText('5s').length).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getAllByText('8s').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: /Live Worker/i }));
    expect(screen.getByText('Reasoning')).toBeInTheDocument();
    expect(screen.getByText('Checking auth verify call sites.')).toBeInTheDocument();
    expect(screen.getByText('390 tok')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Back to agent list/i }));
    const stopBtn = screen.getByRole('button', { name: /Stop/i });
    fireEvent.click(stopBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('renders honest empty state in AgentActivityDashboard without demo data and loads archived SwarmTrace on click', () => {
    const loadArchivedMock = vi.fn(async () => {});
    useAppStore.setState((s) => ({
      ...s,
      activeRunId: null,
      agentRuns: null,
      archivedAgentRuns: {},
      archivedSwarmTraces: {},
      loadingArchivedRuns: {},
      loadArchivedSwarmRun: loadArchivedMock,
    }));

    render(<AgentActivityDashboard />);
    expect(screen.getByText('No Swarm run recorded yet')).toBeInTheDocument();
    expect(screen.queryByText(/Preview Demo/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Decomposition Planner/i)).not.toBeInTheDocument();

    const { container } = render(<SwarmTrace runId="older-run-42" />);
    const toggle = within(container).getByRole('button', { name: /Agent runs/i });
    expect(toggle).not.toBeDisabled();
    expect(within(container).queryByText(/trace archived/i)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(loadArchivedMock).toHaveBeenCalledWith('older-run-42');
  });
});
