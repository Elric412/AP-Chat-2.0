/**
 * Swarm Bridge — reuse the control plane for the Swarm graph.
 *
 * Swarm keeps its own `TaskGraph`, scheduler and verification: those are not
 * replaced. This adapter exists so the two engines agree about what a valid
 * plan is. A graph the Swarm decomposer produced is compiled and validated by
 * the same compiler Agent mode uses, and a terminal graph can be judged by the
 * same objective gate.
 *
 * No persistence is created here and no Swarm node is re-executed: the adapter
 * is a projection over the serialized graph.
 */

import type { SerializedGraph, TaskStatus } from '../../types/swarm/task-graph';
import { TaskController, type ControllerOptions } from './controller';
import type {
  TaskCapability,
  TaskContract,
  TaskStage,
  VerificationReport,
} from './types';

const CAPABILITY_MAP: Record<string, TaskCapability> = {
  web_search: 'web_search',
  code: 'code',
  files: 'files',
  research: 'research',
  delegate: 'delegate',
};

/** Map a Swarm status to the control plane's lifecycle. */
export function stageFromSwarmStatus(status: TaskStatus): TaskStage {
  switch (status) {
    case 'running':
      return 'running';
    case 'retrying':
      return 'retrying';
    case 'waiting':
      return 'waiting';
    case 'succeeded':
    case 'done':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'blocked':
      return 'blocked';
    case 'cancelled':
      return 'cancelled';
    case 'skipped':
      return 'skipped';
    case 'ready':
      return 'ready';
    default:
      return 'pending';
  }
}

export function contractsFromSwarmGraph(graph: SerializedGraph): TaskContract[] {
  return graph.nodes.map((node) => {
    const capabilities = (node.contract?.capabilities ?? [])
      .map((capability) => CAPABILITY_MAP[capability])
      .filter((capability): capability is TaskCapability => Boolean(capability));
    return {
      id: node.id,
      title: node.title,
      objective: node.contract?.objective || node.instruction,
      instructions: node.instruction,
      dependsOn: [...node.dependsOn],
      ...(capabilities.length > 0 ? { capabilities } : {}),
      ...(node.contract?.successCriteria?.length
        ? { successCriteria: [...node.contract.successCriteria] }
        : {}),
      ...(node.contract?.constraints?.length
        ? { constraints: [...node.contract.constraints] }
        : {}),
      ...(node.contract?.budget
        ? {
          budget: {
            ...(node.contract.budget.maxRetries !== undefined
              ? { maxAttempts: Math.max(1, node.contract.budget.maxRetries + 1) }
              : {}),
            ...(node.contract.budget.maxToolCalls !== undefined
              ? { maxToolCalls: node.contract.budget.maxToolCalls }
              : {}),
            ...(node.contract.budget.maxTokens !== undefined
              ? { maxTokens: node.contract.budget.maxTokens }
              : {}),
            ...(node.contract.budget.timeoutMs !== undefined
              ? { timeoutMs: node.contract.budget.timeoutMs }
              : {}),
          },
        }
        : {}),
    };
  });
}

/** Compile and validate a Swarm graph as a control-plane plan. */
export function controllerFromSwarmGraph(
  graph: SerializedGraph,
  options: ControllerOptions = {},
): { ok: true; controller: TaskController } | { ok: false; error: string } {
  return TaskController.create(contractsFromSwarmGraph(graph), options);
}

export interface SwarmVerificationInput {
  graph: SerializedGraph;
  finalAnswer: string;
  /** Optional overlays for a live graph that has not been serialized yet. */
  nodeStatus?: Readonly<Record<string, TaskStatus>>;
  options?: ControllerOptions;
}

/**
 * Judge a terminal Swarm graph with the objective gate.
 *
 * The graph is projected into the engine at run end; nothing is scheduled and
 * nothing is mutated. This is the consolidation point the brief asks for: one
 * verification policy over both execution modes.
 */
export function verifySwarmGraph({
  graph,
  finalAnswer,
  nodeStatus,
  options = {},
}: SwarmVerificationInput): VerificationReport {
  const tasks = contractsFromSwarmGraph(graph);
  const snapshot = {
    revision: 1,
    tasks: graph.nodes.map((node) => ({
      id: node.id,
      status: stageFromSwarmStatus(nodeStatus?.[node.id] ?? node.status),
      attempts: node.attempts?.length ?? 0,
      startedAt: node.startedAt,
      finishedAt: node.finishedAt,
      output: node.result,
      error: node.error ? node.error.kind : null,
      evidence: [],
      revision: 1,
    })),
    replans: 0,
    retired: [],
  };
  const restored = TaskController.restore(tasks, snapshot, { ...options, preserveRunning: true });
  if (!restored.ok) {
    return {
      passed: false,
      issues: [restored.error],
      warnings: [],
      unfinished: graph.nodes.map((node) => node.id),
      checkedAt: Date.now(),
    };
  }
  return restored.controller.verify(finalAnswer);
}
