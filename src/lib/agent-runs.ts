import type { AgentStatus } from '../types/swarm/agent';
import type { BlackboardEntry } from '../types/swarm/blackboard';
import type { AgentMessage } from '../types/swarm/messages';
import type { CostRollup, SwarmRun } from '../types/swarm/run';
import type { SerializedGraph, TaskNode, TaskStatus } from '../types/swarm/task-graph';
import type { SwarmArtifact } from '../types/swarm/artifacts';
import type { ReviewVerdict } from '../types/swarm/verification';
import type { RunEvent as ServerRunEvent } from '../server/types';
import { AgentNameAllocator, isLegacyGenericName } from '../swarm/agent-identity';
import {
  isTerminalAgentRunStatus,
  type AgentRunStatus,
  type AgentRunStep,
  type AgentFailureSummary,
  type AgentRunView,
  type AgentRunsNormalizedEvent,
  type AgentToolActivity,
  type SwarmArtifactRef,
  type SwarmRunsState,
  type SwarmStage,
  type WaitingReason,
} from '../types/swarm/agent-runs';

const MAX_SEEN_EVENT_IDS = 1500;
const MAX_STEPS_PER_AGENT = 80;
const MAX_TOOLS_PER_AGENT = 80;

export function createInitialAgentRunsState(
  runId: string,
  rootTask = '',
  startedAt: number | null = null,
): SwarmRunsState {
  const now = startedAt ?? Date.now();
  return {
    schemaVersion: 1,
    runId,
    rootTask,
    stage: 'queued',
    startedAt,
    completedAt: null,
    updatedAt: now,
    lastSequence: 0,
    seenEventIds: [],
    plannedTaskCount: 0,
    tasksCompletedCount: 0,
    tasksTotalCount: 0,
    spawnedAgentCount: 0,
    queuedCount: 0,
    startingCount: 0,
    runningCount: 0,
    waitingCount: 0,
    completedCount: 0,
    failedCount: 0,
    cancelledCount: 0,
    taskStatuses: {},
    agentsByTaskId: {},
    agentOrder: [],
    taskIdByAgentId: {},
    artifacts: [],
    synthesis: {
      status: 'idle',
      includedCount: 0,
      rejectedCount: 0,
      caveats: [],
      contributedAgentIds: [],
      failedTaskTitles: [],
    },
  };
}

function errorTextOf(err: unknown): string {
  if (!err) return 'Execution failed';
  if (typeof err === 'string') return err;
  if (typeof err === 'object') {
    const rec = err as { kind?: unknown; message?: unknown; cause?: unknown };
    const kind = typeof rec.kind === 'string' ? rec.kind : '';
    const msg = typeof rec.message === 'string'
      ? rec.message
      : typeof rec.cause === 'string'
        ? rec.cause
        : '';
    if (kind && msg) return `${kind}: ${msg}`;
    if (msg) return msg;
    if (kind) return kind;
  }
  return String(err);
}

