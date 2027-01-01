/**
 * Agent Task Runtime — durable, inspectable execution state for Agent Mode.
 *
 * The chat transcript is NOT the source of truth for what an agent is doing.
 * A task has a goal, an ordered plan of verifiable steps, checkpoints, tool
 * invocation accounting, and a final verification gate. A task can only be
 * marked `completed` when verification passes; otherwise it is `failed` and
 * the reasons are surfaced to the user.
 *
 * Deliberately deterministic: planning here is a small, evidence-driven
 * heuristic over the goal and granted capabilities. It does not call a model,
 * so it cannot hallucinate a plan or a completion.
 */

import { uuidv7 } from '../lib/uuid';
import { parsePlanSteps } from '../types/plan';
import { guardPlan } from './task-control/plan-guard';
import type { ToolInvocationRecord } from './types';

export type AgentTaskStatus =
  | 'planning'
  | 'running'
  | 'waiting_for_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const VALID_AGENT_TASK_TRANSITIONS: Record<
  AgentTaskStatus,
  readonly AgentTaskStatus[]
> = {
  planning: ['running', 'cancelled', 'failed'],
  running: ['waiting_for_approval', 'completed', 'failed', 'cancelled'],
  waiting_for_approval: ['running', 'cancelled', 'failed'],
  completed: [],
  failed: ['running'],
  cancelled: [],
};

