/**
 * Execution events — the single representation behind the status pills.
 *
 * Events are recorded where the runtime already tells us what happened (the
 * `AgentEvent` stream, tool lifecycle, swarm run feed). The timeline only
 * renders these records; it never infers progress, invents a step, or runs a
 * second execution loop.
 *
 * Merge rules matter because event delivery is not ordered or exactly-once:
 *   - duplicates with the same stable id are merged, never appended twice;
 *   - a late `running` event never downgrades a terminal state;
 *   - a completion that arrives without its start still produces one finished
 *     event (with an unknown duration, not a fabricated one);
 *   - an event that arrives out of order is sorted by its timestamp on read.
 */

import type { ToolCall, ToolResult } from '../types/messages';
import type { IntelligenceEvent } from '../intelligence/types';

export type ExecutionEventKind =
  | 'memory_recalled'
  | 'memory_learned'
  | 'recursive_context'
  | 'improvement'
  | 'task_started'
  | 'agent_created'
  | 'search_started'
  | 'source_discovered'
  | 'tool_started'
  | 'tool_progress'
  | 'tool_completed'
  | 'tool_failed'
  | 'file_modified'
  | 'verification_started'
  | 'verification_completed'
  | 'agent_waiting'
  | 'agent_failed'
  | 'task_cancelled'
  | 'execution_completed';

export type ExecutionEventStatus =
  | 'running'
  | 'waiting'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'info';

export interface ExecutionEvent {
  /** Stable identity: the same tool call always maps to the same id. */
  id: string;
  kind: ExecutionEventKind;
  /** The run, task or message this event belongs to. */
  executionId: string;
  taskId?: string;
  agentId?: string;
  /** Short verb phrase, e.g. "Searching the web". */
  label: string;
  /** One-line context (query, path, command), already safe to render. */
  detail?: string;
  /** Epoch milliseconds at which the action started or was observed. */
  at: number;
  status: ExecutionEventStatus;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

export interface ExecutionEventInput extends Omit<ExecutionEvent, 'status'> {
  status?: ExecutionEventStatus;
}

const TERMINAL: ReadonlySet<ExecutionEventStatus> = new Set([
  'success',
  'failed',
  'cancelled',
]);

/** Upper bound per message. Long agent runs keep their newest activity. */
export const EXECUTION_EVENT_LIMIT = 240;

export function isTerminalStatus(status: ExecutionEventStatus): boolean {
  return TERMINAL.has(status);
}

export function makeExecutionEvent(input: ExecutionEventInput): ExecutionEvent {
  return { ...input, status: input.status ?? 'running' };
}

/** Merge two records for the same event id without ever losing a final state. */
function mergePair(current: ExecutionEvent, incoming: ExecutionEvent): ExecutionEvent {
  const incomingWinsStatus =
    isTerminalStatus(incoming.status) || !isTerminalStatus(current.status);
  const status = incomingWinsStatus ? incoming.status : current.status;
  const changedKind =
    incoming.kind !== 'tool_started' && incoming.kind !== 'tool_progress'
      ? incoming.kind
      : current.kind;
  const next: ExecutionEvent = {
    ...current,
    ...incoming,
    id: current.id,
    executionId: current.executionId,
    at: Math.min(current.at, incoming.at),
    status,
    kind: changedKind,
    label: incoming.label || current.label,
    detail: incoming.detail ?? current.detail,
    durationMs: incoming.durationMs ?? current.durationMs,
    metadata: incoming.metadata
      ? { ...(current.metadata ?? {}), ...incoming.metadata }
      : current.metadata,
  };
  // A late start update must not wipe the terminal state's task/agent labels.
  if (!incomingWinsStatus) {
    next.kind = current.kind;
    next.label = current.label;
  }
  return next;
}

/**
 * Immutable upsert. Returns the same array reference when nothing changed, so
 * high-frequency streaming updates do not force subscribers to re-render.
 */
export function mergeExecutionEvent(
  events: readonly ExecutionEvent[],
  incoming: ExecutionEvent,
): ExecutionEvent[] {
  const index = events.findIndex((event) => event.id === incoming.id);
  if (index === -1) {
    const next = [...events, incoming];
    return next.length > EXECUTION_EVENT_LIMIT
      ? next.slice(next.length - EXECUTION_EVENT_LIMIT)
      : next;
  }
  const current = events[index];
  const merged = mergePair(current, incoming);
  if (
    merged.status === current.status &&
    merged.kind === current.kind &&
    merged.label === current.label &&
    merged.detail === current.detail &&
    merged.durationMs === current.durationMs &&
    merged.at === current.at &&
    merged.metadata === current.metadata
  ) {
    return events as ExecutionEvent[];
  }
  const next = [...events];
  next[index] = merged;
  return next;
}

/** Chronological read order; ties keep stable insertion order. */
export function sortExecutionEvents(events: readonly ExecutionEvent[]): ExecutionEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.at - b.event.at || a.index - b.index)
    .map(({ event }) => event);
}

