/**
 * Task Control Plane — integration.
 *
 * These tests pin the wiring the engine needs to actually govern a run: a
 * cycle is refused before adoption, the runtime bridge reads the durable task
 * rather than a second plan, a snapshot restores the same verdict, and the
 * Swarm graph is validated by the same compiler.
 */

import { describe, expect, it } from 'vitest';
import { AgentTaskRuntime, InMemoryTaskStateStore } from '../agent/task-runtime';
import {
  InMemoryTaskControlStore,
  TaskControlPlane,
  TaskController,
  contractsFromSwarmGraph,
  controllerFromSwarmGraph,
  guardPlan,
  restoreTaskControl,
  snapshotTaskControl,
  verifySwarmGraph,
} from '../agent/task-control';
import type { SerializedGraph, TaskNode } from '../types/swarm/task-graph';
import type { PlanStep } from '../types/plan';

const step = (patch: Partial<PlanStep> & { id: string }): PlanStep => ({
  title: patch.id,
  status: 'pending',
  ...patch,
});

function makeRuntime(): Promise<AgentTaskRuntime> {
  return AgentTaskRuntime.create({
    goal: 'Write the report.',
    canWebSearch: false,
    canExecuteCode: false,
    canUseFiles: true,
    agentMode: true,
    store: new InMemoryTaskStateStore(),
  });
}

function swarmNode(
  id: string,
  status: TaskNode['status'],
  dependsOn: string[] = [],
): TaskNode {
  return {
    id: id as TaskNode['id'],
    runId: 'run-1' as TaskNode['runId'],
    title: id,
    instruction: `Do ${id}`,
    status,
    depth: dependsOn.length,
    dependsOn: dependsOn as TaskNode['id'][],
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: 'Specialist',
    agentSystemPrompt: null,
    result: status === 'succeeded' ? `Done ${id}` : null,
    error: null,
    tokenUsage: null,
    startedAt: 1,
    finishedAt: status === 'succeeded' ? 2 : null,
  };
}

const swarmGraph = (
  nodes: TaskNode[],
  edges: Array<{ from: string; to: string }> = [],
): SerializedGraph => ({
  id: 'graph-1' as SerializedGraph['id'],
  runId: 'run-1' as SerializedGraph['runId'],
  nodes,
  edges: edges.map((edge) => ({
    from: edge.from as TaskNode['id'],
    to: edge.to as TaskNode['id'],
    kind: 'depends_on',
  })),
});

describe('plan guard', () => {
  it('rejects a cycle before the plan can be stored or adopted', () => {
    const guarded = guardPlan([
      step({ id: 'a', dependsOn: ['b'] }),
      step({ id: 'b', dependsOn: ['a'] }),
    ]);
    expect(guarded.ok).toBe(false);
    expect(guarded.error).toMatch(/cycle/i);
    expect(guarded.steps).toEqual([]);
  });

  it('keeps a valid dependency and returns the author order', () => {
    const guarded = guardPlan([
      step({ id: 'write', title: 'Write', dependsOn: ['inspect'] }),
      step({ id: 'inspect', title: 'Inspect' }),
    ]);
    expect(guarded.ok).toBe(true);
    expect(guarded.steps.map((entry) => entry.id)).toEqual(['write', 'inspect']);
    expect(guarded.steps[0]!.dependsOn).toEqual(['inspect']);
  });
});

describe('durable plan adoption', () => {
  it('refuses a cyclic model plan and leaves the previous plan untouched', async () => {
    const task = await makeRuntime();
    const before = task.snapshot;

    const adopted = await task.adoptPlan([
      { id: 'a', title: 'A', status: 'pending', dependsOn: ['b'] },
      { id: 'b', title: 'B', status: 'pending', dependsOn: ['a'] },
    ]);

    expect(adopted.ok).toBe(false);
    expect(adopted.error).toMatch(/cycle/i);
    expect(task.snapshot.planRevision).toBe(before.planRevision);
    expect(task.snapshot.steps.map((entry) => entry.id)).toEqual(before.steps.map((entry) => entry.id));
  });

  it('adopts a valid dependency plan and carries it onto the durable step', async () => {
    const task = await makeRuntime();
    const adopted = await task.adoptPlan([
      { id: 'inspect', title: 'Inspect', status: 'done' },
      { id: 'write', title: 'Write', status: 'pending', dependsOn: ['inspect'] },
    ]);

    expect(adopted.ok).toBe(true);
    expect(task.snapshot.steps.find((entry) => entry.id === 'write')!.dependsOn).toEqual(['inspect']);
  });
});

