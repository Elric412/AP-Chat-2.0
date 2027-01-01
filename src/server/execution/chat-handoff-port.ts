/**
 * The execution-kernel side of the chat handoff.
 *
 * A chat tool whose effect is not read-only is linked into the kernel's own
 * durable store before it runs. A replay of the same turn therefore finds the
 * attempt it already made, instead of repeating a write whose outcome may be
 * unknown. Linking is all this seam does: the tool itself still runs through
 * the chat executor.
 */

import type { ExecutionStore } from '../../execution/store';
import { hashContent } from '../../execution/graph';
import { clampToolOutput } from '../../agent/validate';
import {
  handoffToKernel,
  planChatHandoff,
  type ChatHandoffPlan,
  type KernelHandoffPort,
} from '../../execution/chat-handoff';
import type { EffectKind } from '../../execution/types';
import { getToolSpec } from '../../tools/registry';
import { toolContractFor } from '../../tools/tool-contract';
import type { ToolCall, ToolResult } from '../../types/messages';

/** Result text kept per handoff. The full output already lives in the transcript. */
export const CHAT_HANDOFF_RESULT_CHARS = 4_000;

/**
 * Consequential by default: a tool the registry does not describe (a composite
 * or plugin tool) may write, so it is not treated as a read.
 */
export function chatToolEffect(toolName: string): EffectKind {
  const spec = getToolSpec(toolName);
  return spec ? toolContractFor(spec).effects.kind : 'non_idempotent_write';
}

export function createExecutionHandoffPort(store: ExecutionStore): KernelHandoffPort {
  return {
    async findByKey(key) {
      const row = store.getChatHandoff(key);
      if (!row) return null;
      return {
        runId: row.runId,
        operationId: row.operationId,
        status: row.status,
        result: row.result,
      };
    },
    async createOrLink(input) {
      const now = Date.now();
      const stored = store.insertChatHandoff({
        key: input.key,
        runId: input.runId,
        operationId: input.operationId,
        requestHash: input.requestHash,
        idempotencyKey: input.idempotencyKey,
        toolName: input.toolName,
        argsHash: input.argsHash,
        effect: input.effect,
        status: 'READY',
        result: null,
        createdAt: now,
        updatedAt: now,
      });
      return {
        runId: stored.row.runId,
        operationId: stored.row.operationId,
        status: stored.row.status,
        created: stored.created,
      };
    },
    async recordOutcome(key, outcome) {
      store.updateChatHandoff(key, {
        status: outcome.status,
        // A tool can return megabytes; the ledger only needs enough to answer
        // a replay with the same result the model saw.
        result: outcome.result === undefined || outcome.result === null
          ? outcome.result ?? null
          : clampToolOutput(outcome.result, CHAT_HANDOFF_RESULT_CHARS),
      });
    },
  };
}

export interface ChatHandoffContext {
  userId: string;
  conversationId: string;
  /** Durable run that owns this turn. */
  runId: string;
  /**
   * Identity of the user's submission. A retried request gets a new run id but
   * keeps this, so its operations link to the ones already recorded.
   */
  submissionId: string;
  /** Per-run memo: call id to the slot it was assigned. */
  slots?: Map<string, string>;
  /** Per-run ordinals, keyed by tool name plus argument hash. */
  slotOrdinals?: Map<string, number>;
  /** Null when the kernel could not be opened: consequential calls are blocked. */
  port: KernelHandoffPort | null;
  onBlocked?: (toolName: string, reason: string) => void;
}

export type ChatHandoffDecision =
  | { action: 'inline' }
  | { action: 'execute'; plan: ChatHandoffPlan; port: KernelHandoffPort }
  | { action: 'reuse'; result: ToolResult }
  | { action: 'blocked'; result: ToolResult };

function blockedResult(call: ToolCall, reason: string): ToolResult {
  return {
    toolCallId: call.id,
    isError: true,
    output: `Blocked by the execution kernel: ${reason}. This operation was not run.`,
  };
}

function block(
  ctx: ChatHandoffContext,
  call: ToolCall,
  reason: string,
): ChatHandoffDecision {
  ctx.onBlocked?.(call.toolName, reason);
  return { action: 'blocked', result: blockedResult(call, reason) };
}

/**
 * Decide where one tool call runs. Reads keep the fast path; anything with a
 * consequence must be linked durably first, and a link that cannot be
 * established blocks the call rather than falling back to the inline path.
 */
export async function decideChatToolHandoff(
  ctx: ChatHandoffContext,
  call: ToolCall,
): Promise<ChatHandoffDecision> {
  const effect = chatToolEffect(call.toolName);
  if (effect === 'read_only') return { action: 'inline' };

  if (!ctx.port) {
    return block(ctx, call, 'the execution kernel is unavailable');
  }

  // The slot is the operation's position, not the model's call id: a retried
  // submission regenerates call ids, and keying on them would defeat reuse.
  // Identical arguments count in their own ordinal, so two distinct writes to
  // the same tool are not collapsed into one.
  const slots = ctx.slots ?? new Map<string, string>();
  const ordinals = ctx.slotOrdinals ?? new Map<string, number>();
  let slot = slots.get(call.id);
  if (!slot) {
    const signature = `${call.toolName}:${hashContent(call.arguments ?? {}).slice(0, 16)}`;
    const ordinal = ordinals.get(signature) ?? 0;
    ordinals.set(signature, ordinal + 1);
    slot = `${signature}#${ordinal}`;
    slots.set(call.id, slot);
  }

  const plan = planChatHandoff({
    identity: {
      tenantId: ctx.userId,
      conversationId: ctx.conversationId,
      turnId: ctx.runId,
      submissionId: ctx.submissionId,
      runId: ctx.runId,
      slot,
    },
    toolName: call.toolName,
    args: call.arguments,
    effect,
  });
  if (plan.surface === 'inline') return { action: 'inline' };

  const linked = await handoffToKernel(plan, ctx.port);
  if (linked.status === 'blocked') {
    return block(ctx, call, linked.reason);
  }
  if (linked.status === 'resumed') {
    return block(ctx, call, 'an earlier attempt has an unknown outcome, so it is not repeated');
  }
  if (!linked.created) {
    // The effect already ran (or is in flight): report what is recorded rather
    // than causing it a second time.
    if (linked.result !== undefined && linked.result !== null) {
      return {
        action: 'reuse',
        result: {
          toolCallId: call.id,
          output: linked.result,
          isError: linked.existingStatus === 'FAILED',
        },
      };
    }
    return block(ctx, call, `this operation is already recorded as ${linked.existingStatus ?? 'linked'}`);
  }

  return { action: 'execute', plan, port: ctx.port };
}

/**
 * Record how the linked operation ended. A failed write is OUTCOME_UNKNOWN,
 * not FAILED: its effect may have landed before the error was observed.
 */
export async function recordChatToolOutcome(
  decision: { plan: ChatHandoffPlan; port: KernelHandoffPort },
  call: ToolCall,
  result: ToolResult,
): Promise<void> {
  try {
    await decision.port.recordOutcome?.(decision.plan.key, {
      status: result.isError ? 'OUTCOME_UNKNOWN' : 'SUCCEEDED',
      result: typeof result.output === 'string' ? result.output : JSON.stringify(result.output),
    });
  } catch (error) {
    // The effect already ran; failing the tool here would misreport it.
    console.warn(`[chat-handoff] could not record the ${call.toolName} outcome`, error);
  }
}
