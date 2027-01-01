/**
 * Agent plan adapter — the only place agent events become panel state.
 *
 * The panel is read-only, so it must be told what every task's status *is*.
 * Two runtimes report that differently:
 *
 * - Agent mode: the model mutates a plan with `update_plan`, stored per
 *   conversation by the tool executor. Its vocabulary is
 *   `pending | active | done | blocked`.
 * - Swarm mode: the orchestrator owns a task graph; status arrives on nodes
 *   (`TaskStatus`) plus the live `nodeStatus` overlay, grouped per agent.
 *
 * Both are normalised to one five-state view model here. Nothing is derived
 * from ordering: "active" is never guessed as "the first unfinished task",
 * because a swarm can run several at once and a failed run must not look busy.
 */

import type { AgentTaskStep } from '../agent/task-runtime';
import { parsePlanSteps, type PlanStep, type PlanStepStatus } from '../types/plan';
import type { MessageNode } from '../types/messages';
import type { SerializedGraph, TaskStatus } from '../types/swarm/task-graph';
import type { InteractionMode } from './interaction-modes';

export type AgentPlanStatus =
  | 'pending'
  | 'waiting'
  | 'active'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  /** The run ended while this step was still marked active and never closed it. */
  | 'interrupted';

/** Authoritative execution status for the run that owns this plan. */
export type AgentPlanOutcome =
  | 'not_started'
  | 'preparing'
  | 'running'
  | 'waiting_for_approval'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

export interface AgentPlanDependency {
  id: string;
  label: string;
  status: AgentPlanStatus;
}

export interface AgentPlanTask {
  id: string;
  label: string;
  status: AgentPlanStatus;
  /** When the runtime recorded the step's real start/finish. */
  startedAt?: number | null;
  finishedAt?: number | null;
  /** Why the step failed or is blocked, from the runtime. */
  failureReason?: string;
  /** What the step produced, when recorded. */
  result?: string;
  /** The tool or operation that executed the step, when known. */
  executionRef?: string;
  /** Swarm only: the specialist that owns this task. */
  agentId: string | null;
  agentLabel: string | null;
  /**
   * Tasks that must finish first, with their current state. The runtime
   * enforces these; the panel shows them so a waiting row explains itself
   * instead of looking stalled.
   */
  dependsOn?: AgentPlanDependency[];
  /** Successful tool calls the runtime attributed to this step. */
  evidenceCount?: number;
}

export interface AgentPlanGroup {
  agentId: string;
  agentLabel: string;
  tasks: AgentPlanTask[];
  done: number;
  total: number;
}

export interface AgentPlan {
  tasks: AgentPlanTask[];
  /** Swarm only, in first-seen agent order. Empty in Agent mode. */
  groups: AgentPlanGroup[];
  done: number;
  total: number;
  activeCount: number;
  waitingCount: number;
  pendingCount: number;
  skippedCount: number;
  failedCount: number;
  /** Steps the run ended without closing. Zero while it is still running. */
  interruptedCount: number;
  outcome: AgentPlanOutcome;
  /** Authoritative reason from the runtime/message when stopped, failed, or waiting. */
  reason?: string;
  /** Distinct agents with a task in flight — the Swarm collapsed summary. */
  agentsWorking: number;
  /**
   * Changes only when the plan's *structure* changes (tasks added, removed,
   * relabelled or reordered) — never on a bare status change. The panel uses
   * it to re-expand on a re-plan without fighting the user's collapse.
   */
  signature: string;
}

export const EMPTY_AGENT_PLAN: AgentPlan = {
  tasks: [],
  groups: [],
  done: 0,
  total: 0,
  activeCount: 0,
  waitingCount: 0,
  pendingCount: 0,
  skippedCount: 0,
  failedCount: 0,
  interruptedCount: 0,
  outcome: 'running',
  agentsWorking: 0,
  signature: '',
};

