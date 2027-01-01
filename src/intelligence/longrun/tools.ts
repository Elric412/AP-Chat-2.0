/**
 * Model-facing long-task tools: `goal`, `heartbeat`, `context_status`.
 *
 * Three tools rather than nine, each with an action enum, because every extra
 * tool costs schema tokens on every turn.
 */

import type { ToolDefinition, ToolRetryPolicy } from '../../types/tools';
import type { ToolResult } from '../../types/messages';
import type { ContextSnapshot, LongRunController } from './controller';
import { parseInterval } from './heartbeat';

export interface LongRunTool {
  definition: ToolDefinition;
  execute: (
    call: { id: string; toolName: string; arguments: Record<string, unknown> },
    ctx: { signal: AbortSignal },
  ) => Promise<ToolResult>;
}

const READ_RETRY: ToolRetryPolicy = { maxAttempts: 2, retryable: true, idempotent: true };
const WRITE_RETRY: ToolRetryPolicy = { maxAttempts: 1, retryable: false, idempotent: false };

const GOAL_TOOL: ToolDefinition = {
  name: 'goal',
  description:
    'Manage the persistent thread goal — an objective the runtime re-surfaces every turn until it is completed. '
    + 'Use actions: get, create (only when the user explicitly asks for a long-running goal), complete (only when the objective is fully achieved), pause, resume. '
    + 'Creating a goal when none was asked for is wrong.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['get', 'create', 'complete', 'pause', 'resume'] },
      objective: { type: 'string', description: 'The objective, for action=create.' },
      token_budget: { type: 'number', description: 'Optional token budget. Only when the user requested one.' },
    },
    required: ['action'],
  },
  requiresApproval: false,
  sideEffect: 'external',
  parallelSafe: false,
  timeoutMs: 10_000,
  retryPolicy: WRITE_RETRY,
};

const HEARTBEAT_TOOL: ToolDefinition = {
  name: 'heartbeat',
  description:
    'Schedule a recurring check for yourself while a long task runs: the instruction is surfaced again at the interval, so you can poll a build, a test or a migration. '
    + 'Actions: list, create, update, delete. This is agent-internal, not the user-facing reminder scheduler.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
      instruction: { type: 'string', description: 'What to check when the heartbeat fires.' },
      interval: { type: 'string', description: 'Interval such as "30s", "5m", "2h" (default 5m).' },
      label: { type: 'string', description: 'Short label to distinguish heartbeats.' },
      id: { type: 'string', description: 'Heartbeat id, for update/delete.' },
      status: { type: 'string', enum: ['active', 'paused'], description: 'For action=update.' },
      delivery_mode: { type: 'string', enum: ['steer', 'follow_up'] },
    },
    required: ['action'],
  },
  requiresApproval: false,
  sideEffect: 'external',
  parallelSafe: false,
  timeoutMs: 10_000,
  retryPolicy: WRITE_RETRY,
};

const CONTEXT_STATUS_TOOL: ToolDefinition = {
  name: 'context_status',
  description:
    'Report how much of the model window this turn is using and whether a compaction is pending. Check it before a long stretch of work; when usage is high and substantial work remains, request compaction with action="compact".',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'compact'], description: 'status (default) or compact.' },
      instructions: { type: 'string', description: 'What the summary must preserve, for action=compact.' },
    },
    required: [],
  },
  requiresApproval: false,
  sideEffect: 'none',
  parallelSafe: true,
  timeoutMs: 5_000,
  retryPolicy: READ_RETRY,
};

export const LONG_RUN_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  GOAL_TOOL,
  HEARTBEAT_TOOL,
  CONTEXT_STATUS_TOOL,
];

