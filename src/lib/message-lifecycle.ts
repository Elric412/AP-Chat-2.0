import type { MessageNode, MessageStatus, ToolCall } from "@/types/messages";

/**
 * Valid transitions for MessageStatus.
 * Terminal states (complete, aborted, cancelled) are immutable and cannot be revived
 * by delayed or out-of-order network packets.
 */
export const VALID_MESSAGE_TRANSITIONS: Record<MessageStatus, readonly MessageStatus[]> = {
  pending: ["streaming", "cancelled", "aborted", "error"],
  streaming: ["complete", "aborted", "cancelled", "error", "partial"],
  partial: ["streaming", "complete", "aborted", "cancelled", "error"],
  error: ["streaming", "cancelled"], // allowed on retry
  complete: [],
  aborted: [],
  cancelled: [],
};

export function canTransitionMessage(
  from: MessageStatus,
  to: MessageStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_MESSAGE_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionMessageNode(
  node: MessageNode,
  to: MessageStatus,
): boolean {
  if (node.status === to) return true;
  if (!canTransitionMessage(node.status, to)) {
    return false;
  }
  node.status = to;
  node._clock += 1;
  return true;
}

/**
 * Valid transitions for ToolCall.status.
 * Only pending_approval calls can be approved or denied.
 * Terminal states (denied, completed, failed) cannot be re-executed.
 *
 * `approved`/`executing` may return to `pending_approval` when the run reports
 * a second approval gate for the same call; that re-parks the call, it does not
 * re-execute anything that a terminal status has already settled.
 */
export const VALID_TOOL_CALL_TRANSITIONS: Record<
  ToolCall["status"],
  readonly ToolCall["status"][]
> = {
  pending_approval: ["approved", "denied", "failed"],
  approved: ["executing", "failed", "pending_approval"],
  denied: [],
  executing: ["completed", "failed", "pending_approval"],
  completed: [],
  failed: [],
};

export function canTransitionToolCall(
  from: ToolCall["status"],
  to: ToolCall["status"],
): boolean {
  if (from === to) return true;
  const allowed = VALID_TOOL_CALL_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionToolCall(
  tc: ToolCall,
  to: ToolCall["status"],
): boolean {
  if (tc.status === to) return true;
  if (!canTransitionToolCall(tc.status, to)) {
    return false;
  }
  tc.status = to;
  return true;
}

export function transitionToolCallBlock(
  block: { status: ToolCall["status"] },
  to: ToolCall["status"],
): boolean {
  if (block.status === to) return true;
  if (!canTransitionToolCall(block.status, to)) {
    return false;
  }
  block.status = to;
  return true;
}