export function formatDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  let minutes = Math.floor(ms / 60_000);
  let seconds = Math.round((ms % 60_000) / 1000);
  // 119.999s must read as "2m 0s", not "1m 60s".
  if (seconds === 60) {
    minutes += 1;
    seconds = 0;
  }
  return `${minutes}m ${seconds}s`;
}

function short(value: unknown, max = 72): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const TOOL_VERBS: Record<string, string> = {
  web_search: 'Searching the web',
  web_open: 'Reading source',
  web_find: 'Checking sources',
  web_plan: 'Compiling research plan',
  web_research: 'Researching',
  research_inspect: 'Inspecting research evidence',
  research_continue: 'Continuing research',
  research_control: 'Updating research run',
  run_code: 'Running code',
  run_shell: 'Running command',
  install_package: 'Installing packages',
  write_file: 'Writing',
  edit_file: 'Editing',
  read_file: 'Reading',
  view_file: 'Reading',
  list_files: 'Listing files',
  read_spill: 'Reading stored output',
  memory_search: 'Searching memory',
  memory_write: 'Saving memory',
  skill_load: 'Loading skill',
};

function toolDetail(call: ToolCall): string | undefined {
  const args = call.arguments ?? {};
  switch (call.toolName) {
    case 'web_search':
      return short(args.query);
    case 'run_shell':
      return short(args.command);
    case 'run_code':
      return short(args.language ?? 'code', 20);
    case 'write_file':
    case 'edit_file':
    case 'read_file':
    case 'view_file':
    case 'list_files':
      return short(args.path);
    case 'install_package':
      return Array.isArray(args.packages) ? short(args.packages.join(', ')) : short(args.packages);
    default:
      return short(args.query ?? args.path ?? args.name ?? args.id);
  }
}

