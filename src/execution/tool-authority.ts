/**
 * Final dispatch authorization: one decision combining the active execution
 * contract (the authoritative upper bound) with the profile's restrictions.
 *
 * Both checks must allow. A profile can only narrow the contract, never widen
 * it, and an approval flow is never a substitute for either check.
 */

import type { EffectiveProfile } from '../profiles/types';
import { authorizeToolInvocation, type ToolAuthErrorCode } from '../profiles/enforcement';
import { authorizeToolAgainstContract, type ResolvedExecutionContract } from './contract';
import type { ToolSpec } from '../tools/registry';

export type ToolDispatchAuthCode = ToolAuthErrorCode | 'CONTRACT_TOOL_DENIED' | 'CONTRACT_INVALID';

export type ToolDispatchAuthorization =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code: ToolDispatchAuthCode };

export interface ToolDispatchAuthorityInput {
  /** Active execution contract; when present it is the authoritative ceiling. */
  readonly contract?: ResolvedExecutionContract | null;
  readonly profile?: EffectiveProfile | null;
  readonly toolName: string;
  readonly spec?: { readonly gate?: ToolSpec['gate']; readonly definition?: { readonly name: string; readonly sideEffect?: unknown } } | null;
}

export function authorizeToolDispatch(input: ToolDispatchAuthorityInput): ToolDispatchAuthorization {
  if (input.contract) {
    const contractAuth = authorizeToolAgainstContract(input.contract, input.toolName);
    if (!contractAuth.allowed) return contractAuth;
  }
  const profileAuth = authorizeToolInvocation(
    input.profile,
    input.toolName,
    input.spec as { gate?: ToolSpec['gate']; definition?: { name: string; sideEffect?: import('../types/tools').ToolDefinition['sideEffect'] } } | null | undefined,
  );
  if (!profileAuth.allowed) {
    return { allowed: false, reason: profileAuth.reason, code: profileAuth.code };
  }
  return { allowed: true };
}
