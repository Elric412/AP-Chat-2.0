/**
 * Model-facing orchestration tools.
 *
 * Four tools, one rule: an agent talks to its parent, its siblings and its
 * direct children — nothing else. The sender is bound when the tools are
 * created, so a model cannot address a message from another agent's identity.
 */

import type { ToolDefinition, ToolRetryPolicy } from '../../types/tools';
import type { ToolResult } from '../../types/messages';
import type { AgentBus } from './bus';
import type { AgentRelationship, DeliveryMode } from './types';

export interface OrchestrationTool {
  definition: ToolDefinition;
  execute: (
    call: { id: string; toolName: string; arguments: Record<string, unknown> },
    ctx: { signal: AbortSignal },
  ) => Promise<ToolResult>;
}

const READ_RETRY: ToolRetryPolicy = { maxAttempts: 1, retryable: true, idempotent: true };
const SEND_RETRY: ToolRetryPolicy = { maxAttempts: 1, retryable: false, idempotent: false };

const AGENT_LIST: ToolDefinition = {
  name: 'agent_list',
  description:
    'List the agents you can reach: your parent, your siblings and your direct children, with their status, activity, role and session name. Use it before delegating or asking another agent for information. It cannot reach cousins or grandchildren.',
  parameters: { type: 'object', properties: {}, required: [] },
  requiresApproval: false,
  sideEffect: 'none',
  parallelSafe: true,
  timeoutMs: 5_000,
  retryPolicy: READ_RETRY,
};

const AGENT_MESSAGE: ToolDefinition = {
  name: 'agent_message',
  description:
    'Send one directed message to your parent, a sibling or a direct child. Sender identity is fixed by the runtime. A `steer` message reaches a running agent during its turn; `follow_up` waits until its current turn ends. Use this to hand off work, ask for a status, or return a result.',
  parameters: {
    type: 'object',
    properties: {
      to_role: { type: 'string', enum: ['parent', 'sibling', 'child'], description: 'Relationship of the target.' },
      to_name: { type: 'string', description: 'Session name (or id) of the target. Required for siblings and children; omit for the unique parent.' },
      message: { type: 'string', description: 'The message text (max 8000 characters).' },
      delivery_mode: { type: 'string', enum: ['steer', 'follow_up'], description: 'steer (default) or follow_up.' },
    },
    required: ['to_role', 'message'],
  },
  requiresApproval: false,
  sideEffect: 'external',
  parallelSafe: true,
  timeoutMs: 10_000,
  retryPolicy: SEND_RETRY,
};

const AGENT_INBOX: ToolDefinition = {
  name: 'agent_inbox',
  description:
    'Take the messages other agents have sent you since you last checked. Call it when you expect a reply or a steering instruction. Messages are removed from the queue once returned.',
  parameters: { type: 'object', properties: {}, required: [] },
  requiresApproval: false,
  sideEffect: 'none',
  parallelSafe: false,
  timeoutMs: 5_000,
  retryPolicy: READ_RETRY,
};

const AGENT_OBSERVE: ToolDefinition = {
  name: 'agent_observe',
  description:
    'Inspect one reachable agent without messaging it: its row plus bounded previews of recent messages. Read-only — it cannot prompt, rename or stop another agent.',
  parameters: {
    type: 'object',
    properties: {
      to_role: { type: 'string', enum: ['parent', 'sibling', 'child'] },
      to_name: { type: 'string', description: 'Session name or id of the target.' },
      limit: { type: 'number', description: 'Preview count (1-20, default 6).' },
    },
    required: ['to_role'],
  },
  requiresApproval: false,
  sideEffect: 'none',
  parallelSafe: true,
  timeoutMs: 5_000,
  retryPolicy: READ_RETRY,
};

export const ORCHESTRATION_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  AGENT_LIST,
  AGENT_MESSAGE,
  AGENT_INBOX,
  AGENT_OBSERVE,
];