describe('runtime bridge', () => {
  it('reads the durable plan and reports the dependency that is next', async () => {
    const task = await makeRuntime();
    await task.adoptPlan([
      { id: 'inspect', title: 'Inspect', status: 'done' },
      { id: 'write', title: 'Write', status: 'pending', dependsOn: ['inspect'] },
    ]);

    const plane = new TaskControlPlane(task);
    expect(plane.next().id).toBe('write');
    const dependency = plane.dependencyReport().find((entry) => entry.id === 'write');
    expect(dependency?.dependsOn).toEqual([{ id: 'inspect', title: 'Inspect', status: 'succeeded' }]);
  });

  it('fails the objective gate while a planned task is unfinished', async () => {
    const task = await makeRuntime();
    await task.adoptPlan([
      { id: 'inspect', title: 'Inspect', status: 'done' },
      { id: 'write', title: 'Write', status: 'pending', dependsOn: ['inspect'] },
    ]);

    const plane = new TaskControlPlane(task);
    const report = plane.verify('Here it is.');
    expect(report.passed).toBe(false);
    expect(report.unfinished).toContain('write');
  });
});

describe('control-plane persistence', () => {
  it('restores the same verdict from a serialised snapshot and a store', async () => {
    const created = TaskController.create([
      { id: 'write', title: 'Write', objective: 'Write it.', successCriteria: ['Write it'] },
    ]);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const run = created.controller;
    expect(run.start('write')).toEqual({ ok: true });
    expect(run.recordEvidence({ toolName: 'write_file' })).toBe('write');
    expect(run.complete('write', 'Wrote it.')).toEqual({ ok: true });

    const snapshot = snapshotTaskControl(run, { taskId: 'task-1', conversationId: 'conv-1' });
    const store = new InMemoryTaskControlStore();
    await store.save(snapshot);

    const loaded = await store.load('task-1');
    expect(loaded?.taskId).toBe('task-1');
    const restored = restoreTaskControl(loaded!);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      const report = restored.controller.verify('Here it is.');
      expect(report.passed).toBe(true);
      expect(restored.controller.stateOf('write')?.evidence).toHaveLength(1);
    }
  });
});

describe('Swarm adapter', () => {
  it('compiles a Swarm graph into the same contracts the engine validates', () => {
    const graph = swarmGraph(
      [swarmNode('research', 'succeeded'), swarmNode('write', 'succeeded', ['research'])],
      [{ from: 'research', to: 'write' }],
    );
    const contracts = contractsFromSwarmGraph(graph);
    expect(contracts.map((contract) => contract.id)).toEqual(['research', 'write']);
    expect(contracts[1]!.dependsOn).toEqual(['research']);

    const created = controllerFromSwarmGraph(graph);
    expect(created.ok).toBe(true);
  });

  it('rejects a graph the control plane cannot execute', () => {
    const graph = swarmGraph(
      [swarmNode('a', 'pending', ['b']), swarmNode('b', 'pending', ['a'])],
      [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }],
    );
    const created = controllerFromSwarmGraph(graph);
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.error).toMatch(/cycle/i);
  });

  it('judges a terminal graph with the objective gate', () => {
    const graph = swarmGraph(
      [swarmNode('research', 'succeeded'), swarmNode('write', 'succeeded', ['research'])],
      [{ from: 'research', to: 'write' }],
    );
    const report = verifySwarmGraph({ graph, finalAnswer: 'Here is the report.' });
    expect(report.passed).toBe(true);
  });
});