/** A blocked step is the runtime's failure signal; it renders as failed. */
export function planStepStatus(status: PlanStepStatus): AgentPlanStatus {
  switch (status) {
    case 'done':
      return 'done';
    case 'active':
      return 'active';
    case 'waiting':
      return 'waiting';
    case 'failed':
    case 'blocked':
      return 'failed';
    case 'skipped':
      return 'skipped';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

function swarmStatus(status: TaskStatus): AgentPlanStatus {
  switch (status) {
    case 'running':
    case 'retrying':
      return 'active';
    case 'succeeded':
    case 'done':
      return 'done';
    case 'failed':
    case 'blocked':
      return 'failed';
    case 'cancelled':
    case 'skipped':
      return 'skipped';
    // `pending`, `ready` (queued, not started) and `waiting` are not activity.
    default:
      return 'pending';
  }
}

function group(tasks: readonly AgentPlanTask[]): AgentPlanGroup[] {
  if (!tasks.some((task) => task.agentId)) return [];
  const groups = new Map<string, AgentPlanGroup>();
  for (const task of tasks) {
    const agentId = task.agentId ?? 'unassigned';
    let entry = groups.get(agentId);
    if (!entry) {
      entry = {
        agentId,
        agentLabel: task.agentLabel ?? agentId,
        tasks: [],
        done: 0,
        total: 0,
      };
      groups.set(agentId, entry);
    }
    entry.tasks.push(task);
    entry.total += 1;
    if (task.status === 'done') entry.done += 1;
  }
  return [...groups.values()];
}

/**
 * A plan is only as current as the run that wrote it. Once that run has ended,
 * a step still marked active is not running: leaving it as an activity
 * indicator is the phantom "stuck on Task 1" the panel used to show forever.
 * It is reported for what it is instead of being guessed complete.
 */
function terminalStatus(outcome: AgentPlanOutcome): AgentPlanStatus {
  if (outcome === 'failed') return 'failed';
  if (outcome === 'cancelled') return 'skipped';
  if (outcome === 'waiting_for_approval' || outcome === 'paused') return 'waiting';
  if (outcome === 'not_started' || outcome === 'preparing') return 'pending';
  return 'interrupted';
}

function finalize(
  tasks: AgentPlanTask[],
  outcome: AgentPlanOutcome = 'running',
  reason?: string,
): AgentPlan {
  const resolved = outcome === 'running'
    ? tasks
    : tasks.map((task) => (task.status === 'active'
      ? { ...task, status: terminalStatus(outcome) }
      : task));

  let done = 0;
  let activeCount = 0;
  let waitingCount = 0;
  let pendingCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let interruptedCount = 0;
  const working = new Set<string>();
  for (const task of resolved) {
    if (task.status === 'done') done += 1;
    else if (task.status === 'active') {
      activeCount += 1;
      working.add(task.agentId ?? 'solo');
    } else if (task.status === 'waiting') waitingCount += 1;
    else if (task.status === 'pending') pendingCount += 1;
    else if (task.status === 'skipped' || task.status === 'cancelled') skippedCount += 1;
    else if (task.status === 'failed') failedCount += 1;
    else if (task.status === 'interrupted') interruptedCount += 1;
  }
  return {
    tasks: resolved,
    groups: group(resolved),
    done,
    total: resolved.length,
    activeCount,
    waitingCount,
    pendingCount,
    skippedCount,
    failedCount,
    interruptedCount,
    outcome,
    ...(reason ? { reason } : {}),
    agentsWorking: working.size,
    signature: resolved
      .map((task) => `${task.id}\u0001${task.label}\u0001${task.agentId ?? ''}\u0001${(task.dependsOn ?? []).map((dependency) => dependency.id).join(',')}`)
      .join('\u0002'),
  };
}

function dependenciesFor(
  ids: readonly string[] | undefined,
  lookup: ReadonlyMap<string, { label: string; status: AgentPlanStatus }>,
): AgentPlanDependency[] | undefined {
  if (!ids || ids.length === 0) return undefined;
  const dependencies = ids.map((id) => {
    const entry = lookup.get(id);
    return {
      id,
      // A dependency the projection filtered out is still named, so a row is
      // never silently waiting on something invisible.
      label: entry?.label ?? id,
      status: entry?.status ?? 'skipped',
    };
  });
  return dependencies.length > 0 ? dependencies : undefined;
}

export function planFromSteps(
  steps: readonly PlanStep[],
  outcome: AgentPlanOutcome = 'running',
  reason?: string,
): AgentPlan {
  if (steps.length === 0) return EMPTY_AGENT_PLAN;
  const lookup = new Map(
    steps.map((step) => [step.id, { label: step.title, status: planStepStatus(step.status) }] as const),
  );
  return finalize(
    steps.map((step) => {
      const dependsOn = dependenciesFor(step.dependsOn, lookup);
      return {
        id: step.id,
        label: step.title,
        status: planStepStatus(step.status),
        agentId: null,
        agentLabel: null,
        ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
        ...(step.finishedAt !== undefined ? { finishedAt: step.finishedAt } : {}),
        ...(step.failureReason ? { failureReason: step.failureReason } : {}),
        ...(step.result ? { result: step.result } : {}),
        ...(step.executionRef ? { executionRef: step.executionRef } : {}),
        ...(dependsOn ? { dependsOn } : {}),
      };
    }),
    outcome,
    reason,
  );
}

/**
 * Fallback plan for an Agent-mode run that never published its own.
 *
 * The model's `update_plan` is the plan of record once it exists; this durable
 * task projection is what the panel shows before that (and for a run that ends
 * without ever planning), so the checklist is never empty. A step the runtime
 * skipped was not required for this run, so it is omitted rather than shown as
 * work that happened.
 */
export function planStepsFromTask(
  steps: readonly AgentTaskStep[],
  taskStatus?: import('../agent/task-runtime').AgentTaskStatus,
): PlanStep[] {
  const byId = new Map(steps.map((step) => [step.id, step] as const));
  return steps
    .filter((step) => step.status !== 'skipped')
    .map((step) => {
      const failedDependency = (step.dependsOn ?? [])
        .map((id) => byId.get(id))
        .find((dependency) => dependency?.status === 'failed');
      const status: PlanStepStatus = step.status === 'running'
        ? (taskStatus === 'waiting_for_approval' ? 'waiting' : 'active')
        : step.status === 'completed'
          ? 'done'
          : step.status === 'failed'
            ? 'blocked'
            : failedDependency
              ? 'blocked'
              : 'pending';
      return {
        id: step.id,
        title: step.title,
        status,
        ...(step.startedAt !== null ? { startedAt: step.startedAt } : {}),
        ...(step.finishedAt !== null ? { finishedAt: step.finishedAt } : {}),
        ...(step.error ? { failureReason: step.error } : failedDependency ? { failureReason: `Waiting on failed step "${failedDependency.title}".` } : {}),
        ...(step.result ? { result: step.result } : {}),
        ...(step.evidenceCount !== undefined ? { evidenceCount: step.evidenceCount } : {}),
        ...(step.requires?.length ? { executionRef: step.requires.join(', ') } : {}),
        ...(step.dependsOn && step.dependsOn.length > 0
          ? { dependsOn: step.dependsOn.filter((id) => id !== step.id) }
          : {}),
      };
    });
}

export interface SwarmPlanInput {
  graph: SerializedGraph | null;
  /** Live overlay from streamed task events; wins over the graph snapshot. */
  nodeStatus: Readonly<Record<string, TaskStatus>>;
  outcome?: AgentPlanOutcome;
  reason?: string;
}

export function planFromSwarmGraph({ graph, nodeStatus, outcome = 'running', reason }: SwarmPlanInput): AgentPlan {
  if (!graph || graph.nodes.length === 0) return EMPTY_AGENT_PLAN;

  const agentLabels = new Map<string, string>();
  let agentIndex = 0;
  for (const node of graph.nodes) {
    if (!node.assignedAgentId || agentLabels.has(node.assignedAgentId)) continue;
    agentIndex += 1;
    agentLabels.set(node.assignedAgentId, node.agentRole?.trim() || `Agent ${agentIndex}`);
  }

  const statusLookup = new Map(
    graph.nodes.map((node) => [
      node.id,
      { label: node.title, status: swarmStatus(nodeStatus[node.id] ?? node.status) },
    ] as const),
  );

  return finalize(
    graph.nodes.map((node) => {
      const dependsOn = dependenciesFor(node.dependsOn, statusLookup);
      return {
        id: node.id,
        label: node.title,
        status: swarmStatus(nodeStatus[node.id] ?? node.status),
        agentId: node.assignedAgentId ?? null,
        agentLabel: node.assignedAgentId ? agentLabels.get(node.assignedAgentId) ?? null : null,
        ...(dependsOn ? { dependsOn } : {}),
      };
    }),
    outcome,
    reason,
  );
}

/**
 * Fallback for conversations recorded before the plan was stored live (or a
 * server-run turn, whose tool calls only reach the transcript). Reads the most
 * recent `update_plan` call in the active branch — real recorded events, not
 * demo data.
 */
export function planFromMessages(
  messages: readonly MessageNode[],
  outcome: AgentPlanOutcome = 'running',
  reason?: string,
): AgentPlan {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const calls = messages[index]?.toolCalls;
    if (!calls) continue;
    for (let call = calls.length - 1; call >= 0; call -= 1) {
      const entry = calls[call];
      if (!entry || entry.toolName !== 'update_plan') continue;
      // Same rule the live executor applies: two active steps is a rejected
      // plan, not a checklist the UI should render.
      const parsed = parsePlanSteps(entry.arguments?.steps, { singleActive: true });
      if (parsed.ok) return planFromSteps(parsed.steps, outcome, reason);
    }
  }
  return EMPTY_AGENT_PLAN;
}

export interface PlanRuntimeContext {
  outcome: AgentPlanOutcome;
  reason?: string;
  pendingApproval: { messageId: string; toolCallId: string; toolName: string } | null;
  retryableMessageId: string | null;
  hasLiveAssistantActivity: boolean;
}

export function extractPlanRuntimeContext(messages: readonly MessageNode[]): PlanRuntimeContext {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'assistant') continue;

    const pendingTool = message.toolCalls?.find((tc) => tc.status === 'pending_approval');
    const pendingApproval = pendingTool
      ? { messageId: message.id, toolCallId: pendingTool.id, toolName: pendingTool.toolName }
      : null;

    const taskStatus = message.metadata?.agentTaskStatus;
    const issues = message.metadata?.agentTaskIssues;
    const lastEventWithDetail = [...(message.executionEvents ?? [])]
      .reverse()
      .find(
        (evt) =>
          evt.detail &&
          (evt.status === 'failed' ||
            evt.status === 'waiting' ||
            evt.kind === 'agent_waiting' ||
            evt.kind === 'agent_failed' ||
            evt.kind === 'verification_completed'),
      );

    let reason =
      message.error?.message?.trim() ||
      (issues && issues.length > 0 ? issues[0] : undefined) ||
      lastEventWithDetail?.detail;

    if (!reason && pendingApproval) {
      reason = `Approval required for "${pendingApproval.toolName}" before continuing.`;
    }

    const hasText = (message.content ?? []).some(
      (part) => part.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0,
    );
    const hasTools = (message.toolCalls?.length ?? 0) > 0;

    let outcome: AgentPlanOutcome;
    if (pendingApproval || taskStatus === 'waiting_for_approval') {
      outcome = 'waiting_for_approval';
    } else if (taskStatus === 'paused') {
      outcome = 'paused';
    } else if (message.status === 'pending') {
      outcome = 'not_started';
    } else if (message.status === 'streaming') {
      outcome = taskStatus === 'planning' ? 'preparing' : 'running';
    } else if (message.status === 'error') {
      outcome = 'failed';
    } else if (message.status === 'partial') {
      outcome = 'interrupted';
    } else if (message.status === 'cancelled' || message.status === 'aborted') {
      outcome = 'cancelled';
    } else {
      outcome = 'completed';
    }

    const retryableMessageId =
      outcome === 'failed' && message.parentId && message.error?.retryable !== false
        ? message.id
        : null;

    return {
      outcome,
      ...(reason ? { reason } : {}),
      pendingApproval,
      retryableMessageId,
      hasLiveAssistantActivity: message.status === 'streaming' && (hasText || hasTools),
    };
  }

  return {
    outcome: 'running',
    pendingApproval: null,
    retryableMessageId: null,
    hasLiveAssistantActivity: false,
  };
}

