/**
 * GymEnvironment — the formal `step(action) -> observation` boundary.
 *
 * Two ways to record a step, one trajectory:
 *  - `step(action)` executes the action through host ports (used by tests and
 *    by any programmatic rollout).
 *  - `observeToolResult(action, result)` records a step the shared runner
 *    already executed, so the model-facing path is not duplicated here.
 *
 * Both produce the same immutable, hash-chained node, so a rollout assembled
 * from tool calls and one assembled from direct steps are comparable.
 */

import { uuidv7 } from '../../lib/uuid';
import { observationFromToolResult, type ToolObservationMeta } from './actions';
import { evaluateVerification } from './gate';
import {
  appendNode,
  compactTrajectory,
  createTrajectory,
  summarizeObservation,
  type TrajectoryCompactionOptions,
} from './trajectory';
import type {
  GymAction,
  GymObservation,
  GymPorts,
  Trajectory,
  TrajectoryNode,
  VerificationPolicy,
  VerificationResult,
} from './types';
import type { ToolResult } from '../../types/messages';

export interface GymEnvironmentOptions {
  policy?: VerificationPolicy;
  ports?: GymPorts;
  now?: () => number;
  branchId?: string;
}

function observation(
  action: GymAction,
  fields: Pick<GymObservation, 'status' | 'exitCode' | 'stdout' | 'stderr' | 'changedFiles'>,
  now: () => number,
  actionId: string,
  durationMs = 0,
): GymObservation {
  const partial: GymObservation = {
    actionId,
    kind: action.kind,
    status: fields.status,
    exitCode: fields.exitCode,
    stdout: fields.stdout,
    stderr: fields.stderr,
    summary: '',
    changedFiles: fields.changedFiles,
    durationMs,
    at: now(),
  };
  return { ...partial, summary: summarizeObservation(partial) };
}

export class GymEnvironment {
  private trajectory: Trajectory;
  private readonly policy: VerificationPolicy;
  private readonly ports?: GymPorts;
  private readonly now: () => number;

  constructor(options: GymEnvironmentOptions = {}) {
    this.policy = options.policy ?? 'when-mutated';
    this.ports = options.ports;
    this.now = options.now ?? (() => Date.now());
    this.trajectory = createTrajectory(options.branchId);
  }

  get snapshot(): Trajectory {
    return this.trajectory;
  }

  get verificationPolicy(): VerificationPolicy {
    return this.policy;
  }

  /** Record an observation the runner produced from a real tool result. */
  observeToolResult(
    action: GymAction,
    result: ToolResult,
    meta: ToolObservationMeta = {},
  ): TrajectoryNode {
    const node = this.record(
      action,
      observationFromToolResult(action, result, { ...meta, at: meta.at ?? this.now() }),
    );
    return node;
  }

  /** Record a ready observation (used by `step` and by external executors). */
  record(action: GymAction, result: GymObservation): TrajectoryNode {
    this.trajectory = appendNode(this.trajectory, action, result);
    return this.trajectory.nodes[this.trajectory.nodes.length - 1];
  }

  /** Execute one action directly through the host ports. */
  async step(action: GymAction): Promise<TrajectoryNode> {
    const actionId = uuidv7();
    const startedAt = this.now();
    const refused = (reason: string): TrajectoryNode => this.record(
      action,
      observation(action, { status: 'refused', exitCode: null, stdout: '', stderr: reason, changedFiles: [] }, this.now, actionId),
    );

    if (!this.ports) return refused('No execution ports are attached to this environment.');
    if (action.kind === 'control') {
      return refused(`"${action.tool}" is a control-plane tool, not an executable action.`);
    }

    try {
      if (action.kind === 'bash' || action.kind === 'evaluator') {
        const command = action.command;
        if (!command.trim()) return refused('Action has an empty command.');
        const result = await this.ports.run(command, {
          language: action.kind === 'bash' ? action.language : 'shell',
        });
        return this.record(
          action,
          observation(action, {
            status: result.exitCode === 0 ? 'ok' : 'error',
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            changedFiles: result.changedFiles ?? [],
          }, this.now, actionId, this.now() - startedAt),
        );
      }

      if (action.kind === 'browser') {
        const result = await this.ports.search(action.query);
        return this.record(
          action,
          observation(action, {
            status: 'ok',
            exitCode: null,
            stdout: result.markdown,
            stderr: '',
            changedFiles: [],
          }, this.now, actionId, this.now() - startedAt),
        );
      }

      return await this.stepEditor(action, actionId, startedAt);
    } catch (error) {
      return this.record(
        action,
        observation(action, {
          status: 'error',
          exitCode: 1,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          changedFiles: [],
        }, this.now, actionId, this.now() - startedAt),
      );
    }
  }

