// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  AgentNameAllocator,
  fallbackDisplayName,
  isLegacyGenericName,
  normalizeAgentDisplayName,
} from '../swarm/agent-identity';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import {
  SPAWN_AGENTS_TAG_CLOSE,
  SPAWN_AGENTS_TAG_OPEN,
} from '../swarm/sub-agent';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { IMemoryStore } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import type { RunEvent as ServerRunEvent } from '../server/types';
import type { SwarmCheckpoint, SwarmCheckpointEntry } from '../swarm/checkpoint';
import {
  newAgentId,
  newGraphId,
  newMemoryId,
  newRunId,
  newTaskId,
  Ok,
} from '../types/swarm/ids';
import {
  createInitialAgentRunsState,
  hydrateAgentRunsFromEvents,
  hydrateAgentRunsFromLegacy,
  normalizeServerRunEvent,
  reduceAgentRunsEvent,
} from '../lib/agent-runs';
import { TaskGraph } from '../swarm/task-graph';
import { AgentRunsCard } from '../components/swarm/AgentRunsCard';
import { AgentListView } from '../components/swarm/AgentCard';
import { TaskGraphView } from '../components/swarm/TaskGraphView';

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

const isPlanner = (text: string) => text.includes('ORCHESTRATOR of an autonomous agent swarm');
const isSynthesizer = (text: string) => text.includes('You are the synthesizer for an autonomous swarm');
const isVerifier = (text: string) => text.includes('Verifier') || text.includes('verifier');

async function collectRun(orchestrator: Orchestrator, task: string) {
  const events: RunEvent[] = [];
  const generator = orchestrator.run(task, new AbortController().signal);
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value as RunEvent);
  }
}

function plannerPlan(nodes: Array<Record<string, unknown>>) {
  return Ok({ text: JSON.stringify({ nodes }), tokenUsage: usage });
}

function plannerNode(
  tempId: string,
  title: string,
  role: string,
  instruction: string,
  displayName: string | null,
  dependsOn: string[] = [],
) {
  return {
    tempId,
    title,
    displayName,
    instruction,
    dependsOn,
    agentRole: role,
    agentSystemPrompt: `You are the ${role}. Return a concise result.`,
    suggestedSkillId: null,
  };
}

function spawnedEvents(events: RunEvent[]) {
  return events.filter(
    (event): event is Extract<RunEvent, { type: 'agent_spawned' }> => event.type === 'agent_spawned',
  );
}

