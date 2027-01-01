import type { AgentRuntime, AgentStatus } from '../types/swarm/agent';
import type { RunStatus as SwarmRunStatus, SwarmRun } from '../types/swarm/run';

export const TERMINAL_SWARM_RUN_STATUSES: ReadonlySet<SwarmRunStatus> = new Set([
  'done',
  'failed',
  'aborted',
]);

export const VALID_SWARM_RUN_TRANSITIONS: Record<
  SwarmRunStatus,
  readonly SwarmRunStatus[]
> = {
  queued: ['planning', 'running', 'aborted', 'failed'],
  planning: ['running', 'synthesizing', 'aborted', 'failed'],
  running: ['synthesizing', 'done', 'aborted', 'failed'],
  synthesizing: ['done', 'aborted', 'failed'],
  done: [],
  failed: [],
  aborted: [],
};

export function canTransitionSwarmRun(
  from: SwarmRunStatus,
  to: SwarmRunStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_SWARM_RUN_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionSwarmRun(
  run: Pick<SwarmRun, 'status' | 'finishedAt'>,
  to: SwarmRunStatus,
  now = Date.now(),
): boolean {
  if (!canTransitionSwarmRun(run.status, to)) {
    return false;
  }
  run.status = to;
  if (TERMINAL_SWARM_RUN_STATUSES.has(to) && run.finishedAt === null) {
    run.finishedAt = now;
  }
  return true;
}

export const TERMINAL_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set([
  'done',
  'failed',
  'cancelled',
]);

export const VALID_AGENT_TRANSITIONS: Record<
  AgentStatus,
  readonly AgentStatus[]
> = {
  idle: ['thinking', 'cancelled', 'failed'],
  thinking: ['calling_tool', 'awaiting_child', 'done', 'failed', 'cancelled'],
  calling_tool: ['thinking', 'awaiting_child', 'failed', 'cancelled'],
  awaiting_child: ['thinking', 'calling_tool', 'failed', 'cancelled'],
  done: [],
  failed: [],
  cancelled: [],
};

export function canTransitionAgent(
  from: AgentStatus,
  to: AgentStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_AGENT_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionAgentRuntime(
  runtime: Pick<AgentRuntime, 'status' | 'startedAt' | 'finishedAt'>,
  to: AgentStatus,
  now = Date.now(),
): boolean {
  if (!canTransitionAgent(runtime.status, to)) {
    return false;
  }
  runtime.status = to;
  if (to === 'thinking' && runtime.startedAt === null) {
    runtime.startedAt = now;
  }
  if (TERMINAL_AGENT_STATUSES.has(to) && runtime.finishedAt === null) {
    runtime.finishedAt = now;
  }
  return true;
}
