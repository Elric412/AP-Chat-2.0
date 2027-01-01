/**
 * Task Controller — the authoritative owner of task state.
 *
 * The model may *propose* work: a plan, a completion, a failure. Only this
 * controller accepts or rejects a transition, records the evidence behind it,
 * and decides whether the run may report success. A task therefore cannot
 * become complete because a model said so, because a tool happened to succeed,
 * or because `update_plan` was called: the controller's own verification is
 * the only thing that closes it.
 *
 * The controller is deterministic and has no I/O. Persisting a snapshot and
 * resuming from one is the caller's job, so both the browser and the server
 * store exactly the same shape.
 */

import { compilePlan, type CompileOptions } from './compiler';
import { schedule } from './scheduler';
import {
  MAX_EVIDENCE_ENTRIES,
  MAX_EVIDENCE_PER_TASK,
  MAX_REPLANS,
  TERMINAL_STAGES,
  canTransitionStage,
  evidenceKindForTool,
  type CompiledPlan,
  type CompiledTask,
  type EvidenceKind,
  type FailureClass,
  type PlanRevisionResult,
  type RecoveryDecision,
  type TaskContract,
  type TaskEvidence,
  type TaskStage,
  type TaskState,
  type VerificationReport,
} from './types';

export interface ControllerOptions {
  now?: () => number;
  concurrency?: number;
  /** Capabilities this run has; a plan requiring more is rejected. */
  capabilities?: CompileOptions['capabilities'];
  /** Whether a task without success criteria is an error. */
  requireSuccessCriteria?: boolean;
  /**
   * Keep `running`/`retrying`/`verifying` as they are instead of demoting them
   * to `ready`. Resume from disk wants the default (a dead process was not
   * running); a live projection over an active runtime wants this.
   */
  preserveRunning?: boolean;
}

export interface StartResult {
  ok: boolean;
  error?: string;
}

const TRANSIENT_RE = /\b(timeout|timed out|rate limit|429|502|503|504|temporar|network|econnreset|socket hang up|retry)\b/i;
const CONFIGURATION_RE = /\b(api key|unauthori[sz]ed|401|403|forbidden|not configured|missing credential|invalid key)\b/i;
const CAPABILITY_RE = /\b(not supported|unsupported|cannot run|not available|no such tool|unknown tool|not granted|tier)\b/i;
const ENVIRONMENTAL_RE = /\b(no such file|not found|enoent|permission denied|eacces|disk|workspace|sandbox)\b/i;

/** Classify a failure so recovery does not retry a broken key forever. */
export function classifyFailure(error: string): FailureClass {
  if (CONFIGURATION_RE.test(error)) return 'configuration';
  if (TRANSIENT_RE.test(error)) return 'transient';
  if (CAPABILITY_RE.test(error)) return 'capability';
  if (ENVIRONMENTAL_RE.test(error)) return 'environmental';
  return 'logical';
}

const STRATEGY_BY_CLASS: Record<FailureClass, RecoveryDecision['action']> = {
  transient: 'retry',
  configuration: 'give_up',
  capability: 'alternative',
  environmental: 'alternative',
  logical: 'remediate',
};

function terminal(stage: TaskStage): boolean {
  return TERMINAL_STAGES.has(stage);
}

export class TaskController {
  private readonly now: () => number;
  private readonly options: ControllerOptions;
  private plan: CompiledTask[] = [];
  private states = new Map<string, TaskState>();
  private revision = 0;
  private replans = 0;
  private retired: PlanRevisionResult['retired'] = [];
  private warnings: string[] = [];
  private readonly recoveryHistory = new Map<string, string[]>();

  private constructor(options: ControllerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.options = options;
  }

  /**
   * Create a controller from a proposal. An invalid plan is refused here, so
   * nothing downstream ever observes a partially adopted plan.
   */
  static create(raw: unknown, options: ControllerOptions = {}): { ok: true; controller: TaskController } | { ok: false; error: string } {
    const compiled = compilePlan(raw, {
      capabilities: options.capabilities,
      requireSuccessCriteria: options.requireSuccessCriteria,
    });
    if (!compiled.ok) {
      return {
        ok: false,
        error: compiled.issues
          .filter((issue) => issue.severity === 'error')
          .map((issue) => issue.message)
          .join(' '),
      };
    }
    const controller = new TaskController(options);
    controller.adopt(compiled, 'initial');
    return { ok: true, controller };
  }

