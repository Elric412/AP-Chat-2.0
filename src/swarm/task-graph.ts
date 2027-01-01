/**
 * TaskGraph — Authoritative DAG for Swarm workflow execution.
 * Represents tasks, contracts, attempts, dependencies, frontier states,
 * retries, deduplication, and dynamic graph mutations.
 */
import type {
  ITaskGraph,
  TaskNode,
  TaskEdge,
  SerializedGraph,
  TaskStatus,
  TaskAttempt,
  GraphMutation,
} from '../types/swarm/task-graph';
import type { GraphId, RunId, TaskId, Result } from '../types/swarm/ids';
import { transitionTaskNode } from './task-state-machine';
import { Ok, Err } from '../types/swarm/ids';
import type { SwarmError } from '../types/swarm/errors';
import { isFinalizerNode } from './finalization';

export function computeTaskFingerprint(
  role: string,
  objective: string,
  inputs: Record<string, unknown> = {},
): string {
  const normRole = role.trim().toLowerCase();
  const normObj = objective.trim().toLowerCase().replace(/\s+/g, ' ');
  const normInputs = Object.keys(inputs)
    .sort()
    .map((k) => `${k}:${String(inputs[k])}`)
    .join(';');
  return `${normRole}|${normObj}|${normInputs}`;
}

export class TaskGraph implements ITaskGraph {
  readonly id: GraphId;
  readonly runId: RunId;
  private readonly nodes = new Map<TaskId, TaskNode>();
  private readonly edges: TaskEdge[] = [];
  /** Adjacency: parent → children (all edges, used for cycle detection). */
  private readonly forward = new Map<TaskId, Set<TaskId>>();
  /** Reverse adjacency: child → parents (all edges). */
  private readonly reverse = new Map<TaskId, Set<TaskId>>();
  /** Execution dependencies only (kind === 'depends_on'). */
  private readonly depForward = new Map<TaskId, Set<TaskId>>();
  /** Ownership links only (kind === 'spawned'). */
  private readonly spawnedChildren = new Map<TaskId, Set<TaskId>>();
  /** Index for deterministic deduplication. */
  private readonly fingerprintIndex = new Map<string, TaskId>();
  /** Only pending/ready nodes need readiness evaluation during scheduling. */
  private readonly pendingOrReady = new Map<TaskId, TaskNode>();

  constructor(id: GraphId, runId: RunId) {
    this.id = id;
    this.runId = runId;
  }

  addNode(node: TaskNode): Result<TaskId, SwarmError> {
    const fingerprint = node.contract?.fingerprint ||
      computeTaskFingerprint(
        node.agentRole || node.contract?.role || 'general',
        node.contract?.objective || node.instruction || node.title,
        node.contract?.inputs || {},
      );

    const nodeWithDefaults: TaskNode = {
      ...node,
      fingerprint,
      contract: node.contract ?? {
        objective: node.instruction || node.title,
        role: node.agentRole || 'Generalist',
        inputs: {},
      },
      attempts: node.attempts ? [...node.attempts] : [],
      finalArtifactId: node.finalArtifactId ?? null,
    };

    this.nodes.set(node.id, nodeWithDefaults);
    this.fingerprintIndex.set(fingerprint, node.id);
    if (nodeWithDefaults.status === 'pending' || nodeWithDefaults.status === 'ready') {
      this.pendingOrReady.set(node.id, nodeWithDefaults);
    } else {
      this.pendingOrReady.delete(node.id);
    }

    if (!this.forward.has(node.id)) this.forward.set(node.id, new Set());
    if (!this.reverse.has(node.id)) this.reverse.set(node.id, new Set());
    if (!this.depForward.has(node.id)) this.depForward.set(node.id, new Set());
    if (!this.spawnedChildren.has(node.id)) this.spawnedChildren.set(node.id, new Set());

    return Ok(node.id);
  }

  addEdge(edge: TaskEdge): Result<void, SwarmError> {
    if (!this.nodes.has(edge.from) || !this.nodes.has(edge.to)) {
      return Err({ kind: 'node_not_found', taskId: this.nodes.has(edge.from) ? edge.to : edge.from });
    }
    if (edge.from === edge.to) {
      return Err({ kind: 'cycle_detected', from: edge.from, to: edge.to });
    }
    if (edge.kind === 'depends_on' && this.wouldCreateCycle(edge.from, edge.to)) {
      return Err({ kind: 'cycle_detected', from: edge.from, to: edge.to });
    }
    this.forward.get(edge.from)!.add(edge.to);
    this.reverse.get(edge.to)!.add(edge.from);
    this.edges.push(edge);
    if (edge.kind === 'depends_on') {
      this.depForward.get(edge.from)!.add(edge.to);
      const target = this.nodes.get(edge.to)!;
      if (!target.dependsOn.includes(edge.from)) {
        target.dependsOn = [...target.dependsOn, edge.from];
      }
    } else if (edge.kind === 'spawned') {
      this.spawnedChildren.get(edge.from)!.add(edge.to);
      const target = this.nodes.get(edge.to)!;
      if (target.ownerParentTaskId === undefined) {
        target.ownerParentTaskId = edge.from;
      }
    }
    return Ok(undefined);
  }

