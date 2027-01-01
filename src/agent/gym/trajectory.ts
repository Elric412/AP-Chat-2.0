/**
 * Trajectory log: an append-only, content-addressed chain of rollout nodes.
 *
 * Each node stores a 64-bit fingerprint of its own action + observation chained
 * from its parent, so two rollouts can be compared without diffing transcripts,
 * and forking a rollout is a slice plus a new branch id — the shared prefix is
 * never copied or mutated.
 *
 * Compaction is deterministic (no model call): old observations collapse into
 * one-line summaries while keeping kind, status, exit code and changed files.
 * The full text stays on the node until a caller explicitly compacts, so a
 * compacted view can never invent a result that never happened.
 */

import { uuidv7 } from '../../lib/uuid';
import type { GymAction, GymObservation, Trajectory, TrajectoryNode } from './types';

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Stable content fingerprint. This is a replay/identity hash, not a security
 * primitive: it is synchronous so it works in the browser and in Node.
 */
export function digest(input: string): string {
  return `${fnv1a(input, 0x811c9dc5).toString(16).padStart(8, '0')}${fnv1a(input, 0x9e3779b9).toString(16).padStart(8, '0')}`;
}

function actionKey(action: GymAction): string {
  switch (action.kind) {
    case 'bash':
      return `bash:${action.language ?? 'shell'}:${action.command}`;
    case 'editor':
      return `editor:${action.op}:${action.path}:${action.target ?? ''}:${action.content ?? ''}:${action.line ?? ''}:${action.viewRange?.join('-') ?? ''}`;
    case 'browser':
      return `browser:${action.query}`;
    case 'evaluator':
      return `evaluator:${action.suite}:${action.command}`;
    case 'control':
      return `control:${action.tool}`;
  }
}

function observationKey(observation: GymObservation): string {
  return [
    observation.kind,
    observation.status,
    observation.exitCode ?? 'none',
    observation.stdout,
    observation.stderr,
    observation.changedFiles.join(','),
  ].join('|');
}

export function createTrajectory(branchId: string = uuidv7()): Trajectory {
  return { branchId, nodes: [], fork: null };
}

/** Append one immutable node, chaining its hash from the current tip. */
export function appendNode(
  trajectory: Trajectory,
  action: GymAction,
  observation: GymObservation,
): Trajectory {
  const parent = trajectory.nodes[trajectory.nodes.length - 1] ?? null;
  const stateHash = digest(`${parent?.stateHash ?? 'root'}\n${actionKey(action)}\n${observationKey(observation)}`);
  const node: TrajectoryNode = {
    id: uuidv7(),
    parentId: parent?.id ?? null,
    step: trajectory.nodes.length + 1,
    action,
    observation,
    stateHash,
    createdAt: observation.at,
  };
  return { ...trajectory, nodes: [...trajectory.nodes, node] };
}

/**
 * Fork a rollout at `nodeId`: keep that node and its ancestors, start a new
 * branch. The returned trajectory shares the prefix nodes by reference; the
 * original is untouched.
 */
export function forkTrajectory(
  trajectory: Trajectory,
  nodeId: string,
  branchId: string = uuidv7(),
): Trajectory {
  const index = trajectory.nodes.findIndex((node) => node.id === nodeId);
  if (index < 0) throw new Error(`Cannot fork: no trajectory node "${nodeId}" on this branch`);
  return {
    branchId,
    nodes: trajectory.nodes.slice(0, index + 1),
    fork: { fromBranchId: trajectory.branchId, atNodeId: nodeId },
  };
}

/** One-line description of an observation, bounded by `maxChars`. */
export function summarizeObservation(observation: GymObservation, maxChars = 220): string {
  const changed = observation.changedFiles.length > 0
    ? `; ${observation.changedFiles.length} file(s) changed`
    : '';
  const code = observation.exitCode === null ? '' : ` exit ${observation.exitCode}`;
  let head: string;
  switch (observation.kind) {
    case 'evaluator':
      head = `evaluator ${observation.summary || ''}${code}${changed}`;
      break;
    case 'editor':
      head = `${observation.summary || 'editor step'}${changed}`;
      break;
    case 'browser':
      head = observation.summary || 'browser step';
      break;
    default:
      head = `${observation.summary || 'bash step'}${code}${changed}`;
      break;
  }
  const failure = observation.status !== 'ok' ? firstLine(observation.stderr || observation.stdout) : '';
  const text = failure ? `${head} — ${failure}` : head;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

export interface TrajectoryCompactionOptions {
  /** Most recent nodes kept verbatim. Default 3. */
  keepRecent?: number;
  /** Character budget for each compacted summary. Default 220. */
  maxSummaryChars?: number;
}

/**
 * Return the nodes with old observations replaced by their summaries.
 * Input nodes are never mutated; identity fields are preserved.
 */
export function compactTrajectory(
  nodes: readonly TrajectoryNode[],
  options: TrajectoryCompactionOptions = {},
): TrajectoryNode[] {
  const keepRecent = Math.max(0, options.keepRecent ?? 3);
  const cutoff = Math.max(0, nodes.length - keepRecent);
  return nodes.map((node, index) => {
    if (index >= cutoff) return node;
    return {
      ...node,
      observation: {
        ...node.observation,
        stdout: '',
        stderr: '',
        summary: summarizeObservation(node.observation, options.maxSummaryChars ?? 220),
      },
    };
  });
}

function firstLine(text: string): string {
  const line = text.split('\n').map((entry) => entry.trim()).find(Boolean) ?? '';
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}
