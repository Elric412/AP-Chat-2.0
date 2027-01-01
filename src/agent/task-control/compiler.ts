/**
 * Plan Compiler — validate and normalise proposed task contracts.
 *
 * The compiler is the only place a plan is allowed to become executable. It
 * checks what a model is bad at checking itself: unknown dependencies,
 * cycles, duplicate ids, missing success criteria, unsupported capabilities and
 * unbounded budgets. A plan that cannot be executed as written is rejected
 * before any work starts, instead of failing halfway through a run.
 */

import {
  MAX_TASKS,
  type CompiledPlan,
  type CompiledTask,
  type PlanIssue,
  type TaskBudget,
  type TaskCapability,
  type TaskContract,
  type TaskRetryPolicy,
  type RecoveryStrategy,
} from './types';

export interface CompileOptions {
  /** Maximum number of tasks the plan may contain. */
  maxTasks?: number;
  /** Capabilities this run actually has. */
  capabilities?: readonly TaskCapability[];
  /**
   * Whether a task without success criteria is an error. Model-authored plans
   * carry none by default, so it is a warning there: the runtime falls back
   * to its own evidence rule, which is stricter, not looser.
   */
  requireSuccessCriteria?: boolean;
}

const SUPPORTED_CAPABILITIES: readonly TaskCapability[] = ['web_search', 'code', 'files', 'research', 'delegate'];
const SUPPORTED_STRATEGIES: readonly RecoveryStrategy[] = ['retry', 'alternative', 'delegate', 'remediate'];

const DEFAULT_BUDGET: TaskBudget = {
  maxAttempts: 3,
  maxToolCalls: 40,
  timeoutMs: 10 * 60_000,
};