/**
 * The outcome of the turn that owns this plan, read from the transcript the
 * panel already subscribes to. No new runtime state and no second event
 * channel: the message's own terminal status is the authority.
 */
export function planOutcomeFromMessages(messages: readonly MessageNode[]): AgentPlanOutcome {
  return extractPlanRuntimeContext(messages).outcome;
}

/**
 * Reconciles the plan's own step states with the message outcome so a plan
 * with failed, waiting, interrupted, or idle steps never misreports its state.
 */
export function resolvePlanOutcome(
  plan: AgentPlan,
  ctx: Pick<PlanRuntimeContext, 'hasLiveAssistantActivity'>,
): AgentPlanOutcome {
  if (plan.total === 0) return plan.outcome;
  if (plan.outcome === 'completed' && plan.failedCount > 0) return 'failed';
  if (plan.outcome === 'completed' && (plan.interruptedCount > 0 || (plan.done + plan.skippedCount < plan.total))) {
    return 'interrupted';
  }
  if (plan.outcome === 'running') {
    if (plan.failedCount > 0 && plan.activeCount === 0 && plan.waitingCount === 0) return 'failed';
    if (plan.waitingCount > 0 && plan.activeCount === 0) return 'waiting_for_approval';
    if (plan.done === 0 && plan.activeCount === 0 && plan.waitingCount === 0 && plan.failedCount === 0 && plan.interruptedCount === 0) {
      return ctx.hasLiveAssistantActivity ? 'preparing' : 'not_started';
    }
  }
  return plan.outcome;
}