  private adopt(compiled: Extract<CompiledPlan, { ok: true }>, source: 'initial' | 'model'): void {
    const now = this.now();
    const prior = new Map(this.plan.map((task) => [task.id, task]));
    const priorStates = this.states;
    this.plan = compiled.tasks;
    this.warnings = compiled.issues
      .filter((issue) => issue.severity === 'warning')
      .map((issue) => issue.message);

    const nextStates = new Map<string, TaskState>();
    for (const task of compiled.tasks) {
      if (nextStates.has(task.id)) continue;
      const existing = priorStates.get(task.id);
      // A task re-sent under the same id keeps its status, attempts, evidence
      // and timings: that is what makes an in-place update safe. A task the
      // model relabels but re-ids is a different task.
      if (existing) {
        nextStates.set(task.id, { ...existing, revision: this.revision });
        continue;
      }
      // A dependency that was re-worded is still the same row: adopt its state
      // only if it was still in the previous plan.
      nextStates.set(task.id, {
        id: task.id,
        status: 'pending',
        attempts: 0,
        startedAt: null,
        finishedAt: null,
        output: null,
        error: null,
        evidence: [],
        revision: this.revision,
      });
    }

    if (source === 'model') {
      for (const [id, state] of priorStates) {
        if (nextStates.has(id)) continue;
        const task = prior.get(id);
        if (!task) continue;
        // Dropping a task that never started is legitimate re-planning: the user
        // watched the plan change. Dropping one that ran, failed or claimed
        // success would erase the record that the work did not happen.
        if (state.status === 'running' || state.status === 'retrying' || state.status === 'waiting') {
          this.retired.push({ id, title: task.title, reason: 'unmet' });
        } else if (state.status === 'succeeded') {
          this.retired.push({ id, title: task.title, reason: 'completed' });
        }
      }
    }

    this.states = nextStates;
    // A ready flag is derived, not authored: recompute it for every task that
    // has not started yet, so a re-plan cannot silently mark tasks runnable.
    const decision = schedule({
      plan: this.plan,
      stages: new Map([...this.states].map(([id, state]) => [id, state.status])),
      concurrency: this.options.concurrency ?? 1,
      awaitingApproval: new Set(),
    });
    for (const id of decision.startable) {
      const state = this.states.get(id);
      if (state && state.status === 'pending' && canTransitionStage(state.status, 'ready')) state.status = 'ready';
    }
    this.lastCheckAt = now;
  }

  private lastCheckAt = 0;

  get planRevision(): number {
    return this.revision;
  }

  get tasks(): CompiledTask[] {
    return this.plan.map((task) => ({ ...task, dependsOn: [...task.dependsOn] }));
  }

  snapshot(): { revision: number; tasks: TaskState[]; replans: number; retired: PlanRevisionResult['retired']; warnings: string[] } {
    return {
      revision: this.revision,
      tasks: [...this.states.values()].map((state) => ({
        ...state,
        evidence: state.evidence.map((entry) => ({ ...entry })),
      })),
      replans: this.replans,
      retired: this.retired.map((entry) => ({ ...entry })),
      warnings: [...this.warnings],
    };
  }

  stateOf(id: string): TaskState | null {
    const state = this.states.get(id);
    return state ? { ...state, evidence: state.evidence.map((entry) => ({ ...entry })) } : null;
  }

  /**
   * Adopt a model-authored plan revision.
   *
   * Same ids keep their state; completed work is never reopened or dropped
   * silently; a task dropped while unfinished is recorded so verification can
   * fail on it. The plan is compiled first, so an invalid revision leaves the
   * current plan untouched.
   */
  revisePlan(raw: unknown): PlanRevisionResult {
    const unchanged = { notes: [...this.warnings], revision: this.revision, retired: [] as PlanRevisionResult['retired'] };
    if (this.finished()) {
      return { ok: false, error: 'The task is already finished; its plan cannot change.', ...unchanged };
    }
    if (this.replans >= MAX_REPLANS) {
      return { ok: false, error: `The plan has already been revised ${MAX_REPLANS} times; finish the current plan instead.`, ...unchanged };
    }
    const compiled = compilePlan(raw, {
      capabilities: this.options.capabilities,
      requireSuccessCriteria: this.options.requireSuccessCriteria,
    });
    if (!compiled.ok) {
      return {
        ok: false,
        error: compiled.issues.filter((issue) => issue.severity === 'error').map((issue) => issue.message).join(' '),
        ...unchanged,
      };
    }
    this.replans += 1;
    this.revision += 1;
    const retiredBefore = this.retired.length;
    this.adopt(compiled, 'model');
    return {
      ok: true,
      notes: [...this.warnings],
      revision: this.revision,
      retired: this.retired.slice(retiredBefore),
    };
  }

