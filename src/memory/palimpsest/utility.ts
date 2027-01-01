/**
 * Utility learning.
 *
 * Similarity predicts what is relevant; outcomes reveal what actually helped.
 * Served items receive a Beta update on the signal's sign, and negative
 * signals weigh double. The prior is clipped in the reranker, so a lucky early
 * item cannot monopolise every pack.
 *
 * Credit currently stops at the claim: evidence events are the leaves of the
 * provenance graph and carry no posterior of their own.
 */

import type { PolicyConfig } from './policy';
import type { PalimpsestState } from './store';
import type { OutcomeSignal } from './types';

const SIGNAL_POLARITY: Record<OutcomeSignal, 1 | -1> = {
  thumbs_up: 1,
  thumbs_down: -1,
  user_corrected: -1,
  memory_edited: -1,
  re_asked: -1,
  abstained_then_supplied: -1,
  task_success: 1,
  task_fail: -1,
  memory_irrelevant: -1,
  user_confirmed: 1,
};

/**
 * Task-level outcomes can only be attributed defensibly to a small pack. With
 * many injected memories there is no evidence which one helped, so the signal
 * is recorded but credits nothing (no self-reinforcing exposure loop).
 */
const MAX_ATTRIBUTABLE_TASK_ITEMS = 2;

function isTaskOutcome(signal: OutcomeSignal): boolean {
  return signal === 'task_success' || signal === 'task_fail';
}

export function applyOutcome(
  state: PalimpsestState,
  traceId: string,
  signal: OutcomeSignal,
  now: string,
  policy: PolicyConfig,
): number {
  const trace = state.traces.find((candidate) => candidate.id === traceId);
  if (!trace) throw new Error(`Unknown recall trace ${traceId}`);

  const polarity = SIGNAL_POLARITY[signal];
  const value = polarity < 0 ? polarity * policy.utility.negativeWeight : polarity;

  state.outcomes.push({
    id: `outcome_${traceId}_${state.outcomes.length + 1}`,
    traceId,
    signal,
    value,
    createdAt: now,
  });

  return creditOutcome(state, traceId, signal, policy, now);
}

/**
 * Credit a signal without appending to the outcome log. Replay uses this so a
 * rebuild recomputes posteriors without duplicating history.
 */
export function creditOutcome(
  state: PalimpsestState,
  traceId: string,
  signal: OutcomeSignal,
  policy: PolicyConfig,
  now?: string,
): number {
  const trace = state.traces.find((candidate) => candidate.id === traceId);
  if (!trace) throw new Error(`Unknown recall trace ${traceId}`);

  const polarity = SIGNAL_POLARITY[signal];
  const value = polarity < 0 ? polarity * policy.utility.negativeWeight : polarity;

  if (isTaskOutcome(signal) && trace.served.length > MAX_ATTRIBUTABLE_TASK_ITEMS) {
    return 0;
  }

  let credited = 0;
  for (const served of trace.served) {
    const claim = state.claims.find((candidate) => candidate.id === served.id);
    if (!claim) continue;
    if (value > 0) {
      claim.utility.alpha += value;
      claim.usefulCount = (claim.usefulCount ?? 0) + 1;
      if (now && (signal === 'thumbs_up' || signal === 'user_confirmed' || signal === 'task_success')) {
        claim.lastUsefulAt = now;
      }
    } else {
      claim.utility.beta += Math.abs(value);
    }
    credited++;
  }
  return credited;
}

export function utilityMean(claim: { utility: { alpha: number; beta: number } }): number {
  const total = claim.utility.alpha + claim.utility.beta;
  return total === 0 ? 0.5 : claim.utility.alpha / total;
}