function toolLabel(toolName: string): string {
  return TOOL_VERBS[toolName] ?? toolName.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

const FILE_TOOLS = new Set(['write_file', 'edit_file']);

const COMPLETED_VERBS: Record<string, string> = {
  run_shell: 'Command finished',
  run_code: 'Code finished',
  install_package: 'Packages installed',
  read_file: 'Read file',
  view_file: 'Read file',
  list_files: 'Listed files',
  memory_search: 'Memory searched',
  memory_write: 'Memory saved',
  skill_load: 'Skill loaded',
  read_spill: 'Read stored output',
};

/** One stable id for a tool call across its start, progress and completion. */
export function toolEventId(executionId: string, callId: string): string {
  return `tool:${executionId}:${callId}`;
}

export function toolStartedEvent(
  call: ToolCall,
  executionId: string,
  at = Date.now(),
): ExecutionEvent {
  const isSearch = call.toolName === 'web_search';
  return makeExecutionEvent({
    id: toolEventId(executionId, call.id),
    kind: isSearch ? 'search_started' : 'tool_started',
    executionId,
    label: toolLabel(call.toolName),
    ...(toolDetail(call) ? { detail: toolDetail(call) } : {}),
    at,
    status: 'running',
    metadata: { toolName: call.toolName, toolCallId: call.id },
  });
}

function outputRecord(result: ToolResult): Record<string, unknown> | null {
  return typeof result.output === 'object' && result.output !== null
    ? (result.output as Record<string, unknown>)
    : null;
}

/** Count sources from a real web_search result. */
export function searchResultCount(result: ToolResult): number {
  if (Array.isArray(result.searchResults) && result.searchResults.length > 0) {
    return result.searchResults.length;
  }
  const record = outputRecord(result);
  if (record && Array.isArray(record.results)) return record.results.length;
  if (record && Array.isArray(record.sources)) return record.sources.length;
  return 0;
}

/**
 * The terminal event for a finished tool call. The call may be absent when a
 * result arrives without its start; the result still identifies itself.
 */
export function toolResultEvent(
  call: ToolCall | undefined,
  result: ToolResult,
  executionId: string,
  at = Date.now(),
  startedAt?: number,
): ExecutionEvent {
  const toolName = call?.toolName ?? String((outputRecord(result) ?? {}).toolName ?? 'tool');
  const isSearch = toolName === 'web_search';
  const isFile = FILE_TOOLS.has(toolName);
  const detail = call ? toolDetail(call) : short((outputRecord(result) ?? {}).path);
  const sources = isSearch ? searchResultCount(result) : 0;
  const durationMs = startedAt !== undefined ? Math.max(0, at - startedAt) : undefined;

  const failed = result.isError;
  const kind: ExecutionEventKind = failed
    ? 'tool_failed'
    : isFile
      ? 'file_modified'
      : isSearch
        ? 'search_started'
        : 'tool_completed';

  const label = failed
    ? `${toolLabel(toolName)} failed`
    : isFile
      ? `${toolName === 'edit_file' ? 'Edited' : 'Wrote'} ${detail ?? 'file'}`
      : isSearch
        ? sources > 0
          ? `Found ${sources} ${sources === 1 ? 'source' : 'sources'}`
          : 'Searched the web'
        : COMPLETED_VERBS[toolName] ?? `${toolLabel(toolName)} complete`;

  return makeExecutionEvent({
    id: toolEventId(executionId, result.toolCallId || call?.id || 'unknown'),
    kind,
    executionId,
    label,
    ...(detail ? { detail } : {}),
    at,
    status: failed ? 'failed' : 'success',
    ...(durationMs !== undefined ? { durationMs } : {}),
    metadata: {
      toolName,
      toolCallId: result.toolCallId,
      ...(sources > 0 ? { sourceCount: sources } : {}),
    },
  });
}

/**
 * Each discovered source is its own event, but only from the real search
 * result and only once per URL. Late duplicates merge by id.
 */
export function sourceDiscoveredEvents(
  result: ToolResult,
  executionId: string,
  at = Date.now(),
): ExecutionEvent[] {
  const callId = result.toolCallId || 'unknown';
  return (result.searchResults ?? []).slice(0, 24).map((source, index) =>
    makeExecutionEvent({
      id: `source:${executionId}:${callId}:${source.url || index}`,
      kind: 'source_discovered',
      executionId,
      label: 'Source',
      detail: short(source.title || source.url, 90),
      at: at + index,
      status: 'info',
      metadata: {
        url: source.url,
        source: source.source,
        toolCallId: callId,
      },
    }),
  );
}

export function webEventToExecutionEvents(
  event: import('../web/types').WebEvent,
  executionId: string,
  at = Date.now(),
): ExecutionEvent[] {
  switch (event.type) {
    case 'search.planned':
      return [makeExecutionEvent({
        id: `web:${executionId}:planned:${event.queries.map((entry) => entry.query).join('|')}`,
        kind: 'search_started',
        executionId,
        label: 'Preparing search',
        detail: short(event.queries.map((entry) => entry.query).join(' · '), 100),
        at,
        status: 'running',
        metadata: { stage: 'planned', decision: event.decision, queries: event.queries.map((entry) => entry.query) },
      })];
    case 'search.started':
      return [makeExecutionEvent({
        id: `web:${executionId}:search:${event.queries.join('|')}`,
        kind: 'search_started',
        executionId,
        label: 'Searching the web',
        detail: short(event.queries.join(' · '), 100),
        at,
        status: 'running',
        metadata: { stage: 'submitted', queries: event.queries },
      })];
    case 'search.query.completed':
      return [makeExecutionEvent({
        id: `web:${executionId}:search:${event.query}`,
        kind: 'search_started',
        executionId,
        label: event.hits > 0 ? 'Search returned results' : 'Search returned no results',
        detail: short(event.query, 100),
        at,
        status: event.hits > 0 ? 'running' : 'failed',
        metadata: { stage: 'query_completed', query: event.query, hits: event.hits, providers: event.providers },
      })];
    case 'search.results.received':
      return [makeExecutionEvent({
        id: `web:${executionId}:search:${event.query}`,
        kind: 'search_started',
        executionId,
        label: event.accepted > 0
          ? `${event.accepted} relevant of ${event.hits} result${event.hits === 1 ? '' : 's'}`
          : 'No relevant results',
        detail: short(event.query, 100),
        at,
        status: event.accepted > 0 ? 'success' : 'failed',
        metadata: { stage: 'evaluated', query: event.query, hits: event.hits, accepted: event.accepted, rejected: event.rejected },
      })];
    case 'source.opened':
    case 'open.finished':
      return [makeExecutionEvent({
        id: `web:${executionId}:source:${event.url}`,
        kind: 'source_discovered',
        executionId,
        label: event.cached ? 'Source already opened' : 'Opening source',
        detail: short(event.title || event.url, 90),
        at,
        status: 'running',
        metadata: { stage: 'opened', url: event.url, title: event.title, cached: event.cached },
      })];
    case 'source.extracted':
    case 'doc.stored':
      return [makeExecutionEvent({
        id: `web:${executionId}:source:${event.url}`,
        kind: 'source_discovered',
        executionId,
        label: 'Source extracted',
        detail: short(event.type === 'source.extracted' ? `${event.title} · ${event.chars} chars` : event.url, 90),
        at,
        status: 'success',
        metadata: {
          stage: 'extracted',
          url: event.url,
          ...(event.type === 'source.extracted' ? { chars: event.chars, chunks: event.chunks, title: event.title } : { chunks: event.chunks }),
        },
      })];
    case 'search.finished':
      return [makeExecutionEvent({
        id: `web:${executionId}:search:${event.queries.join('|')}`,
        kind: 'search_started',
        executionId,
        label: event.hits > 0 ? `Found ${event.hits} ${event.hits === 1 ? 'source' : 'sources'}` : 'Searched the web',
        detail: short(event.queries.join(' · '), 100),
        at,
        status: event.hits > 0 ? 'success' : 'failed',
        metadata: { stage: 'finished', queries: event.queries, hits: event.hits, warnings: event.warnings },
      })];
    default:
      return [];
  }
}

export function toolAssemblingEvent(
  executionId: string,
  callId: string,
  toolName: string,
  at = Date.now(),
): ExecutionEvent {
  return makeExecutionEvent({
    id: toolEventId(executionId, callId),
    kind: 'tool_progress',
    executionId,
    label: `Preparing ${toolName}`,
    at,
    status: 'running',
    metadata: { toolName, toolCallId: callId, stage: 'assembling' },
  });
}

export function taskStartedEvent(
  executionId: string,
  label: string,
  at = Date.now(),
): ExecutionEvent {
  return makeExecutionEvent({
    id: `task:${executionId}:start`,
    kind: 'task_started',
    executionId,
    label,
    at,
    status: 'running',
  });
}

export function taskFinishedEvent(
  executionId: string,
  outcome: 'success' | 'failed' | 'cancelled',
  at = Date.now(),
  detail?: string,
): ExecutionEvent {
  const kind: ExecutionEventKind =
    outcome === 'success'
      ? 'execution_completed'
      : outcome === 'cancelled'
        ? 'task_cancelled'
        : 'agent_failed';
  return makeExecutionEvent({
    id: `task:${executionId}:end`,
    kind,
    executionId,
    label:
      outcome === 'success'
        ? 'Completed'
        : outcome === 'cancelled'
          ? 'Cancelled'
          : 'Execution failed',
    ...(detail ? { detail: short(detail, 120) } : {}),
    at,
    status: outcome === 'success' ? 'success' : outcome === 'cancelled' ? 'cancelled' : 'failed',
    metadata: { outcome },
  });
}

export function verificationEvent(
  executionId: string,
  status: 'running' | 'success' | 'failed',
  detail?: string,
  at = Date.now(),
): ExecutionEvent {
  return makeExecutionEvent({
    id: `verify:${executionId}:${status}`,
    kind: status === 'running' ? 'verification_started' : 'verification_completed',
    executionId,
    label: status === 'running' ? 'Verifying output' : status === 'success' ? 'Verification passed' : 'Verification failed',
    ...(detail ? { detail: short(detail, 120) } : {}),
    at,
    status,
  });
}

export function fileModifiedEvent(
  executionId: string,
  callId: string,
  path: string,
  at = Date.now(),
  additions?: number,
  deletions?: number,
): ExecutionEvent {
  return makeExecutionEvent({
    id: `file:${executionId}:${callId}`,
    kind: 'file_modified',
    executionId,
    label: `Edited ${path}`,
    detail:
      additions !== undefined || deletions !== undefined
        ? `+${additions ?? 0} −${deletions ?? 0}`
        : undefined,
    at,
    status: 'success',
    metadata: { path, toolCallId: callId, additions, deletions },
  });
}

/** Agent-stream events that are already structured progress. */
export function taskProgressEvent(
  executionId: string,
  stepId: string,
  status: string,
  title: string,
  at = Date.now(),
): ExecutionEvent {
  const terminal = status === 'completed' || status === 'failed' || status === 'skipped';
  return makeExecutionEvent({
    id: `task-progress:${executionId}:${stepId}`,
    kind:
      status === 'failed'
        ? 'tool_failed'
        : terminal
          ? 'tool_completed'
          : 'tool_progress',
    executionId,
    taskId: stepId,
    label: title || stepId,
    at,
    status: status === 'failed' ? 'failed' : terminal ? 'success' : 'running',
    metadata: { taskId: stepId, stepStatus: status },
  });
}

/**
 * Translate intelligence activity into timeline events.
 *
 * Only observable facts are rendered: counts, labels, decisions, citations.
 * No private reasoning, no raw retrieved text and no invented percentages.
 */
export function intelligenceEvents(
  event: IntelligenceEvent,
  executionId: string,
  at = Date.now(),
): ExecutionEvent[] {
  switch (event.type) {
    case 'memory_recalled':
      return [makeExecutionEvent({
        id: `memory:recalled:${executionId}:${Math.round(at / 1000)}`,
        kind: 'memory_recalled',
        executionId,
        label: `Recalled ${event.items.length} learned item${event.items.length === 1 ? '' : 's'}`,
        detail: short(event.reason, 100),
        at,
        status: 'info',
        metadata: {
          layer: event.layer,
          items: event.items.map((item) => `${item.kind}: ${item.label}`).slice(0, 6),
          chars: event.chars,
        },
      })];
    case 'memory_learned':
      return [makeExecutionEvent({
        id: `memory:learned:${executionId}:${event.experienceId ?? at}`,
        kind: 'memory_learned',
        executionId,
        label: event.layer === 'lesson' ? 'Learned from this run' : `Learned (${event.layer})`,
        detail: short(event.reason, 110),
        at,
        status: 'success',
        metadata: { items: event.items.map((item) => item.label).slice(0, 5) },
      })];
    case 'rlm_started':
      return [makeExecutionEvent({
        id: `rlm:${executionId}:start`,
        kind: 'recursive_context',
        executionId,
        label: `Recursive context · ${event.sources.length} source${event.sources.length === 1 ? '' : 's'}`,
        detail: short(event.reason, 120),
        at,
        status: 'running',
        metadata: {
          sources: event.sources.map((source) => `${source.kind}: ${source.label}`).slice(0, 6),
          pressure: `${Math.round(event.pressure * 100)}% of window`,
        },
      })];
    case 'rlm_activity': {
      const detail = event.detail;
      return [makeExecutionEvent({
        id: `rlm:${executionId}:${event.callId ?? event.phase}:${detail.slice(0, 32)}`,
        kind: 'recursive_context',
        executionId,
        label: event.phase === 'synthesize'
          ? 'Synthesizing recursive findings'
          : event.phase === 'delegate'
            ? 'Recursive analysis'
            : 'Inspecting context',
        detail: short(detail, 120),
        at,
        status: 'running',
        metadata: { phase: event.phase, depth: event.depth, sections: event.sections },
      })];
    }
    case 'rlm_finished':
      return [makeExecutionEvent({
        id: `rlm:${executionId}:end`,
        kind: 'recursive_context',
        executionId,
        label: `Recursive exploration finished · ${event.usage.modelCalls} model call${event.usage.modelCalls === 1 ? '' : 's'}`,
        detail: [
          `${event.usage.toolCalls} context read${event.usage.toolCalls === 1 ? '' : 's'}`,
          `${event.usage.cachedCalls} cached`,
          `${event.usage.inputTokens + event.usage.outputTokens} tokens`,
          event.usage.costUsd > 0 ? `$${event.usage.costUsd.toFixed(4)}` : '',
        ].filter(Boolean).join(' · '),
        at,
        status: 'success',
        metadata: {
          calls: event.calls.length,
          depth: event.usage.depthReached,
        },
      })];
    case 'rlm_budget_stop':
      return [makeExecutionEvent({
        id: `rlm:${executionId}:budget:${event.limit}`,
        kind: 'recursive_context',
        executionId,
        label: 'Recursive limit reached',
        detail: short(event.detail, 120),
        at,
        status: 'info',
        metadata: { limit: event.limit },
      })];
    case 'improvement': {
      const status: ExecutionEventStatus = event.stage === 'monitor' || event.stage === 'promote'
        ? 'success'
        : event.stage === 'rollback'
          ? 'failed'
          : 'info';
      return [makeExecutionEvent({
        id: `improvement:${executionId}:${event.candidateId ?? event.stage}:${event.stage}`,
        kind: 'improvement',
        executionId,
        label: `Self-improvement · ${event.stage}`,
        detail: short(event.detail, 130),
        at,
        status,
        metadata: {
          ...(event.status ? { candidateStatus: event.status } : {}),
          ...(event.result
            ? { lift: `${(event.result.lift * 100).toFixed(1)} pts`, samples: event.result.samples }
            : {}),
        },
      })];
    }
    case 'learning':
      return [makeExecutionEvent({
        id: `learning:${executionId}:${event.stage}:${Math.round(at / 1000)}`,
        kind: 'memory_learned',
        executionId,
        label: event.stage === 'consolidate' ? 'Consolidated memory' : 'Experience recorded',
        detail: short(event.detail, 120),
        at,
        status: 'info',
      })];
    case 'harness':
      return [makeExecutionEvent({
        id: `harness:${executionId}:${event.stage}:${at}`,
        kind: 'memory_learned',
        executionId,
        label: event.stage === 'apply'
          ? 'Continual harness refined'
          : event.stage === 'rollback'
            ? 'Continual harness rolled back'
            : 'Learned harness applied',
        detail: short(event.detail, 120),
        at,
        status: event.stage === 'select' ? 'info' : 'success',
        metadata: {
          stage: event.stage,
          items: event.items.map((item) => `${item.kind}: ${item.label}`).slice(0, 6),
        },
      })];
    case 'long_task':
      return [makeExecutionEvent({
        id: `long-task:${executionId}:${event.stage}:${at}`,
        kind: event.stage === 'goal' ? 'task_started' : 'agent_waiting',
        executionId,
        label: event.stage === 'goal'
          ? 'Thread goal'
          : event.stage === 'heartbeat'
            ? 'Scheduled check'
            : 'Context compaction',
        detail: short(event.detail, 120),
        at,
        status: event.stage === 'compaction' ? 'info' : 'running',
        metadata: { stage: event.stage, items: event.items.map((item) => item.label).slice(0, 4) },
      })];
    default:
      return [];
  }
}

export function waitingEvent(
  executionId: string,
  detail: string,
  at = Date.now(),
): ExecutionEvent {
  return makeExecutionEvent({
    id: `waiting:${executionId}:${at}`,
    kind: 'agent_waiting',
    executionId,
    label: 'Waiting',
    detail: short(detail, 120),
    at,
    status: 'waiting',
  });
}

/* ── Tool output → terminal view ─────────────────────────────────────────── */

export interface ToolOutputView {
  stdout: string | null;
  stderr: string | null;
  exitCode: number | null;
  status: string | null;
  durationMs: number | null;
  /** Remaining human-readable payload when the tool has no stream split. */
  text: string;
  command: string | null;
  /** Unified diff text from an actual file write, when present. */
  diffs: Array<{ path: string; diff: string }>;
}

function asText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const DIFF_KEYS = new Set(['diff', 'patch', 'unifiedDiff']);

/**
 * Interpret a tool result for the inspector. This is presentation only: it
 * looks for the keys the runtimes already emit and never manufactures streams.
 */
export function parseToolOutput(
  output: ToolResult['output'] | undefined,
  error?: string,
): ToolOutputView {
  const record = typeof output === 'object' && output !== null
    ? (output as Record<string, unknown>)
    : null;

  const diffs: Array<{ path: string; diff: string }> = [];
  if (record) {
    for (const [key, value] of Object.entries(record)) {
      if (DIFF_KEYS.has(key) && typeof value === 'string' && value.trim()) {
        diffs.push({
          path: String(record.path ?? record.file ?? 'file'),
          diff: value,
        });
      }
    }
    if (Array.isArray(record.diffs)) {
      for (const entry of record.diffs) {
        if (entry && typeof entry === 'object' && typeof (entry as { diff?: unknown }).diff === 'string') {
          const item = entry as { diff: string; path?: unknown };
          diffs.push({ path: String(item.path ?? record.path ?? 'file'), diff: item.diff });
        }
      }
    }
  }

  const stdout = record ? asText(record.stdout) : null;
  const stderr = record ? asText(record.stderr) : null;
  const exitCodeRaw = record?.exitCode ?? record?.exit_code;
  const exitCode = typeof exitCodeRaw === 'number' ? exitCodeRaw : null;
  const durationRaw = record?.durationMs ?? record?.duration_ms;
  const durationMs = typeof durationRaw === 'number' ? durationRaw : null;
  const status = typeof record?.status === 'string' ? record.status : null;

  let text = '';
  if (!record) text = asText(output) ?? '';
  else if (!stdout && !stderr) {
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!DIFF_KEYS.has(key) && key !== 'diffs') rest[key] = value;
    }
    text = asText(rest) ?? '';
  }
  if (error) text = text ? `${error}\n\n${text}` : error;

  return {
    stdout,
    stderr,
    exitCode,
    status,
    durationMs,
    text,
    command: record && typeof record.command === 'string' ? record.command : null,
    diffs,
  };
}

export function hasRenderableOutput(view: ToolOutputView): boolean {
  return Boolean(view.stdout || view.stderr || view.text || view.diffs.length > 0);
}

/** How a pill describes its state for assistive tech. */
export function eventAriaLabel(event: ExecutionEvent): string {
  const duration = formatDuration(event.durationMs);
  return [event.label, event.detail, duration].filter(Boolean).join(', ');
}