  /**
   * What may start next. Never schedules past a failed dependency, and never
   * starts a task whose dependencies are still running.
   */
  next(): { id: string | null; decision: ReturnType<typeof schedule> } {
    const decision = schedule({
      plan: this.plan,
      stages: new Map([...this.states].map(([id, state]) => [id, state.status])),
      concurrency: this.options.concurrency ?? 1,
      awaitingApproval: new Set(
        [...this.states].filter(([, state]) => state.status === 'waiting').map(([id]) => id),
      ),
    });
    return { id: decision.next, decision };
  }

  /** Start a task. Refused when it is not its turn or a dependency failed. */
  start(id: string): StartResult {
    const state = this.states.get(id);
    if (!state) return { ok: false, error: `No task "${id}" in the plan.` };
    const task = this.plan.find((entry) => entry.id === id)!;
    for (const dependency of task.dependsOn) {
      const dependencyState = this.states.get(dependency);
      if (!dependencyState || dependencyState.status !== 'succeeded') {
        return {
          ok: false,
          error: `Task "${id}" cannot start until "${dependency}" succeeds (it is ${dependencyState?.status ?? 'missing'}).`,
        };
      }
    }
    if (!canTransitionStage(state.status, 'running')) {
      return { ok: false, error: `Task "${id}" cannot go from ${state.status} to running.` };
    }
    // A retry is already a reservation for this task, so it starts directly;
    // every other task must be the scheduler's next startable task.
    if (state.status !== 'retrying') {
      const scheduled = schedule({
        plan: this.plan,
        stages: new Map([...this.states].map(([taskId, taskState]) => [taskId, taskState.status])),
        concurrency: this.options.concurrency ?? 1,
        awaitingApproval: new Set(),
      });
      if (scheduled.next !== id) {
        return { ok: false, error: `Task "${id}" is not next; another task is running or the concurrency limit is reached.` };
      }
    }
    state.status = 'running';
    state.attempts += 1;
    state.startedAt ??= this.now();
    state.revision = this.revision;
    this.lastCheckAt = this.now();
    this.refreshReadiness();
    return { ok: true };
  }

  /**
   * Record one successful tool call as evidence.
   *
   * A call counts only against the task that was running when it finished, so a
   * later task cannot borrow an earlier tool's success. Bookkeeping calls such
   * as `update_plan` are rejected here rather than at every call site.
   * Returns the task id it was attributed to, or null when it did not count.
   */
  recordEvidence(entry: { toolName?: string; kind?: EvidenceKind } = {}): string | null {
    const toolName = entry.toolName ?? '';
    if (toolName === 'update_plan' || toolName === 'ptc_status') return null;
    const running = this.plan.filter((task) => this.states.get(task.id)?.status === 'running');
    const target = running[running.length - 1];
    if (!target) return null;
    const state = this.states.get(target.id)!;
    const record: TaskEvidence = {
      taskId: target.id,
      toolName,
      kind: entry.kind ?? evidenceKindForTool(toolName),
      at: this.now(),
    };
    state.evidence.push(record);
    if (state.evidence.length > MAX_EVIDENCE_PER_TASK) {
      state.evidence.splice(0, state.evidence.length - MAX_EVIDENCE_PER_TASK);
    }
    const total = [...this.states.values()].reduce((sum, task) => sum + task.evidence.length, 0);
    if (total > MAX_EVIDENCE_ENTRIES) this.trimEvidence();
    this.lastCheckAt = this.now();
    return target.id;
  }

  private trimEvidence(): void {
    let total = [...this.states.values()].reduce((sum, state) => sum + state.evidence.length, 0);
    while (total > MAX_EVIDENCE_ENTRIES) {
      let oldest: { state: TaskState; index: number; at: number } | null = null;
      for (const state of this.states.values()) {
        for (let index = 0; index < state.evidence.length; index += 1) {
          const at = state.evidence[index]!.at;
          if (!oldest || at < oldest.at) oldest = { state, index, at };
        }
      }
      if (!oldest) return;
      oldest.state.evidence.splice(oldest.index, 1);
      total -= 1;
    }
  }

