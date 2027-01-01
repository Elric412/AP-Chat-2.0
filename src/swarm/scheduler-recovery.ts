/**
 * Bounded recovery for a TaskGraph that has no ready or running work.
 *
 * The scheduler used to treat any empty frontier as a generic stall. Most
 * empty frontiers are caused by a small set of graph defects that can be
 * repaired without re-running completed work:
 *  - a dependency reference to a missing node,
 *  - a node left in `running`/`retrying` with no in-flight execution,
 *  - a pending node whose only remaining prerequisite is itself unreachable.
 *
 * A cycle cannot be repaired safely here, so it is reported and the run fails
 * with the diagnostic instead of looping forever.
 */
import type { TaskGraph } from './task-graph';
import type { TaskId } from '../types/swarm/ids';

export interface StallRepairAction {
  kind: 'invalid_dependency_removed' | 'stale_running_reset' | 'unreachable_marked_blocked';
  taskId: string;
  detail: string;
}

export interface StallRecoveryResult {
  recovered: boolean;
  actions: StallRepairAction[];
  diagnostics: string[];
}

const TERMINAL = new Set(['done', 'succeeded', 'failed', 'skipped', 'blocked', 'cancelled']);

/**
 * Inspect and repair an empty frontier. `inFlight` holds task ids that still
 * have a live execution promise; a running node outside that set is stale.
 */
export function recoverStalledGraph(
  graph: TaskGraph,
  inFlight: ReadonlySet<string>,
): StallRecoveryResult {
  const actions: StallRepairAction[] = [];
  const diagnostics: string[] = [];

  const before = graph.validate();
  diagnostics.push(...before.issues);

  // 1. Remove dependencies that point at nodes which do not exist.
  for (const repaired of graph.pruneInvalidDependencies()) {
    actions.push({
      kind: 'invalid_dependency_removed',
      taskId: repaired.nodeId,
      detail: `Removed dependency on missing task ${repaired.dependencyId}.`,
    });
  }

  // 2. Reset nodes left in an active state with no live execution.
  for (const node of graph.getAllNodes()) {
    if (inFlight.has(node.id)) continue;
    if (node.status === 'running' || node.status === 'retrying') {
      // The strict state machine has no active → ready edge (an active task is
      // expected to finish). Recovery is the one place that edge is legitimate:
      // no execution exists, so reset the node for a fresh scheduler pass.
      graph.updateNode(node.id, { status: 'ready', finishedAt: null, error: null });
      actions.push({
        kind: 'stale_running_reset',
        taskId: node.id,
        detail: `Node "${node.title}" was active with no live execution; reset to ready.`,
      });
    }
  }

  // 3. Mark pending nodes whose prerequisite chain can never finish as blocked.
  const nodesById = new Map(graph.getAllNodes().map((node) => [node.id, node] as const));
  const cannotFinish = (taskId: TaskId, seen: Set<TaskId>): boolean => {
    if (seen.has(taskId)) return true;
    seen.add(taskId);
    const node = nodesById.get(taskId);
    if (!node) return true;
    if (node.status === 'failed' || node.status === 'skipped' || node.status === 'blocked' || node.status === 'cancelled') {
      return true;
    }
    if (TERMINAL.has(node.status)) return false;
    return node.dependsOn.some((dependencyId) => cannotFinish(dependencyId as TaskId, new Set(seen)));
  };

  for (const node of graph.getAllNodes()) {
    if (node.status !== 'pending' && node.status !== 'ready' && node.status !== 'waiting') continue;
    if (node.dependsOn.some((dependencyId) => cannotFinish(dependencyId as TaskId, new Set()))) {
      graph.markStatus(node.id, 'blocked');
      actions.push({
        kind: 'unreachable_marked_blocked',
        taskId: node.id,
        detail: `Node "${node.title}" cannot run because a prerequisite is failed or unreachable.`,
      });
    }
  }

  const after = graph.validate();
  for (const issue of after.issues) {
    if (!diagnostics.includes(issue)) diagnostics.push(issue);
  }

  return { recovered: actions.length > 0, actions, diagnostics };
}