  verification(): VerificationResult {
    return evaluateVerification(this.trajectory, this.policy, this.now());
  }

  /** Compacted action log suitable for a model-facing nudge or a replay view. */
  renderTrace(options: TrajectoryCompactionOptions = {}): string {
    return compactTrajectory(this.trajectory.nodes, options)
      .map((node, index) => `${index + 1}. [${node.action.kind}] ${node.observation.summary}`)
      .join('\n');
  }

  /** Fork this rollout at a node and return the new branch's environment. */
  fork(nodeId: string, policy: VerificationPolicy = this.policy): GymEnvironment {
    const fork = new GymEnvironment({ policy, ports: this.ports, now: this.now, branchId: uuidv7() });
    const index = this.trajectory.nodes.findIndex((node) => node.id === nodeId);
    if (index < 0) throw new Error(`Cannot fork: no trajectory node "${nodeId}" on this branch`);
    const shared: Trajectory = {
      branchId: fork.trajectory.branchId,
      nodes: this.trajectory.nodes.slice(0, index + 1),
      fork: { fromBranchId: this.trajectory.branchId, atNodeId: nodeId },
    };
    fork.trajectory = shared;
    return fork;
  }

  private async stepEditor(action: Extract<GymAction, { kind: 'editor' }>, actionId: string, startedAt: number): Promise<TrajectoryNode> {
    const ports = this.ports;
    if (!ports) throw new Error('No execution ports are attached to this environment.');

    if (action.op === 'view') {
      const text = await ports.readFile(action.path);
      if (text === undefined) throw new Error(`No such file: ${action.path}`);
      const lines = text.split('\n');
      const [rawStart, rawEnd] = action.viewRange ?? [1, lines.length];
      const start = Math.min(Math.max(1, rawStart), Math.max(1, lines.length));
      const end = Math.min(Math.max(start, rawEnd), lines.length);
      const window = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join('\n');
      return this.record(
        action,
        observation(action, {
          status: 'ok',
          exitCode: 0,
          stdout: window,
          stderr: '',
          changedFiles: [],
        }, this.now, actionId, this.now() - startedAt),
      );
    }

    if (action.op === 'create') {
      const content = action.content ?? '';
      await ports.writeFile(action.path, content);
      return this.record(
        action,
        observation(action, {
          status: 'ok',
          exitCode: 0,
          stdout: `Wrote ${content.length} characters to ${action.path}.`,
          stderr: '',
          changedFiles: [action.path],
        }, this.now, actionId, this.now() - startedAt),
      );
    }

    const current = await ports.readFile(action.path);
    if (current === undefined) throw new Error(`No such file: ${action.path}`);

    if (action.op === 'str_replace') {
      const target = action.target ?? '';
      if (!target) throw new Error('str_replace requires a non-empty target.');
      const occurrences = current.split(target).length - 1;
      if (occurrences === 0) throw new Error(`Target text was not found in ${action.path}.`);
      if (occurrences > 1) throw new Error(`Target text appears ${occurrences} times in ${action.path}; it must be unique.`);
      await ports.writeFile(action.path, current.replace(target, action.replacement ?? ''));
      return this.record(
        action,
        observation(action, {
          status: 'ok',
          exitCode: 0,
          stdout: `Replaced 1 occurrence in ${action.path}.`,
          stderr: '',
          changedFiles: [action.path],
        }, this.now, actionId, this.now() - startedAt),
      );
    }

    const line = action.line;
    if (line === undefined || line < 1) throw new Error('insert_at_line requires a 1-indexed line number.');
    const lines = current.split('\n');
    if (line > lines.length + 1) throw new Error(`Line ${line} is past the end of ${action.path} (${lines.length} lines).`);
    lines.splice(line - 1, 0, action.content ?? '');
    await ports.writeFile(action.path, lines.join('\n'));
    return this.record(
      action,
      observation(action, {
        status: 'ok',
        exitCode: 0,
        stdout: `Inserted 1 line at ${action.path}:${line}.`,
        stderr: '',
        changedFiles: [action.path],
      }, this.now, actionId, this.now() - startedAt),
    );
  }
}