export function createAgentTools(input: {
  bus: AgentBus;
  selfId: string;
  selfName?: string;
}): OrchestrationTool[] {
  const { bus, selfId } = input;
  if (!bus.get(selfId)) {
    bus.register({ id: selfId, ...(input.selfName ? { name: input.selfName } : {}) });
  }

  const execute = async (
    call: { id: string; toolName: string; arguments: Record<string, unknown> },
  ): Promise<ToolResult> => {
    const args = call.arguments ?? {};
    if (call.toolName === 'agent_list') {
      const roster = bus.roster(selfId);
      if (!roster) return { toolCallId: call.id, output: 'This session is not registered on the agent bus.', isError: true };
      return {
        toolCallId: call.id,
        output: {
          current: {
            id: roster.current.id,
            name: roster.current.name ?? null,
            status: roster.current.status,
            activity: roster.current.activity,
            queued: bus.queued(selfId),
          },
          agents: roster.agents.map((agent) => ({
            id: agent.id,
            name: agent.name ?? null,
            relationship: agent.relationship,
            status: agent.status,
            activity: agent.activity,
            role: agent.role ?? null,
            queued: agent.queuedCount ?? 0,
          })),
        },
        isError: false,
      };
    }

    if (call.toolName === 'agent_message') {
      const role = args.to_role;
      if (role !== 'parent' && role !== 'sibling' && role !== 'child') {
        return { toolCallId: call.id, output: 'to_role must be parent, sibling or child.', isError: true };
      }
      const receipt = bus.send(selfId, {
        toRole: role as AgentRelationship,
        ...(typeof args.to_name === 'string' && args.to_name.trim() ? { toName: args.to_name.trim() } : {}),
        message: typeof args.message === 'string' ? args.message : '',
        ...(args.delivery_mode === 'follow_up' || args.delivery_mode === 'steer'
          ? { mode: args.delivery_mode as DeliveryMode }
          : {}),
      });
      return {
        toolCallId: call.id,
        output: receipt.error
          ? { ...receipt }
          : {
            ...receipt,
            note: 'The recipient sees this in its context; a delivered message does not wait for a reply.',
          },
        isError: Boolean(receipt.error),
      };
    }

    if (call.toolName === 'agent_inbox') {
      const messages = bus.drain(selfId);
      return {
        toolCallId: call.id,
        output: {
          count: messages.length,
          messages: messages.map((message) => ({
            from: message.fromName,
            fromId: message.from,
            mode: message.mode,
            at: message.queuedAt,
            body: message.body,
          })),
        },
        isError: false,
      };
    }

    if (call.toolName === 'agent_observe') {
      const role = args.to_role;
      if (role !== 'parent' && role !== 'sibling' && role !== 'child') {
        return { toolCallId: call.id, output: 'to_role must be parent, sibling or child.', isError: true };
      }
      const target = bus.resolveTarget(
        selfId,
        role as AgentRelationship,
        typeof args.to_name === 'string' ? args.to_name : undefined,
      );
      if (!target) {
        return {
          toolCallId: call.id,
          output: `No reachable ${role}${args.to_name ? ` named ${String(args.to_name)}` : ''}. Call agent_list to see the roster.`,
          isError: true,
        };
      }
      const limit = typeof args.limit === 'number' ? Math.min(20, Math.max(1, Math.round(args.limit))) : 6;
      return {
        toolCallId: call.id,
        output: {
          agent: {
            id: target.id,
            name: target.name ?? null,
            relationship: role,
            status: target.status,
            activity: target.activity,
            role: target.role ?? null,
            messageCount: target.messageCount,
            queued: target.queuedCount ?? 0,
            firstMessage: target.firstMessage ?? null,
          },
          recent: bus.recent(target.id, limit),
        },
        isError: false,
      };
    }

    return { toolCallId: call.id, output: `unknown orchestration tool: ${call.toolName}`, isError: true };
  };

  return ORCHESTRATION_TOOL_DEFINITIONS.map((definition) => ({
    definition,
    execute: async (call, ctx) => {
      if (ctx.signal.aborted) return { toolCallId: call.id, output: 'aborted', isError: true };
      return execute(call);
    },
  }));
}