beforeEach(() => {
  runAgentLLMMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('AgentNameAllocator', () => {
  it('accepts, normalizes, rejects and deterministically falls back', () => {
    const allocator = new AgentNameAllocator();
    const accepted = allocator.allocate({
      role: 'Architect',
      taskTitle: 'Design execution architecture',
      proposedName: 'Atlas',
      source: 'planner',
      taskId: 't1',
    });
    expect(accepted.assignment).toMatchObject({
      displayName: 'Atlas',
      source: 'planner',
      outcome: 'accepted',
      proposedName: 'Atlas',
    });

    const normalized = allocator.allocate({
      role: 'Security Reviewer',
      taskTitle: 'Audit permissions',
      proposedName: '  sentry ',
      source: 'planner',
      taskId: 't2',
    });
    expect(normalized.assignment).toMatchObject({
      displayName: 'Sentry',
      outcome: 'normalized',
    });

    const duplicate = allocator.allocate({
      role: 'Implementer',
      taskTitle: 'Implement backend',
      proposedName: 'atlas',
      source: 'planner',
      taskId: 't3',
    });
    expect(duplicate.assignment.outcome).toBe('fallback');
    expect(duplicate.assignment.displayName).not.toBe('Atlas');
    expect(duplicate.assignment.fallbackReason).toBe('duplicate_name');

    const generic = allocator.allocate({
      role: 'OQR Implementer',
      taskTitle: 'Build feature',
      proposedName: 'OQR Implementer',
      source: 'planner',
      taskId: 't4',
    });
    expect(generic.assignment.outcome).toBe('fallback');
    expect(generic.assignment.displayName).not.toMatch(/OQR|Implementer/i);
    expect(generic.assignment.fallbackReason).toBe('generic_label');

    const roleRepeat = normalizeAgentDisplayName('Implementer', { role: 'Implementer' });
    expect(roleRepeat.name).toBeUndefined();
    expect(roleRepeat.reason).toBe('generic_label');

    const first = fallbackDisplayName({ role: 'Tester', taskTitle: 'Validate routes', taskId: 'x' });
    const second = fallbackDisplayName({ role: 'Tester', taskTitle: 'Validate routes', taskId: 'x' });
    expect(first).toBe(second);
    expect(first).not.toBe('Tester');
    expect(first).not.toBe('Validate routes');
    expect(isLegacyGenericName('OQR Implementer')).toBe(true);
  });

  it('assigns distinct semantic names to same-role and similar-task agents', () => {
    const allocator = new AgentNameAllocator();
    const names = [1, 2, 3, 4].map((i) => allocator.allocate({
      role: 'Implementer',
      taskTitle: 'Implement backend service',
      taskDescription: 'Build backend API endpoint',
      source: 'orchestrator',
      taskId: `task-${i}`,
    }).assignment.displayName);
    expect(new Set(names).size).toBe(4);
    expect(names.every((name) => name !== 'Implementer')).toBe(true);
  });
});

describe('Orchestrator agent identity lifecycle', () => {
  it('assigns distinct orchestrator-validated names during planning, separate from role and title', async () => {
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plannerPlan([
          plannerNode('t1', 'Design execution architecture', 'Architect', 'ARCH_TASK', 'Atlas'),
          plannerNode('t2', 'Implement execution engine', 'Implementer', 'IMPL_A_TASK', 'Mira'),
          plannerNode('t3', 'Implement execution backend', 'Implementer', 'IMPL_B_TASK', 'mira'),
          plannerNode('t4', 'Audit permission boundaries', 'Security Reviewer', 'SEC_TASK', 'OQR Implementer'),
          plannerNode('t5', 'Validate implementation', 'Tester', 'TEST_TASK', '  orion '),
        ]);
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'TEAM_FINAL: all specialists reported.', tokenUsage: usage });
      }
      return Ok({ text: 'SPECIALIST_OUTPUT', tokenUsage: usage });
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 5,
        enableVerification: false,
      }),
      memoryStore: memoryStub(),
    });

    const { events, result } = await collectRun(orchestrator, 'Build and validate a feature.');
    expect(result.ok).toBe(true);

    const graph = orchestrator.getGraph()!;
    const nodes = graph.getAllNodes();
    const assignments = nodes.map((node) => node.agentName!);
    expect(assignments.every(Boolean)).toBe(true);
    const names = assignments.map((assignment) => assignment.displayName);
    expect(new Set(names).size).toBe(nodes.length);
    expect(names.slice(0, 2)).toEqual(['Atlas', 'Mira']);
    expect(names[2]).not.toBe('Mira');
    expect(names[3]).not.toMatch(/OQR|Implementer/i);
    expect(names[4]).toBe('Orion');
    expect(assignments[4].outcome).toBe('normalized');
    expect(assignments[2].outcome).toBe('fallback');
    expect(assignments[2].proposedName).toBe('mira');
    expect(assignments[3].proposedName).toBe('OQR Implementer');

    for (const node of nodes) {
      expect(node.agentName!.source).toBe('planner');
      expect(node.agentName!.displayName).not.toBe(node.agentRole);
      expect(node.agentName!.displayName).not.toBe(node.title);
      expect(node.agentName!.assignedAt).toBeGreaterThan(0);
    }

    const spawned = spawnedEvents(events);
    expect(spawned).toHaveLength(nodes.length);
    for (const event of spawned) {
      const node = graph.getNode(event.taskId)!;
      expect(event.name).toBe(node.agentName!.displayName);
      expect(event.displayName).toBe(node.agentName!.displayName);
      expect(event.namingSource).toBe('planner');
      expect(event.taskTitle).toBe(node.title);
      expect(event.role).toBe(node.agentRole);
      expect(event.identityAssignedAt).toBe(node.agentName!.assignedAt);
    }
  });

  it('keeps the same display name across retries of the same logical agent', async () => {
    let attempts = 0;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plannerPlan([
          plannerNode('t1', 'Fetch schema safely', 'Engineer', 'RETRY_TASK', 'Mira'),
          plannerNode('t2', 'Review schema report', 'Reviewer', 'REVIEW_TASK', 'Atlas', ['t1']),
        ]);
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'RETRY_FINAL', tokenUsage: usage });
      }
      if (text.includes('REVIEW_TASK')) return Ok({ text: 'REVIEW_OK', tokenUsage: usage });
      attempts += 1;
      if (attempts === 1) throw new Error('Transient timeout');
      return Ok({ text: 'SCHEMA_OK', tokenUsage: usage });
    });

    const config = {
      ...defaultSwarmConfig('google', 'gemini-3-flash', {
        forceSwarm: true,
        maxRetriesPerTask: 1,
        enableVerification: false,
      }),
      enableAdaptiveReplanning: false,
    };
    const orchestrator = new Orchestrator({ config, memoryStore: memoryStub() });
    const { events } = await collectRun(orchestrator, 'Fetch schema with retry.');

    expect(events.some((event) => event.type === 'task_retrying')).toBe(true);
    const spawned = spawnedEvents(events);
    const engineerSpawns = spawned.filter((event) => event.role === 'Engineer');
    expect(engineerSpawns.length).toBeGreaterThanOrEqual(2);
    expect(new Set(engineerSpawns.map((event) => event.displayName))).toEqual(new Set(['Mira']));
    expect(new Set(engineerSpawns.map((event) => event.identityAssignedAt)).size).toBe(1);
    expect(new Set(spawned.map((event) => event.displayName)).size).toBe(spawned.length - (engineerSpawns.length - 1));
    const engineerNode = orchestrator.getGraph()!.getAllNodes().find((node) => node.agentRole === 'Engineer')!;
    expect(engineerNode.agentName!.displayName).toBe('Mira');
    expect(engineerNode.agentName!.source).toBe('planner');
  });

  it('assigns unique names to dynamically delegated and nested child agents', async () => {
    let rootDelegated = false;
    let childDelegated = false;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plannerPlan([
          plannerNode('root', 'Coordinate investigation', 'Researcher', 'ROOT_NESTED_TASK', 'Atlas'),
          plannerNode('doc', 'Document findings', 'Writer', 'DOC_TASK', 'Echo', ['root']),
        ]);
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'NESTED_FINAL', tokenUsage: usage });
      }
      if (text.includes('GRANDCHILD_TASK')) {
        return Ok({ text: 'GRANDCHILD_RESULT: verified.', tokenUsage: usage });
      }
      if (text.includes('DOC_TASK')) {
        return Ok({ text: 'DOC_RESULT: findings documented.', tokenUsage: usage });
      }
      if (text.includes('CHILD_NESTED_TASK')) {
        if (!childDelegated) {
          childDelegated = true;
          return Ok({
            text: `Delegating deeper.\n${SPAWN_AGENTS_TAG_OPEN}[{"role":"Tester","displayName":"Quill","instruction":"GRANDCHILD_TASK: validate the nested finding."}]${SPAWN_AGENTS_TAG_CLOSE}`,
            tokenUsage: usage,
          });
        }
        return Ok({ text: 'CHILD_FINAL: nested check complete.', tokenUsage: usage });
      }
      if (text.includes('ROOT_NESTED_TASK')) {
        if (!rootDelegated) {
          rootDelegated = true;
          return Ok({
            text: `Delegating to a specialist.\n${SPAWN_AGENTS_TAG_OPEN}[{"role":"Researcher","displayName":"Quill","instruction":"CHILD_NESTED_TASK: investigate evidence."}]${SPAWN_AGENTS_TAG_CLOSE}`,
            tokenUsage: usage,
          });
        }
        return Ok({ text: 'ROOT_FINAL: coordinated.', tokenUsage: usage });
      }
      return Ok({ text: 'UNEXPECTED', tokenUsage: usage });
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        forceSwarm: true,
        maxConcurrency: 2,
        enableVerification: false,
      }),
      memoryStore: memoryStub(),
    });

    const { events, result } = await collectRun(orchestrator, 'Investigate with nested delegation.');
    expect(result.ok).toBe(true);

    const spawned = spawnedEvents(events);
    expect(spawned).toHaveLength(4);
    const root = spawned.find((event) => event.displayName === 'Atlas')!;
    const child = spawned.find((event) => event.depth === 2 && event.parentTaskId === root.taskId)!;
    const grandchild = spawned.find((event) => event.depth === 3)!;
    const documenter = spawned.find((event) => event.role === 'Writer')!;

    expect(root).toBeTruthy();
    expect(child).toBeTruthy();
    expect(grandchild).toBeTruthy();
    expect(root.namingSource).toBe('planner');

    // The first dynamic proposal "Quill" is accepted; the nested duplicate is replaced.
    expect(child.displayName).toBe('Quill');
    expect(child.namingSource).toBe('delegation');
    expect(child.namingOutcome).toBe('accepted');
    expect(child.parentAgentId).toBe(root.agentId);
    expect(child.parentTaskId).toBe(root.taskId);

    expect(grandchild.displayName).not.toBe('Quill');
    expect(grandchild.displayName).not.toBe('Atlas');
    expect(grandchild.namingSource).toBe('delegation');
    expect(grandchild.namingOutcome).toBe('fallback');
    expect(grandchild.proposedName).toBe('Quill');
    expect(grandchild.parentAgentId).toBe(child.agentId);
    expect(grandchild.parentTaskId).toBe(child.taskId);

    expect(documenter.displayName).toBe('Echo');
    const allNames = spawned.map((event) => event.displayName);
    expect(new Set(allNames).size).toBe(4);
    const nodes = orchestrator.getGraph()!.getAllNodes();
    expect(nodes).toHaveLength(4);
    expect(nodes.find((node) => node.depth === 3)!.agentName!.displayName).toBe(grandchild.displayName);
    expect(nodes.find((node) => node.depth === 3)!.ownerParentTaskId).toBe(child.taskId);
  });

  it('restores planned display names from a checkpoint without renaming', async () => {
    let firstSnapshot: SwarmCheckpoint | null = null;
    runAgentLLMMock.mockImplementation(async (req: AgentLLMRequest) => {
      const text = promptText(req);
      if (isPlanner(text)) {
        return plannerPlan([
          plannerNode('t1', 'First specialist task', 'Scout', 'CKPT_FIRST_TASK', 'Atlas'),
          plannerNode('t2', 'Second specialist task', 'Builder', 'CKPT_SECOND_TASK', 'Mira'),
        ]);
      }
      if (isSynthesizer(text)) {
        return Ok({ text: 'CKPT_FINAL', tokenUsage: usage });
      }
      if (text.includes('CKPT_FIRST_TASK')) return Ok({ text: 'FIRST_DONE', tokenUsage: usage });
      return Ok({ text: 'SECOND_DONE', tokenUsage: usage });
    });

    const config = defaultSwarmConfig('google', 'gemini-3-flash-preview', {
      forceSwarm: true,
      maxConcurrency: 1,
      enableVerification: false,
    });
    const firstRun = new Orchestrator({
      config,
      memoryStore: memoryStub(),
      onCheckpoint: (entry: SwarmCheckpointEntry, snapshot: SwarmCheckpoint) => {
        if (!firstSnapshot) firstSnapshot = structuredClone(snapshot);
      },
    });
    await collectRun(firstRun, 'Complete two checkpointed tasks.');
    expect(firstSnapshot).toBeTruthy();

    // Resume from the snapshot after only the first task completed.
    const resumed = new Orchestrator({
      config,
      memoryStore: memoryStub(),
      resume: firstSnapshot!,
    });
    const { events, result } = await collectRun(resumed, 'Complete two checkpointed tasks.');
    expect(result.ok).toBe(true);
    const spawned = spawnedEvents(events);
    const second = spawned.find((event) => event.role === 'Builder');
    expect(second?.displayName).toBe('Mira');
    expect(second?.namingSource).toBe('planner');
    expect(resumed.getGraph()!.getAllNodes().map((node) => node.agentName!.displayName).sort())
      .toEqual(['Atlas', 'Mira']);
  });
});