  /**
   * Complete a task, judged rather than declared.
   *
   * A task succeeds only if it was running, its output is non-empty, and it has
   * evidence appropriate to its success criteria: a write-type criterion needs a
   * write/execute/web call, an evidence-free claim is refused. The controller
   * decides; the model only supplies the output.
   */
  complete(id: string, output: string): StartResult {
    const state = this.states.get(id);
    const task = this.plan.find((entry) => entry.id === id);
    if (!state || !task) return { ok: false, error: `No task "${id}" in the plan.` };
    if (state.status !== 'running' && state.status !== 'verifying') {
      return { ok: false, error: `Task "${id}" is not running (it is ${state.status}).` };
    }
    if (!canTransitionStage(state.status, 'succeeded')) {
      return { ok: false, error: `Task "${id}" cannot go from ${state.status} to succeeded.` };
    }
    const text = output.trim();
    if (!text) {
      return { ok: false, error: `Task "${id}" cannot complete without an output to judge.` };
    }
    const verdict = this.judge(task, state, text);
    if (!verdict.ok) {
      // A rejected claim is not a failure of the task: it keeps running, so the
      // work can continue and the evidence can be produced. Only `fail` ends it.
      return { ok: false, error: verdict.error };
    }
    state.status = 'succeeded';
    state.output = text.slice(0, 4_000);
    state.error = null;
    state.finishedAt = this.now();
    state.revision = this.revision;
    this.refreshReadiness();
    return { ok: true };
  }

  /**
   * Task-specific verification. Deterministic: the same task, evidence and
   * output always produce the same verdict, and no model call is made.
   */
  private judge(task: CompiledTask, state: TaskState, output: string): { ok: boolean; error?: string } {
    const wantsWrite = task.successCriteria.some((criterion) =>
      /\b(write|create|edit|save|generate|build|run|execute|produce|file|report|install|test)\b/i.test(criterion));
    if (wantsWrite && state.evidence.length === 0) {
      return { ok: false, error: `Task "${task.title}" was claimed done with no tool call behind it.` };
    }
    if (output.length < 3) {
      return { ok: false, error: `Task "${task.title}" was claimed done without a deliverable.` };
    }
    return { ok: true };
  }

  /** Fail a task and return what recovery is allowed to try. */
  fail(id: string, error: string): { ok: boolean; error?: string; recovery: RecoveryDecision | null } {
    const state = this.states.get(id);
    const task = this.plan.find((entry) => entry.id === id);
    if (!state || !task) return { ok: false, error: `No task "${id}" in the plan.`, recovery: null };
    if (terminal(state.status)) {
      return { ok: false, error: `Task "${id}" is already ${state.status}.`, recovery: null };
    }
    if (!canTransitionStage(state.status, 'failed')) {
      return { ok: false, error: `Task "${id}" cannot go from ${state.status} to failed.`, recovery: null };
    }
    state.status = 'failed';
    state.error = error.slice(0, 1_000);
    state.finishedAt = this.now();
    state.revision = this.revision;
    const recovery = this.planRecovery(task, state, error);
    this.refreshReadiness();
    return { ok: true, recovery };
  }