const DEFAULT_RETRY_POLICY: TaskRetryPolicy = {
  maxRetries: 1,
  allowedStrategies: ['retry', 'alternative'],
};

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function trimString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function stringList(value: unknown, max: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const text = trimString(entry, maxLength);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeBudget(raw: TaskContract['budget']): { budget: TaskBudget; clamped: boolean } {
  let clamped = false;
  const clamp = (value: unknown, fallback: number, min: number, max: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    const rounded = Math.round(value);
    const bounded = Math.min(max, Math.max(min, rounded));
    if (bounded !== rounded) clamped = true;
    return bounded;
  };
  const budget: TaskBudget = {
    maxAttempts: clamp(raw?.maxAttempts, DEFAULT_BUDGET.maxAttempts, 1, 5),
    maxToolCalls: clamp(raw?.maxToolCalls, DEFAULT_BUDGET.maxToolCalls, 1, 200),
    timeoutMs: clamp(raw?.timeoutMs, DEFAULT_BUDGET.timeoutMs, 1_000, 60 * 60_000),
    ...(typeof raw?.maxTokens === 'number' && Number.isFinite(raw.maxTokens)
      ? { maxTokens: clamp(raw.maxTokens, 8_000, 100, 200_000) }
      : {}),
  };
  return { budget, clamped };
}

function normalizeRetryPolicy(raw: TaskContract['retryPolicy']): TaskRetryPolicy {
  const allowed = (Array.isArray(raw?.allowedStrategies) ? raw.allowedStrategies : [])
    .filter((strategy): strategy is RecoveryStrategy =>
      SUPPORTED_STRATEGIES.includes(strategy as RecoveryStrategy));
  return {
    maxRetries: typeof raw?.maxRetries === 'number' && Number.isFinite(raw.maxRetries)
      ? Math.min(3, Math.max(0, Math.round(raw.maxRetries)))
      : DEFAULT_RETRY_POLICY.maxRetries,
    allowedStrategies: allowed.length > 0 ? [...new Set(allowed)] : [...DEFAULT_RETRY_POLICY.allowedStrategies],
  };
}

function findCycle(tasks: readonly CompiledTask[]): string[] | null {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const done = new Set<string>();

  const walk = (id: string, stack: string[]): string[] | null => {
    if (visiting.has(id)) return [...stack.slice(stack.indexOf(id)), id];
    if (done.has(id)) return null;
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      const cycle = walk(dependency, [...stack, id]);
      if (cycle) return cycle;
    }
    visiting.delete(id);
    done.add(id);
    return null;
  };

  for (const task of tasks) {
    const cycle = walk(task.id, []);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Compile proposed contracts into an executable plan.
 *
 * Errors reject the whole plan (nothing is half-adopted); warnings travel with
 * the accepted plan so the caller can surface them.
 */
export function compilePlan(raw: unknown, options: CompileOptions = {}): CompiledPlan {
  const issues: PlanIssue[] = [];
  const maxTasks = Math.min(MAX_TASKS, Math.max(1, options.maxTasks ?? MAX_TASKS));
  const supported = options.capabilities ?? SUPPORTED_CAPABILITIES;

  if (raw === null || raw === undefined) {
    return { ok: false, issues: [{ code: 'empty-plan', severity: 'error', message: 'A plan needs at least one task.' }] };
  }
  // Models sometimes send the array as a JSON string; parsing it is safe because
  // the result is validated below, and rejecting it costs a whole turn.
  let list: unknown = raw;
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      list = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, issues: [{ code: 'empty-plan', severity: 'error', message: '`steps` must be an array of task contracts.' }] };
    }
  }
  if (!Array.isArray(list)) {
    return { ok: false, issues: [{ code: 'empty-plan', severity: 'error', message: '`steps` must be an array of task contracts.' }] };
  }
  if (list.length === 0) {
    return { ok: false, issues: [{ code: 'empty-plan', severity: 'error', message: 'A plan needs at least one task.' }] };
  }
  if (list.length > maxTasks) {
    return {
      ok: false,
      issues: [{
        code: 'too-many-tasks',
        severity: 'error',
        message: `A plan has at most ${maxTasks} tasks; got ${list.length}.`,
      }],
    };
  }

  const tasks: CompiledTask[] = [];
  const ids = new Set<string>();

  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!entry || typeof entry !== 'object') {
      return { ok: false, issues: [{ code: 'missing-objective', severity: 'error', message: `Task ${index + 1} must be an object.` }] };
    }
    const record = entry as Record<string, unknown>;
    const title = trimString(record.title, 200);
    const objective = trimString(record.objective, 2_000) || title;
    if (!objective) {
      return { ok: false, issues: [{ code: 'missing-objective', severity: 'error', message: `Task ${index + 1} needs a title or objective.` }] };
    }
    const rawId = trimString(record.id, 64);
    if (rawId && !ID_RE.test(rawId)) {
      issues.push({
        code: 'duplicate-id',
        severity: 'warning',
        message: `Task ${index + 1}'s id "${rawId}" is not a usable id (letters, digits, dot, colon, dash, underscore; max 64), so a slug of its title is used instead.`,
      });
    }
    const id = rawId && ID_RE.test(rawId)
      ? rawId
      : title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || `task-${index + 1}`;
    if (ids.has(id)) {
      return {
        ok: false,
        issues: [{ code: 'duplicate-id', severity: 'error', taskId: id, message: `Duplicate task id "${id}"; every task needs a distinct id so progress updates in place.` }],
      };
    }
    ids.add(id);

    const capabilities = stringList(record.capabilities, 5, 40)
      .filter((capability): capability is TaskCapability => SUPPORTED_CAPABILITIES.includes(capability as TaskCapability));
    for (const capability of stringList(record.capabilities, 5, 40)) {
      if (!SUPPORTED_CAPABILITIES.includes(capability as TaskCapability)) {
        return {
          ok: false,
          issues: [{ code: 'unsupported-capability', severity: 'error', taskId: id, message: `Task "${id}" requires an unsupported capability "${capability}".` }],
        };
      }
      if (!supported.includes(capability as TaskCapability)) {
        return {
          ok: false,
          issues: [{ code: 'unsupported-capability', severity: 'error', taskId: id, message: `Task "${id}" requires "${capability}", which this run was not granted.` }],
        };
      }
    }

    const successCriteria = stringList(record.successCriteria, 6, 300);
    if (successCriteria.length === 0) {
      issues.push({
        code: 'missing-success-criteria',
        severity: options.requireSuccessCriteria ? 'error' : 'warning',
        taskId: id,
        message: `Task "${id}" has no success criteria; the runtime falls back to its evidence rule for it.`,
      });
    }

    const priority = typeof record.priority === 'number' && Number.isFinite(record.priority)
      ? Math.round(record.priority)
      : 0;
    if (typeof record.priority !== 'undefined' && typeof record.priority !== 'number') {
      issues.push({ code: 'invalid-priority', severity: 'warning', taskId: id, message: `Task "${id}"'s priority was not a number; 0 was used.` });
    }

    const { budget, clamped } = normalizeBudget(record.budget as TaskContract['budget']);
    if (clamped) {
      issues.push({ code: 'budget-clamped', severity: 'warning', taskId: id, message: `Task "${id}"'s budget was clamped to the supported range.` });
    }

    tasks.push({
      id,
      title: title || objective.slice(0, 120),
      objective,
      instructions: trimString(record.instructions, 4_000),
      dependsOn: stringList(record.dependsOn, 8, 64).filter((dependency) => {
        if (dependency === id) {
          issues.push({ code: 'self-dependency', severity: 'warning', taskId: id, message: `Task "${id}" depends on itself; the dependency was dropped.` });
          return false;
        }
        return true;
      }),
      capabilities: [...new Set(capabilities)],
      expectedOutputs: stringList(record.expectedOutputs, 6, 200),
      successCriteria,
      constraints: stringList(record.constraints, 6, 200),
      priority,
      budget,
      retryPolicy: normalizeRetryPolicy(record.retryPolicy as TaskContract['retryPolicy']),
      depth: 0,
      order: 0,
    });
  }

  if (issues.some((issue) => issue.severity === 'error')) return { ok: false, issues };

  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) {
        return {
          ok: false,
          issues: [{
            code: 'unknown-dependency',
            severity: 'error',
            taskId: task.id,
            message: `Task "${task.id}" depends on "${dependency}", which is not part of the plan.`,
          }],
        };
      }
    }
  }

  const cycle = findCycle(tasks);
  if (cycle) {
    return {
      ok: false,
      issues: [{ code: 'cycle', severity: 'error', message: `The plan has a dependency cycle: ${cycle.join(' → ')}.` }],
    };
  }

  // Deterministic topological order: dependency count first, then priority, then
  // author order. The same input always produces the same plan.
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const remaining = new Set(tasks.map((task) => task.id));
  const order: string[] = [];
  while (remaining.size > 0) {
    const candidates = [...remaining]
      .filter((id) => (byId.get(id)?.dependsOn ?? []).every((dependency) => !remaining.has(dependency)))
      .sort((left, right) => {
        const a = byId.get(left)!;
        const b = byId.get(right)!;
        if (b.priority !== a.priority) return b.priority - a.priority;
        return a.order - b.order;
      });
    const next = candidates[0];
    if (!next) break;
    remaining.delete(next);
    order.push(next);
  }

  for (let index = 0; index < order.length; index += 1) {
    const task = byId.get(order[index]!)!;
    task.order = index;
    task.depth = task.dependsOn.reduce(
      (depth, dependency) => Math.max(depth, (byId.get(dependency)?.depth ?? 0) + 1),
      0,
    );
  }

  return { ok: true, tasks: order.map((id) => byId.get(id)!), order, issues };
}
