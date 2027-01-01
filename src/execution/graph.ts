/**
 * Execution graph: deterministic hashing, static validation, fingerprints and
 * revision diffs.
 *
 * Validation is the gate between a proposed plan and durable execution. A graph
 * that fails here never reaches the kernel, which is why compilation errors are
 * user-visible instead of becoming half-executed runs.
 */

import {
  effectAtMost,
  maxEffect,
  riskAtLeast,
  withinResources,
} from './policy';
import type {
  AcceptanceCriterion,
  Budget,
  EffectKind,
  ExecutionGraph,
  GraphNode,
  NodeFingerprint,
  NodeId,
  NodeStatus,
  PermissionEnvelope,
  PlanRevision,
  RevisionChange,
} from './types';
import { POLICY_VERSION } from './types';

/** Deterministic 64-bit FNV-1a. Fingerprints need stability, not secrecy. */
export function stableHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** JSON with sorted keys, so identical meanings hash identically. */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  const kind = typeof value;
  if (kind !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    let out = '[';
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ',';
      out += stableStringify(value[i]);
    }
    return `${out}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return '{}';
  if (keys.length === 1) {
    const k = keys[0];
    const child = obj[k];
    return child === undefined ? '{}' : `{${JSON.stringify(k)}:${stableStringify(child)}}`;
  }
  keys.sort();
  let out = '{';
  let first = true;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const child = obj[k];
    if (child === undefined) continue;
    if (!first) out += ',';
    first = false;
    out += `${JSON.stringify(k)}:${stableStringify(child)}`;
  }
  return `${out}}`;
}

export function hashContent(value: unknown): string {
  return stableHash(stableStringify(value));
}

export function computeGraphHash(graph: Pick<ExecutionGraph, 'nodes' | 'compensations'>): string {
  return hashContent({
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      tool: node.tool ?? null,
      toolVersion: node.toolVersion ?? null,
      dependencies: [...node.dependencies].sort(),
      input: node.input,
      inputRefs: node.inputRefs ?? null,
      acceptance: [...node.acceptance].sort(),
      effect: node.effect.kind,
      policy: node.policy,
      requiresApproval: node.requiresApproval,
      delegation: node.delegation ?? null,
      loop: node.loop ?? null,
    })),
    compensations: graph.compensations ?? {},
  });
}

export function computeFingerprints(
  graph: Pick<ExecutionGraph, 'nodes'>,
  criteria: readonly AcceptanceCriterion[],
): Record<NodeId, NodeFingerprint> {
  const criteriaById = new Map(criteria.map((criterion) => [criterion.id, criterion]));
  const fingerprints: Record<NodeId, NodeFingerprint> = {};
  for (const node of graph.nodes) {
    fingerprints[node.id] = {
      inputHash: hashContent({ input: node.input, inputRefs: node.inputRefs ?? null }),
      dependencyHash: hashContent([...node.dependencies].sort()),
      contentHash: hashContent({
        kind: node.kind,
        title: node.title,
        tool: node.tool ?? null,
        acceptance: [...node.acceptance].sort().map((id) => criteriaById.get(id) ?? id),
        delegation: node.delegation ?? null,
        render: node.kind === 'render' ? node.input : null,
      }),
      toolVersion: node.toolVersion ?? node.capability?.version ?? 'none',
      policyVersion: POLICY_VERSION,
    };
  }
  return fingerprints;
}

export interface ValidationContext {
  tools: Map<string, { effect: EffectKind; resources: string[]; alwaysRequiresApproval: boolean; risk: string; limits: { timeoutMs: number; maxOutputChars: number; maxArtifactBytes: number } }>;
  criteria: readonly AcceptanceCriterion[];
  permissions: PermissionEnvelope;
  budget: Budget;
  knownCapabilities?: Set<string>;
  /** Maximum nodes accepted in one revision. */
  maxNodes?: number;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Static validation. Every failure here is a deterministic reason the run was
 * not started; none of them can be waived by a model.
 */
export function validateGraph(graph: ExecutionGraph, ctx: ValidationContext): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const maxNodes = ctx.maxNodes ?? ctx.budget.maxNodes;

  if (graph.nodes.length === 0) errors.push('graph has no nodes');
  if (graph.nodes.length > maxNodes) errors.push(`graph has ${graph.nodes.length} nodes, limit ${maxNodes}`);

  const ids = new Set<string>();
  const byId = new Map<string, GraphNode>();
  for (const node of graph.nodes) {
    if (ids.has(node.id)) errors.push(`duplicate node id ${node.id}`);
    ids.add(node.id);
    if (!byId.has(node.id)) byId.set(node.id, node);
  }

  const criteriaById = new Map(ctx.criteria.map((criterion) => [criterion.id, criterion]));
  const permittedTools = new Set(ctx.permissions.tools);

  for (const node of graph.nodes) {
    if (!node.id.trim()) errors.push('node id is empty');
    if (!node.title.trim()) errors.push(`node ${node.id} has no title`);

    for (const dependency of node.dependencies) {
      if (!ids.has(dependency)) errors.push(`node ${node.id} depends on unknown node ${dependency}`);
      if (dependency === node.id) errors.push(`node ${node.id} depends on itself`);
    }

    if (node.kind === 'tool' || node.kind === 'render') {
      if (!node.tool) {
        errors.push(`node ${node.id} has no tool`);
      } else if (!ctx.tools.has(node.tool)) {
        errors.push(`node ${node.id} uses unknown tool ${node.tool}`);
      } else {
        const tool = ctx.tools.get(node.tool);
        if (tool) {
          if (!effectAtMost(tool.effect, ctx.permissions.maxEffect)) {
            errors.push(`node ${node.id} tool ${node.tool} effect ${tool.effect} exceeds envelope`);
          }
          if (!permittedTools.has(node.tool)) {
            errors.push(`node ${node.id} tool ${node.tool} is not permitted`);
          }
          if (node.effect.kind !== tool.effect) {
            errors.push(`node ${node.id} declares effect ${node.effect.kind} but tool is ${tool.effect}`);
          }
          const path = typeof node.input.path === 'string' ? node.input.path : null;
          if (path && tool.effect !== 'read_only' && !withinResources(path, ctx.permissions.resources)) {
            errors.push(`node ${node.id} writes ${path} outside permitted resources`);
          }
        }
      }
      if (node.kind === 'render' && typeof node.input.template !== 'string') {
        errors.push(`node ${node.id} render has no template`);
      }
    }

    if (node.kind === 'delegate') {
      if (!node.delegation) {
        errors.push(`node ${node.id} delegates without a contract`);
      } else {
        if (!ctx.permissions.allowDelegation) errors.push(`node ${node.id} delegates but the envelope forbids it`);
        if (node.delegation.maxChildren < 1 || node.delegation.maxChildren > ctx.permissions.maxChildAgents) {
          errors.push(`node ${node.id} child count ${node.delegation.maxChildren} exceeds the envelope`);
        }
        if (node.delegation.childDepth > 1) errors.push(`node ${node.id} delegation depth is limited to 1`);
        if (!node.delegation.objective.trim()) errors.push(`node ${node.id} delegation has no objective`);
      }
    }

    for (const criterionId of node.acceptance) {
      if (!criteriaById.has(criterionId)) errors.push(`node ${node.id} references unknown criterion ${criterionId}`);
    }

    if (node.policy.maxAttempts < 1) errors.push(`node ${node.id} has maxAttempts < 1`);
    if (node.policy.timeoutMs <= 0 || !Number.isFinite(node.policy.timeoutMs)) {
      errors.push(`node ${node.id} has no valid timeout`);
    }
    if (node.policy.maxAttempts > 1 && node.kind === 'tool') {
      const tool = node.tool ? ctx.tools.get(node.tool) : undefined;
      const retrySafe =
        node.effect.kind === 'read_only' ||
        node.effect.kind === 'idempotent_write' ||
        node.effect.nativeIdempotencyKey ||
        (node.effect.canQueryStatus && node.effect.safeToRetry !== 'never');
      if (tool && !retrySafe) {
        errors.push(`node ${node.id} may retry an effect that is not safe to repeat`);
      }
    }
    if (node.loop) {
      if (!Number.isFinite(node.loop.maxIterations) || node.loop.maxIterations < 1 || node.loop.maxIterations > 10) {
        errors.push(`node ${node.id} has an unbounded or excessive loop`);
      }
    }
    if (riskAtLeast(node.risk, 'high') && !node.requiresApproval) {
      errors.push(`node ${node.id} is ${node.risk} risk without an approval gate`);
    }
    if (node.effect.kind === 'non_idempotent_write' && !node.requiresApproval) {
      errors.push(`node ${node.id} performs a non-idempotent write without approval`);
    }
    if (node.verification.required) {
      if (node.acceptance.length === 0) {
        errors.push(`node ${node.id} requires verification but claims no criterion`);
      }
      if (node.verification.verifierIds.length === 0) {
        errors.push(`node ${node.id} requires verification but names no verifier`);
      }
    }

    for (const criterionId of node.acceptance) {
      const criterion = criteriaById.get(criterionId);
      if (!criterion) continue;
      const checkPath = criterion.check && 'path' in criterion.check ? criterion.check.path : null;
      if (checkPath && node.kind === 'tool' && typeof node.input.path === 'string') {
        if (checkPath !== node.input.path && !node.verification.verifierIds.includes('integration.cross_check')) {
          warnings.push(`node ${node.id} writes ${String(node.input.path)} but criterion ${criterionId} checks ${checkPath}`);
        }
      }
    }
  }

  // Cycle detection over declared dependencies.
  const state = new Map<string, 'visiting' | 'done'>();
  const trail: string[] = [];
  const visit = (id: string): void => {
    const current = state.get(id);
    if (current === 'done') return;
    if (current === 'visiting') {
      errors.push(`dependency cycle: ${[...trail, id].join(' -> ')}`);
      return;
    }
    state.set(id, 'visiting');
    trail.push(id);
    const node = byId.get(id);
    for (const dependency of node?.dependencies ?? []) {
      if (ids.has(dependency)) visit(dependency);
    }
    trail.pop();
    state.set(id, 'done');
  };
  for (const node of graph.nodes) visit(node.id);

  for (const [nodeId, compensationId] of Object.entries(graph.compensations ?? {})) {
    if (!ids.has(nodeId)) errors.push(`compensation for unknown node ${nodeId}`);
    if (!ids.has(compensationId)) errors.push(`compensation node ${compensationId} does not exist`);
  }

  const effects = graph.nodes.map((node) => node.effect.kind);
  if (!effectAtMost(maxEffect(effects), ctx.permissions.maxEffect)) {
    errors.push('graph exceeds the envelope effect maximum');
  }
  if (ctx.budget.maxToolCalls < graph.nodes.length) {
    warnings.push('tool-call budget is smaller than the node count; the run will stop early');
  }
  const totalAttempts = graph.nodes.reduce((sum, node) => sum + node.policy.maxAttempts, 0);
  if (totalAttempts - graph.nodes.length > ctx.budget.maxRetries) {
    errors.push('graph requests more retries than the run budget allows');
  }
  const wallClock = graph.nodes.reduce(
    (max, node) => Math.max(max, node.policy.timeoutMs * node.policy.maxAttempts),
    0,
  );
  if (wallClock > ctx.budget.maxWallClockMs) {
    warnings.push('a single node may consume the entire wall-clock budget');
  }
  for (const capability of graph.nodes.map((node) => node.capability).filter(Boolean)) {
    if (ctx.knownCapabilities && !ctx.knownCapabilities.has(`${capability!.id}@${capability!.version}`)) {
      errors.push(`unknown capability ${capability!.id}@${capability!.version}`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

// ─── Scheduling helpers ────────────────────────────────────────────────

const topologicalCache = new WeakMap<readonly GraphNode[], GraphNode[]>();

export function topologicalOrder(nodes: readonly GraphNode[]): GraphNode[] {
  const cached = topologicalCache.get(nodes);
  if (cached) return cached;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visited = new Set<string>();
  const ordered: GraphNode[] = [];
  const visit = (node: GraphNode): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    for (const dependency of node.dependencies) {
      const parent = byId.get(dependency);
      if (parent) visit(parent);
    }
    ordered.push(node);
  };
  for (const node of nodes) visit(node);
  topologicalCache.set(nodes, ordered);
  return ordered;
}

/** Nodes whose dependencies have all succeeded and which have not started. */
export function readyNodes(
  graph: ExecutionGraph,
  states: ReadonlyMap<NodeId, NodeStatus>,
): GraphNode[] {
  return graph.nodes.filter((node) => {
    const status = states.get(node.id) ?? 'BLOCKED';
    if (status !== 'READY' && status !== 'BLOCKED') return false;
    return node.dependencies.every((dependency) => states.get(dependency) === 'SUCCEEDED');
  });
}

/**
 * Recompute BLOCKED/READY from dependency state. Independent nodes become READY
 * together; a failed or cancelled dependency fails its dependents.
 */
export function deriveNodeStatuses(
  graph: ExecutionGraph,
  states: ReadonlyMap<NodeId, NodeStatus>,
): Map<NodeId, NodeStatus> {
  const next = new Map(states);
  for (const node of topologicalOrder(graph.nodes)) {
    const current = next.get(node.id) ?? 'BLOCKED';
    if (['SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED'].includes(current)) continue;
    const dependencyStates = node.dependencies.map((dependency) => next.get(dependency) ?? 'BLOCKED');
    if (dependencyStates.some((status) => status === 'FAILED' || status === 'CANCELLED' || status === 'SKIPPED')) {
      next.set(node.id, 'BLOCKED');
      continue;
    }
    if (dependencyStates.every((status) => status === 'SUCCEEDED')) {
      if (current === 'BLOCKED') next.set(node.id, 'READY');
    } else {
      next.set(node.id, 'BLOCKED');
    }
  }
  return next;
}

// ─── Revision diffs ────────────────────────────────────────────────────

export interface GraphDiff {
  added: NodeId[];
  removed: NodeId[];
  changed: NodeId[];
  preserved: NodeId[];
  dependencyChanges: PlanRevision['dependencyChanges'];
  invalidated: NodeId[];
  changes: PlanRevision['changedNodes'];
}

/**
 * Compare two graphs. A node is preserved only when its fingerprint is
 * identical: same input, dependencies, tool version and policy. Anything else
 * invalidates the node and its descendants, because a completed result from a
 * different definition is not evidence for the new plan.
 */
export function diffGraphs(
  previous: ExecutionGraph | null,
  next: ExecutionGraph,
): GraphDiff {
  const added: NodeId[] = [];
  const removed: NodeId[] = [];
  const changed: NodeId[] = [];
  const preservedSet = new Set<NodeId>();
  const dependencyChanges: PlanRevision['dependencyChanges'] = [];
  const changes: PlanRevision['changedNodes'] = [];

  const previousNodes = new Map((previous?.nodes ?? []).map((node) => [node.id, node]));
  const nextNodes = new Map(next.nodes.map((node) => [node.id, node]));

  for (const node of next.nodes) {
    const old = previousNodes.get(node.id);
    if (!old) {
      added.push(node.id);
      changes.push({ nodeId: node.id, change: 'added' });
      continue;
    }
    const oldDeps = [...old.dependencies].sort().join(',');
    const newDeps = [...node.dependencies].sort().join(',');
    if (oldDeps !== newDeps) {
      dependencyChanges.push({ nodeId: node.id, from: old.dependencies, to: node.dependencies });
    }
    const oldPrint = previous?.nodeFingerprints[node.id];
    const newPrint = next.nodeFingerprints[node.id];
    const same = oldPrint && newPrint && stableStringify(oldPrint) === stableStringify(newPrint);
    if (same) {
      preservedSet.add(node.id);
      changes.push({ nodeId: node.id, change: 'preserved' });
    } else {
      changed.push(node.id);
      changes.push({
        nodeId: node.id,
        change: oldDeps !== newDeps ? 'dependency_changed' : 'changed',
        detail: 'fingerprint changed; prior result is stale',
      });
    }
  }
  for (const old of previousNodes.values()) {
    if (!nextNodes.has(old.id)) {
      removed.push(old.id);
      changes.push({ nodeId: old.id, change: 'removed' });
    }
  }

  // Anything downstream of a changed/added node loses its standing result.
  const invalidated = new Set<NodeId>([...changed, ...added]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of next.nodes) {
      if (invalidated.has(node.id)) continue;
      if (node.dependencies.some((dependency) => invalidated.has(dependency))) {
        invalidated.add(node.id);
        grew = true;
      }
    }
  }
  for (const nodeId of invalidated) {
    if (preservedSet.delete(nodeId)) {
      changes.push({ nodeId, change: 'invalidated', detail: 'depends on a changed node' });
    }
  }

  return {
    added,
    removed,
    changed,
    preserved: [...preservedSet],
    dependencyChanges,
    invalidated: [...invalidated],
    changes,
  };
}

export interface RevisionChangeInput {
  reason: string;
  changed: NodeId[];
  added: NodeId[];
  removed: NodeId[];
  preserved: NodeId[];
  invalidated: NodeId[];
  dependencyChanges: PlanRevision['dependencyChanges'];
  changes: PlanRevision['changedNodes'];
}

export function summarizeRevisionChange(change: RevisionChange): string {
  switch (change) {
    case 'added':
      return 'added';
    case 'removed':
      return 'removed';
    case 'changed':
      return 'changed';
    case 'preserved':
      return 'preserved';
    case 'invalidated':
      return 'invalidated';
    case 'dependency_changed':
      return 'dependency changed';
  }
}