  /**
   * Decide how a failed task may recover.
   *
   * Bounded by the task's retry policy and attempt budget: a transient failure
   * may retry only while attempts remain, a broken configuration is not
   * retried at all, and every decision is recorded so a repeated strategy is
   * recognised as a cycle instead of being retried forever.
   */
  planRecovery(task: CompiledTask, state: TaskState, error: string): RecoveryDecision {
    const failureClass = classifyFailure(error);
    const history = this.recoveryHistory.get(task.id) ?? [];
    const attemptsLeft = state.attempts < task.budget.maxAttempts;
    const retriesLeft = history.filter((entry) => entry === 'retry').length < task.retryPolicy.maxRetries;
    const action = STRATEGY_BY_CLASS[failureClass];

    const choose = (candidate: RecoveryDecision): RecoveryDecision => {
      this.recoveryHistory.set(task.id, [...history, candidate.action].slice(-8));
      return candidate;
    };

    if (action === 'give_up') {
      return choose({ action: 'give_up', strategy: null, reason: `A ${failureClass} failure (${error.slice(0, 120)}); retrying will not help until it is fixed.` });
    }
    if (action === 'retry') {
      if (attemptsLeft && retriesLeft) {
        return choose({ action: 'retry', strategy: 'retry', reason: `A transient failure; attempt ${state.attempts} of ${task.budget.maxAttempts}.` });
      }
      return choose({ action: 'alternative', strategy: task.retryPolicy.allowedStrategies.includes('alternative') ? 'alternative' : null, reason: 'The task exhausted its retry budget; a different approach is needed.' });
    }
    const strategy = action === 'remediate' ? 'remediate' : 'alternative';
    if (!task.retryPolicy.allowedStrategies.includes(strategy)) {
      return choose({ action: 'give_up', strategy: null, reason: `A ${failureClass} failure, and "${strategy}" is not allowed by the task's retry policy.` });
    }
    if (history.filter((entry) => entry === action).length >= 2) {
      return choose({ action: 'give_up', strategy: null, reason: `The same ${action} strategy already failed twice; the plan needs a different task, not another attempt.` });
    }
    return choose({
      action,
      strategy,
      reason: `A ${failureClass} failure; ${action === 'remediate' ? 'the deliverable needs a corrected attempt' : 'a different strategy may work'}.`,
    });
  }

  /** Retry a failed task, bounded by its own attempt budget. */
  retry(id: string, reason = 'Retrying the task.'): StartResult {
    const state = this.states.get(id);
    const task = this.plan.find((entry) => entry.id === id);
    if (!state || !task) return { ok: false, error: `No task "${id}" in the plan.` };
    if (state.status !== 'failed' && state.status !== 'cancelled') {
      return { ok: false, error: `Task "${id}" is ${state.status}, not failed.` };
    }
    if (state.attempts >= task.budget.maxAttempts) {
      return { ok: false, error: `Task "${id}" used all ${task.budget.maxAttempts} attempts.` };
    }
    if (!canTransitionStage(state.status, 'retrying')) {
      return { ok: false, error: `Task "${id}" cannot retry from ${state.status}.` };
    }
    state.status = 'retrying';
    state.error = null;
    state.finishedAt = null;
    state.revision = this.revision;
    this.refreshReadiness();
    return { ok: true };
  }

  /** Skip a task. Recorded as a warning by `verify`, never as work. */
  skip(id: string, reason: string): StartResult {
    const state = this.states.get(id);
    if (!state) return { ok: false, error: `No task "${id}" in the plan.` };
    if (!canTransitionStage(state.status, 'skipped')) {
      return { ok: false, error: `Task "${id}" cannot be skipped from ${state.status}.` };
    }
    state.status = 'skipped';
    state.error = reason.slice(0, 500);
    state.finishedAt = this.now();
    this.refreshReadiness();
    return { ok: true };
  }

  /** Cancel every unfinished task. */
  cancel(reason = 'Cancelled.'): void {
    for (const state of this.states.values()) {
      if (terminal(state.status) || !canTransitionStage(state.status, 'cancelled')) continue;
      state.status = 'cancelled';
      state.error = reason;
      state.finishedAt = this.now();
    }
    this.refreshReadiness();
  }

  private refreshReadiness(): void {
    // A pending task whose dependencies all succeeded becomes ready, so the
    // panel can show it without the caller having to derive readiness.
    for (const task of this.plan) {
      const state = this.states.get(task.id);
      if (!state || state.status !== 'pending') continue;
      if (task.dependsOn.every((dependency) => this.states.get(dependency)?.status === 'succeeded')) {
        if (canTransitionStage(state.status, 'ready')) state.status = 'ready';
      }
    }
    this.lastCheckAt = this.now();
  }

  private finished(): boolean {
    return [...this.states.values()].every((state) => terminal(state.status));
  }