export function canTransitionAgentTask(
  from: AgentTaskStatus,
  to: AgentTaskStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_AGENT_TASK_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export type AgentStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export const VALID_AGENT_STEP_TRANSITIONS: Record<
  AgentStepStatus,
  readonly AgentStepStatus[]
> = {
  pending: ['running', 'skipped', 'failed'],
  running: ['completed', 'failed', 'skipped', 'pending'],
  completed: [],
  failed: ['pending', 'running'],
  skipped: ['pending', 'running'],
};

export function canTransitionAgentStep(
  from: AgentStepStatus,
  to: AgentStepStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_AGENT_STEP_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export type AgentStepCapability = 'web_search' | 'code' | 'files';

export type AgentEvidenceKind = 'read' | 'write' | 'execute' | 'web' | 'other';

/**
 * One successful tool call that counted as work, with what it did and which
 * step was open when it finished.
 *
 * The step used to carry a single integer, so "this step has evidence" meant
 * nothing beyond "some call succeeded at some point": an unrelated read could
 * back a write step, and nothing could say what the evidence was. This is the
 * bounded ledger the gate's verdicts are read from.
 */
export interface AgentEvidence {
  toolName: string;
  kind: AgentEvidenceKind;
  /** The step that was `running` when the call finished, or null for none. */
  stepId: string | null;
  at: number;
}

/**
 * Tools that narrate or report state. A successful call to one of these is not
 * evidence that work happened, so it is rejected by the runtime rather than by
 * each run surface remembering to filter it out.
 */
export const BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set(['update_plan', 'ptc_status']);

/** Best-effort classification of a tool name, for reporting evidence by kind. */
export function evidenceKindFor(toolName: string): AgentEvidenceKind {
  const name = toolName.toLowerCase();
  if (/^(write|edit|create|apply|delete|move|mkdir|rename|patch)/.test(name)) return 'write';
  if (/^(run|exec|shell|terminal|code|bash|test|build|compile)/.test(name)) return 'execute';
  if (/^(web_search|search_web|fetch|read_url|browse|http)/.test(name)) return 'web';
  if (/^(read|list|glob|grep|search|inspect|find|open)/.test(name)) return 'read';
  return 'other';
}

/**
 * Who authored a step. This decides how the completion gate treats it:
 * `bootstrap` steps are the deterministic plan and are checked through
 * `requires`; `model` steps carry no capability contract, so they are checked
 * through evidence; `runtime` is the gate's own verification step, which only
 * `verify()` may close.
 */
export type AgentStepOrigin = 'bootstrap' | 'model' | 'runtime';

export interface AgentTaskStep {
  id: string;
  title: string;
  detail: string;
  status: AgentStepStatus;
  /**
   * Steps that must be completed before this one may start.
   *
   * The runtime enforces this rather than trusting plan order: a step whose
   * dependency has not completed is not started, and one reported completed
   * before its dependency fails verification. Absent means no dependency, so an
   * existing plan behaves exactly as it always has.
   */
  dependsOn?: string[];
  /** Defaults to `bootstrap` for tasks persisted before this field existed. */
  origin?: AgentStepOrigin;
  /**
   * Capabilities that can satisfy this step; any one of them is enough.
   *
   * A sandbox step used to require `code` only, so an agent that built the
   * deliverable with write_file/edit_file (`files`) never satisfied it and the
   * task failed verification after doing all the work. A step is about the
   * outcome, not about which tool produced it.
   */
  requires?: AgentStepCapability[];
  startedAt: number | null;
  finishedAt: number | null;
  result: string | null;
  error: string | null;
  /**
   * Successful tool calls observed while this step was running. A model step
   * that claims completion without any is reported as an unsupported claim.
   */
  evidenceCount?: number;
}

/** A step that left the plan, kept so a plan edit cannot hide unfinished work. */
export interface RetiredStep {
  id: string;
  title: string;
  requires?: AgentStepCapability[];
  status: AgentStepStatus;
  /** `retired-unmet` is a verification issue; `removed-completed` is not. */
  reason: 'removed-completed' | 'retired-unmet';
  at: number;
}

/** A completed tool call, kept so a resumed task never replays its effect. */
export interface AgentTaskCompletedCall {
  signature: string;
  toolName: string;
  output: string;
  isError: boolean;
  at: number;
}

export interface AgentTaskVerification {
  passed: boolean;
  /** Blocking problems: the result does not support claiming completion. */
  issues: string[];
  /**
   * Facts worth reporting that do not block completion. A tool call that
   * failed and was recovered from is a warning, not a failed task: the old
   * gate failed the whole run for any transient tool error, which is one of
   * the ways a productive run was reported as a failure.
   */
  warnings?: string[];
  checkedAt: number;
}

export interface AgentTaskState {
  id: string;
  conversationId: string | null;
  goal: string;
  status: AgentTaskStatus;
  steps: AgentTaskStep[];
  createdAt: number;
  updatedAt: number;
  /** Monotonic checkpoint counter, incremented after every durable step transition. */
  checkpoint: number;
  error: string | null;
  verification: AgentTaskVerification | null;
  toolCalls: number;
  failedToolCalls: number;
  /** Whether the most recent dispatched call failed (an unrecovered failure). */
  lastToolCallFailed: boolean;
  /** Bounded log of completed calls, used to deduplicate work after a resume. */
  completedCalls: AgentTaskCompletedCall[];
  /** 0 = the deterministic bootstrap plan; +1 for each adopted model plan. */
  planRevision: number;
  planSource: 'bootstrap' | 'model';
  /** Bounded history of steps dropped by a re-plan. */
  retiredSteps: RetiredStep[];
  /** Whether this task carries the runtime's own verification step. */
  agentMode: boolean;
  /** Last time the task made observable progress; drives stuck detection. */
  lastProgressAt: number;
  /** Set once when a running task outlived the stall ceiling. */
  stalledAt: number | null;
  /** Non-plan tool successes recorded across the task for batched step evidence. */
  workEvidenceCount?: number;
  /** Bounded ledger of the calls that counted as evidence. */
  evidence?: AgentEvidence[];
}

/**
 * One persisted resume point for a run.
 *
 * Deliberately small: a turn number, the completed calls needed for side-effect
 * dedupe, and the plan revision the checkpoint was taken against. It carries no
 * model text, so a checkpoint cannot become a second transcript.
 */
export interface RunCheckpoint {
  runId: string;
  turn: number;
  invocations: Array<{
    signature: string;
    toolName: string;
    output: string;
    isError: boolean;
    at: number;
  }>;
  planRevision: number;
  updatedAt: number;
}

export interface TaskStateStore {
  load(id: string): Promise<AgentTaskState | null>;
  save(state: AgentTaskState): Promise<void>;
}

export class InMemoryTaskStateStore implements TaskStateStore {
  private readonly states = new Map<string, AgentTaskState>();

  async load(id: string): Promise<AgentTaskState | null> {
    const state = this.states.get(id);
    return state ? structuredClone(state) : null;
  }

  async save(state: AgentTaskState): Promise<void> {
    this.states.set(state.id, structuredClone(state));
  }
}

export interface TaskProgressEvent {
  type: 'task_progress';
  /** The durable task (plan) this step belongs to. */
  taskId: string;
  stepId: string;
  status: string;
  title: string;
  /** Timing carried straight from the transition, never recomputed later. */
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
}

export type TaskProgressSink = (event: TaskProgressEvent) => void;

export interface PlanInput {
  goal: string;
  /** Capabilities actually granted to this run. */
  canWebSearch: boolean;
  canExecuteCode: boolean;
  canUseFiles: boolean;
  /** Simple requests get a single production step; agent mode gets verification. */
  agentMode: boolean;
}

/** The gate's own final step. Only `verify()` may close it. */
export const VERIFY_STEP_TITLE = 'Verify against the request';
const VERIFY_STEP_ID = 'verify-against-the-request';
/** Bounded plan history: a re-plan loop must not grow the task forever. */
const MAX_RETIRED_STEPS = 20;
/** Bounded evidence: enough to inspect a long run, not a second transcript. */
const MAX_EVIDENCE_ENTRIES = 64;
/**
 * How long a running task may go without a transition before it is reported as
 * stalled. Reporting only — nothing is cancelled by it.
 */
export const RUN_STUCK_MS = 600_000;

const RESEARCH_RE = /\b(latest|current|recent|today|news|price|release|version|research|search|web|market|compare|trend|who is|what happened)\b/i;
const COMPUTE_RE = /\b(calculate|compute|analy[sz]e|data|csv|json|plot|chart|statistic|aggregate|benchmark|run|test|execute|script|code|implement|debug|fix|build|file|convert|parse)\b/i;

export function planTaskSteps(input: PlanInput): AgentTaskStep[] {
  const steps: AgentTaskStep[] = [];
  const mk = (title: string, detail: string, requires?: AgentStepCapability[]): AgentTaskStep => ({
    id: uuidv7(),
    title,
    detail,
    status: 'pending',
    origin: 'bootstrap',
    requires,
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    evidenceCount: 0,
  });

  steps.push(mk('Understand the request', 'Restate the goal, constraints, and what a correct deliverable looks like.'));

  if (input.canWebSearch && RESEARCH_RE.test(input.goal)) {
    steps.push(mk('Gather external evidence', 'Use web_search for claims that need current or external evidence, and cite sources.', ['web_search']));
  }

  if ((input.canExecuteCode || input.canUseFiles) && COMPUTE_RE.test(input.goal)) {
    const sandboxCapabilities: AgentStepCapability[] = [];
    if (input.canExecuteCode) sandboxCapabilities.push('code');
    if (input.canUseFiles) sandboxCapabilities.push('files');
    steps.push(mk(
      'Execute the work in the sandbox',
      'Write the files or run the code needed, then inspect real output instead of assuming success.',
      sandboxCapabilities,
    ));
  }

  steps.push(mk('Produce the deliverable', 'Answer the original request completely, grounded in the evidence and outputs above.'));

  if (input.agentMode) {
    const verify = mk(VERIFY_STEP_TITLE, 'Check the deliverable against the original goal and report any unverified or failed part honestly.');
    verify.id = VERIFY_STEP_ID;
    verify.origin = 'runtime';
    steps.push(verify);
  }

  return steps;
}

/**
 * The completion contract, as data.
 *
 * Each entry is a pure rule over one step, so the gate collects findings
 * instead of accumulating special cases: a new way a run can fail is a new rule
 * with an id, not another `if` inside `verify()`. The table is exported so the
 * panel, diagnostics and tests can read the same contract the gate enforces
 * rather than restating it.
 */
export type StepContractRuleId =
  | 'required-failed'
  | 'required-not-run'
  | 'model-failed'
  | 'model-not-closed'
  | 'model-unsupported-claim'
  | 'model-closed-at-end'
  | 'model-skipped'
  | 'model-dependency-unmet';

export interface StepContractFinding {
  rule: StepContractRuleId;
  severity: 'issue' | 'warning';
  message: string;
}

export interface StepContractRule {
  id: StepContractRuleId;
  severity: 'issue' | 'warning';
  applies(context: StepContractContext): boolean;
  message(context: StepContractContext): string;
}

/**
 * What one rule is judged on: the step, plus the ledger entries recorded while
 * it was open.
 *
 * The count alone cannot tell a write from a read, so a rule that needs to know
 * what backed a step's completion reads the ledger instead.
 */
export interface StepContractContext {
  step: AgentTaskStep;
  evidence: readonly AgentEvidence[];
  /** The plan the step belongs to, for rules that judge dependencies. */
  plan?: readonly AgentTaskStep[];
}

/**
 * Result written on a step the gate finished itself, after the model stopped.
 * It is a marker, not a claim: the contract reports it as a warning.
 */
export const RECONCILED_RESULT = 'Closed by tool evidence at run end.';

/**
 * Dependencies that were still open when this step was reported done.
 *
 * A dependency the gate closed at run end is `completed` but finished after
 * this step did, so it was running at the moment this step claimed completion.
 * Judging by the recorded timestamps is what makes the rule survive the
 * reconciliation the gate performs before it evaluates this contract.
 */
function unmetDependencies(
  step: AgentTaskStep,
  plan: readonly AgentTaskStep[] | undefined,
): string[] {
  if ((step.dependsOn?.length ?? 0) === 0) return [];
  const stepFinishedAt = step.finishedAt ?? Number.POSITIVE_INFINITY;
  return step.dependsOn!.filter((id) => {
    const dependency = (plan ?? []).find((entry) => entry.id === id);
    if (!dependency) return false;
    if (dependency.status !== 'completed' && dependency.status !== 'skipped') return true;
    return (dependency.finishedAt ?? 0) > stepFinishedAt;
  });
}

/** A step that declares a capability contract, and can still be judged on it. */
function carriesRequirement(step: AgentTaskStep): boolean {
  return (step.requires?.length ?? 0) > 0 && step.status !== 'skipped';
}

export const STEP_CONTRACT_RULES: readonly StepContractRule[] = [
  {
    id: 'required-failed',
    severity: 'issue',
    applies: ({ step }) => carriesRequirement(step) && step.status === 'failed',
    message: ({ step }) => `Required step "${step.title}" failed.`,
  },
  {
    id: 'required-not-run',
    severity: 'issue',
    applies: ({ step }) => carriesRequirement(step) && (step.status === 'pending' || step.status === 'running'),
    message: ({ step }) => `Required step "${step.title}" never ran.`,
  },
  // Model-authored steps carry no capability contract, so without these rules
  // adopting a model plan would make the gate looser than the bootstrap plan it
  // replaced: nothing a model wrote into its plan could fail the run.
  {
    id: 'model-failed',
    severity: 'issue',
    applies: ({ step }) => step.origin === 'model' && step.status === 'failed',
    message: ({ step }) => `Plan step "${step.title}" failed.`,
  },
  {
    id: 'model-not-closed',
    severity: 'issue',
    applies: ({ step }) => step.origin === 'model' && (step.status === 'pending' || step.status === 'running'),
    message: ({ step }) => `Plan step "${step.title}" was never completed.`,
  },
  {
    id: 'model-unsupported-claim',
    severity: 'issue',
    applies: ({ step }) => step.origin === 'model'
      && step.status === 'completed'
      && (step.evidenceCount ?? 0) === 0
      && !(step.result ?? '').trim(),
    message: ({ step }) => `Plan step "${step.title}" was claimed done with no evidence.`,
  },
  // A step the gate closed at run end is a reconciliation, not the model's own
  // report: tool calls happened while the step was open and the model stopped
  // without saying so. The ledger is what makes this reportable — before it,
  // the only trace was the marker stuffed into `result`.
  {
    id: 'model-closed-at-end',
    severity: 'warning',
    applies: ({ step, evidence }) => step.origin === 'model'
      && step.status === 'completed'
      && (step.result ?? '') === RECONCILED_RESULT
      && evidence.length > 0,
    message: ({ step, evidence }) => `Plan step "${step.title}" was closed at run end from ${evidence.length} recorded tool call(s); the model never marked it done.`,
  },
  // A completed step whose dependency never completed is a false claim about
  // order, even when a tool call happened: the work cannot have used an outcome
  // that did not exist yet. This is judged from the plan, not from a
  // transition request, so it survives a resume or a re-plan.
  {
    id: 'model-dependency-unmet',
    severity: 'issue',
    applies: ({ step, plan }) => (step.status === 'completed' || step.status === 'running')
      && unmetDependencies(step, plan).length > 0,
    message: ({ step, plan }) => `Plan step "${step.title}" depends on ${unmetDependencies(step, plan).join(', ')}, which had not completed.`,
  },
  {
    id: 'model-skipped',
    severity: 'warning',
    applies: ({ step }) => step.origin === 'model' && step.status === 'skipped',
    // Reasons are written with a trailing period by some callers and without by
    // others; appending one unconditionally produced "…this step..".
    message: ({ step }) => `Plan step "${step.title}" was skipped: ${(step.error ?? 'no reason given').replace(/\.\s*$/, '')}.`,
  },
];

/** Every finding the contract produces for one step, in rule order. */
export function evaluateStepContract(
  step: AgentTaskStep,
  evidence: readonly AgentEvidence[] = [],
  plan: readonly AgentTaskStep[] = [],
): StepContractFinding[] {
  const context: StepContractContext = { step, evidence, plan };
  const findings: StepContractFinding[] = [];
  for (const rule of STEP_CONTRACT_RULES) {
    if (!rule.applies(context)) continue;
    findings.push({ rule: rule.id, severity: rule.severity, message: rule.message(context) });
  }
  return findings;
}

export interface AdoptPlanResult {
  ok: boolean;
  error?: string;
  /** Corrections `parsePlanSteps` applied, so the model can see what changed. */
  notes: string[];
  revision: number;
}

export interface AgentTaskRuntimeInit {
  goal: string;
  conversationId?: string | null;
  store?: TaskStateStore;
  agentMode?: boolean;
  emit?: TaskProgressSink;
  id?: string;
  now?: () => number;
}

export class AgentTaskRuntime {
  private readonly store: TaskStateStore;
  private readonly emit: TaskProgressSink;
  private readonly now: () => number;
  private state: AgentTaskState;

  private constructor(init: AgentTaskRuntimeInit, state: AgentTaskState) {
    this.store = init.store ?? new InMemoryTaskStateStore();
    this.emit = init.emit ?? (() => undefined);
    this.now = init.now ?? (() => Date.now());
    this.state = state;
  }

  static async create(init: AgentTaskRuntimeInit & { canWebSearch: boolean; canExecuteCode: boolean; canUseFiles: boolean }): Promise<AgentTaskRuntime> {
    const now = init.now ?? (() => Date.now());
    const state: AgentTaskState = {
      id: init.id ?? uuidv7(),
      conversationId: init.conversationId ?? null,
      goal: init.goal,
      status: 'planning',
      steps: planTaskSteps({
        goal: init.goal,
        canWebSearch: init.canWebSearch,
        canExecuteCode: init.canExecuteCode,
        canUseFiles: init.canUseFiles,
        agentMode: init.agentMode ?? true,
      }),
      createdAt: now(),
      updatedAt: now(),
      checkpoint: 0,
      error: null,
      verification: null,
      toolCalls: 0,
      failedToolCalls: 0,
      lastToolCallFailed: false,
      completedCalls: [],
      planRevision: 0,
      planSource: 'bootstrap',
      retiredSteps: [],
      agentMode: init.agentMode ?? true,
      lastProgressAt: now(),
      stalledAt: null,
      workEvidenceCount: 0,
      evidence: [],
    };
    const runtime = new AgentTaskRuntime(init, state);
    await runtime.persist();
    return runtime;
  }

  /** Rehydrate a task from a durable store (resume after interruption). */
  static async resume(id: string, init: AgentTaskRuntimeInit): Promise<AgentTaskRuntime | null> {
    const store = init.store ?? new InMemoryTaskStateStore();
    const state = await store.load(id);
    if (!state) return null;
    if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') return null;
    // Older persisted tasks predate call recording.
    state.completedCalls ??= [];
    state.lastToolCallFailed ??= false;
    // Older persisted tasks predate plan revisions and step provenance.
    state.planRevision ??= 0;
    state.planSource ??= 'bootstrap';
    state.retiredSteps ??= [];
    state.agentMode ??= true;
    state.lastProgressAt ??= state.updatedAt;
    state.stalledAt ??= null;
    state.workEvidenceCount ??= 0;
    state.evidence ??= [];
    // Older persisted tasks stored a single required capability.
    for (const step of state.steps) {
      if (typeof step.requires === 'string') step.requires = [step.requires];
      step.origin ??= step.title === VERIFY_STEP_TITLE ? 'runtime' : 'bootstrap';
      step.evidenceCount ??= 0;
      if (Array.isArray(step.dependsOn)) {
        step.dependsOn = step.dependsOn.filter((id) => typeof id === 'string' && id !== step.id);
      }
    }
    // Anything that was mid-flight when the process died is retryable, not done.
    for (const step of state.steps) {
      if (step.status === 'running' && canTransitionAgentStep(step.status, 'pending')) step.status = 'pending';
    }
    if (canTransitionAgentTask(state.status, 'running')) state.status = 'running';
    const runtime = new AgentTaskRuntime({ ...init, store, id }, state);
    await runtime.persist();
    return runtime;
  }

  get snapshot(): AgentTaskState {
    return structuredClone(this.state);
  }

  get id(): string {
    return this.state.id;
  }

  async start(): Promise<void> {
    if (!this.transitionTaskStatus('running')) return;
    await this.setStep(this.firstReadyStep()?.id, 'running');
  }

  async beginStep(stepId: string): Promise<void> {
    await this.setStep(stepId, 'running');
  }

  /**
   * The first step that may start, by dependency rather than by position.
   *
   * A step with an unfinished dependency is skipped, so a model that reorders
   * its plan cannot start a dependent step early. Without dependencies this is
   * exactly the first step, as before.
   */
  private firstReadyStep(): AgentTaskStep | undefined {
    const done = (id: string) => {
      const dependency = this.state.steps.find((entry) => entry.id === id);
      return dependency?.status === 'completed' || dependency?.status === 'skipped';
    };
    return this.state.steps.find((step) =>
      (step.status === 'pending' || step.status === 'running')
      && (step.dependsOn ?? []).every(done))
      ?? this.state.steps.find((step) => step.status === 'pending' || step.status === 'running');
  }

  async completeStep(stepId: string, result: string): Promise<void> {
    await this.setStep(stepId, 'completed', { result: result.slice(0, 2000) });
  }

  async failStep(stepId: string, error: string): Promise<void> {
    await this.setStep(stepId, 'failed', { error });
  }

  async skipStep(stepId: string, reason: string): Promise<void> {
    await this.setStep(stepId, 'skipped', { error: reason });
  }

  async markWaitingForApproval(): Promise<void> {
    if (!this.transitionTaskStatus('waiting_for_approval')) return;
    await this.persist();
  }

  /** Return to active execution after an approval decision. */
  async markRunning(): Promise<void> {
    if (this.state.status !== 'waiting_for_approval') return;
    if (!this.transitionTaskStatus('running')) return;
    await this.persist();
  }

  /**
   * Adopt a model-authored plan as the task's plan of record.
   *
   * The model's plan is what the user watches, so it must also be what the gate
   * verifies; keeping two plans is how a visible plan ends up unverified. The
   * model's step ids are the identity: a step re-sent under the same id keeps
   * its status, timings and evidence, and a re-worded title without an id is a
   * genuinely different step (its predecessor is retired, not silently dropped).
   *
   * A step that leaves the plan while it still carries an unmet requirement is
   * recorded as `retired-unmet` and fails verification, so a model cannot escape
   * a requirement by rewriting its plan.
   */
  async adoptPlan(rawSteps: unknown): Promise<AdoptPlanResult> {
    const unchanged = { notes: [] as string[], revision: this.state.planRevision };
    if (
      this.state.status === 'completed'
      || this.state.status === 'failed'
      || this.state.status === 'cancelled'
    ) {
      return { ok: false, error: 'The task is already finished; its plan cannot change.', ...unchanged };
    }

    const parsed = parsePlanSteps(rawSteps, { singleActive: true });
    if (!parsed.ok) return { ok: false, error: parsed.error, ...unchanged };

    // Formatting is repaired by the parser; the graph is judged here. A cycle
    // or an unknown dependency is not a formatting detail: adopting it would
    // hand the run an order it cannot execute. The compiler is the same one
    // the control plane schedules from, so the durable plan and the engine
    // cannot disagree about what is runnable.
    const guarded = guardPlan(parsed.steps);
    if (!guarded.ok) {
      return { ok: false, error: guarded.error ?? 'The plan is not executable.', ...unchanged };
    }
    const planSteps = guarded.steps;

    const now = this.now();
    const prior = new Map(this.state.steps.map((step) => [step.id, step]));
    const runtimeVerify = this.state.steps.find((step) => step.origin === 'runtime');

    const hasWorkEvidence = (this.state.workEvidenceCount ?? 0) > 0;
    const next: AgentTaskStep[] = planSteps
      // The runtime owns this step; a model cannot author it or close it.
      .filter((step) => step.title !== VERIFY_STEP_TITLE)
      .map((step) => {
        const status: AgentStepStatus = step.status === 'done'
          ? 'completed'
          : step.status === 'failed' || step.status === 'blocked'
            ? 'failed'
            : step.status === 'skipped' || step.status === 'cancelled'
              ? 'skipped'
              : step.status === 'active' || step.status === 'waiting'
                ? 'running'
                : 'pending';
        const existing = prior.get(step.id);
        if (existing && existing.origin !== 'runtime') {
          const existingEvidence = existing.evidenceCount ?? 0;
          const creditedEvidence = status === 'completed' && existingEvidence === 0 && hasWorkEvidence
            ? 1
            : existingEvidence;
          return {
            ...existing,
            title: step.title,
            status,
            // Dependencies are declared by the author of the plan; the runtime
            // enforces them, it does not infer them.
            dependsOn: step.dependsOn,
            startedAt: existing.startedAt ?? (status === 'pending' ? null : now),
            finishedAt: status === 'completed' || status === 'failed'
              ? (existing.finishedAt ?? now)
              : null,
            evidenceCount: creditedEvidence,
          };
        }
        return {
          id: step.id,
          title: step.title,
          detail: '',
          status,
          origin: 'model' as const,
          dependsOn: step.dependsOn,
          startedAt: status === 'pending' ? null : now,
          finishedAt: status === 'completed' || status === 'failed' ? now : null,
          result: null,
          error: status === 'failed' ? (step.failureReason ?? null) : null,
          evidenceCount: status === 'completed' && hasWorkEvidence ? 1 : 0,
        };
      });

    const kept = new Set(next.map((step) => step.id));
    const retired: RetiredStep[] = [];
    for (const step of this.state.steps) {
      if (step.origin === 'runtime' || kept.has(step.id)) continue;
      // The bootstrap plan is a deterministic guess, not a commitment: when the
      // model's first real plan supersedes it, its unused steps were never work
      // the user agreed to. Penalising them would fail every Agent run at the
      // moment it first plans, which is the opposite of the goal.
      if (step.origin === 'bootstrap') {
        if (step.status === 'completed') {
          retired.push({
            id: step.id,
            title: step.title,
            requires: step.requires,
            status: step.status,
            reason: 'removed-completed',
            at: now,
          });
        }
        continue;
      }
      // Dropping a *pending* step is legitimate replanning — the user watches the
      // plan change. What must not survive is a step that was started, failed, or
      // claimed done without evidence and then quietly removed, because removing
      // it would erase the only record that the work did not happen.
      const unfinished = step.status === 'running' || step.status === 'failed';
      const unevidenced = step.status === 'completed' && (step.evidenceCount ?? 0) === 0 && !(step.result ?? '').trim();
      if (unfinished || unevidenced) 
        retired.push({
          id: step.id,
          title: step.title,
          requires: step.requires,
          status: step.status,
          reason: 'retired-unmet',
          at: now,
        });
      else if (step.status === 'completed') {
        retired.push({
          id: step.id,
          title: step.title,
          requires: step.requires,
          status: step.status,
          reason: 'removed-completed',
          at: now,
        });
      }
    }

    if (this.state.agentMode) {
      next.push(runtimeVerify ?? {
        id: VERIFY_STEP_ID,
        title: VERIFY_STEP_TITLE,
        detail: 'Check the deliverable against the original goal and report any unverified or failed part honestly.',
        status: 'pending',
        origin: 'runtime',
        startedAt: null,
        finishedAt: null,
        result: null,
        error: null,
        evidenceCount: 0,
      });
    }

    this.state.steps = next;
    this.state.retiredSteps = [...this.state.retiredSteps, ...retired].slice(-MAX_RETIRED_STEPS);
    this.state.planRevision += 1;
    this.state.planSource = 'model';
    this.transitionTaskStatus('running');
    this.state.updatedAt = now;
    await this.persist();
    return { ok: true, notes: [...parsed.notes, ...guarded.notes], revision: this.state.planRevision };
  }

  /**
   * Build the resume point for this task, from the calls the loop has completed.
   *
   * The caller decides where it is persisted; this only defines what a resume
   * needs, so both surfaces checkpoint the same shape.
   */
  checkpoint(
    runId: string,
    turn: number,
    invocations: ReadonlyArray<{ signature: string; toolName: string; output: string; isError: boolean }>,
  ): RunCheckpoint {
    const now = this.now();
    return {
      // The run id, not the task id: a task is `task-<runId>`, so keying by it
      // would make the checkpoint unreachable from the resume path.
      runId,
      turn,
      invocations: invocations.slice(-50).map((entry) => ({
        signature: entry.signature,
        toolName: entry.toolName,
        output: entry.output.slice(0, 4000),
        isError: entry.isError,
        at: now,
      })),
      planRevision: this.state.planRevision,
      updatedAt: now,
    };
  }

  /**
   * Report a run that is still marked running but has made no progress.
   *
   * Reporting only: the task keeps its status and nothing is cancelled, because
   * a slow tool is not a dead one. It fires once per task so a long tool call
   * cannot spam the activity feed.
   */
  async markStalled(reason: string, ceilingMs: number): Promise<boolean> {
    if (this.state.stalledAt !== null) return false;
    if (this.state.status !== 'running' && this.state.status !== 'waiting_for_approval') return false;
    if (this.now() - this.state.lastProgressAt < ceilingMs) return false;
    this.state.stalledAt = this.now();
    this.state.updatedAt = this.state.stalledAt;
    await this.persist();
    this.emit({
      type: 'task_progress',
      taskId: this.state.id,
      stepId: '',
      status: 'stalled',
      title: reason,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
    });
    return true;
  }

  /**
   * Record that a tool call did work while a step was running.
   *
   * This is the evidence a model-authored step is judged on. It is deliberately
   * narrow: a call counts only against the step that was active when it
   * finished, so a later step cannot borrow an earlier tool's success. Plan and
   * status bookkeeping is rejected here — a successful `update_plan` is the
   * model narrating, and that rule belongs to the runtime that reads the
   * evidence, not to every caller remembering to filter it.
   *
   * Returns whether the call counted, so a caller can tell the two apart.
   */
  async recordToolEvidence(entry: { toolName?: string; kind?: AgentEvidenceKind } = {}): Promise<boolean> {
    const toolName = entry.toolName ?? '';
    if (BOOKKEEPING_TOOLS.has(toolName)) return false;
    this.state.workEvidenceCount = (this.state.workEvidenceCount ?? 0) + 1;
    const running = this.state.steps.find((step) => step.status === 'running');
    if (running) {
      running.evidenceCount = (running.evidenceCount ?? 0) + 1;
    }
    const ledger = this.state.evidence ?? (this.state.evidence = []);
    ledger.push({
      toolName,
      kind: entry.kind ?? evidenceKindFor(toolName),
      stepId: running?.id ?? null,
      at: this.now(),
    });
    if (ledger.length > MAX_EVIDENCE_ENTRIES) {
      ledger.splice(0, ledger.length - MAX_EVIDENCE_ENTRIES);
    }
    this.state.updatedAt = this.now();
    await this.persist();
    return true;
  }

  /** Bounded record of what counted as work, for inspection and diagnostics. */
  get evidenceLedger(): AgentEvidence[] {
    return (this.state.evidence ?? []).map((entry) => ({ ...entry }));
  }

  /**
   * Remember one completed call. Output is bounded and capped in count; this is
   * an idempotency ledger, not a transcript.
   */
  async recordCompletedCall(call: Omit<AgentTaskCompletedCall, 'at'>): Promise<void> {
    const entry: AgentTaskCompletedCall = {
      ...call,
      output: call.output.slice(0, 4000),
      at: this.now(),
    };
    this.state.completedCalls = [
      ...this.state.completedCalls.filter((c) => c.signature !== call.signature),
      entry,
    ].slice(-50);
    await this.persist();
  }

  /** Calls completed before this point, for resume-time deduplication. */
  get priorCalls(): AgentTaskCompletedCall[] {
    return this.state.completedCalls.map((call) => ({ ...call }));
  }

  async recordToolInvocations(records: readonly ToolInvocationRecord[]): Promise<void> {
    if (records.length === 0) return;
    this.state.toolCalls += records.length;
    const failures = records.filter((r) => r.status !== 'success' && r.status !== 'reused').length;
    this.state.failedToolCalls += failures;
    // Only the last dispatch says whether the run ended on a failure; an
    // earlier error that later work recovered from is not an unresolved one.
    const last = records[records.length - 1];
    this.state.lastToolCallFailed = last ? last.status !== 'success' && last.status !== 'reused' : this.state.lastToolCallFailed;
    // Attribute failures to the step that required the capability, if one is running.
    for (const record of records) {
      if (record.status === 'success' || record.status === 'reused') continue;
      const running = this.state.steps.find((s) => s.status === 'running' && (s.requires?.length ?? 0) > 0);
      if (running && !running.error) {
        running.error = `${record.toolName}: ${record.errorCategory ?? record.status}`;
      }
    }
    await this.persist();
  }

  /** Final gate. Never marks success when a required step or deliverable failed. */
  async verify(finalText: string): Promise<AgentTaskVerification> {
    if (this.state.status === 'cancelled') {
      return (
        this.state.verification ?? {
          passed: false,
          issues: ['Task was cancelled.'],
          checkedAt: this.now(),
        }
      );
    }

    const issues: string[] = [];

    // A model step still in flight when the model stopped, with evidence that
    // work actually happened, is closed rather than failed: forgetting the final
    // plan update is not the same as work that never occurred. A step that never
    // ran, or that ran with no evidence, is still an issue below.
    //
    // The reconciliation is stamped after every other recorded transition, so a
    // dependent step reported done while this one was still running is still
    // judgeable by timestamp: two transitions in the same millisecond must not
    // make unfinished work look like a dependency that was already complete.
    const latestFinishedAt = this.state.steps.reduce(
      (latest, step) => Math.max(latest, step.finishedAt ?? 0),
      0,
    );
    // Track whether any model step had already started before reconciliation,
    // so a plan that was actually begun is not misclassified as "never started".
    const hadStartedModelStep = this.state.steps.some(
      (step) => step.origin === 'model' && (step.status === 'running' || step.status === 'completed' || step.status === 'failed'),
    );
    for (const step of this.state.steps) {
      if (step.origin === 'model' && step.status === 'running' && (step.evidenceCount ?? 0) > 0) {
        if (canTransitionAgentStep(step.status, 'completed')) {
          step.status = 'completed';
          step.finishedAt ??= Math.max(this.now(), latestFinishedAt + 1);
          step.result ??= RECONCILED_RESULT;
        }
      }
    }

    // A plan the model never started is not work it abandoned.
    //
    // `adoptPlan` already treats a *pending* step dropped by a re-plan as
    // legitimate: the user watched the plan change, and no work was started
    // under the old id. A plan whose every step is still `pending` when the run
    // ends is the same situation without the explicit re-plan — the model
    // published a checklist and then worked outside it, which is what a weak
    // model does when it forgets the closing `update_plan` and ignores the
    // reconciliation prompt. When the run produced evidenced tool work and a
    // final answer, those untouched steps are closed as skipped (a warning
    // each) instead of failing the run: the verdict then rests on the
    // deliverable and the evidence, not on bookkeeping the model never did.
    // A plan with no work behind it stays fatal below, so publishing a plan and
    // doing nothing still fails.
    const modelSteps = this.state.steps.filter((step) => step.origin === 'model');
    const planNeverStarted =
      !hadStartedModelStep
      && modelSteps.length > 0
      && modelSteps.some((step) => step.status === 'pending')
      && modelSteps.every((step) => step.status === 'pending' || step.status === 'completed' || step.status === 'skipped' || step.status === 'failed')
      && (this.state.workEvidenceCount ?? 0) > 0
      && finalText.trim().length > 0;
    if (planNeverStarted) {
      for (const step of modelSteps) {
        if ((step.status === 'pending' || step.status === 'running') && canTransitionAgentStep(step.status, 'skipped')) {
          step.status = 'skipped';
          step.error = 'The run finished without starting this step.';
          step.finishedAt ??= this.now();
        }
      }
    }

    // The per-step contract is a table (`STEP_CONTRACT_RULES`); the gate only
    // collects its findings, so the completion rules can be read, tested and
    // extended in one place instead of being spread through this method.
    const warnings: string[] = [];
    const ledger = this.state.evidence ?? [];
    for (const step of this.state.steps) {
      const evidence = ledger.filter((entry) => entry.stepId === step.id);
      for (const finding of evaluateStepContract(step, evidence, this.state.steps)) {
        if (finding.severity === 'warning') warnings.push(finding.message);
        else issues.push(finding.message);
      }
    }
    for (const retired of this.state.retiredSteps) {
      if (retired.reason === 'retired-unmet') {
        issues.push(`A required step was dropped from the plan while unfinished: "${retired.title}".`);
      }
    }

    const lastStep = this.state.steps[this.state.steps.length - 1];
    if (lastStep && lastStep.status === 'failed') {
      issues.push('The deliverable step failed.');
    }

    if (!finalText.trim()) issues.push('The run produced no final answer.');

    if (this.state.failedToolCalls > 0) {
      warnings.push(
        `${this.state.failedToolCalls} tool call(s) failed during this task; the answer must not claim those succeeded.`,
      );
    }
    if (this.state.lastToolCallFailed) {
      warnings.push('The last tool call failed, so the run ended on an unresolved tool error.');
    }

    // The verification step is closed by the gate itself: passing it is the
    // evidence that the step happened, so it is never completed by assumption.
    const verifyStep = this.state.steps.find(
      (step) => step.origin === 'runtime'
        && (step.status === 'pending' || step.status === 'running'),
    );
    if (verifyStep) {
      // A failed verification is a failed step, not a skipped one. `skipped` is
      // filtered out of the panel projection, which would have hidden the one
      // row that tells the user why the run did not complete.
      const nextVerifyStatus: AgentStepStatus = issues.length === 0 ? 'completed' : 'failed';
      if (verifyStep.status === 'pending' && canTransitionAgentStep('pending', 'running')) {
        verifyStep.status = 'running';
      }
      if (canTransitionAgentStep(verifyStep.status, nextVerifyStatus)) {
        verifyStep.status = nextVerifyStatus;
        verifyStep.finishedAt = this.now();
        if (issues.length > 0) verifyStep.error = 'Verification did not pass.';
      }
    }

    const verification: AgentTaskVerification = {
      passed: issues.length === 0,
      issues,
      warnings,
      checkedAt: this.now(),
    };
    this.state.verification = verification;
    this.transitionTaskStatus(verification.passed ? 'completed' : 'failed');
    if (!verification.passed) {
      this.state.error = issues.join(' ');
    }
    this.state.updatedAt = this.now();
    await this.persist();
    return verification;
  }

  async cancel(reason = 'Cancelled by user.'): Promise<void> {
    if (!this.transitionTaskStatus('cancelled')) return;
    this.state.error = reason;
    for (const step of this.state.steps) {
      if ((step.status === 'running' || step.status === 'pending') && canTransitionAgentStep(step.status, 'skipped')) {
        step.status = 'skipped';
      }
    }
    await this.persist();
  }

  private transitionTaskStatus(next: AgentTaskStatus): boolean {
    if (!canTransitionAgentTask(this.state.status, next)) {
      return false;
    }
    this.state.status = next;
    return true;
  }

  private async setStep(
    stepId: string | undefined,
    status: AgentStepStatus,
    patch: Partial<AgentTaskStep> = {},
  ): Promise<void> {
    if (
      this.state.status === 'completed' ||
      this.state.status === 'cancelled' ||
      this.state.status === 'failed'
    ) {
      return;
    }
    const step = this.state.steps.find((s) => s.id === stepId);
    if (!step) return;
    if (status === 'running') {
      // Starting is judged by the dependencies, not requested: a dependent step
      // cannot run while a dependency is unfinished.
      const unmet = (step.dependsOn ?? []).filter((id) => {
        const dependency = this.state.steps.find((entry) => entry.id === id);
        return dependency?.status !== 'completed' && dependency?.status !== 'skipped';
      });
      if (unmet.length > 0) return;
    }
    if (step.status !== status && !canTransitionAgentStep(step.status, status)) {
      return;
    }
    step.status = status;
    step.startedAt ??= this.now();
    if (status === 'completed' || status === 'failed' || status === 'skipped') step.finishedAt = this.now();
    Object.assign(step, patch);
    this.state.updatedAt = this.now();
    if (status === 'running') this.transitionTaskStatus('running');
    await this.persist();
    const startedAt = step.startedAt;
    const finishedAt = step.finishedAt;
    this.emit({
      type: 'task_progress',
      taskId: this.state.id,
      stepId: step.id,
      status,
      title: step.title,
      startedAt,
      finishedAt,
      durationMs: startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null,
    });
  }

  private async persist(): Promise<void> {
    this.state.updatedAt = this.now();
    this.state.lastProgressAt = this.state.updatedAt;
    this.state.checkpoint += 1;
    await this.store.save(this.state);
  }
}

/** Render a compact, user-facing progress summary (never raw model logs). */
export function summarizeTask(state: AgentTaskState): string {
  const lines = state.steps.map((step) => {
    const mark = step.status === 'completed' ? '✓' : step.status === 'failed' ? '✗' : step.status === 'running' ? '…' : '·';
    return `${mark} ${step.title}${step.error ? ` — ${step.error}` : ''}`;
  });
  const statusLine = state.status === 'completed'
    ? 'Task completed and verified.'
    : state.status === 'failed'
      ? `Task finished with unresolved issues: ${state.error ?? 'unknown'}`
      : `Task ${state.status}.`;
  return [statusLine, ...lines].join('\n');
}