export function createLongRunTools(input: {
  controller: LongRunController;
  context: () => ContextSnapshot | null;
}): LongRunTool[] {
  const { controller } = input;
  let compactionNote: string | null = null;

  const execute = async (call: { id: string; toolName: string; arguments: Record<string, unknown> }): Promise<ToolResult> => {
    const args = call.arguments ?? {};

    if (call.toolName === 'goal') {
      const action = String(args.action ?? 'get');
      if (action === 'get') {
        const goal = await controller.goals.get();
        return {
          toolCallId: call.id,
          output: goal
            ? { goal, remainingTokens: goal.tokenBudget === null ? null : Math.max(0, goal.tokenBudget - goal.tokensUsed) }
            : { goal: null, note: 'No goal is set.' },
          isError: false,
        };
      }
      if (action === 'create') {
        const result = await controller.goals.create(
          typeof args.objective === 'string' ? args.objective : '',
          typeof args.token_budget === 'number' ? args.token_budget : null,
        );
        return {
          toolCallId: call.id,
          output: result.error ? { error: result.error } : { goal: result.goal ?? null },
          isError: Boolean(result.error),
        };
      }
      if (action === 'complete') {
        const result = await controller.goals.complete();
        return {
          toolCallId: call.id,
          output: result.error ? { error: result.error } : { goal: result.goal ?? null, report: result.report ?? '' },
          isError: Boolean(result.error),
        };
      }
      if (action === 'pause' || action === 'resume') {
        const goal = await controller.goals.setPaused(action === 'pause');
        return {
          toolCallId: call.id,
          output: goal ? { goal } : { error: 'There is no goal to change.' },
          isError: !goal,
        };
      }
      return { toolCallId: call.id, output: `unknown goal action: ${action}`, isError: true };
    }

    if (call.toolName === 'heartbeat') {
      const action = String(args.action ?? 'list');
      if (action === 'list') {
        return { toolCallId: call.id, output: { heartbeats: await controller.heartbeats.list() }, isError: false };
      }
      if (action === 'create') {
        const result = await controller.heartbeats.create({
          instruction: typeof args.instruction === 'string' ? args.instruction : '',
          ...(typeof args.interval === 'string' || typeof args.interval === 'number'
            ? { interval: args.interval }
            : {}),
          ...(typeof args.label === 'string' ? { label: args.label } : {}),
          ...(args.delivery_mode === 'steer' || args.delivery_mode === 'follow_up'
            ? { deliveryMode: args.delivery_mode }
            : {}),
        });
        return {
          toolCallId: call.id,
          output: result.error ? { error: result.error } : { heartbeat: result.heartbeat ?? null },
          isError: Boolean(result.error),
        };
      }
      if (action === 'update') {
        const id = typeof args.id === 'string' ? args.id : '';
        const result = await controller.heartbeats.update(id, {
          ...(typeof args.instruction === 'string' ? { instruction: args.instruction } : {}),
          ...(typeof args.interval === 'string' || typeof args.interval === 'number'
            ? { intervalMs: parseInterval(args.interval) }
            : {}),
          ...(typeof args.label === 'string' ? { label: args.label } : {}),
          ...(args.status === 'active' || args.status === 'paused' ? { status: args.status } : {}),
          ...(args.delivery_mode === 'steer' || args.delivery_mode === 'follow_up'
            ? { deliveryMode: args.delivery_mode }
            : {}),
        });
        return {
          toolCallId: call.id,
          output: result.error ? { error: result.error } : { heartbeat: result.heartbeat ?? null },
          isError: Boolean(result.error),
        };
      }
      if (action === 'delete') {
        const id = typeof args.id === 'string' ? args.id : '';
        const removed = await controller.heartbeats.delete(id);
        return {
          toolCallId: call.id,
          output: removed ? { deleted: id } : `no heartbeat with id ${id}`,
          isError: !removed,
        };
      }
      return { toolCallId: call.id, output: `unknown heartbeat action: ${action}`, isError: true };
    }

    if (call.toolName === 'context_status') {
      const snapshot = input.context();
      if (String(args.action ?? 'status') === 'compact') {
        controller.requestCompaction();
        compactionNote = typeof args.instructions === 'string' ? args.instructions.slice(0, 400) : null;
        return {
          toolCallId: call.id,
          output: {
            scheduled: true,
            note: 'Compaction runs when this turn ends; older history is summarised and the agent continues.',
            ...(compactionNote ? { focus: compactionNote } : {}),
          },
          isError: false,
        };
      }
      return {
        toolCallId: call.id,
        output: snapshot ? { ...snapshot } : { tokens: null, window: null, percent: null, compactionRequested: false },
        isError: false,
      };
    }

    return { toolCallId: call.id, output: `unknown long-task tool: ${call.toolName}`, isError: true };
  };

  return LONG_RUN_TOOL_DEFINITIONS.map((definition) => ({
    definition,
    execute: async (call, ctx) => {
      if (ctx.signal.aborted) return { toolCallId: call.id, output: 'aborted', isError: true };
      return execute(call);
    },
  }));
}
