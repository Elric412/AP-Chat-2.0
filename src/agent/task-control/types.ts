/**
 * Task Control Plane — explicit contracts, compiled plans and authoritative
 * task state.
 *
 * The Agent loop used to own its checklist implicitly: the model published a
 * flat list of steps and its word was the only record of progress. This
 * module separates the two responsibilities the brief asks for:
 *
 * - **Task intelligence** (`complexity.ts`) decides how much planning a
 *   request deserves, deterministically, without a second model call.
 * - **Task planning / compilation** (`compiler.ts`) turns contracts into a
 *   validated, dependency-ordered plan.
 * - **Scheduling** (`scheduler.ts`) decides what may run next, as a pure
 *   function over the compiled plan and the current state.
 * - **Control** (`controller.ts`) is the single authority over state
 *   transitions, evidence and the completion gate.
 *
 * Everything here is deterministic and offline: no provider is called, so a
 * weak model's claims can be checked rather than believed.
 */

/** The lifecycle a task moves through. Transitions are validated. */
export type TaskStage =
  | 'pending'
  | 'ready'
  | 'running'
  | 'waiting'
  | 'retrying'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'cancelled';

export type TaskCapability = 'web_search' | 'code' | 'files' | 'research' | 'delegate';

export type EvidenceKind = 'read' | 'write' | 'execute' | 'web' | 'other';

export interface TaskBudget {
  maxAttempts: number;
  maxToolCalls: number;
  maxTokens?: number;
  timeoutMs: number;
}

/** What the runtime is allowed to try when a task fails. */
export type RecoveryStrategy = 'retry' | 'alternative' | 'delegate' | 'remediate';

export interface TaskRetryPolicy {
  maxRetries: number;
  allowedStrategies: RecoveryStrategy[];
}

/**
 * What a model (or the deterministic planner) proposes for one task.
 *
 * Deliberately declarative: it says what the outcome is, what it depends on
 * and how it will be judged. It never carries execution state, so a proposal
 * cannot claim a status.
 */
export interface TaskContract {
  id: string;
  title: string;
  objective: string;
  instructions?: string;
  /** Ids of tasks that must succeed before this one may run. */
  dependsOn?: string[];
  capabilities?: TaskCapability[];
  expectedOutputs?: string[];
  /** How completion is judged. Checked by the gate, not by the author. */
  successCriteria?: string[];
  constraints?: string[];
  /** Higher runs first among ready tasks. Deterministic tie-break by order. */
  priority?: number;
  budget?: Partial<TaskBudget>;
  retryPolicy?: Partial<TaskRetryPolicy>;
}

export type PlanIssueSeverity = 'error' | 'warning';

export type PlanIssueCode =
  | 'empty-plan'
  | 'duplicate-id'
  | 'unknown-dependency'
  | 'self-dependency'
  | 'cycle'
  | 'missing-objective'
  | 'missing-success-criteria'
  | 'too-many-tasks'
  | 'unsupported-capability'
  | 'budget-clamped'
  | 'invalid-priority';

export interface PlanIssue {
  code: PlanIssueCode;
  severity: PlanIssueSeverity;
  taskId?: string;
  message: string;
}

/** A contract the compiler accepted, with every default made explicit. */
export interface CompiledTask {
  id: string;
  title: string;
  objective: string;
  instructions: string;
  dependsOn: string[];
  capabilities: TaskCapability[];
  expectedOutputs: string[];
  successCriteria: string[];
  constraints: string[];
  priority: number;
  budget: TaskBudget;
  retryPolicy: TaskRetryPolicy;
  /** Longest dependency chain ending here; used for ordering and display. */
  depth: number;
  /** Position in the deterministic topological order. */
  order: number;
}

export type CompiledPlan =
  | { ok: true; tasks: CompiledTask[]; order: string[]; issues: PlanIssue[] }
  | { ok: false; issues: PlanIssue[] };

export interface TaskEvidence {
  taskId: string;
  toolName: string;
  kind: EvidenceKind;
  at: number;
}

export interface TaskState {
  id: string;
  status: TaskStage;
  attempts: number;
  startedAt: number | null;
  finishedAt: number | null;
  output: string | null;
  error: string | null;
  evidence: TaskEvidence[];
  /** Revision of the plan this task's state belongs to. */
  revision: number;
}

export type FailureClass =
  | 'transient'
  | 'configuration'
  | 'capability'
  | 'logical'
  | 'environmental';

export interface RecoveryDecision {
  action: 'retry' | 'alternative' | 'remediate' | 'give_up';
  reason: string;
  strategy: RecoveryStrategy | null;
}

/** A bounded plan revision: what changed, and what it cost. */
export interface PlanRevisionResult {
  ok: boolean;
  error?: string;
  notes: string[];
  revision: number;
  /** Tasks that left the plan while still unfinished, so the gate can fail. */
  retired: Array<{ id: string; title: string; reason: 'unmet' | 'completed' }>;
}

export interface VerificationReport {
  passed: boolean;
  /** Blocking problems: the result cannot be reported as complete. */
  issues: string[];
  /** Facts worth reporting that do not block completion. */
  warnings: string[];
  /** Ids of tasks that were not finished, for the caller to name them. */
  unfinished: string[];
  checkedAt: number;
}

export const MAX_TASKS = 12;
export const MAX_EVIDENCE_PER_TASK = 32;
export const MAX_EVIDENCE_ENTRIES = 128;
export const MAX_REPLANS = 3;
export const VERIFICATION_TIMEOUT_MS = 60_000;

export const TERMINAL_STAGES: ReadonlySet<TaskStage> = new Set([
  'succeeded',
  'failed',
  'blocked',
  'skipped',
  'cancelled',
]);

/**
 * The only legal stage transitions.
 *
 * The table is the authority: a caller may propose any transition, but the
 * controller accepts it only if it is here. This is what keeps the model
 * from marking work done that was never scheduled, started or evidenced.
 */
export const VALID_STAGE_TRANSITIONS: Record<TaskStage, readonly TaskStage[]> = {
  pending: ['ready', 'cancelled', 'skipped'],
  ready: ['running', 'waiting', 'cancelled', 'skipped'],
  running: ['verifying', 'succeeded', 'failed', 'retrying', 'waiting', 'cancelled', 'skipped'],
  waiting: ['running', 'cancelled', 'failed'],
  retrying: ['running', 'failed', 'cancelled'],
  verifying: ['succeeded', 'failed', 'retrying', 'cancelled'],
  succeeded: ['retrying'],
  failed: ['retrying'],
  blocked: ['ready', 'cancelled', 'skipped'],
  skipped: ['ready'],
  cancelled: ['retrying'],
};

export function canTransitionStage(from: TaskStage, to: TaskStage): boolean {
  if (from === to) return true;
  return VALID_STAGE_TRANSITIONS[from].includes(to);
}

/** Tools that narrate state; a successful call to one is not evidence. */
export const BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set(['update_plan', 'ptc_status']);

export function evidenceKindForTool(toolName: string): EvidenceKind {
  const name = toolName.toLowerCase();
  if (/^(write|edit|create|apply|delete|move|mkdir|rename|patch)/.test(name)) return 'write';
  if (/^(run|exec|shell|terminal|code|bash|test|build|compile)/.test(name)) return 'execute';
  if (/^(web_search|search_web|fetch|read_url|browse|http)/.test(name)) return 'web';
  if (/^(read|list|glob|grep|search|inspect|find|open)/.test(name)) return 'read';
  return 'other';
}