/**
 * The plan carried by one streamed `update_plan` call, or null.
 *
 * Server-owned runs execute the tool in the backend, so the browser never sees
 * a store write for it: the plan has to come off the same tool-call event that
 * the transcript shows. Validation matches the executors, so a call the run
 * rejected never becomes the user's checklist.
 */
export function planStepsFromToolCall(
  call: { toolName?: string; arguments?: Record<string, unknown> } | null | undefined,
): PlanStep[] | null {
  if (!call || call.toolName !== 'update_plan') return null;
  const parsed = parsePlanSteps(call.arguments?.steps, { singleActive: true });
  return parsed.ok ? parsed.steps : null;
}

export interface AgentPlanInput {
  mode: InteractionMode;
  /** Stored plan for this conversation (Agent mode). */
  planSteps: readonly PlanStep[];
  /** Active-branch transcript, used only when no live plan is stored. */
  messages: readonly MessageNode[];
  swarm: SwarmPlanInput | null;
  /** How the owning run ended; resolves a step left active at termination. */
  outcome?: AgentPlanOutcome;
  reason?: string;
}

export function buildAgentPlan(input: AgentPlanInput): AgentPlan {
  if (input.mode === 'chat' || input.mode === 'research') return EMPTY_AGENT_PLAN;
  const outcome = input.outcome ?? 'running';
  if (input.mode === 'swarm') {
    return input.swarm ? planFromSwarmGraph({ ...input.swarm, outcome, reason: input.reason }) : EMPTY_AGENT_PLAN;
  }
  if (input.planSteps.length > 0) return planFromSteps(input.planSteps, outcome, input.reason);
  return planFromMessages(input.messages, outcome, input.reason);
}