  /** Does adding a `depends_on` edge `from → to` create a cycle? */
  private wouldCreateCycle(from: TaskId, to: TaskId): boolean {
    const stack: TaskId[] = [to];
    const seen = new Set<TaskId>();
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === from) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const children = this.depForward.get(cur);
      if (children) for (const c of children) stack.push(c);
    }
    return false;
  }

  getOwnedChildren(parentTaskId: TaskId): TaskId[] {
    return Array.from(this.spawnedChildren.get(parentTaskId) ?? []);
  }

  getNode(id: TaskId): TaskNode | undefined {
    return this.nodes.get(id);
  }

  findDuplicateNode(fingerprint: string): TaskNode | undefined {
    const id = this.fingerprintIndex.get(fingerprint);
    return id ? this.nodes.get(id) : undefined;
  }

  getAllNodes(): TaskNode[] {
    return Array.from(this.nodes.values());
  }

  /**
   * Returns nodes in 'pending' or 'ready' state whose parent dependencies
   * have all finished successfully ('succeeded' or 'done').
   */
  getReadyNodes(options: { requireVerifiedDependencies?: boolean } = {}): TaskNode[] {
    const requireVerified = options.requireVerifiedDependencies ?? true;
    const out: TaskNode[] = [];
    for (const node of this.pendingOrReady.values()) {
      if (node.status !== 'pending' && node.status !== 'ready') {
        this.pendingOrReady.delete(node.id);
        continue;
      }
      const isRemediation = node.contract?.provenance?.createdBy === 'replanner';
      const isFinalizer = isFinalizerNode(node);
      let allDone = true;
      if (isFinalizer && node.dependsOn.length > 0) {
        // The finalizer is the quality gate. It must run when its dependency
        // outputs are terminal, even if some are unverified or failed, so it
        // can produce an honest partial answer instead of being skipped.
        let anyUsable = false;
        const terminal = new Set(['done', 'succeeded', 'failed', 'skipped', 'blocked', 'cancelled']);
        for (const parentId of node.dependsOn) {
          const parent = this.nodes.get(parentId);
          if (!parent || !terminal.has(parent.status)) {
            allDone = false;
            break;
          }
          if ((parent.status === 'done' || parent.status === 'succeeded') && parent.result && parent.result.trim().length > 0) {
            anyUsable = true;
          }
        }
        if (allDone && !anyUsable) allDone = false;
      } else {
        for (const parentId of node.dependsOn) {
          const parent = this.nodes.get(parentId);
          if (!parent || (parent.status !== 'done' && parent.status !== 'succeeded')) {
            allDone = false;
            break;
          }
          if (requireVerified && !isRemediation && parent.verificationState !== undefined && parent.verificationState !== 'accepted') {
            allDone = false;
            break;
          }
        }
      }
      if (allDone) {
        out.push(node);
      }
    }
    if (out.length > 1) {
      out.sort((a, b) => {
        const prioDiff = (b.priority ?? 0) - (a.priority ?? 0);
        if (prioDiff !== 0) return prioDiff;
        const fanOutDiff = (this.depForward.get(b.id)?.size ?? 0) - (this.depForward.get(a.id)?.size ?? 0);
        if (fanOutDiff !== 0) return fanOutDiff;
        const estDiff = (b.estimatedDurationMs ?? 0) - (a.estimatedDurationMs ?? 0);
        if (estDiff !== 0) return estDiff;
        return a.depth - b.depth;
      });
    }
    return out;
  }

  dependenciesTrusted(node: TaskNode): boolean {
    for (const parentId of node.dependsOn) {
      const parent = this.nodes.get(parentId);
      if (!parent) return false;
      if (parent.status !== 'done' && parent.status !== 'succeeded') return false;
      if (parent.verificationState !== undefined && parent.verificationState !== 'accepted') return false;
    }
    return true;
  }

  getRunningNodes(): TaskNode[] {
    return Array.from(this.nodes.values()).filter(
      (n) => n.status === 'running' || n.status === 'retrying',
    );
  }

  getBlockedNodes(): TaskNode[] {
    return Array.from(this.nodes.values()).filter(
      (n) => n.status === 'blocked' || n.status === 'skipped',
    );
  }

  getCompletedNodes(): TaskNode[] {
    return Array.from(this.nodes.values()).filter(
      (n) => n.status === 'succeeded' || n.status === 'done' || n.status === 'failed' || n.status === 'cancelled',
    );
  }

  topologicalOrder(): Result<TaskId[], SwarmError> {
    const inDegree = new Map<TaskId, number>();
    for (const node of this.nodes.values()) {
      inDegree.set(node.id, node.dependsOn.length);
    }

    const queue: TaskId[] = [];
    for (const [id, deg] of inDegree) if (deg === 0) queue.push(id);

    const out: TaskId[] = [];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      out.push(cur);
      const children = this.depForward.get(cur);
      if (!children) continue;
      for (const child of children) {
        const d = (inDegree.get(child) ?? 0) - 1;
        inDegree.set(child, d);
        if (d === 0) queue.push(child);
      }
    }

    if (out.length !== this.nodes.size) {
      const offending = Array.from(this.nodes.values()).find((node) => (inDegree.get(node.id) ?? 0) > 0);
      const parent = offending?.dependsOn[0] ?? offending?.id;
      return Err({ kind: 'cycle_detected', from: parent as TaskId, to: offending!.id });
    }

    return Ok(out);
  }

  markStatus(id: TaskId, status: TaskStatus): void {
    const n = this.nodes.get(id);
    if (!n) return;
    transitionTaskNode(n, status);
    if (n.status === 'pending' || n.status === 'ready') this.pendingOrReady.set(id, n);
    else this.pendingOrReady.delete(id);
  }

  updateNode(id: TaskId, patch: Partial<TaskNode>): void {
    const n = this.nodes.get(id);
    if (!n) return;
    Object.assign(n, patch);
    if (patch.status !== undefined) {
      if (n.status === 'pending' || n.status === 'ready') this.pendingOrReady.set(id, n);
      else this.pendingOrReady.delete(id);
    }
  }

  recordAttempt(id: TaskId, attempt: TaskAttempt): void {
    const n = this.nodes.get(id);
    if (!n) return;
    if (!n.attempts) n.attempts = [];
    n.attempts.push(attempt);
  }

  attachArtifact(id: TaskId, artifactId: string): void {
    const n = this.nodes.get(id);
    if (!n) return;
    n.finalArtifactId = artifactId;
  }

  /**
   * Mutate graph with new nodes/dependencies or retry/cancel actions.
   */
  mutateGraph(mutation: GraphMutation): Result<TaskId[], SwarmError> {
    switch (mutation.type) {
      case 'add_task': {
        if (!mutation.node) return Err({ kind: 'internal', message: 'Missing node in add_task mutation' });
        const res = this.addNode(mutation.node);
        if (!res.ok) return res as Result<never, SwarmError>;
        if (mutation.dependencies) {
          for (const depId of mutation.dependencies) {
            void this.addEdge({ from: depId, to: mutation.node.id, kind: 'depends_on' });
          }
        }
        return Ok([res.value]);
      }
      case 'add_dependency': {
        if (!mutation.edge) return Err({ kind: 'internal', message: 'Missing edge in add_dependency mutation' });
        const res = this.addEdge(mutation.edge);
        if (!res.ok) return res as Result<never, SwarmError>;
        return Ok([]);
      }
      case 'retry_task': {
        if (!mutation.taskId) return Err({ kind: 'node_not_found', taskId: '' as TaskId });
        this.markStatus(mutation.taskId, 'ready');
        const node = this.nodes.get(mutation.taskId);
        if (node) {
          node.result = null;
          node.error = null;
        }
        return Ok([mutation.taskId]);
      }
      case 'cancel_task': {
        if (!mutation.taskId) return Err({ kind: 'node_not_found', taskId: '' as TaskId });
        this.markStatus(mutation.taskId, 'cancelled');
        return Ok([mutation.taskId]);
      }
      default:
        return Ok([]);
    }
  }

  /**
   * When a parent node permanently fails or is cancelled, marks all
   * downstream unrun dependents as 'blocked' or 'skipped' so independent
   * branches can continue without deadlocking.
   */
  propagateBlockedNodes(failedId: TaskId): TaskId[] {
    const newlyBlocked: TaskId[] = [];
    const stack: TaskId[] = [];
    const children = this.depForward.get(failedId);
    if (children) for (const c of children) stack.push(c);

    while (stack.length > 0) {
      const cur = stack.pop()!;
      const node = this.nodes.get(cur);
      if (!node) continue;
      if (node.status === 'pending' || node.status === 'ready' || node.status === 'waiting') {
        if (transitionTaskNode(node, 'blocked')) {
          newlyBlocked.push(cur);
          const nextChildren = this.depForward.get(cur);
          if (nextChildren) for (const nc of nextChildren) stack.push(nc);
        }
      }
    }
    return newlyBlocked;
  }

  /** Remove one dependency edge from `from` to `to`. Used to repair invalid graphs. */
  removeDependency(from: TaskId, to: TaskId): boolean {
    let removed = false;
    const node = this.nodes.get(to);
    if (node && node.dependsOn.includes(from)) {
      node.dependsOn = node.dependsOn.filter((id) => id !== from);
      removed = true;
    }
    const edgeIndex = this.edges.findIndex(
      (edge) => edge.from === from && edge.to === to && edge.kind === 'depends_on',
    );
    if (edgeIndex >= 0) {
      this.edges.splice(edgeIndex, 1);
      this.forward.get(from)?.delete(to);
      this.reverse.get(to)?.delete(from);
      this.depForward.get(from)?.delete(to);
      removed = true;
    }
    return removed;
  }

  /**
   * Drop dependency references to nodes that do not exist in this graph.
   * A restored or planner-produced graph can carry a dangling edge; leaving it
   * makes the node permanently unready because no prerequisite can ever finish.
   */
  pruneInvalidDependencies(): Array<{ nodeId: TaskId; dependencyId: string }> {
    const repaired: Array<{ nodeId: TaskId; dependencyId: string }> = [];
    for (const node of this.nodes.values()) {
      const invalid = node.dependsOn.filter((dependencyId) => !this.nodes.has(dependencyId as TaskId));
      for (const dependencyId of invalid) {
        this.removeDependency(dependencyId as TaskId, node.id);
        repaired.push({ nodeId: node.id, dependencyId });
      }
    }
    return repaired;
  }

  /**
   * Check the invariants the scheduler relies on before dispatch and after a
   * stall: every dependency exists, the graph is acyclic, and every node has a
   * known lifecycle status.
   */
  validate(): { valid: boolean; issues: string[] } {
    const issues: string[] = [];
    const knownStatuses = new Set([
      'pending', 'ready', 'running', 'waiting', 'retrying',
      'succeeded', 'done', 'failed', 'blocked', 'cancelled', 'skipped',
    ]);
    for (const node of this.nodes.values()) {
      if (!knownStatuses.has(node.status)) {
        issues.push(`Node "${node.title}" has unknown status "${String(node.status)}".`);
      }
      for (const dependencyId of node.dependsOn) {
        if (!this.nodes.has(dependencyId as TaskId)) {
          issues.push(`Node "${node.title}" depends on missing task ${dependencyId}.`);
        }
      }
    }
    const topo = this.topologicalOrder();
    if (!topo.ok) {
      issues.push('Task graph contains a dependency cycle.');
    }
    return { valid: issues.length === 0, issues };
  }

  isComplete(): boolean {
    for (const n of this.nodes.values()) {
      if (
        n.status !== 'done' &&
        n.status !== 'succeeded' &&
        n.status !== 'failed' &&
        n.status !== 'skipped' &&
        n.status !== 'blocked' &&
        n.status !== 'cancelled'
      ) {
        return false;
      }
    }
    return true;
  }

  /** Compute topological layer (longest path from any root) for each node. Useful for UI layout. */
  topologicalLayers(): Map<TaskId, number> {
    const layers = new Map<TaskId, number>();
    const topo = this.topologicalOrder();
    if (!topo.ok) return layers;
    for (const id of topo.value) {
      const parents = this.reverse.get(id) ?? new Set();
      let depth = 0;
      for (const p of parents) depth = Math.max(depth, (layers.get(p) ?? 0) + 1);
      layers.set(id, depth);
    }
    return layers;
  }

  toJSON(): SerializedGraph {
    return {
      id: this.id,
      runId: this.runId,
      nodes: this.getAllNodes().map((n) => ({
        ...n,
        dependsOn: [...n.dependsOn],
        attempts: n.attempts ? [...n.attempts] : undefined,
      })),
      edges: this.edges.map((e) => ({ ...e })),
    };
  }

  static fromJSON(serialized: SerializedGraph): TaskGraph {
    const g = new TaskGraph(serialized.id, serialized.runId);
    for (const n of serialized.nodes) {
      g.addNode({
        ...n,
        dependsOn: [...n.dependsOn],
        attempts: n.attempts ? [...n.attempts] : undefined,
      });
    }
    for (const e of serialized.edges) {
      // Skip cycle check on rehydrate — graph was previously valid.
      if (!g.forward.has(e.from)) g.forward.set(e.from, new Set());
      if (!g.reverse.has(e.to)) g.reverse.set(e.to, new Set());
      if (!g.depForward.has(e.from)) g.depForward.set(e.from, new Set());
      if (!g.spawnedChildren.has(e.from)) g.spawnedChildren.set(e.from, new Set());
      g.forward.get(e.from)!.add(e.to);
      g.reverse.get(e.to)!.add(e.from);
      if (e.kind === 'depends_on') g.depForward.get(e.from)!.add(e.to);
      if (e.kind === 'spawned') g.spawnedChildren.get(e.from)!.add(e.to);
      g.edges.push({ ...e });
    }
    return g;
  }
}
