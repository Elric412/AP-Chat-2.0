import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '../store';
import {
  buildAgentPlan,
  planFromMessages,
  planFromSteps,
  planFromSwarmGraph,
  planStepsFromTask,
  planStepsFromToolCall,
} from '../lib/agent-plan';
import type { AgentTaskStep } from '../agent/task-runtime';
import type { MessageNode } from '../types/messages';
import type { SerializedGraph, TaskNode } from '../types/swarm/task-graph';

const step = (id: string, title: string, status: 'pending' | 'active' | 'done' | 'blocked') => ({
  id,
  title,
  status,
});

function node(id: string, agent: string, role: string, status: TaskNode['status']): TaskNode {
  return {
    id: id as TaskNode['id'],
    runId: 'run-1' as TaskNode['runId'],
    title: `Task ${id}`,
    instruction: '',
    status,
    depth: 1,
    dependsOn: [],
    assignedAgentId: agent as NonNullable<TaskNode['assignedAgentId']>,
    suggestedSkillId: null,
    agentRole: role,
    agentSystemPrompt: null,
    result: null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
  };
}

describe('agent plan adapter', () => {
  it('never guesses an active step, and reads a blocked step as failed', () => {
    const plan = planFromSteps([
      step('a', 'Inspect', 'done'),
      step('b', 'Rewrite', 'blocked'),
      step('c', 'Verify', 'pending'),
    ]);

    expect(plan.tasks.map((task) => task.status)).toEqual(['done', 'failed', 'pending']);
    expect(plan.activeCount).toBe(0);
    expect(plan.failedCount).toBe(1);
    expect(plan.done).toBe(1);
  });

  it('keys the re-plan signal to structure, not to status', () => {
    const initial = planFromSteps([step('a', 'One', 'pending'), step('b', 'Two', 'pending')]);
    const progressed = planFromSteps([step('a', 'One', 'done'), step('b', 'Two', 'active')]);
    const relabelled = planFromSteps([step('a', 'One', 'done'), step('b', 'Two, revised', 'active')]);
    const reordered = planFromSteps([step('b', 'Two, revised', 'active'), step('a', 'One', 'done')]);

    expect(progressed.signature).toBe(initial.signature);
    expect(relabelled.signature).not.toBe(initial.signature);
    expect(reordered.signature).not.toBe(relabelled.signature);
  });

  it('groups a swarm per agent and counts only agents with work in flight', () => {
    const graph: SerializedGraph = {
      id: 'g1' as SerializedGraph['id'],
      runId: 'run-1' as TaskNode['runId'],
      edges: [],
      nodes: [
        node('t1', 'a1', 'Researcher', 'succeeded'),
        node('t2', 'a1', 'Researcher', 'running'),
        node('t3', 'a2', 'Implementer', 'running'),
        node('t4', 'a2', 'Implementer', 'pending'),
        node('t5', 'a3', 'Reviewer', 'failed'),
      ],
    };

    const plan = planFromSwarmGraph({ graph, nodeStatus: { t4: 'running' } });

    expect(plan.total).toBe(5);
    expect(plan.done).toBe(1);
    expect(plan.failedCount).toBe(1);
    // t2, t3 and t4 (overlaid from the live event) are all in flight, but
    // t3 and t4 belong to the same agent — two agents are working, not three.
    expect(plan.activeCount).toBe(3);
    expect(plan.agentsWorking).toBe(2);
    expect(plan.groups.map((group) => `${group.agentLabel}:${group.done}/${group.total}`)).toEqual([
      'Researcher:1/2',
      'Implementer:0/2',
      'Reviewer:0/1',
    ]);
  });

  it('falls back to the last recorded update_plan call when no live plan is stored', () => {
    const messages = [
      {
        toolCalls: [
          {
            toolName: 'update_plan',
            arguments: { steps: [step('old', 'Old step', 'done')] },
          },
        ],
      },
      {
        toolCalls: [
          {
            toolName: 'update_plan',
            arguments: { steps: [step('new', 'New step', 'active')] },
          },
        ],
      },
    ] as unknown as MessageNode[];

    expect(planFromMessages(messages).tasks.map((task) => task.id)).toEqual(['new']);
  });

  it('projects a streamed update_plan call into plan steps', () => {
    expect(planStepsFromToolCall({
      toolName: 'update_plan',
      arguments: { steps: [step('a', 'One', 'done'), step('b', 'Two', 'active')] },
    })?.map((s) => s.id)).toEqual(['a', 'b']);

    // Not the plan tool, or a plan that is not a plan at all.
    expect(planStepsFromToolCall({ toolName: 'read_file', arguments: {} })).toBeNull();
    expect(planStepsFromToolCall({ toolName: 'update_plan', arguments: { steps: [] } })).toBeNull();
    // Two active steps is corrected, not rejected: the projection must match
    // what the executor stored, or the panel would show the un-demoted plan.
    expect(planStepsFromToolCall({
      toolName: 'update_plan',
      arguments: { steps: [step('a', 'One', 'active'), step('b', 'Two', 'active')] },
    })?.map((entry) => entry.status)).toEqual(['active', 'pending']);
  });

  it('is empty outside Agent and Swarm', () => {
    const plan = buildAgentPlan({
      mode: 'chat',
      planSteps: [step('a', 'One', 'active')],
      messages: [],
      swarm: null,
    });

    expect(plan.total).toBe(0);
  });
});

describe('the durable task is the plan authority', () => {
  const taskStep = (id: string, status: AgentTaskStep['status']): AgentTaskStep => ({
    id,
    title: id,
    detail: '',
    status,
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
  });

  it('projects the stored task statuses instead of the model checklist', () => {
    const steps = planStepsFromTask([
      taskStep('understand', 'completed'),
      taskStep('execute', 'running'),
      taskStep('deliver', 'pending'),
      taskStep('verify', 'failed'),
    ]);
    expect(steps.map((entry) => [entry.id, entry.status])).toEqual([
      ['understand', 'done'],
      ['execute', 'active'],
      ['deliver', 'pending'],
      ['verify', 'blocked'],
    ]);
  });

  it('omits a step that did not apply rather than claiming it ran', () => {
    expect(planStepsFromTask([taskStep('skipped', 'skipped'), taskStep('kept', 'pending')]))
      .toEqual([{ id: 'kept', title: 'kept', status: 'pending' }]);
  });
});

describe('plan storage', () => {
  beforeEach(() => {
    useAppStore.getState().setPlan([]);
  });

  it('keeps each conversation on its own plan', () => {
    const store = useAppStore.getState();
    store.setPlan([step('a', 'Alpha', 'active')], 'conv-a');
    store.setPlan([step('b', 'Beta', 'done')], 'conv-b');

    expect(useAppStore.getState().getPlanFor('conv-a').map((s) => s.id)).toEqual(['a']);
    expect(useAppStore.getState().getPlanFor('conv-b').map((s) => s.id)).toEqual(['b']);
    expect(useAppStore.getState().getPlanFor('conv-unknown')).toHaveLength(0);
  });
});
