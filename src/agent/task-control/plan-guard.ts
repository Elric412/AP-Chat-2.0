/**
 * Plan Guard — validate a model-visible plan before it becomes executable.
 *
 * `parsePlanSteps` repairs formatting; it does not understand the graph. This
 * guard runs the same compiler the control plane uses, so a plan the runtime
 * will execute is rejected for the same reasons the engine would reject it:
 * a dependency cycle, an unknown dependency, an unsupported capability, or
 * more tasks than the engine is allowed to schedule.
 *
 * It is deliberately a pure function over `PlanStep[]`: the browser tool
 * executor, the server tool executor, the durable task runtime and the Swarm
 * adapter all call the same guard, so they cannot disagree about what a valid
 * plan is.
 */

import { normalizePlanStatus, type PlanStep } from '../../types/plan';
import { compilePlan, type CompileOptions } from './compiler';
import type { PlanIssue } from './types';

export interface GuardedPlan {
  ok: boolean;
  /** The plan with compiler-normalised dependencies, in the author's order. */
  steps: PlanStep[];
  issues: PlanIssue[];
  /** Warnings are informational; errors reject the whole plan. */
  notes: string[];
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function planList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Validate a plan and return it with the compiler's dependency set.
 *
 * `raw` is normally `PlanStep[]`. A raw contract list is accepted too, because
 * the Swarm and benchmark paths already speak that shape; the returned `steps`
 * are always the UI shape.
 */
export function guardPlan(raw: unknown, options: CompileOptions = {}): GuardedPlan {
  const compiled = compilePlan(raw, options);
  if (!compiled.ok) {
    return {
      ok: false,
      steps: [],
      issues: compiled.issues,
      notes: [],
      error: compiled.issues
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.message)
        .join(' '),
    };
  }

  const byId = new Map(compiled.tasks.map((task) => [task.id, task]));
  const steps: PlanStep[] = [];
  for (const entry of planList(raw)) {
    if (!isRecord(entry)) continue;
    const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
    const task = byId.get(rawId);
    if (!task) continue;
    steps.push({
      id: task.id,
      title: task.title,
      status: normalizePlanStatus(entry.status),
      ...(task.dependsOn.length > 0 ? { dependsOn: [...task.dependsOn] } : {}),
    });
    byId.delete(rawId);
  }

  // A caller that passed contracts rather than PlanSteps still gets a usable
  // order; the compiler's topological order is the right one there.
  if (steps.length === 0) {
    const taskById = new Map(compiled.tasks.map((task) => [task.id, task]));
    for (const id of compiled.order) {
      const task = taskById.get(id);
      if (!task) continue;
      steps.push({
        id: task.id,
        title: task.title,
        status: 'pending',
        ...(task.dependsOn.length > 0 ? { dependsOn: [...task.dependsOn] } : {}),
      });
    }
  }

  const notes = compiled.issues
    .filter((issue) => issue.severity === 'warning')
    .map((issue) => issue.message);

  return { ok: true, steps, issues: compiled.issues, notes };
}