function failureSummaryOf(err: unknown): AgentFailureSummary | undefined {
  if (!err) return undefined;
  const rec = typeof err === 'object' ? err as { kind?: unknown; retryable?: unknown; normalized?: unknown } : null;
  const normalized = rec?.normalized && typeof rec.normalized === 'object'
    ? rec.normalized as import('../diagnostics/types').NormalizedError
    : undefined;
  const kind = rec && typeof rec.kind === 'string' ? rec.kind : undefined;
  const retryable = rec && typeof rec.retryable === 'boolean'
    ? rec.retryable
    : normalized?.retryable;
  return {
    message: errorTextOf(err),
    ...(kind ? { kind } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(normalized ? { normalized } : {}),
  };
}

function summarizeText(raw: string | null | undefined, max = 160): string | undefined {
  if (!raw) return undefined;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatToolActivityLabel(toolName: string): string {
  switch (toolName) {
    case 'web_search': return 'Searching web';
    case 'web_open': return 'Opening source';
    case 'run_code': return 'Running code';
    case 'run_shell': return 'Running command';
    case 'read_file': return 'Reading file';
    case 'write_file': return 'Writing file';
    case 'edit_file': return 'Editing file';
    case 'list_files': return 'Listing files';
    case 'spawn_subagents': return 'Delegating sub-agents';
    default: return `Running ${toolName.replace(/[_-]+/g, ' ')}`;
  }
}

function closeOpenSteps(
  steps: AgentRunStep[],
  nextStatus: 'completed' | 'failed' | 'cancelled',
  at: number,
): AgentRunStep[] {
  return steps.map((step) => {
    if (step.status !== 'running' && step.status !== 'waiting') return step;
    const durationMs = step.startedAt !== undefined ? Math.max(0, at - step.startedAt) : step.durationMs;
    return {
      ...step,
      status: nextStatus,
      completedAt: at,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  });
}

function appendStep(steps: AgentRunStep[], next: AgentRunStep): AgentRunStep[] {
  const existingIdx = steps.findIndex((s) => s.id === next.id);
  if (existingIdx >= 0) {
    const copy = [...steps];
    copy[existingIdx] = { ...copy[existingIdx], ...next };
    return copy;
  }
  const closed = next.status === 'running' || next.status === 'waiting'
    ? steps.map((s) =>
        (s.status === 'running' && s.kind === 'activity')
          ? {
              ...s,
              status: 'completed' as const,
              completedAt: next.startedAt,
              ...(s.startedAt !== undefined && next.startedAt !== undefined
                ? { durationMs: Math.max(0, next.startedAt - s.startedAt) }
                : {}),
            }
          : s,
      )
    : steps;
  const merged = [...closed, next];
  return merged.length > MAX_STEPS_PER_AGENT ? merged.slice(-MAX_STEPS_PER_AGENT) : merged;
}

function mapRawAgentStatus(
  raw: AgentStatus,
  current: AgentRunView,
  at: number,
): Partial<AgentRunView> {
  switch (raw) {
    case 'idle':
      return {
        rawAgentStatus: raw,
        status: current.spawned ? 'starting' : 'queued',
        updatedAt: at,
      };
    case 'thinking':
      return {
        rawAgentStatus: raw,
        status: 'running',
        waitingReason: undefined,
        waitingDetail: undefined,
        currentActivity:
          current.currentActivity && current.status === 'running'
            ? current.currentActivity
            : 'Processing task',
        updatedAt: at,
      };
    case 'calling_tool':
      return {
        rawAgentStatus: raw,
        status: 'running',
        waitingReason: undefined,
        waitingDetail: undefined,
        updatedAt: at,
      };
    case 'awaiting_child':
      return {
        rawAgentStatus: raw,
        status: 'waiting',
        waitingReason: current.waitingReason ?? 'child',
        waitingDetail: current.waitingDetail ?? 'Waiting for delegated sub-agent',
        currentActivity: current.waitingDetail ?? 'Waiting for delegated sub-agent',
        updatedAt: at,
      };
    case 'done': {
      const steps = closeOpenSteps(current.steps, 'completed', at);
      return {
        rawAgentStatus: raw,
        status: 'completed',
        waitingReason: undefined,
        waitingDetail: undefined,
        currentActivity: current.verification?.status === 'pending' ? 'Awaiting verification' : 'Completed task',
        completedAt: current.completedAt ?? at,
        updatedAt: at,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
    }
    case 'failed': {
      const steps = closeOpenSteps(current.steps, 'failed', at);
      return {
        rawAgentStatus: raw,
        status: 'failed',
        waitingReason: undefined,
        waitingDetail: undefined,
        currentActivity: current.error?.message ? 'Failed' : 'Execution failed',
        completedAt: current.completedAt ?? at,
        updatedAt: at,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
    }
    case 'cancelled': {
      const steps = closeOpenSteps(current.steps, 'cancelled', at);
      return {
        rawAgentStatus: raw,
        status: 'cancelled',
        waitingReason: undefined,
        waitingDetail: undefined,
        currentActivity: 'Cancelled',
        completedAt: current.completedAt ?? at,
        updatedAt: at,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
    }
  }
}

function recomputeCountsAndStage(draft: SwarmRunsState): void {
  let spawnedAgentCount = 0;
  let queuedCount = 0;
  let startingCount = 0;
  let runningCount = 0;
  let waitingCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;

  for (const taskId of draft.agentOrder) {
    const agent = draft.agentsByTaskId[taskId];
    if (!agent) continue;
    if (agent.spawned) spawnedAgentCount++;
    switch (agent.status) {
      case 'queued':
        queuedCount++;
        break;
      case 'starting':
        startingCount++;
        break;
      case 'running':
        runningCount++;
        break;
      case 'waiting':
        waitingCount++;
        break;
      case 'completed':
        completedCount++;
        break;
      case 'failed':
        failedCount++;
        break;
      case 'cancelled':
        cancelledCount++;
        break;
    }
  }

  const allTaskStatuses = Object.values(draft.taskStatuses);
  const tasksTotalCount = allTaskStatuses.length;
  const tasksCompletedCount = allTaskStatuses.filter((st) => st === 'done' || st === 'succeeded').length;
  const plannedTaskCount = allTaskStatuses.filter((st) => st === 'pending' || st === 'ready').length;

  draft.spawnedAgentCount = spawnedAgentCount;
  draft.queuedCount = queuedCount;
  draft.startingCount = startingCount;
  draft.runningCount = runningCount;
  draft.waitingCount = waitingCount;
  draft.completedCount = completedCount;
  draft.failedCount = failedCount;
  draft.cancelledCount = cancelledCount;
  draft.plannedTaskCount = plannedTaskCount;
  draft.tasksTotalCount = tasksTotalCount;
  draft.tasksCompletedCount = tasksCompletedCount;

  // Distinguish all child agents stopping from verification/aggregation/synthesis still running.
  const isTerminalStage =
    draft.stage === 'completed' ||
    draft.stage === 'partial' ||
    draft.stage === 'failed' ||
    draft.stage === 'aborted';
  if (!isTerminalStage) {
    if (draft.synthesis.status === 'synthesizing') {
      draft.stage = 'synthesizing';
    } else if (draft.synthesis.status === 'aggregating') {
      draft.stage = 'aggregating';
    } else if (
      spawnedAgentCount > 0 &&
      runningCount === 0 &&
      startingCount === 0 &&
      waitingCount === 0 &&
      queuedCount === 0 &&
      completedCount + failedCount + cancelledCount === spawnedAgentCount &&
      Object.values(draft.agentsByTaskId).some((a) => a.verification?.status === 'pending')
    ) {
      draft.stage = 'validating';
    }
  }
}

export function displayNameOfAgent(agent: Pick<AgentRunView, 'displayName' | 'name'>): string {
  return agent.displayName?.trim() || agent.name;
}

function legacyIdentityFor(
  draft: SwarmRunsState,
  args: { taskId: string; role?: string; title?: string; description?: string; seed?: string },
): { displayName: string; source: 'legacy'; outcome: 'fallback'; assignedAt: number } {
  const allocator = new AgentNameAllocator(
    Object.values(draft.agentsByTaskId)
      .map((agent) => agent.displayName ?? agent.name)
      .filter(Boolean),
  );
  const role = args.role?.trim() || 'Specialist';
  const rawTitle = args.title?.trim() || '';
  const title = rawTitle || role || 'Assigned task';
  // Old persisted runs showed the task title as the primary label. Keep that
  // deterministic legacy label when it is a usable, unique human label.
  if (
    rawTitle.length >= 2 &&
    rawTitle.length <= 32 &&
    /^[A-Za-z][A-Za-z '-]*$/.test(rawTitle) &&
    rawTitle.toLowerCase() !== role.toLowerCase() &&
    !allocator.has(rawTitle)
  ) {
    return {
      displayName: rawTitle,
      source: 'legacy',
      outcome: 'fallback',
      assignedAt: Date.now(),
    };
  }
  const { assignment } = allocator.allocate({
    role,
    taskTitle: title,
    taskDescription: args.description ?? '',
    taskId: args.seed ?? args.taskId,
    source: 'legacy',
  });
  return {
    displayName: assignment.displayName,
    source: 'legacy',
    outcome: 'fallback',
    assignedAt: assignment.assignedAt,
  };
}

function ensureAgentView(
  draft: SwarmRunsState,
  taskId: string,
  seed: Partial<AgentRunView> = {},
): AgentRunView {
  const existing = draft.agentsByTaskId[taskId];
  if (existing) return existing;
  const displayName = seed.displayName ?? seed.name ?? `Task ${taskId.slice(0, 8)}`;
  const created: AgentRunView = {
    agentId: seed.agentId ?? taskId,
    runId: draft.runId,
    taskId,
    parentAgentId: seed.parentAgentId,
    parentTaskId: seed.parentTaskId,
    depth: seed.depth ?? 1,
    name: displayName,
    displayName,
    role: seed.role,
    taskTitle: seed.taskTitle,
    namingSource: seed.namingSource,
    namingOutcome: seed.namingOutcome,
    identityAssignedAt: seed.identityAssignedAt,
    taskDescription: seed.taskDescription ?? '',
    spawned: seed.spawned ?? false,
    ...(seed.resumedFromCheckpoint ? { resumedFromCheckpoint: true } : {}),
    status: seed.status ?? 'queued',
    waitingReason: seed.waitingReason,
    waitingDetail: seed.waitingDetail,
    currentActivity: seed.currentActivity,
    startedAt: seed.startedAt,
    updatedAt: seed.updatedAt,
    completedAt: seed.completedAt,
    completedSteps: seed.completedSteps ?? 0,
    totalSteps: seed.totalSteps,
    attempts: seed.attempts ?? 0,
    previousAgentIds: seed.previousAgentIds ?? [],
    steps: seed.steps ?? [],
    toolCalls: seed.toolCalls ?? [],
    verification: seed.verification,
    resultSubmitted: seed.resultSubmitted,
    result: seed.result,
    error: seed.error,
    tokensUsed: seed.tokensUsed,
  };
  draft.agentsByTaskId[taskId] = created;
  if (!draft.agentOrder.includes(taskId)) {
    draft.agentOrder = [...draft.agentOrder, taskId];
  }
  if (created.agentId) {
    draft.taskIdByAgentId[created.agentId] = taskId;
  }
  return created;
}

function resolveTaskIdForAgentEvent(
  draft: SwarmRunsState,
  agentId: string,
  taskId?: string,
): string | undefined {
  if (taskId && draft.agentsByTaskId[taskId]) return taskId;
  const byAgent = draft.taskIdByAgentId[agentId];
  if (byAgent) return byAgent;
  return taskId;
}

export function reduceAgentRunsEvent(
  state: SwarmRunsState,
  event: AgentRunsNormalizedEvent,
): SwarmRunsState {
  if (event.runId && state.runId && event.runId !== state.runId) {
    return state;
  }

  if (event.id && state.seenEventIds.includes(event.id)) {
    return state;
  }

  if (typeof event.sequence === 'number' && event.sequence > 0 && event.sequence <= state.lastSequence) {
    return state;
  }

  const at = event.timestamp ?? Date.now();
  const nextSeen = event.id
    ? [...state.seenEventIds.slice(-(MAX_SEEN_EVENT_IDS - 1)), event.id]
    : state.seenEventIds;

  const draft: SwarmRunsState = {
    ...state,
    updatedAt: Math.max(state.updatedAt, at),
    lastSequence: typeof event.sequence === 'number' && event.sequence > state.lastSequence
      ? event.sequence
      : state.lastSequence,
    seenEventIds: nextSeen,
    taskStatuses: { ...state.taskStatuses },
    agentsByTaskId: { ...state.agentsByTaskId },
    agentOrder: [...state.agentOrder],
    taskIdByAgentId: { ...state.taskIdByAgentId },
    artifacts: [...state.artifacts],
    synthesis: {
      ...state.synthesis,
      caveats: [...state.synthesis.caveats],
      contributedAgentIds: [...state.synthesis.contributedAgentIds],
      failedTaskTitles: [...state.synthesis.failedTaskTitles],
    },
  };

  switch (event.type) {
    case 'run_started':
      if (!draft.startedAt) draft.startedAt = at;
      if (event.task) draft.rootTask = event.task;
      if (draft.stage === 'queued') draft.stage = 'planning';
      break;

    case 'planning_started':
      if (!draft.startedAt) draft.startedAt = at;
      if (draft.stage === 'queued') draft.stage = 'planning';
      break;

    case 'planning_progress':
      if (!draft.startedAt) draft.startedAt = at;
      if (draft.stage === 'queued') draft.stage = 'planning';
      if (event.message) draft.planningStatus = event.message;
      break;

    case 'run_status': {
      const st = event.status;
      if (st === 'planning') {
        draft.stage = 'planning';
      } else if (st === 'running') {
        if (draft.stage === 'queued' || draft.stage === 'planning') {
          draft.stage = 'running';
        }
      } else if (st === 'synthesizing') {
        draft.stage = 'synthesizing';
        draft.synthesis.status = 'synthesizing';
        draft.synthesis.startedAt ??= at;
      } else if (st === 'done') {
        const hasPartialFailure =
          draft.failedCount > 0 ||
          draft.cancelledCount > 0 ||
          Object.values(draft.taskStatuses).some((t) => t === 'failed' || t === 'skipped' || t === 'blocked');
        draft.stage = hasPartialFailure ? 'partial' : 'completed';
        draft.completedAt ??= at;
        draft.synthesis.status = 'completed';
        draft.synthesis.completedAt ??= at;
      } else if (st === 'failed') {
        draft.stage = 'failed';
        draft.completedAt ??= at;
      } else if (st === 'aborted') {
        draft.stage = 'aborted';
        draft.completedAt ??= at;
      }
      break;
    }

    case 'graph_updated': {
      draft.planningStatus = undefined;
      const nodes = event.graph?.nodes ?? [];
      const spawnParentByChildId = new Map<string, string>();
      for (const edge of event.graph?.edges ?? []) {
        if (edge.kind === 'spawned') {
          spawnParentByChildId.set(String(edge.to), String(edge.from));
        }
      }
      for (const node of nodes) {
        const tid = String(node.id);
        const existingStatus = draft.taskStatuses[tid];
        // Never let a stale graph snapshot un-complete or re-run an already terminal node.
        const keepExisting =
          existingStatus &&
          (existingStatus === 'done' || existingStatus === 'failed' || existingStatus === 'cancelled' || existingStatus === 'skipped');
        if (!keepExisting) {
          draft.taskStatuses[tid] = node.status;
        }

        const existingAgent = draft.agentsByTaskId[tid];
        const nodeRole = node.agentRole ?? node.contract?.role ?? undefined;
        const structuredName = node.agentName;
        const legacyName = !structuredName && !existingAgent?.displayName
          ? legacyIdentityFor(draft, {
              taskId: tid,
              role: nodeRole,
              title: node.title,
              description: node.instruction,
            })
          : undefined;
        const graphDisplayName = structuredName?.displayName
          ?? existingAgent?.displayName
          ?? legacyName?.displayName
          ?? existingAgent?.name
          ?? node.title;
        const graphNamingSource = structuredName?.source ?? existingAgent?.namingSource ?? legacyName?.source;
        const graphNamingOutcome = structuredName?.outcome ?? existingAgent?.namingOutcome ?? legacyName?.outcome;
        const graphAssignedAt = structuredName?.assignedAt ?? existingAgent?.identityAssignedAt ?? legacyName?.assignedAt;
        const resolvedParentTaskId = node.contract?.parentTaskId
          ? String(node.contract.parentTaskId)
          : spawnParentByChildId.get(tid)
            ? spawnParentByChildId.get(tid)
            : (node as unknown as { parentTaskId?: string }).parentTaskId
              ? String((node as unknown as { parentTaskId?: string }).parentTaskId)
              : undefined;

        if (existingAgent) {
          draft.agentsByTaskId[tid] = {
            ...existingAgent,
            name: graphDisplayName,
            displayName: graphDisplayName,
            role: existingAgent.role ?? nodeRole,
            taskTitle: existingAgent.taskTitle ?? node.title,
            namingSource: graphNamingSource,
            namingOutcome: graphNamingOutcome,
            identityAssignedAt: graphAssignedAt,
            taskDescription: existingAgent.taskDescription || node.instruction,
            parentTaskId: existingAgent.parentTaskId ?? resolvedParentTaskId,
          };
        } else if (node.assignedAgentId || (node.attempts && node.attempts.length > 0)) {
          // Graph snapshot already reflects an assigned/executed node (e.g., checkpoint restore or late reconnect).
          const aid = node.assignedAgentId ? String(node.assignedAgentId) : `restored-${tid}`;
          const mappedStatus: AgentRunStatus =
            node.status === 'done' || node.status === 'succeeded'
              ? 'completed'
              : node.status === 'failed'
                ? 'failed'
                : node.status === 'cancelled' || node.status === 'skipped' || node.status === 'blocked'
                  ? 'cancelled'
                  : 'running';
          ensureAgentView(draft, tid, {
            agentId: aid,
            parentTaskId: resolvedParentTaskId,
            depth: node.depth + 1,
            name: graphDisplayName,
            displayName: graphDisplayName,
            role: nodeRole,
            taskTitle: node.title,
            namingSource: graphNamingSource,
            namingOutcome: graphNamingOutcome,
            identityAssignedAt: graphAssignedAt,
            taskDescription: node.instruction,
            spawned: Boolean(node.assignedAgentId),
            resumedFromCheckpoint: !node.assignedAgentId && node.status === 'done',
            status: mappedStatus,
            attempts: Math.max(1, node.attempts?.length ?? 1),
            startedAt: node.startedAt ?? undefined,
            completedAt: node.finishedAt ?? undefined,
            updatedAt: at,
            currentActivity: mappedStatus === 'completed' ? 'Completed task' : 'Working on task',
            ...(node.result ? { resultSubmitted: true, result: { summary: summarizeText(node.result) ?? 'Completed' } } : {}),
            ...(node.error ? { error: failureSummaryOf(node.error) } : {}),
          });
        }
      }
      if (draft.stage === 'planning' || draft.stage === 'queued') {
        draft.stage = 'running';
      }
      break;
    }

    case 'task_ready': {
      const current = draft.taskStatuses[event.taskId];
      if (!current || current === 'pending') {
        draft.taskStatuses[event.taskId] = 'ready';
      }
      break;
    }

    case 'agent_queued': {
      const existing = draft.agentsByTaskId[event.taskId];
      if (existing && (existing.spawned || isTerminalAgentRunStatus(existing.status))) {
        break;
      }
      const queuedLegacy = !event.displayName && !existing?.displayName
        ? legacyIdentityFor(draft, { taskId: event.taskId, role: event.role, title: event.title, description: event.title })
        : undefined;
      const queuedDisplayName = event.displayName ?? existing?.displayName ?? queuedLegacy?.displayName ?? event.title ?? `Task ${event.taskId.slice(0, 8)}`;
      const next = ensureAgentView(draft, event.taskId, {
        name: queuedDisplayName,
        displayName: queuedDisplayName,
        role: event.role,
        taskTitle: event.title,
        namingSource: event.namingSource ?? existing?.namingSource ?? queuedLegacy?.source,
        namingOutcome: existing?.namingOutcome ?? queuedLegacy?.outcome,
        identityAssignedAt: existing?.identityAssignedAt ?? queuedLegacy?.assignedAt,
        spawned: false,
        status: 'queued',
        waitingReason: event.reason,
        waitingDetail: event.reason === 'resources' ? 'Waiting for available worker slot' : 'Waiting for dependency',
        currentActivity: event.reason === 'resources' ? 'Queued for worker pool' : 'Waiting on dependencies',
        updatedAt: at,
      });
      draft.agentsByTaskId[event.taskId] = {
        ...next,
        name: queuedDisplayName,
        displayName: queuedDisplayName,
        status: 'queued',
        waitingReason: event.reason,
        waitingDetail: event.reason === 'resources' ? 'Waiting for available worker slot' : 'Waiting for dependency',
        currentActivity: event.reason === 'resources' ? 'Queued for worker pool' : 'Waiting on dependencies',
        updatedAt: at,
      };
      break;
    }

    case 'agent_spawned': {
      const existing = draft.agentsByTaskId[event.taskId];
      if (existing && isTerminalAgentRunStatus(existing.status) && event.attemptIndex <= existing.attempts) {
        break;
      }
      const prevIds = existing && existing.agentId !== event.agentId && existing.spawned
        ? Array.from(new Set([...existing.previousAgentIds, existing.agentId]))
        : existing?.previousAgentIds ?? [];
      // A retry of the same logical task keeps the first assigned display name.
      let resolvedDisplayName = existing?.displayName ?? event.displayName;
      let resolvedSource = existing?.namingSource ?? event.namingSource;
      let resolvedOutcome = existing?.namingOutcome ?? event.namingOutcome;
      let resolvedAssignedAt = existing?.identityAssignedAt ?? event.identityAssignedAt;
      if (!resolvedDisplayName) {
        if (event.name && !isLegacyGenericName(event.name, event.role, event.taskTitle)) {
          resolvedDisplayName = event.name;
          resolvedSource = resolvedSource ?? 'legacy';
          resolvedOutcome = resolvedOutcome ?? 'accepted';
        } else {
          const fallback = legacyIdentityFor(draft, {
            taskId: event.taskId,
            role: event.role,
            title: event.taskTitle ?? event.name,
            description: event.taskDescription,
            seed: String(event.agentId || event.taskId),
          });
          resolvedDisplayName = fallback.displayName;
          resolvedSource = resolvedSource ?? fallback.source;
          resolvedOutcome = resolvedOutcome ?? fallback.outcome;
          resolvedAssignedAt = resolvedAssignedAt ?? fallback.assignedAt;
        }
      }
      if (!existing?.displayName && resolvedDisplayName) {
        const allocator = new AgentNameAllocator(
          Object.values(draft.agentsByTaskId)
            .filter((agent) => agent.taskId !== event.taskId)
            .map((agent) => agent.displayName ?? agent.name)
            .filter(Boolean),
        );
        const checked = allocator.allocate({
          role: event.role,
          taskTitle: event.taskTitle ?? event.name,
          taskDescription: event.taskDescription,
          taskId: String(event.agentId || event.taskId),
          proposedName: resolvedDisplayName,
          source: resolvedSource ?? 'legacy',
        });
        resolvedDisplayName = checked.assignment.displayName;
        resolvedSource = checked.assignment.source;
        resolvedOutcome = checked.assignment.outcome;
        resolvedAssignedAt = checked.assignment.assignedAt;
      }
      const nextSteps = appendStep(existing?.steps ?? [], {
        id: `attempt:${event.attemptIndex}`,
        kind: 'lifecycle',
        label: event.attemptIndex > 1 ? `Retry attempt #${event.attemptIndex}` : 'Agent spawned',
        detail: event.role ?? resolvedDisplayName,
        status: 'completed',
        startedAt: at,
        completedAt: at,
      });
      const updated = ensureAgentView(draft, event.taskId, {
        agentId: event.agentId,
        parentAgentId: event.parentAgentId ?? undefined,
        parentTaskId: event.parentTaskId ?? undefined,
        depth: event.depth,
        name: resolvedDisplayName,
        displayName: resolvedDisplayName,
        role: event.role,
        taskTitle: event.taskTitle ?? existing?.taskTitle,
        namingSource: resolvedSource,
        namingOutcome: resolvedOutcome,
        identityAssignedAt: resolvedAssignedAt,
        taskDescription: event.taskDescription,
        spawned: true,
        status: 'starting',
        startedAt: existing?.startedAt ?? at,
        updatedAt: at,
        attempts: event.attemptIndex,
        previousAgentIds: prevIds,
        steps: nextSteps,
      });
      draft.agentsByTaskId[event.taskId] = {
        ...updated,
        agentId: event.agentId,
        parentAgentId: updated.parentAgentId ?? event.parentAgentId ?? undefined,
        parentTaskId: updated.parentTaskId ?? event.parentTaskId ?? undefined,
        depth: event.depth,
        name: resolvedDisplayName,
        displayName: resolvedDisplayName,
        role: event.role ?? updated.role,
        taskTitle: event.taskTitle ?? updated.taskTitle,
        namingSource: resolvedSource,
        namingOutcome: resolvedOutcome,
        identityAssignedAt: resolvedAssignedAt,
        taskDescription: event.taskDescription || updated.taskDescription,
        spawned: true,
        status: 'starting',
        waitingReason: undefined,
        waitingDetail: undefined,
        currentActivity: 'Initializing specialist context',
        startedAt: updated.startedAt ?? at,
        updatedAt: at,
        completedAt: undefined,
        error: event.attemptIndex > updated.attempts ? undefined : updated.error,
        attempts: Math.max(updated.attempts, event.attemptIndex),
        previousAgentIds: prevIds,
        steps: nextSteps,
        completedSteps: nextSteps.filter((s) => s.status === 'completed').length,
      };
      draft.taskIdByAgentId[event.agentId] = event.taskId;
      draft.taskStatuses[event.taskId] = 'running';
      if (draft.stage === 'planning' || draft.stage === 'queued') {
        draft.stage = 'running';
      }
      break;
    }

    case 'task_started': {
      const attempt = event.attemptIndex ?? event.attempt ?? 1;
      const existing = draft.agentsByTaskId[event.taskId];
      if (existing && isTerminalAgentRunStatus(existing.status) && attempt <= existing.attempts) {
        break;
      }
      if (event.agentId) {
        draft.taskIdByAgentId[event.agentId] = event.taskId;
      }
      if (existing) {
        draft.agentsByTaskId[event.taskId] = {
          ...existing,
          agentId: event.agentId ?? existing.agentId,
          spawned: Boolean(event.agentId || existing.spawned),
          status: existing.status === 'queued' ? 'starting' : existing.status,
          startedAt: existing.startedAt ?? at,
          updatedAt: at,
          attempts: Math.max(existing.attempts, attempt),
        };
      }
      draft.taskStatuses[event.taskId] = 'running';
      break;
    }

    case 'task_retrying': {
      const existing = draft.agentsByTaskId[event.taskId];
      if (!existing) break;
      const reason = errorTextOf(event.error);
      const steps = appendStep(closeOpenSteps(existing.steps, 'failed', at), {
        id: `retry:${event.attemptIndex ?? existing.attempts}`,
        kind: 'lifecycle',
        label: `Attempt #${event.attemptIndex ?? existing.attempts} failed — scheduling retry`,
        detail: summarizeText(reason, 120),
        status: 'waiting',
        startedAt: at,
      });
      draft.agentsByTaskId[event.taskId] = {
        ...existing,
        status: 'waiting',
        waitingReason: 'resources',
        waitingDetail: `Waiting to retry (after attempt #${event.attemptIndex ?? existing.attempts})`,
        currentActivity: `Retrying after failure: ${summarizeText(reason, 80) ?? 'error'}`,
        completedAt: undefined,
        updatedAt: at,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
      break;
    }

    case 'task_blocked': {
      draft.taskStatuses[event.taskId] = 'blocked';
      const existing = draft.agentsByTaskId[event.taskId];
      if (existing && !isTerminalAgentRunStatus(existing.status)) {
        const nextStatus: AgentRunStatus = existing.spawned ? 'cancelled' : 'waiting';
        draft.agentsByTaskId[event.taskId] = {
          ...existing,
          status: nextStatus,
          waitingReason: nextStatus === 'waiting' ? 'dependency' : undefined,
          waitingDetail: event.reason,
          currentActivity: event.reason ?? 'Blocked by dependency',
          updatedAt: at,
          ...(nextStatus === 'cancelled' ? { completedAt: existing.completedAt ?? at } : {}),
        };
      }
      break;
    }

    case 'task_failed': {
      draft.taskStatuses[event.taskId] = 'failed';
      const existing = draft.agentsByTaskId[event.taskId];
      if (existing && existing.status !== 'cancelled') {
        const msg = errorTextOf(event.error);
        const steps = closeOpenSteps(existing.steps, 'failed', at);
        draft.agentsByTaskId[event.taskId] = {
          ...existing,
          status: 'failed',
          waitingReason: undefined,
          waitingDetail: undefined,
          currentActivity: 'Failed',
          error: failureSummaryOf(event.error) ?? { message: msg },
          completedAt: existing.completedAt ?? at,
          updatedAt: at,
          steps,
          completedSteps: steps.filter((s) => s.status === 'completed').length,
        };
      }
      break;
    }

    case 'task_progress': {
      const prevTaskStatus = draft.taskStatuses[event.taskId];
      if (
        prevTaskStatus !== 'done' &&
        prevTaskStatus !== 'failed' &&
        prevTaskStatus !== 'cancelled' &&
        prevTaskStatus !== 'skipped'
      ) {
        draft.taskStatuses[event.taskId] = event.status;
      } else if (event.status === 'done' || event.status === 'failed' || event.status === 'cancelled' || event.status === 'skipped') {
        draft.taskStatuses[event.taskId] = event.status;
      }

      const existing = draft.agentsByTaskId[event.taskId];
      if (existing) {
        if (event.status === 'done' || event.status === 'succeeded') {
          const steps = closeOpenSteps(existing.steps, 'completed', at);
          draft.agentsByTaskId[event.taskId] = {
            ...existing,
            status: 'completed',
            waitingReason: undefined,
            waitingDetail: undefined,
            currentActivity: 'Completed task',
            completedAt: existing.completedAt ?? at,
            updatedAt: at,
            steps,
            completedSteps: steps.filter((s) => s.status === 'completed').length,
            ...(event.result
              ? {
                  resultSubmitted: true,
                  result: {
                    ...existing.result,
                    summary: summarizeText(event.result) ?? existing.result?.summary ?? 'Output submitted',
                    outputPreview: summarizeText(event.result, 240) ?? existing.result?.outputPreview,
                  },
                }
              : {}),
          };
        } else if (event.status === 'failed' && existing.status !== 'cancelled') {
          const steps = closeOpenSteps(existing.steps, 'failed', at);
          draft.agentsByTaskId[event.taskId] = {
            ...existing,
            status: 'failed',
            waitingReason: undefined,
            waitingDetail: undefined,
            currentActivity: 'Failed',
            completedAt: existing.completedAt ?? at,
            updatedAt: at,
            steps,
            completedSteps: steps.filter((s) => s.status === 'completed').length,
            ...(event.error ? { error: failureSummaryOf(event.error) } : {}),
          };
        } else if (event.status === 'cancelled' || event.status === 'skipped') {
          const steps = closeOpenSteps(existing.steps, 'cancelled', at);
          draft.agentsByTaskId[event.taskId] = {
            ...existing,
            status: 'cancelled',
            waitingReason: undefined,
            waitingDetail: undefined,
            currentActivity: event.status === 'skipped' ? 'Skipped' : 'Cancelled',
            completedAt: existing.completedAt ?? at,
            updatedAt: at,
            steps,
            completedSteps: steps.filter((s) => s.status === 'completed').length,
          };
        }
      } else if (event.status === 'done' && event.result) {
        // Checkpointed node restored directly into graph without spawning a worker.
        ensureAgentView(draft, event.taskId, {
          agentId: `restored-${event.taskId}`,
          spawned: false,
          resumedFromCheckpoint: true,
          status: 'completed',
          currentActivity: 'Restored from checkpoint',
          completedAt: at,
          updatedAt: at,
          attempts: 1,
          resultSubmitted: true,
          result: {
            summary: summarizeText(event.result) ?? 'Restored from checkpoint',
            outputPreview: summarizeText(event.result, 240),
          },
        });
      }
      break;
    }

    case 'agent_status': {
      const tid = resolveTaskIdForAgentEvent(draft, event.agentId, event.taskId);
      if (!tid) break;
      const existing = draft.agentsByTaskId[tid];
      if (!existing) break;
      // Terminal state immutability: non-terminal status events cannot undo completion/failure/cancel.
      const incomingTerminal = event.status === 'done' || event.status === 'failed' || event.status === 'cancelled';
      if (isTerminalAgentRunStatus(existing.status) && !incomingTerminal) {
        break;
      }
      if (existing.status === 'cancelled' && event.status === 'failed') {
        break;
      }
      draft.taskIdByAgentId[event.agentId] = tid;
      const patch = mapRawAgentStatus(event.status, existing, at);
      draft.agentsByTaskId[tid] = {
        ...existing,
        ...patch,
      };
      break;
    }

    case 'agent_activity': {
      const tid = resolveTaskIdForAgentEvent(draft, event.agentId, event.taskId);
      if (!tid) break;
      const existing = draft.agentsByTaskId[tid];
      if (!existing || isTerminalAgentRunStatus(existing.status)) break;
      const stepId = event.stepId ?? `act:${event.activity}`;
      const steps = appendStep(existing.steps, {
        id: stepId,
        kind: 'activity',
        label: event.activity,
        status: event.status ?? 'running',
        startedAt: at,
      });
      draft.agentsByTaskId[tid] = {
        ...existing,
        status: existing.status === 'starting' || existing.status === 'queued' ? 'running' : existing.status,
        currentActivity: event.activity,
        updatedAt: at,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
      break;
    }

    case 'agent_reasoning': {
      const tid = resolveTaskIdForAgentEvent(draft, event.agentId, event.taskId);
      if (!tid) break;
      const existing = draft.agentsByTaskId[tid];
      if (!existing || isTerminalAgentRunStatus(existing.status)) break;
      const combined = `${existing.reasoning ?? ''}${event.delta}`;
      const bounded = combined.length > 6000 ? combined.slice(-6000) : combined;
      draft.agentsByTaskId[tid] = {
        ...existing,
        status: existing.status === 'starting' || existing.status === 'queued' ? 'running' : existing.status,
        reasoning: bounded,
        updatedAt: at,
      };
      break;
    }

    case 'agent_waiting': {
      const tid = event.agentId
        ? resolveTaskIdForAgentEvent(draft, event.agentId, event.taskId)
        : event.taskId;
      if (!tid) break;
      const existing = draft.agentsByTaskId[tid];
      if (!existing || isTerminalAgentRunStatus(existing.status)) break;
      const waitMsg = event.detail ?? `Waiting on ${event.reason}`;
      const steps = appendStep(existing.steps, {
        id: `wait:${event.reason}:${at}`,
        kind: 'lifecycle',
        label: waitMsg,
        status: 'waiting',
        startedAt: at,
      });
      draft.agentsByTaskId[tid] = {
        ...existing,
        status: existing.spawned ? 'waiting' : 'queued',
        waitingReason: event.reason,
        waitingDetail: event.detail,
        currentActivity: waitMsg,
        updatedAt: at,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
      break;
    }

    case 'agent_tool_start': {
      const tid = resolveTaskIdForAgentEvent(draft, event.agentId, event.taskId);
      if (!tid) break;
      const existing = draft.agentsByTaskId[tid];
      if (!existing || isTerminalAgentRunStatus(existing.status)) break;
      const idx = existing.toolCalls.findIndex((t) => t.callId === event.callId);
      const nextTool: AgentToolActivity = {
        callId: event.callId,
        toolName: event.toolName,
        summary: event.summary,
        status: event.status ?? 'running',
        startedAt: idx >= 0 ? (existing.toolCalls[idx].startedAt ?? at) : at,
      };
      const toolCalls = idx >= 0
        ? existing.toolCalls.map((t, i) => (i === idx ? { ...t, ...nextTool } : t))
        : [...existing.toolCalls.slice(-(MAX_TOOLS_PER_AGENT - 1)), nextTool];
      const steps = appendStep(existing.steps, {
        id: `tool:${event.callId}`,
        kind: 'tool',
        label: event.summary ?? formatToolActivityLabel(event.toolName),
        status: event.status === 'waiting_approval' ? 'waiting' : 'running',
        startedAt: nextTool.startedAt,
        toolName: event.toolName,
      });
      draft.agentsByTaskId[tid] = {
        ...existing,
        status: event.status === 'waiting_approval' ? 'waiting' : 'running',
        ...(event.status === 'waiting_approval'
          ? { waitingReason: 'approval' as WaitingReason, waitingDetail: `Waiting for approval: ${event.toolName}` }
          : { waitingReason: undefined, waitingDetail: undefined }),
        currentActivity: event.summary ?? formatToolActivityLabel(event.toolName),
        updatedAt: at,
        toolCalls,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
      break;
    }

    case 'agent_tool_result': {
      const tid = resolveTaskIdForAgentEvent(draft, event.agentId, event.taskId);
      if (!tid) break;
      const existing = draft.agentsByTaskId[tid];
      if (!existing) break;
      const idx = existing.toolCalls.findIndex((t) => t.callId === event.callId);
      const prior = idx >= 0 ? existing.toolCalls[idx] : undefined;
      const computedDuration = event.durationMs
        ?? (prior?.startedAt !== undefined ? Math.max(0, at - prior.startedAt) : undefined);
      const updatedTool: AgentToolActivity = {
        callId: event.callId,
        toolName: event.toolName || prior?.toolName || 'tool',
        summary: event.summary ?? prior?.summary,
        status: event.ok ? 'completed' : 'failed',
        startedAt: prior?.startedAt ?? at,
        completedAt: at,
        durationMs: computedDuration,
        ...(event.error ? { error: event.error } : {}),
        ...(event.resultCount !== undefined ? { resultCount: event.resultCount } : {}),
      };
      const toolCalls = idx >= 0
        ? existing.toolCalls.map((t, i) => (i === idx ? updatedTool : t))
        : [...existing.toolCalls.slice(-(MAX_TOOLS_PER_AGENT - 1)), updatedTool];
      const steps = appendStep(existing.steps, {
        id: `tool:${event.callId}`,
        kind: 'tool',
        label: prior?.summary ?? formatToolActivityLabel(updatedTool.toolName),
        detail: updatedTool.summary,
        status: event.ok ? 'completed' : 'failed',
        startedAt: updatedTool.startedAt,
        completedAt: at,
        durationMs: computedDuration,
        toolName: updatedTool.toolName,
      });
      draft.agentsByTaskId[tid] = {
        ...existing,
        updatedAt: at,
        toolCalls,
        steps,
        completedSteps: steps.filter((s) => s.status === 'completed').length,
      };
      break;
    }

    case 'delegation_requested': {
      const existing = draft.agentsByTaskId[event.parentTaskId];
      if (!existing || isTerminalAgentRunStatus(existing.status)) break;
      const steps = appendStep(existing.steps, {
        id: `delegation:${at}:${event.parentTaskId}`,
        kind: 'delegation',
        label: 'Delegating sub-task',
        detail: summarizeText(event.instruction, 100),
        status: 'running',
        startedAt: at,
      });
      draft.agentsByTaskId[event.parentTaskId] = {
        ...existing,
        currentActivity: 'Delegating sub-task',
        updatedAt: at,
        steps,
      };
      break;
    }

    case 'delegation_accepted': {
      const parent = draft.agentsByTaskId[event.parentTaskId];
      if (parent) {
        const steps = appendStep(parent.steps, {
          id: `delegated:${event.childTaskId}`,
          kind: 'delegation',
          label: 'Sub-agent scheduled',
          detail: event.reason,
          status: 'completed',
          startedAt: at,
          completedAt: at,
        });
        draft.agentsByTaskId[event.parentTaskId] = {
          ...parent,
          updatedAt: at,
          steps,
          completedSteps: steps.filter((s) => s.status === 'completed').length,
        };
      }
      break;
    }

    case 'delegation_rejected': {
      const parent = draft.agentsByTaskId[event.parentTaskId];
      if (parent) {
        const steps = appendStep(parent.steps, {
          id: `delegation-rej:${at}`,
          kind: 'delegation',
          label: 'Delegation declined',
          detail: event.reason,
          status: 'failed',
          startedAt: at,
          completedAt: at,
        });
        draft.agentsByTaskId[event.parentTaskId] = {
          ...parent,
          updatedAt: at,
          steps,
        };
      }
      break;
    }

    case 'artifact_created': {
      const art = event.artifact;
      if (!art) break;
      const ref: SwarmArtifactRef = {
        id: art.id,
        taskId: String(art.taskId),
        agentId: String(art.agentId),
        type: art.type,
        validationState: art.validationState,
        citationCount: Array.isArray(art.citations) ? art.citations.length : 0,
        timestamp: art.timestamp ?? at,
      };
      const existingIdx = draft.artifacts.findIndex((a) => a.id === ref.id);
      if (existingIdx >= 0) draft.artifacts[existingIdx] = ref;
      else draft.artifacts.push(ref);

      const agent = draft.agentsByTaskId[String(art.taskId)];
      if (agent) {
        const preview = typeof art.payload === 'string'
          ? summarizeText(art.payload, 240)
          : summarizeText(JSON.stringify(art.payload), 240);
        draft.agentsByTaskId[String(art.taskId)] = {
          ...agent,
          result: {
            summary: agent.result?.summary ?? preview ?? 'Artifact produced',
            outputPreview: preview,
            artifactId: art.id,
            artifactType: art.type,
            citationCount: ref.citationCount,
          },
          updatedAt: at,
        };
      }
      break;
    }

    case 'artifact_validated': {
      draft.artifacts = draft.artifacts.map((a) =>
        a.id === event.artifactId ? { ...a, validationState: event.validationState } : a,
      );
      for (const tid of draft.agentOrder) {
        const agent = draft.agentsByTaskId[tid];
        if (agent?.result?.artifactId === event.artifactId) {
          draft.agentsByTaskId[tid] = {
            ...agent,
            verification: {
              ...(agent.verification ?? { status: 'unverified' }),
              artifactId: event.artifactId,
              validationState: event.validationState,
              updatedAt: at,
            },
          };
        }
      }
      break;
    }

    case 'result_submitted': {
      const agent = draft.agentsByTaskId[event.taskId];
      if (agent) {
        const steps = appendStep(agent.steps, {
          id: `submit:${event.taskId}`,
          kind: 'lifecycle',
          label: 'Result submitted to orchestrator',
          status: 'completed',
          startedAt: at,
          completedAt: at,
        });
        draft.agentsByTaskId[event.taskId] = {
          ...agent,
          resultSubmitted: true,
          result: {
            ...agent.result,
            summary: event.summary ?? agent.result?.summary ?? 'Result submitted',
            artifactId: event.artifactId ?? agent.result?.artifactId,
          },
          updatedAt: at,
          steps,
          completedSteps: steps.filter((s) => s.status === 'completed').length,
        };
      }
      break;
    }

    case 'verification_started': {
      if (!event.taskId) break;
      const agent = draft.agentsByTaskId[event.taskId];
      if (agent) {
        const steps = appendStep(agent.steps, {
          id: `verify:${event.taskId}`,
          kind: 'verification',
          label: 'Verifying submitted output',
          status: 'running',
          startedAt: at,
        });
        draft.agentsByTaskId[event.taskId] = {
          ...agent,
          verification: {
            ...(agent.verification ?? {}),
            status: 'pending',
            artifactId: event.candidateId ?? agent.verification?.artifactId,
            updatedAt: at,
          },
          updatedAt: at,
          steps,
        };
      }
      break;
    }

    case 'verification_completed': {
      const agent = draft.agentsByTaskId[event.taskId];
      if (agent && event.verdict) {
        const v = event.verdict;
        const accepted = v.status === 'accepted' || v.decision === 'accept';
        const status: NonNullable<AgentRunView['verification']>['status'] =
          v.unverified === true
            ? 'unverified'
            : v.status === 'accepted' || v.decision === 'accept'
              ? 'accepted'
              : v.decision === 'needs_replan'
                ? 'needs_replan'
                : v.decision === 'needs_followup' || v.status === 'needs_followup'
                  ? 'needs_followup'
                  : v.status === 'insufficient_evidence'
                    ? 'insufficient_evidence'
                    : 'rejected';
        const steps = appendStep(agent.steps, {
          id: `verify:${event.taskId}`,
          kind: 'verification',
          label: accepted ? 'Verification accepted' : `Verification ${status.replace(/_/g, ' ')}`,
          detail: summarizeText(v.feedback, 140),
          status: accepted ? 'completed' : 'failed',
          completedAt: at,
        });
        draft.agentsByTaskId[event.taskId] = {
          ...agent,
          verification: {
            status,
            score: v.overallScore,
            feedback: v.feedback,
            gaps: v.gaps,
            artifactId: agent.verification?.artifactId,
            updatedAt: at,
          },
          updatedAt: at,
          steps,
          completedSteps: steps.filter((s) => s.status === 'completed').length,
        };
        if (!accepted && status !== 'unverified') {
          const note = `${agent.name}: verification ${status}${v.gaps?.length ? ` (${v.gaps.join('; ')})` : ''}`;
          if (!draft.synthesis.caveats.includes(note)) {
            draft.synthesis.caveats.push(note);
          }
        }
      }
      break;
    }

    case 'result_aggregated': {
      draft.stage = 'aggregating';
      draft.synthesis.status = 'aggregating';
      draft.synthesis.includedCount = event.includedCount;
      draft.synthesis.rejectedCount = event.rejectedCount;
      draft.synthesis.contributedAgentIds = draft.agentOrder
        .filter((tid) => draft.agentsByTaskId[tid]?.status === 'completed' && draft.agentsByTaskId[tid]?.resultSubmitted !== false)
        .map((tid) => draft.agentsByTaskId[tid].agentId);
      draft.synthesis.failedTaskTitles = draft.agentOrder
        .filter((tid) => draft.agentsByTaskId[tid]?.status === 'failed' || draft.agentsByTaskId[tid]?.status === 'cancelled')
        .map((tid) => draft.agentsByTaskId[tid].name);
      break;
    }

    case 'synthesis_started':
      draft.stage = 'synthesizing';
      draft.synthesis.status = 'synthesizing';
      draft.synthesis.startedAt ??= at;
      break;

    case 'synthesis_completed':
      draft.synthesis.status = 'completed';
      draft.synthesis.completedAt = at;
      break;

    case 'text_delta':
      if (event.finalAnswer && event.delta) {
        draft.synthesis.finalAnswer = event.delta;
      }
      break;

    case 'run_completed': {
      const answer = event.output?.finalAnswer || event.output?.text || draft.synthesis.finalAnswer;
      if (answer) draft.synthesis.finalAnswer = answer;
      draft.synthesis.status = 'completed';
      draft.synthesis.completedAt ??= at;
      draft.completedAt ??= at;
      if (draft.synthesis.contributedAgentIds.length === 0) {
        draft.synthesis.contributedAgentIds = draft.agentOrder
          .filter((tid) => draft.agentsByTaskId[tid]?.status === 'completed')
          .map((tid) => draft.agentsByTaskId[tid].agentId);
      }
      draft.synthesis.failedTaskTitles = draft.agentOrder
        .filter((tid) => draft.agentsByTaskId[tid]?.status === 'failed' || draft.agentsByTaskId[tid]?.status === 'cancelled')
        .map((tid) => draft.agentsByTaskId[tid].name);
      const hasFailures =
        draft.failedCount > 0 ||
        draft.cancelledCount > 0 ||
        Object.values(draft.taskStatuses).some((t) => t === 'failed' || t === 'skipped' || t === 'blocked');
      draft.stage = hasFailures ? 'partial' : 'completed';
      break;
    }

    case 'run_failed':
      draft.stage = 'failed';
      draft.error = event.error || 'Swarm run failed';
      draft.completedAt ??= at;
      draft.synthesis.status = draft.synthesis.finalAnswer ? 'completed' : 'failed';
      for (const tid of draft.agentOrder) {
        const agent = draft.agentsByTaskId[tid];
        if (agent && !isTerminalAgentRunStatus(agent.status)) {
          const steps = closeOpenSteps(agent.steps, 'failed', at);
          draft.agentsByTaskId[tid] = {
            ...agent,
            status: 'failed',
            waitingReason: undefined,
            waitingDetail: undefined,
            currentActivity: 'Stopped on run failure',
            completedAt: at,
            updatedAt: at,
            steps,
            completedSteps: steps.filter((s) => s.status === 'completed').length,
          };
        }
      }
      break;

    case 'run_cancelled':
      draft.stage = 'aborted';
      draft.completedAt ??= at;
      for (const tid of draft.agentOrder) {
        const agent = draft.agentsByTaskId[tid];
        if (agent && !isTerminalAgentRunStatus(agent.status)) {
          const steps = closeOpenSteps(agent.steps, 'cancelled', at);
          draft.agentsByTaskId[tid] = {
            ...agent,
            status: 'cancelled',
            waitingReason: undefined,
            waitingDetail: undefined,
            currentActivity: 'Cancelled',
            completedAt: at,
            updatedAt: at,
            steps,
            completedSteps: steps.filter((s) => s.status === 'completed').length,
          };
        }
      }
      break;

    case 'usage':
      if (event.cost?.perAgent) {
        for (const [agentId, counts] of Object.entries(event.cost.perAgent)) {
          const tid = draft.taskIdByAgentId[agentId];
          if (!tid || !draft.agentsByTaskId[tid]) continue;
          draft.agentsByTaskId[tid] = {
            ...draft.agentsByTaskId[tid],
            tokensUsed: (counts.input ?? 0) + (counts.output ?? 0),
          };
        }
      } else if (event.agentId) {
        const tid = draft.taskIdByAgentId[event.agentId];
        if (tid && draft.agentsByTaskId[tid]) {
          const total = (event.inputTokens ?? 0) + (event.outputTokens ?? 0);
          draft.agentsByTaskId[tid] = {
            ...draft.agentsByTaskId[tid],
            tokensUsed: total,
          };
        }
      }
      if (event.cost) {
        draft.cost = {
          inputTokens: event.cost.tokenCounts?.input ?? draft.cost?.inputTokens ?? 0,
          outputTokens: event.cost.tokenCounts?.output ?? draft.cost?.outputTokens ?? 0,
          totalCost: event.cost.costEstimate?.totalCost ?? draft.cost?.totalCost ?? 0,
        };
      } else if (event.inputTokens !== undefined || event.outputTokens !== undefined || event.totalCost !== undefined) {
        draft.cost = {
          inputTokens: event.inputTokens ?? draft.cost?.inputTokens ?? 0,
          outputTokens: event.outputTokens ?? draft.cost?.outputTokens ?? 0,
          totalCost: event.totalCost ?? draft.cost?.totalCost ?? 0,
        };
      }
      break;
  }

  recomputeCountsAndStage(draft);
  return draft;
}

export function normalizeServerRunEvent(
  ev: ServerRunEvent,
  fallbackRunId?: string,
): AgentRunsNormalizedEvent | null {
  const p = (ev.payload ?? {}) as Record<string, unknown>;
  const runId = typeof p.runId === 'string' ? p.runId : ev.runId || fallbackRunId;
  const common = {
    ...(runId ? { runId } : {}),
    ...(typeof ev.id === 'string' ? { id: ev.id } : {}),
    ...(typeof ev.sequence === 'number' ? { sequence: ev.sequence } : {}),
    timestamp: (() => {
      if (typeof p.timestamp === 'number') return p.timestamp;
      const rawTs = (ev as unknown as { timestamp?: unknown }).timestamp;
      return typeof rawTs === 'number' ? rawTs : ev.createdAt;
    })(),
  };

  switch (ev.type) {
    case 'run_started':
      return { type: 'run_started', task: typeof p.task === 'string' ? p.task : undefined, ...common };
    case 'planning_started':
      return { type: 'planning_started', ...common };
    case 'run_status':
      return { type: 'run_status', status: String(p.status ?? 'running'), ...common };
    case 'graph_updated':
      return { type: 'graph_updated', graph: p.graph as SerializedGraph, ...common };
    case 'task_ready':
      return { type: 'task_ready', taskId: String(p.taskId ?? ''), ...common };
    case 'agent_queued':
      return {
        type: 'agent_queued',
        taskId: String(p.taskId ?? ''),
        title: typeof p.title === 'string' ? p.title : undefined,
        role: typeof p.role === 'string' ? p.role : undefined,
        displayName: typeof p.displayName === 'string' ? p.displayName : undefined,
        namingSource: typeof p.namingSource === 'string' ? p.namingSource as import('../types/swarm/agent-identity').AgentNamingSource : undefined,
        reason: (p.reason as WaitingReason) ?? 'resources',
        ...common,
      };
    case 'agent_spawned':
      return {
        type: 'agent_spawned',
        taskId: String(p.taskId ?? ''),
        agentId: String(p.agentId ?? ''),
        parentAgentId: (p.parentAgentId as string | null | undefined) ?? null,
        parentTaskId: (p.parentTaskId as string | null | undefined) ?? null,
        name: String(p.name ?? ''),
        displayName: typeof p.displayName === 'string' && p.displayName.trim() ? p.displayName : undefined,
        namingSource: typeof p.namingSource === 'string' ? p.namingSource as import('../types/swarm/agent-identity').AgentNamingSource : undefined,
        namingOutcome: typeof p.namingOutcome === 'string' ? p.namingOutcome as import('../types/swarm/agent-identity').AgentNamingOutcome : undefined,
        proposedName: typeof p.proposedName === 'string' ? p.proposedName : undefined,
        fallbackReason: typeof p.fallbackReason === 'string' ? p.fallbackReason : undefined,
        identityAssignedAt: typeof p.identityAssignedAt === 'number' ? p.identityAssignedAt : undefined,
        role: typeof p.role === 'string' ? p.role : undefined,
        taskTitle: typeof p.taskTitle === 'string' ? p.taskTitle : undefined,
        taskDescription: String(p.taskDescription ?? ''),
        attemptIndex: Number(p.attemptIndex ?? 1),
        depth: Number(p.depth ?? 1),
        ...common,
      };
    case 'task_started':
      return {
        type: 'task_started',
        taskId: String(p.taskId ?? ''),
        agentId: typeof p.agentId === 'string' ? p.agentId : undefined,
        attemptIndex: typeof p.attemptIndex === 'number' ? p.attemptIndex : typeof p.attempt === 'number' ? p.attempt : undefined,
        ...common,
      };
    case 'task_retrying':
      return {
        type: 'task_retrying',
        taskId: String(p.taskId ?? ''),
        attemptIndex: typeof p.attemptIndex === 'number' ? p.attemptIndex : undefined,
        error: p.error as string | undefined,
        ...common,
      };
    case 'task_blocked':
      return {
        type: 'task_blocked',
        taskId: String(p.taskId ?? ''),
        reason: typeof p.reason === 'string' ? p.reason : undefined,
        ...common,
      };
    case 'task_failed':
      return {
        type: 'task_failed',
        taskId: String(p.taskId ?? ''),
        error: p.error as string | undefined,
        ...common,
      };
    case 'task_progress':
      return {
        type: 'task_progress',
        taskId: String(p.taskId ?? ''),
        status: (p.status as TaskStatus) ?? 'running',
        result: typeof p.result === 'string' ? p.result : undefined,
        error: p.error as string | undefined,
        ...common,
      };
    case 'agent_status':
      return {
        type: 'agent_status',
        agentId: String(p.agentId ?? ''),
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined,
        status: p.status as AgentStatus,
        ...common,
      };
    case 'agent_activity':
      return {
        type: 'agent_activity',
        taskId: String(p.taskId ?? ''),
        agentId: String(p.agentId ?? ''),
        activity: String(p.activity ?? ''),
        stepId: typeof p.stepId === 'string' ? p.stepId : undefined,
        status: p.status as 'running' | 'waiting' | 'completed' | 'failed' | undefined,
        ...common,
      };
    case 'agent_reasoning':
      return {
        type: 'agent_reasoning',
        taskId: String(p.taskId ?? ''),
        agentId: String(p.agentId ?? ''),
        delta: String(p.delta ?? ''),
        ...common,
      };
    case 'agent_waiting':
      return {
        type: 'agent_waiting',
        taskId: String(p.taskId ?? ''),
        agentId: typeof p.agentId === 'string' ? p.agentId : undefined,
        reason: (p.reason as WaitingReason) ?? 'resources',
        detail: typeof p.detail === 'string' ? p.detail : undefined,
        ...common,
      };
    case 'agent_tool_start':
      return {
        type: 'agent_tool_start',
        taskId: String(p.taskId ?? ''),
        agentId: String(p.agentId ?? ''),
        callId: String(p.callId ?? ''),
        toolName: String(p.toolName ?? 'tool'),
        summary: typeof p.summary === 'string' ? p.summary : undefined,
        status: p.status as 'assembling' | 'running' | 'waiting_approval' | undefined,
        ...common,
      };
    case 'agent_tool_result':
      return {
        type: 'agent_tool_result',
        taskId: String(p.taskId ?? ''),
        agentId: String(p.agentId ?? ''),
        callId: String(p.callId ?? ''),
        toolName: String(p.toolName ?? 'tool'),
        ok: p.ok !== false,
        durationMs: typeof p.durationMs === 'number' ? p.durationMs : undefined,
        summary: typeof p.summary === 'string' ? p.summary : undefined,
        error: typeof p.error === 'string' ? p.error : undefined,
        resultCount: typeof p.resultCount === 'number' ? p.resultCount : undefined,
        ...common,
      };
    case 'delegation_requested':
      return {
        type: 'delegation_requested',
        parentTaskId: String(p.parentTaskId ?? ''),
        instruction: typeof p.instruction === 'string' ? p.instruction : undefined,
        ...common,
      };
    case 'delegation_accepted':
      return {
        type: 'delegation_accepted',
        parentTaskId: String(p.parentTaskId ?? ''),
        childTaskId: String(p.childTaskId ?? ''),
        reason: typeof p.reason === 'string' ? p.reason : undefined,
        ...common,
      };
    case 'delegation_rejected':
      return {
        type: 'delegation_rejected',
        parentTaskId: String(p.parentTaskId ?? ''),
        reason: typeof p.reason === 'string' ? p.reason : undefined,
        ...common,
      };
    case 'artifact_created':
      return { type: 'artifact_created', artifact: p.artifact as SwarmArtifact, ...common };
    case 'artifact_validated':
      return {
        type: 'artifact_validated',
        artifactId: String(p.artifactId ?? ''),
        validationState: String(p.validationState ?? 'valid'),
        ...common,
      };
    case 'result_submitted':
      return {
        type: 'result_submitted',
        taskId: String(p.taskId ?? ''),
        agentId: String(p.agentId ?? ''),
        artifactId: typeof p.artifactId === 'string' ? p.artifactId : undefined,
        summary: typeof p.summary === 'string' ? p.summary : undefined,
        ...common,
      };
    case 'result_aggregated':
      return {
        type: 'result_aggregated',
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined,
        includedCount: Number(p.includedCount ?? 0),
        rejectedCount: Number(p.rejectedCount ?? 0),
        ...common,
      };
    case 'verification_started':
      return {
        type: 'verification_started',
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined,
        candidateId: typeof p.candidateId === 'string' ? p.candidateId : undefined,
        ...common,
      };
    case 'verification_completed':
      return {
        type: 'verification_completed',
        taskId: String(p.taskId ?? ''),
        verdict: p.verdict as ReviewVerdict,
        ...common,
      };
    case 'synthesis_started':
      return { type: 'synthesis_started', ...common };
    case 'synthesis_completed':
      return { type: 'synthesis_completed', ...common };
    case 'run_progress': {
      const status = typeof p.status === 'string' ? p.status : '';
      if (status === 'synthesizing') return { type: 'synthesis_started', ...common };
      if (status === 'synthesized') return { type: 'synthesis_completed', ...common };
      if ((status === 'oqr' || status === 'planning') && typeof p.message === 'string' && p.message.trim()) {
        return { type: 'planning_progress', message: p.message.trim(), ...common };
      }
      return null;
    }
    case 'text_delta':
      return {
        type: 'text_delta',
        delta: typeof p.delta === 'string' ? p.delta : undefined,
        finalAnswer: p.finalAnswer === true,
        ...common,
      };
    case 'run_completed':
      return {
        type: 'run_completed',
        output: p.output as { finalAnswer?: string; text?: string } | undefined,
        ...common,
      };
    case 'run_failed':
      return {
        type: 'run_failed',
        error: typeof p.error === 'string' ? p.error : undefined,
        ...common,
      };
    case 'run_cancelled':
      return { type: 'run_cancelled', ...common };
    case 'usage':
      return {
        type: 'usage',
        agentId: typeof p.agentId === 'string' ? p.agentId : undefined,
        inputTokens: typeof p.inputTokens === 'number' ? p.inputTokens : undefined,
        outputTokens: typeof p.outputTokens === 'number' ? p.outputTokens : undefined,
        totalCost: typeof p.totalCost === 'number' ? p.totalCost : undefined,
        cost: p.cost as CostRollup | undefined,
        ...common,
      };
    default:
      return null;
  }
}

export function hydrateAgentRunsFromEvents(
  runId: string,
  events: readonly ServerRunEvent[],
  seed: { rootTask?: string; startedAt?: number | null } = {},
): SwarmRunsState {
  const ordered = [...events].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
  let state = createInitialAgentRunsState(runId, seed.rootTask ?? '', seed.startedAt ?? null);
  for (const ev of ordered) {
    const normalized = normalizeServerRunEvent(ev, runId);
    if (normalized) {
      state = reduceAgentRunsEvent(state, normalized);
    }
  }
  return state;
}

export function applyCostToAgentRuns(
  state: SwarmRunsState,
  cost: CostRollup | null | undefined,
): SwarmRunsState {
  if (!cost) return state;
  const nextAgents = { ...state.agentsByTaskId };
  if (cost.perAgent) {
    for (const [agentId, counts] of Object.entries(cost.perAgent)) {
      const tid = state.taskIdByAgentId[agentId];
      if (!tid || !nextAgents[tid]) continue;
      nextAgents[tid] = {
        ...nextAgents[tid],
        tokensUsed: (counts.input ?? 0) + (counts.output ?? 0),
      };
    }
  }
  return {
    ...state,
    agentsByTaskId: nextAgents,
    cost: {
      inputTokens: cost.tokenCounts?.input ?? 0,
      outputTokens: cost.tokenCounts?.output ?? 0,
      totalCost: cost.costEstimate?.totalCost ?? 0,
    },
  };
}

export function hydrateAgentRunsFromLegacy(input: {
  runId: string;
  swarmRun?: Partial<SwarmRun> | null;
  graph?: SerializedGraph | null;
  blackboard?: BlackboardEntry[] | Record<string, BlackboardEntry> | null;
  messages?: AgentMessage[] | null;
  verdicts?: Record<string, ReviewVerdict> | null;
}): SwarmRunsState {
  const { runId, swarmRun, graph, blackboard, messages, verdicts } = input;
  let state = createInitialAgentRunsState(
    runId,
    swarmRun?.rootTask ?? '',
    swarmRun?.createdAt ?? null,
  );

  if (graph) {
    state = reduceAgentRunsEvent(state, {
      type: 'graph_updated',
      runId,
      graph,
      timestamp: swarmRun?.createdAt ?? Date.now(),
    });
  }

  const bbEntries = Array.isArray(blackboard)
    ? blackboard
    : blackboard
      ? Object.values(blackboard)
      : [];

  // Reconstruct per-agent tool calls written as `agent:<agentId>:tool:<callId>` on the blackboard.
  for (const entry of bbEntries) {
    const match = entry.key.match(/^agent:([^:]+):tool:(.+)$/);
    if (!match) continue;
    const [, agentId, callId] = match;
    const val = (entry.value ?? {}) as { tool?: unknown; ok?: unknown; summary?: unknown };
    const tid = state.taskIdByAgentId[agentId];
    if (!tid) continue;
    state = reduceAgentRunsEvent(state, {
      type: 'agent_tool_result',
      runId,
      taskId: tid,
      agentId,
      callId,
      toolName: typeof val.tool === 'string' ? val.tool : 'tool',
      ok: val.ok !== false,
      summary: typeof val.summary === 'string' ? val.summary : undefined,
      timestamp: entry.updatedAt,
    });
  }

  for (const msg of messages ?? []) {
    if (msg.payload.type === 'task_result') {
      const agentId = msg.from.kind === 'agent' ? String(msg.from.agentId) : '';
      state = reduceAgentRunsEvent(state, {
        type: 'result_submitted',
        runId,
        taskId: String(msg.payload.taskId),
        agentId: agentId || String(msg.payload.taskId),
        summary: summarizeText(msg.payload.output),
        timestamp: msg.timestamp,
      });
    } else if (msg.payload.type === 'task_error') {
      state = reduceAgentRunsEvent(state, {
        type: 'task_failed',
        runId,
        taskId: String(msg.payload.taskId),
        error: msg.payload.error,
        timestamp: msg.timestamp,
      });
    }
  }

  if (verdicts) {
    for (const [taskId, verdict] of Object.entries(verdicts)) {
      state = reduceAgentRunsEvent(state, {
        type: 'verification_completed',
        runId,
        taskId,
        verdict,
        timestamp: verdict.verifiedAt,
      });
    }
  }

  const finalStatus = swarmRun?.status;
  if (finalStatus === 'done') {
    state = reduceAgentRunsEvent(state, {
      type: 'run_completed',
      runId,
      output: swarmRun?.finalAnswer ? { finalAnswer: swarmRun.finalAnswer } : undefined,
      timestamp: swarmRun?.finishedAt ?? Date.now(),
    });
  } else if (finalStatus === 'failed') {
    state = reduceAgentRunsEvent(state, {
      type: 'run_failed',
      runId,
      error: swarmRun?.error ? errorTextOf(swarmRun.error) : 'Swarm run failed',
      timestamp: swarmRun?.finishedAt ?? Date.now(),
    });
  } else if (finalStatus === 'aborted') {
    state = reduceAgentRunsEvent(state, {
      type: 'run_cancelled',
      runId,
      timestamp: swarmRun?.finishedAt ?? Date.now(),
    });
  }

  return applyCostToAgentRuns(state, swarmRun?.cost);
}

/** Resolve logical stage/status wording without exposing internal identifiers. */
export function describeStage(stage: SwarmStage): string {
  switch (stage) {
    case 'queued': return 'Queued';
    case 'planning': return 'Planning tasks';
    case 'running': return 'Running';
    case 'validating': return 'Validating results';
    case 'aggregating': return 'Aggregating outputs';
    case 'synthesizing': return 'Synthesizing final answer';
    case 'completed': return 'Completed';
    case 'partial': return 'Completed with caveats';
    case 'failed': return 'Failed';
    case 'aborted': return 'Cancelled';
  }
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return '<1s';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}m ${sec.toString().padStart(2, '0')}s`;
}

export function findTaskNode(graph: SerializedGraph | null | undefined, taskId: string): TaskNode | undefined {
  return graph?.nodes.find((n) => String(n.id) === taskId);
}
