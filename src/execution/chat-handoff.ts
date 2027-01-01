/**
 * Chat → execution-kernel handoff.
 *
 * Ordinary chat has always dispatched tools through its own loop. That is fine
 * for a read, and wrong for a consequential write: it has no durable attempt
 * identity, no fence, and no reconciliation. This module is the seam that lets
 * a chat turn hand a consequential operation to the one kernel that owns those
 * guarantees, without creating a second journal.
 *
 * The rule that matters: if the handoff fails, the operation is NOT executed
 * through the legacy inline path. A blocked handoff is a blocked operation.
 */

import { hashContent } from './graph';
import type { EffectKind } from './types';

export interface HandoffIdentity {
  tenantId: string;
  conversationId: string;
  /** Stable per user submission (a retried HTTP request reuses it). */
  turnId: string;
  /**
   * Identity of the user's submission. A retried request creates a new run, so
   * the key must come from here, not from `turnId`. Defaults to `turnId`.
   */
  submissionId?: string;
  /** Durable run that owns the turn. Defaults to turnId. */
  runId?: string;
  /** The operation's position within the turn. */
  slot: string;
}

export type HandoffSurface = 'inline' | 'kernel';

export interface ChatHandoffPlan {
  /** Stable across retries of the same logical operation. */
  key: string;
  /** Durable run that owns the turn. */
  runId: string;
  operationId: string;
  requestHash: string;
  idempotencyKey: string;
  toolName: string;
  argsHash: string;
  effect: EffectKind;
  surface: HandoffSurface;
  reason: string;
}

export interface KernelHandoffPort {
  findByKey(key: string): Promise<{
    runId: string;
    operationId: string;
    status: string;
    /** Output recorded when the linked operation finished, if any. */
    result?: string | null;
  } | null>;
  createOrLink(input: {
    key: string;
    runId: string;
    operationId: string;
    requestHash: string;
    idempotencyKey: string;
    toolName: string;
    argsHash: string;
    effect: EffectKind;
  }): Promise<{ runId: string; operationId: string; status: string; created: boolean }>;
  /** Record how the linked operation ended, so a replay never repeats it. */
  recordOutcome?(key: string, outcome: { status: string; result?: string | null }): Promise<void>;
}

export type HandoffResult =
  | {
    status: 'linked';
    runId: string;
    operationId: string;
    created: boolean;
    /** Status the operation already had, when it was not created now. */
    existingStatus?: string;
    result?: string | null;
  }
  | { status: 'resumed'; runId: string; operationId: string }
  | { status: 'blocked'; operationId: string; reason: string };

/**
 * Consequential effects must be durable. Read-only and pure work keeps the
 * fast path — it still passes the same authorization and contract checks, it
 * just does not need a journal row to be safe.
 */
const INLINE_EFFECTS: ReadonlySet<EffectKind> = new Set<EffectKind>(['read_only']);

export function planChatHandoff(input: {
  identity: HandoffIdentity;
  toolName: string;
  args: unknown;
  effect: EffectKind;
  idempotencyKey?: string;
}): ChatHandoffPlan {
  const argsHash = hashContent(input.args ?? {});
  // A retried submission is a new run with new tool-call ids but the same user
  // turn. Keying on the run id made every retry a fresh operation, which is
  // exactly the duplicate the handoff exists to prevent.
  const key = hashContent({
    tenantId: input.identity.tenantId,
    conversationId: input.identity.conversationId,
    submissionId: input.identity.submissionId ?? input.identity.turnId,
    slot: input.identity.slot,
    toolName: input.toolName,
  });
  const inline = INLINE_EFFECTS.has(input.effect);
  return {
    key,
    runId: input.identity.runId ?? input.identity.turnId,
    operationId: `op_${input.identity.turnId}_${input.identity.slot}`,
    requestHash: hashContent({ toolName: input.toolName, argsHash, effect: input.effect }),
    // A retry of the same logical operation reuses this key; a retry with
    // different arguments must produce a different request hash and therefore
    // needs its own non-commit before it may mutate anything.
    idempotencyKey: input.idempotencyKey ?? `chat:${key}`,
    toolName: input.toolName,
    argsHash,
    effect: input.effect,
    surface: inline ? 'inline' : 'kernel',
    reason: inline
      ? 'read-only effect: no durable attempt required'
      : `${input.effect} effect: durable attempt identity required`,
  };
}

/**
 * Hand the plan to the kernel, or fail closed.
 *
 * A repeated submission returns the existing linked execution rather than
 * creating a second operation — the whole point of a stable handoff key.
 */
export async function handoffToKernel(
  plan: ChatHandoffPlan,
  port: KernelHandoffPort,
): Promise<HandoffResult> {
  if (plan.surface === 'inline') {
    return {
      status: 'blocked',
      operationId: plan.operationId,
      reason: 'inline operations do not go through the kernel handoff',
    };
  }

  const existing = await port.findByKey(plan.key);
  if (existing) {
    if (existing.status === 'OUTCOME_UNKNOWN') {
      return {
        status: 'resumed',
        runId: existing.runId,
        operationId: existing.operationId,
      };
    }
    return {
      status: 'linked',
      runId: existing.runId,
      operationId: existing.operationId,
      created: false,
      existingStatus: existing.status,
      ...(existing.result !== undefined ? { result: existing.result } : {}),
    };
  }

  try {
    const created = await port.createOrLink({
      key: plan.key,
      runId: plan.runId,
      operationId: plan.operationId,
      requestHash: plan.requestHash,
      idempotencyKey: plan.idempotencyKey,
      toolName: plan.toolName,
      argsHash: plan.argsHash,
      effect: plan.effect,
    });
    return { status: 'linked', runId: created.runId, operationId: created.operationId, created: created.created };
  } catch (error) {
    // Do NOT fall back to the legacy executor: an unrecorded consequential
    // action is exactly what the kernel exists to prevent.
    return {
      status: 'blocked',
      operationId: plan.operationId,
      reason: `kernel handoff failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Whether a repeated submission must be treated as a different operation.
 * Same key + different request hash means the caller changed the payload; it
 * needs an established non-commit before any new mutation.
 */
export function handoffConflict(plan: ChatHandoffPlan, existingRequestHash: string): boolean {
  return plan.requestHash !== existingRequestHash;
}