describe('Agent identity compatibility, replay, and UI', () => {
  const runId = newRunId();
  const graphId = newGraphId();
  const parentTaskId = newTaskId();
  const childTaskId = newTaskId();
  const legacyTaskId = newTaskId();
  const parentAgentId = newAgentId();
  const childAgentId = newAgentId();
  const legacyAgentId = newAgentId();

  it('normalizes server events, replays identity, and deduplicates names', () => {
    const serverEvents: ServerRunEvent[] = [
      {
        id: 'e1',
        runId: 'srv-id',
        sequence: 1,
        schemaVersion: 1,
        type: 'graph_updated',
        createdAt: 1000,
        payload: {
          graph: {
            id: graphId,
            runId,
            nodes: [
              {
                id: parentTaskId,
                runId,
                title: 'Coordinate research',
                instruction: 'Lead the investigation',
                status: 'running',
                depth: 0,
                dependsOn: [],
                assignedAgentId: parentAgentId,
                suggestedSkillId: null,
                agentRole: 'Researcher',
                agentName: {
                  displayName: 'Atlas',
                  source: 'planner',
                  outcome: 'accepted',
                  proposedName: 'Atlas',
                  assignedAt: 900,
                },
                agentSystemPrompt: null,
                result: null,
                error: null,
                tokenUsage: null,
                startedAt: 1000,
                finishedAt: null,
              },
              {
                id: childTaskId,
                runId,
                title: 'Investigate evidence',
                instruction: 'Check the sources',
                status: 'pending',
                depth: 1,
                dependsOn: [],
                ownerParentTaskId: parentTaskId,
                assignedAgentId: null,
                suggestedSkillId: null,
                agentRole: 'Researcher',
                agentName: {
                  displayName: 'Quill',
                  source: 'delegation',
                  outcome: 'accepted',
                  assignedAt: 950,
                },
                agentSystemPrompt: null,
                result: null,
                error: null,
                tokenUsage: null,
                startedAt: null,
                finishedAt: null,
              },
            ],
            edges: [{ from: parentTaskId, to: childTaskId, kind: 'spawned' }],
          },
        },
      },
      {
        id: 'e2',
        runId: 'srv-id',
        sequence: 2,
        schemaVersion: 1,
        type: 'agent_spawned',
        createdAt: 1010,
        payload: {
          taskId: parentTaskId,
          agentId: parentAgentId,
          name: 'Atlas',
          displayName: 'Atlas',
          namingSource: 'planner',
          namingOutcome: 'accepted',
          identityAssignedAt: 900,
          role: 'Researcher',
          taskTitle: 'Coordinate research',
          taskDescription: 'Lead the investigation',
          attemptIndex: 1,
          depth: 0,
        },
      },
      {
        id: 'e3',
        runId: 'srv-id',
        sequence: 3,
        schemaVersion: 1,
        type: 'agent_spawned',
        createdAt: 1020,
        payload: {
          taskId: childTaskId,
          agentId: childAgentId,
          parentAgentId,
          parentTaskId,
          name: 'Quill',
          displayName: 'Quill',
          namingSource: 'delegation',
          namingOutcome: 'accepted',
          identityAssignedAt: 950,
          role: 'Researcher',
          taskTitle: 'Investigate evidence',
          taskDescription: 'Check the sources',
          attemptIndex: 1,
          depth: 1,
        },
      },
      {
        id: 'e4',
        runId: 'srv-id',
        sequence: 4,
        schemaVersion: 1,
        type: 'agent_spawned',
        createdAt: 1030,
        payload: {
          // Legacy event with a duplicate explicit name: replay must reject it.
          taskId: legacyTaskId,
          agentId: legacyAgentId,
          name: 'Atlas',
          displayName: 'Atlas',
          role: 'Tester',
          taskDescription: 'Legacy validation task',
          attemptIndex: 1,
          depth: 0,
        },
      },
    ];

    const normalized = serverEvents.map((event) => normalizeServerRunEvent(event)!);
    expect(normalized.every(Boolean)).toBe(true);
    expect(normalized[1].type === 'agent_spawned' && normalized[1].displayName).toBe('Atlas');
    expect(normalized[2].type === 'agent_spawned' && normalized[2].parentAgentId).toBe(parentAgentId);

    const replayed = hydrateAgentRunsFromEvents('srv-id', serverEvents, {
      rootTask: 'Coordinate research',
      startedAt: 900,
    });
    expect(replayed.agentsByTaskId[String(parentTaskId)].displayName).toBe('Atlas');
    expect(replayed.agentsByTaskId[String(childTaskId)].displayName).toBe('Quill');
    expect(replayed.agentsByTaskId[String(childTaskId)].parentTaskId).toBe(String(parentTaskId));
    const duplicateAgent = replayed.agentsByTaskId[String(legacyTaskId)];
    expect(duplicateAgent.displayName).not.toBe('Atlas');
    expect(duplicateAgent.displayName).not.toBe('Quill');
    expect(duplicateAgent.namingOutcome).toBe('fallback');

    // Replaying the same stream produces the same identities.
    const replayedAgain = hydrateAgentRunsFromEvents('srv-id', serverEvents, {
      rootTask: 'Coordinate research',
      startedAt: 900,
    });
    expect(replayedAgain.agentsByTaskId[String(legacyTaskId)].displayName)
      .toBe(duplicateAgent.displayName);
  });

  it('handles old events and old persisted runs without agentName metadata', () => {
    const rid = newRunId();
    const gid = newGraphId();
    const tid = newTaskId();
    const aid = newAgentId();
    let state = createInitialAgentRunsState(String(rid), 'Legacy run', 1000);

    state = reduceAgentRunsEvent(state, {
      type: 'graph_updated',
      sequence: 1,
      id: 'g1',
      timestamp: 1050,
      graph: {
        id: gid,
        runId: rid,
        nodes: [{
          id: tid,
          runId: rid,
          title: 'Legacy specialist',
          instruction: 'Reconstruct old run',
          status: 'done',
          depth: 0,
          dependsOn: [],
          assignedAgentId: aid,
          suggestedSkillId: null,
          agentRole: 'Analyst',
          agentSystemPrompt: null,
          result: 'done',
          error: null,
          tokenUsage: null,
          startedAt: 1100,
          finishedAt: 1200,
        }],
        edges: [],
      },
    });
    const legacyView = state.agentsByTaskId[String(tid)];
    expect(legacyView.displayName).toBeTruthy();
    expect(legacyView.namingSource).toBe('legacy');
    expect(legacyView.displayName).toBe('Legacy specialist');

    const g = new TaskGraph(gid, rid);
    g.addNode({
      id: tid,
      runId: rid,
      title: 'Old worker',
      instruction: 'Old instruction',
      status: 'running',
      depth: 0,
      dependsOn: [],
      assignedAgentId: aid,
      suggestedSkillId: null,
      agentRole: 'Old Role',
      agentSystemPrompt: null,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
    });
    const hydrated = hydrateAgentRunsFromLegacy({
      runId: String(rid),
      swarmRun: { id: rid, rootTask: 'Legacy run', status: 'running', createdAt: 90, finishedAt: null, finalAnswer: null },
      graph: g.toJSON(),
      blackboard: [],
      messages: [],
    });
    expect(hydrated.agentsByTaskId[String(tid)].displayName).toBe('Old worker');
    expect(hydrated.agentsByTaskId[String(tid)].namingSource).toBe('legacy');
  });

  it('displays assigned names in AgentRunsCard, AgentCard, and TaskGraphView with roles secondary', () => {
    const g = new TaskGraph(graphId, runId);
    const parentNode = {
      id: parentTaskId,
      runId,
      title: 'Coordinate research',
      instruction: 'Lead the investigation',
      status: 'running' as const,
      depth: 0,
      dependsOn: [],
      assignedAgentId: parentAgentId,
      suggestedSkillId: null,
      agentRole: 'Researcher',
      agentName: {
        displayName: 'Atlas',
        source: 'planner' as const,
        outcome: 'accepted' as const,
        proposedName: 'Atlas',
        assignedAt: 900,
      },
      agentSystemPrompt: null,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: 1000,
      finishedAt: null,
    };
    const childNode = {
      id: childTaskId,
      runId,
      title: 'Investigate evidence',
      instruction: 'Check the sources',
      status: 'waiting' as const,
      depth: 1,
      dependsOn: [],
      ownerParentTaskId: parentTaskId,
      assignedAgentId: childAgentId,
      suggestedSkillId: null,
      agentRole: 'Researcher',
      agentName: {
        displayName: 'Quill',
        source: 'delegation' as const,
        outcome: 'accepted' as const,
        assignedAt: 950,
      },
      agentSystemPrompt: null,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
    };
    g.addNode(parentNode);
    g.addNode(childNode);
    const graphJson = g.toJSON();

    let state = createInitialAgentRunsState(String(runId), 'Coordinate research', 900);
    state = reduceAgentRunsEvent(state, {
      type: 'graph_updated',
      sequence: 1,
      id: 'g1',
      timestamp: 905,
      graph: graphJson,
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_spawned',
      sequence: 2,
      id: 's1',
      timestamp: 1010,
      taskId: String(parentTaskId),
      agentId: String(parentAgentId),
      name: 'Atlas',
      displayName: 'Atlas',
      namingSource: 'planner',
      namingOutcome: 'accepted',
      identityAssignedAt: 900,
      role: 'Researcher',
      taskTitle: 'Coordinate research',
      taskDescription: 'Lead the investigation',
      attemptIndex: 1,
      depth: 0,
    });
    state = reduceAgentRunsEvent(state, {
      type: 'agent_spawned',
      sequence: 3,
      id: 's2',
      timestamp: 1020,
      taskId: String(childTaskId),
      agentId: String(childAgentId),
      parentAgentId: String(parentAgentId),
      parentTaskId: String(parentTaskId),
      name: 'Quill',
      displayName: 'Quill',
      namingSource: 'delegation',
      namingOutcome: 'accepted',
      identityAssignedAt: 950,
      role: 'Researcher',
      taskTitle: 'Investigate evidence',
      taskDescription: 'Check the sources',
      attemptIndex: 1,
      depth: 1,
    });

    const svgProto = SVGElement.prototype as SVGElement & { getBBox?: () => DOMRect };
    if (!svgProto.getBBox) {
      svgProto.getBBox = () => ({ x: 0, y: 0, width: 40, height: 12, toJSON: () => ({}) }) as DOMRect;
    }
    render(
      <>
        <AgentRunsCard state={state} defaultExpanded />
        <AgentListView graph={graphJson} />
        <TaskGraphView graph={graphJson} />
      </>,
    );

    expect(screen.getAllByText('Atlas').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Quill').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('OQR Implementer')).not.toBeInTheDocument();
  });
});
