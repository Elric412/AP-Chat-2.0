import type { TaskNode, TaskStatus } from '../types/swarm/task-graph';

export const VALID_TASK_TRANSITIONS: Record<
  TaskStatus,
  readonly TaskStatus[]
> = {
  pending: ['ready', 'running', 'blocked', 'cancelled', 'skipped', 'done', 'succeeded', 'failed'],
  ready: ['running', 'blocked', 'cancelled', 'skipped', 'done', 'succeeded', 'failed'],
  running: ['succeeded', 'done', 'failed', 'retrying', 'waiting', 'cancelled'],
  waiting: ['running', 'cancelled', 'failed', 'blocked'],
  retrying: ['running', 'cancelled', 'failed'],
  succeeded: ['ready', 'retrying'],
  done: ['ready', 'retrying'],
  failed: ['ready', 'retrying', 'cancelled'],
  blocked: ['ready', 'cancelled', 'skipped'],
  cancelled: ['ready', 'retrying'],
  skipped: ['ready'],
};

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'succeeded',
  'done',
  'failed',
  'blocked',
  'cancelled',
  'skipped',
]);

export function canTransitionTask(
  from: TaskStatus,
  to: TaskStatus,
): boolean {
  if (from === to) return true;
  if ((from === 'succeeded' && to === 'done') || (from === 'done' && to === 'succeeded')) {
    return true;
  }
  const allowed = VALID_TASK_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionTaskNode(
  node: TaskNode,
  to: TaskStatus,
  now = Date.now(),
): boolean {
  if (node.status === to) return true;
  if (!canTransitionTask(node.status, to)) {
    return false;
  }

  node.status = to;

  if ((to === 'running' || to === 'retrying') && node.startedAt === null) {
    node.startedAt = now;
  }

  if (to === 'ready' || to === 'retrying') {
    node.finishedAt = null;
  } else if (TERMINAL_TASK_STATUSES.has(to) && node.finishedAt === null) {
    node.finishedAt = now;
  }

  return true;
}
