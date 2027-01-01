/**
 * Task Scheduler — dependency-aware readiness, as a pure function.
 *
 * The scheduler decides; the controller owns state. Keeping this pure means the
 * scheduling decision can be tested and explained without an execution engine,
 * and a scheduling bug cannot corrupt a task's state. A task is ready only when
 * every dependency has succeeded; a task depending on a failed or blocked task
 * is reported as blocked, so independent branches keep running.
 */

import type { CompiledTask, TaskStage } from './types';

export interface ScheduleInput {
  plan: readonly CompiledTask[];
  /** Current stage of each task, keyed by id. */
  stages: ReadonlyMap<string, TaskStage>;
  /** Bounded concurrency: how many tasks may run at once. */
  concurrency?: number;
  /** Tasks that are waiting for user approval are not scheduled. */
  awaitingApproval?: ReadonlySet<string>;
}

export interface ScheduleDecision {
  /** Tasks that may start now, in execution order. */
  startable: string[];
  /** The single task the controller should start next, if any. */
  next: string | null;
  running: string[];
  waiting: string[];
  /** Tasks whose dependencies failed or were blocked; they can never start. */
  blocked: string[];
  /** Tasks whose dependencies are still running. */
  pendingDependencies: string[];
  /** Human-readable reasons, for diagnostics and tests. */
  reasons: Record<string, string>;
  /** Free concurrency slots, after the tasks already running. */
  freeSlots: number;
}

const FAILED_DEPENDENCY_STAGES: ReadonlySet<TaskStage> = new Set(['failed', 'blocked', 'cancelled', 'skipped']);

export function schedule(input: ScheduleInput): ScheduleDecision {
  const concurrency = Math.max(1, input.concurrency ?? 1);
  const byId = new Map(input.plan.map((task) => [task.id, task]));
  const running = input.plan
    .filter((task) => {
      const stage = input.stages.get(task.id);
      return stage === 'running' || stage === 'retrying' || stage === 'verifying';
    })
    .map((task) => task.id);
  const waiting = input.plan
    .filter((task) => input.stages.get(task.id) === 'waiting')
    .map((task) => task.id);
  const freeSlots = Math.max(0, concurrency - running.length);

  const startable: string[] = [];
  const blocked: string[] = [];
  const pendingDependencies: string[] = [];
  const reasons: Record<string, string> = {};

  for (const task of input.plan) {
    const stage = input.stages.get(task.id) ?? 'pending';
    if (stage !== 'pending' && stage !== 'ready') {
      reasons[task.id] = `Task is ${stage}.`;
      continue;
    }
    if (input.awaitingApproval?.has(task.id)) {
      reasons[task.id] = 'Task is waiting for approval.';
      continue;
    }
    const unmet: string[] = [];
    const failed: string[] = [];
    for (const dependency of task.dependsOn) {
      const dependencyStage = input.stages.get(dependency) ?? 'pending';
      if (FAILED_DEPENDENCY_STAGES.has(dependencyStage)) failed.push(dependency);
      else if (dependencyStage !== 'succeeded') unmet.push(dependency);
    }
    if (failed.length > 0) {
      blocked.push(task.id);
      reasons[task.id] = `Task depends on ${failed.join(', ')}, which did not succeed.`;
      continue;
    }
    if (unmet.length > 0) {
      pendingDependencies.push(task.id);
      reasons[task.id] = `Task waits for ${unmet.join(', ')}.`;
      continue;
    }
    if (byId.get(task.id) === undefined) continue;
    startable.push(task.id);
  }

  // The plan is already in topological order with priority applied by the
  // compiler, so stable sorting by `order` keeps the caller's priority intent.
  startable.sort((left, right) => (byId.get(left)?.order ?? 0) - (byId.get(right)?.order ?? 0));
  const next = freeSlots > 0 ? startable[0] ?? null : null;

  return {
    startable: freeSlots > 0 ? startable : [],
    next,
    running,
    waiting,
    blocked,
    pendingDependencies,
    reasons,
    freeSlots,
  };
}