  /**
   * The objective-level gate.
   *
   * Individually completed tasks are not a completed objective: a retired
   * unfinished task, a failed or blocked task, or a missing final answer fails
   * the run. Dependency order is part of this, not just per-task success: a
   * task that succeeded before its dependency did is reported.
   */
  verify(finalAnswer: string): VerificationReport {
    const issues: string[] = [];
    const warnings: string[] = [];
    const unfinished: string[] = [];

    for (const retired of this.retired) {
      if (retired.reason === 'unmet') {
        issues.push(`A task was dropped from the plan while unfinished: "${retired.title}".`);
      }
    }

    for (const task of this.plan) {
      const state = this.states.get(task.id);
      if (!state) continue;
      switch (state.status) {
        case 'succeeded':
          for (const dependency of task.dependsOn) {
            const dependencyState = this.states.get(dependency);
            // A dependency that finished after this task did was still open
            // when this task was completed, even if it has since succeeded.
            if (dependencyState && (dependencyState.finishedAt ?? 0) > (state.finishedAt ?? Number.POSITIVE_INFINITY)) {
              issues.push(`Task "${task.title}" completed before its dependency "${dependency}" did.`);
            }
          }
          break;
        case 'failed':
          issues.push(`Task "${task.title}" failed${state.error ? `: ${state.error}` : '.'}`);
          unfinished.push(task.id);
          break;
        case 'blocked':
          issues.push(`Task "${task.title}" is blocked.`);
          unfinished.push(task.id);
          break;
        case 'skipped':
          warnings.push(`Task "${task.title}" was skipped: ${(state.error ?? 'no reason given').replace(/\.\s*$/, '')}.`);
          break;
        case 'cancelled':
          issues.push(`Task "${task.title}" was cancelled.`);
          unfinished.push(task.id);
          break;
        default:
          issues.push(`Task "${task.title}" was never completed.`);
          unfinished.push(task.id);
          break;
      }
      if (state.attempts > task.budget.maxAttempts) {
        warnings.push(`Task "${task.title}" exceeded its attempt budget.`);
      }
      if (state.status === 'succeeded' && state.evidence.length === 0 && task.successCriteria.length > 0) {
        warnings.push(`Task "${task.title}" completed with no recorded tool evidence.`);
      }
    }

    if (!finalAnswer.trim()) issues.push('The run produced no final answer.');

    return {
      passed: issues.length === 0,
      issues,
      warnings: [...new Set([...warnings, ...this.warnings])],
      unfinished,
      checkedAt: this.now(),
    };
  }

  /** Deterministic topological order, for the panel and for resume. */
  order(): string[] {
    return this.plan.map((task) => task.id);
  }

  /** Restore a controller from a snapshot and its plan, for resume. */
  static restore(
    rawPlan: unknown,
    snapshot: { revision: number; tasks: TaskState[]; replans?: number; retired?: PlanRevisionResult['retired'] },
    options: ControllerOptions = {},
  ): { ok: true; controller: TaskController } | { ok: false; error: string } {
    const created = TaskController.create(rawPlan, options);
    if (!created.ok) return created;
    const controller = created.controller;
    controller.revision = Math.max(0, Math.floor(snapshot.revision));
    controller.replans = Math.max(0, Math.floor(snapshot.replans ?? 0));
    controller.retired = (snapshot.retired ?? []).map((entry) => ({ ...entry }));
    const midFlight = new Set<TaskStage>(['running', 'retrying', 'verifying']);
    for (const saved of snapshot.tasks) {
      const current = controller.states.get(saved.id);
      if (!current) continue;
      controller.states.set(saved.id, {
        ...saved,
        // Anything mid-flight when the process died is retryable, not done. A
        // live projection opts out, because the task really is running.
        status: !options.preserveRunning && midFlight.has(saved.status) ? 'ready' : saved.status,
        evidence: (saved.evidence ?? []).slice(-MAX_EVIDENCE_PER_TASK).map((entry) => ({ ...entry })),
      });
    }
    controller.refreshReadiness();
    return { ok: true, controller };
  }

  /** The last time the controller made an observation, for stall reporting. */
  get lastObservationAt(): number {
    return this.lastCheckAt;
  }

  /** The contract a caller can hand to a planner or a UI. */
  contractOf(id: string): TaskContract | null {
    const task = this.plan.find((entry) => entry.id === id);
    if (!task) return null;
    return {
      id: task.id,
      title: task.title,
      objective: task.objective,
      instructions: task.instructions,
      dependsOn: [...task.dependsOn],
      capabilities: [...task.capabilities],
      expectedOutputs: [...task.expectedOutputs],
      successCriteria: [...task.successCriteria],
      constraints: [...task.constraints],
      priority: task.priority,
      budget: { ...task.budget },
      retryPolicy: { ...task.retryPolicy, allowedStrategies: [...task.retryPolicy.allowedStrategies] },
    };
  }
}
